import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PendingDeliveryStore } from '../../src/jobs/pending-delivery.js';
import { MediaStore } from '../../src/media/store.js';
import {
  mediaAccessForWorkspace,
  registerMediaOwnerDirectory,
} from '../../src/media/access.js';
import type { MediaOwnerDirectory } from '../../src/media/guard.js';
import {
  contentHash,
  type ChannelProducts,
  type PendingProductRef,
} from '../../src/channels/channel-products.js';
import { settlePendingProductBatches } from '../../src/channels/pending-product-delivery.js';
import {
  generateGatewayReply,
  maybeRecall,
} from '../../src/channels/gateway-reply.js';

async function withRoot(fn: (root: string) => void | Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-pending-recovery-'));
  try {
    await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function registerOwners(media: MediaStore): void {
  const owners: MediaOwnerDirectory = {
    accounts: () => [
      { username: 'admin', profileDir: 'default', role: 'admin' },
      { username: 'default', profileDir: 'u-default', role: 'user' },
    ],
    workspaceKeysOf: (username) => [username],
  };
  registerMediaOwnerDirectory(media, owners);
}

function save(media: MediaStore, profileDir: string, bytes: Buffer, name: string): string {
  return media.saveFileB64(profileDir, bytes.toString('base64'), 'txt', 'text/plain', name);
}

function fileRef(url: string, bytes: Buffer, name: string): PendingProductRef & { hash: string } {
  return { kind: 'file', url, name, mime: 'text/plain', ext: 'txt', hash: contentHash(bytes) };
}

function archive(
  pending: PendingDeliveryStore,
  workspaceKey: string,
  platform: string,
  text: string,
  files?: PendingProductRef[],
): string {
  pending.enqueue(workspaceKey, platform, { text, files });
  const item = pending.peek(workspaceKey, platform).find((candidate) => candidate.text === text);
  assert.ok(item);
  assert.ok(pending.archive(workspaceKey, platform, item.id!, 'expired'));
  return item.id!;
}

test('同一哈希按用户和平台各自交付，同用户同平台重试去重', async () => {
  await withRoot(async (root) => {
    const pending = new PendingDeliveryStore(root);
    const media = new MediaStore(root);
    const bytes = Buffer.from('same-product-for-every-scope');
    const aliceRef = fileRef(save(media, 'alice', bytes, 'alice'), bytes, 'alice');
    const bobRef = fileRef(save(media, 'bob', bytes, 'bob'), bytes, 'bob');
    assert.equal(aliceRef.hash, bobRef.hash);
    pending.enqueue('alice', 'wecom', { files: [aliceRef] });
    pending.enqueue('bob', 'wecom', { files: [bobRef] });
    const aliceId = pending.peek('alice', 'wecom')[0].id!;
    const bobId = pending.peek('bob', 'wecom')[0].id!;
    const deliveries: string[] = [];
    const settle = (workspaceKey: string, platform: string, ownerId: string, refs: PendingProductRef[]) =>
      settlePendingProductBatches({
        pending,
        workspaceKey,
        platform,
        media,
        access: mediaAccessForWorkspace(media, workspaceKey, false),
        batches: [{ ownerId, refs }],
        deliver: async () => { deliveries.push(`${workspaceKey}:${platform}`); },
      });

    const alice = await settle('alice', 'wecom', aliceId, [aliceRef]);
    assert.equal(alice.delivered, 1);
    assert.deepEqual(deliveries, ['alice:wecom']);
    assert.equal(pending.isDeliveredRecently(aliceRef.hash, 'alice', 'wecom'), true);
    assert.equal(pending.isDeliveredRecently(bobRef.hash, 'bob', 'wecom'), false);
    assert.equal(pending.peek('bob', 'wecom').length, 1);

    const retry = await settle('alice', 'wecom', aliceId, [aliceRef]);
    assert.equal(retry.delivered, 0);
    assert.deepEqual(deliveries, ['alice:wecom'], '同用户同平台不得重复上传');

    pending.enqueue('alice', 'dingtalk', { files: [aliceRef] });
    const crossPlatformId = pending.peek('alice', 'dingtalk')[0]?.id;
    assert.ok(crossPlatformId, '另一平台不能被企微送达记录吞掉');
    await settle('alice', 'dingtalk', crossPlatformId, [aliceRef]);
    await settle('bob', 'wecom', bobId, [bobRef]);
    assert.deepEqual(deliveries, ['alice:wecom', 'alice:dingtalk', 'bob:wecom']);
    assert.equal(pending.isDeliveredRecently(bobRef.hash, 'bob', 'wecom'), true);

    const deliveredScopes = [
      ['alice', 'wecom'],
      ['alice', 'dingtalk'],
      ['bob', 'wecom'],
    ] as const;
    const undeliveredScopes = [
      ['bob', 'dingtalk'],
      ['carol', 'wecom'],
      ['alice', 'feishu'],
    ] as const;
    for (const [workspaceKey, platform] of [...deliveredScopes, ...undeliveredScopes]) {
      pending.enqueue(workspaceKey, platform, { files: [aliceRef] });
    }
    assert.deepEqual(
      deliveredScopes.map(([workspaceKey, platform]) => pending.peek(workspaceKey, platform).length),
      [0, 0, 0],
      '公开入队/查询必须只吞掉三个已真实交付的用户平台组合',
    );
    assert.deepEqual(
      undeliveredScopes.map(([workspaceKey, platform]) => pending.peek(workspaceKey, platform).length),
      [1, 1, 1],
      '同哈希在其它用户或平台仍可交付，作用域记录不得串用',
    );
  });
});

test('旧裸哈希记录不阻止任何用户或平台交付', async () => {
  await withRoot(async (root) => {
    const hash = 'legacy-unowned-hash';
    fs.writeFileSync(path.join(root, 'pending-delivery.json'), JSON.stringify({
      queues: {},
      delivered: { [hash]: Date.now() },
    }));
    const pending = new PendingDeliveryStore(root);
    const ref: PendingProductRef = { kind: 'file', url: '/api/media/legacy/files/a.txt', hash };
    pending.enqueue('alice', 'wecom', { files: [ref] });
    pending.enqueue('bob', 'wecom', { files: [ref] });
    pending.enqueue('alice', 'dingtalk', { files: [ref] });
    assert.equal(pending.peek('alice', 'wecom')[0]?.files?.length, 1);
    assert.equal(pending.peek('bob', 'wecom')[0]?.files?.length, 1);
    assert.equal(pending.peek('alice', 'dingtalk')[0]?.files?.length, 1);
  });
});

test('归档补发发送失败保持可重试，确认后才推进 oldest 与 all', async () => {
  await withRoot(async (root) => {
    const pending = new PendingDeliveryStore(root);
    for (const text of ['甲', '乙', '丙']) archive(pending, 'boss', 'wecom', text);
    const stores = { pending } as never;

    const first = maybeRecall(stores, 'boss', '企业微信', '补发', true);
    assert.ok(first);
    assert.match(first.text, /甲/);
    assert.equal(typeof first.confirmRecalledDelivery, 'function');
    assert.ok(pending.listArchived('boss', 'wecom').every((item) => !item.recalledAt));

    const retry = maybeRecall(stores, 'boss', '企业微信', '补发', true);
    assert.ok(retry);
    assert.match(retry.text, /甲/, '首次发送未确认时必须重试同一条');
    retry.markRecalledTextDelivered!();
    retry.confirmRecalledDelivery!();
    assert.ok(pending.listArchived('boss', 'wecom').find((item) => item.text === '甲')?.recalledAt);

    const all = maybeRecall(stores, 'boss', '企业微信', '全部补发', true);
    assert.match(all?.text || '', /乙/);
    assert.match(all?.text || '', /丙/);
    assert.ok(pending.listArchived('boss', 'wecom').filter((item) => item.text !== '甲').every((item) => !item.recalledAt));
    const retryAll = maybeRecall(stores, 'boss', '企业微信', '全部补发', true);
    assert.match(retryAll?.text || '', /乙/);
    assert.match(retryAll?.text || '', /丙/);
    retryAll?.markRecalledTextDelivered?.();
    retryAll?.confirmRecalledDelivery?.();
    assert.ok(pending.listArchived('boss', 'wecom').every((item) => !!item.recalledAt));
    assert.match(maybeRecall(stores, 'boss', '企业微信', '补发', true)?.text || '', /暂时没有/);
  });
});

test('归档产物确认后按新作用域记送达，未确认前不写送达哈希', async () => {
  await withRoot(async (root) => {
    const previous = process.env.OWLAGENT_PUBLIC_MODE;
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    try {
      const pending = new PendingDeliveryStore(root);
      const media = new MediaStore(root);
      registerOwners(media);
      const bytes = Buffer.from('recalled-product');
      const ref = fileRef(save(media, 'u-default', bytes, 'recalled'), bytes, 'recalled');
      archive(pending, 'default', 'wecom', '带附件一', [ref]);
      archive(pending, 'default', 'wecom', '带附件二', [ref]);
      const stores = { pending, media } as never;
      const result = maybeRecall(stores, 'default', '企业微信', '补发', true);
      assert.equal(result?.error, undefined);
      assert.equal(result?.files.length, 1);
      assert.equal(pending.isDeliveredRecently(ref.hash, 'default', 'wecom'), false);
      assert.equal(pending.listArchived('default', 'wecom')[0].recalledAt, undefined);

      result?.markRecalledProductsDelivered?.([ref.hash]);
      assert.equal(pending.isDeliveredRecently(ref.hash, 'default', 'wecom'), true);
      assert.equal(pending.isDeliveredRecently(ref.hash, 'default', 'dingtalk'), false);
      assert.equal(pending.isDeliveredRecently(ref.hash, 'other', 'wecom'), false);
      assert.equal(pending.listArchived('default', 'wecom').find((item) => item.text === '带附件一')?.recalledAt, undefined, '只有产物成功而整体未确认时不得标 recalled');
      const retry = maybeRecall(stores, 'default', '企业微信', '补发', true);
      assert.match(retry?.text || '', /带附件一/);
      assert.equal(retry?.files.length, 0, '部分成功后重试不得重复发已成功的产物');
      retry?.markRecalledTextDelivered?.();
      retry?.confirmRecalledDelivery?.();
      assert.ok(pending.listArchived('default', 'wecom').find((item) => item.text === '带附件一')?.recalledAt);
      const second = maybeRecall(stores, 'default', '企业微信', '补发', true);
      assert.match(second?.text || '', /带附件二/);
      assert.equal(second?.files.length, 0, '同用户同平台已成功产物不得随下一条归档重发');
      second?.markRecalledTextDelivered?.();
      second?.confirmRecalledDelivery?.();
      assert.ok(pending.listArchived('default', 'wecom').find((item) => item.text === '带附件二')?.recalledAt);
      pending.enqueue('default', 'wecom', { files: [ref] });
      pending.enqueue('default', 'dingtalk', { files: [ref] });
      assert.equal(pending.peek('default', 'wecom').length, 0);
      assert.equal(pending.peek('default', 'dingtalk').length, 1);
    } finally {
      if (previous === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
      else process.env.OWLAGENT_PUBLIC_MODE = previous;
    }
  });
});

test('归档补发不静默吞 denied、invalid 和读取异常', async () => {
  await withRoot(async (root) => {
    const previous = process.env.OWLAGENT_PUBLIC_MODE;
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    try {
      const pending = new PendingDeliveryStore(root);
      const media = new MediaStore(root);
      registerOwners(media);
      const deniedBytes = Buffer.from('denied-product');
      const denied = fileRef(save(media, 'default', deniedBytes, 'denied'), deniedBytes, 'denied');
      const invalid = fileRef('invalid-media-url', Buffer.from('invalid'), 'invalid');
      const errorBytes = Buffer.from('read-error-product');
      const readError = fileRef(save(media, 'u-default', errorBytes, 'read-error'), errorBytes, 'read-error');
      const diskPath = media.resolveUrlToPath(readError.url);
      assert.ok(diskPath);
      fs.unlinkSync(diskPath);
      fs.mkdirSync(diskPath);
      archive(pending, 'default', 'wecom', 'denied', [denied]);
      archive(pending, 'default', 'dingtalk', 'invalid', [invalid]);
      archive(pending, 'default', 'feishu', 'error', [readError]);

      for (const [label, platform, status] of [
        ['企业微信', 'wecom', 'denied'],
        ['钉钉', 'dingtalk', 'invalid'],
        ['飞书', 'feishu', 'error'],
      ] as const) {
        const result = maybeRecall({ pending, media } as never, 'default', label, '补发', true);
        assert.match(result?.error || '', new RegExp(status));
        assert.equal(result?.text, '');
        assert.equal(result?.confirmRecalledDelivery, undefined);
        assert.equal(pending.listArchived('default', platform)[0].recalledAt, undefined);
      }
    } finally {
      if (previous === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
      else process.env.OWLAGENT_PUBLIC_MODE = previous;
    }
  });
});

test('无媒体上下文的 legacy 路径有 deliver 时真调用，且不 ack、不虚报送达', async () => {
  await withRoot(async (root) => {
    const pending = new PendingDeliveryStore(root);
    const ref: PendingProductRef = { kind: 'file', url: '/api/media/legacy/files/a.txt', hash: 'legacy-deliver' };
    pending.enqueue('legacy', 'wecom', { text: 'legacy', files: [ref] });
    const ownerId = pending.peek('legacy', 'wecom')[0].id!;
    const calls: ChannelProducts[] = [];
    const result = await settlePendingProductBatches({
      pending,
      workspaceKey: 'legacy',
      platform: 'wecom',
      batches: [{ ownerId, refs: [ref] }],
      deliver: async (products) => { calls.push(products); return { ok: true }; },
    });
    assert.equal(calls.length, 1, '有 deliver 时不得走不调用发送原语的 legacy 捷径');
    assert.deepEqual(calls[0], { images: [], files: [] });
    assert.equal(result.delivered, 0);
    assert.deepEqual(result.acked, []);
    assert.equal(result.failed.length, 1);
    assert.match(result.failed[0].error, /error/);
    assert.equal(pending.peek('legacy', 'wecom').length, 1);
    assert.equal(pending.peek('legacy', 'wecom')[0].attempts, 1);
    assert.equal(pending.isDeliveredRecently(ref.hash!, 'legacy', 'wecom'), false);
  });
});

test('无 deliver 的旧清理路径只出队，不写送达哈希也不虚报 delivered', async () => {
  await withRoot(async (root) => {
    const pending = new PendingDeliveryStore(root);
    const ref: PendingProductRef = { kind: 'file', url: '/api/media/legacy/files/a.txt', hash: 'legacy-cleanup' };
    pending.enqueue('legacy', 'wecom', { text: 'legacy', files: [ref] });
    const ownerId = pending.peek('legacy', 'wecom')[0].id!;
    const result = await settlePendingProductBatches({
      pending,
      workspaceKey: 'legacy',
      platform: 'wecom',
      batches: [{ ownerId, refs: [ref] }],
    });
    assert.equal(result.delivered, 0);
    assert.deepEqual(result.acked, [ownerId]);
    assert.deepEqual(result.failed, []);
    assert.equal(pending.peek('legacy', 'wecom').length, 0);
    assert.equal(pending.isDeliveredRecently(ref.hash!), false);
  });
});

test('结算回调里的旧单参送达记录继承本轮工作区和平台', async () => {
  await withRoot(async (root) => {
    const pending = new PendingDeliveryStore(root);
    const media = new MediaStore(root);
    const bytes = Buffer.from('scoped-legacy-callback');
    const ref = fileRef(save(media, 'alice', bytes, 'scoped'), bytes, 'scoped');
    pending.enqueue('alice', 'wecom', { files: [ref] });
    const ownerId = pending.peek('alice', 'wecom')[0].id!;
    await settlePendingProductBatches({
      pending,
      workspaceKey: 'alice',
      platform: 'wecom',
      media,
      access: mediaAccessForWorkspace(media, 'alice', false),
      batches: [{ ownerId, refs: [ref] }],
      deliver: async () => { pending.markDelivered('nested-legacy-call'); },
    });
    assert.equal(pending.isDeliveredRecently('nested-legacy-call', 'alice', 'wecom'), true);
    assert.equal(pending.isDeliveredRecently('nested-legacy-call', 'alice', 'dingtalk'), false);
    assert.equal(pending.isDeliveredRecently('nested-legacy-call', 'bob', 'wecom'), false);
    const nestedRef: PendingProductRef = {
      kind: 'file', url: '/api/media/legacy/files/nested.txt', hash: 'nested-legacy-call',
    };
    pending.enqueue('bob', 'dingtalk', { files: [nestedRef] });
    assert.equal(
      pending.peek('bob', 'dingtalk').length,
      1,
      '旧单参记录只能继承本轮 alice/wecom，不得变成跨用户平台的全局去重',
    );
  });
});

test('普通网关 async 链里的旧单参直发记录并发时不串用户或平台', async () => {
  await withRoot(async (root) => {
    const pending = new PendingDeliveryStore(root);
    const deliver = async (workspaceKey: string, label: '企业微信' | '钉钉', platform: string) => {
      await generateGatewayReply({ pending } as never, workspaceKey, `${workspaceKey}-channel`, '补发', '', undefined, label);
      pending.markDelivered('shared-direct-hash');
    };
    await Promise.all([
      deliver('alice', '企业微信', 'wecom'),
      deliver('bob', '企业微信', 'wecom'),
      deliver('alice', '钉钉', 'dingtalk'),
    ]);
    assert.equal(pending.isDeliveredRecently('shared-direct-hash', 'alice', 'wecom'), true);
    assert.equal(pending.isDeliveredRecently('shared-direct-hash', 'bob', 'wecom'), true);
    assert.equal(pending.isDeliveredRecently('shared-direct-hash', 'alice', 'dingtalk'), true);
    assert.equal(pending.isDeliveredRecently('shared-direct-hash', 'bob', 'dingtalk'), false);
    const sharedRef: PendingProductRef = {
      kind: 'file', url: '/api/media/legacy/files/shared.txt', hash: 'shared-direct-hash',
    };
    const deliveredScopes = [
      ['alice', 'wecom'],
      ['bob', 'wecom'],
      ['alice', 'dingtalk'],
    ] as const;
    const undeliveredScopes = [
      ['bob', 'dingtalk'],
      ['carol', 'wecom'],
    ] as const;
    for (const [workspaceKey, platform] of [...deliveredScopes, ...undeliveredScopes]) {
      pending.enqueue(workspaceKey, platform, { files: [sharedRef] });
    }
    assert.deepEqual(
      deliveredScopes.map(([workspaceKey, platform]) => pending.peek(workspaceKey, platform).length),
      [0, 0, 0],
      '三个并发 async 链各自形成的送达记录必须在再次入队时真实去重',
    );
    assert.deepEqual(
      undeliveredScopes.map(([workspaceKey, platform]) => pending.peek(workspaceKey, platform).length),
      [1, 1],
      '未交付的用户平台组合不得被裸哈希或其它 async 链的记录吞掉',
    );
  });
});
