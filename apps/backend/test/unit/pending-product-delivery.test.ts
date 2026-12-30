import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MediaStore } from '../../src/media/store.js';
import {
  mediaAccessForWorkspace,
  registerMediaOwnerDirectory,
  type MediaAccess,
} from '../../src/media/access.js';
import type { MediaOwnerDirectory } from '../../src/media/guard.js';
import { PendingDeliveryStore, type PendingItem } from '../../src/jobs/pending-delivery.js';
import {
  contentHash,
  refsToChannelProducts,
  resolveChannelProductRefs,
  type ChannelProducts,
  type PendingProductRef,
} from '../../src/channels/channel-products.js';
import {
  composePendingItem,
  drainPendingDeliveries,
} from '../../src/channels/gateway-drain.js';
import { settlePendingProductBatches } from '../../src/channels/pending-product-delivery.js';
import { createLogger } from '../../src/core/logger.js';

interface Fixture {
  root: string;
  media: MediaStore;
  pending: PendingDeliveryStore;
  access: MediaAccess;
  ownBytes: Buffer;
  deniedBytes: Buffer;
  ownUrl: string;
  deniedUrl: string;
}

type TestRef = PendingProductRef & { hash: string };

function save(media: MediaStore, profileDir: string, bytes: Buffer, name: string): string {
  return media.saveFileB64(profileDir, bytes.toString('base64'), 'txt', 'text/plain', name);
}

function ref(url: string, bytes: Buffer, name: string): TestRef {
  return { kind: 'file', url, name, mime: 'text/plain', ext: 'txt', hash: contentHash(bytes) };
}

function missingRef(fixture: Fixture, name: string): TestRef {
  const bytes = Buffer.from(`missing-${name}`);
  const url = save(fixture.media, 'u-default', bytes, name);
  const diskPath = fixture.media.resolveUrlToPath(url);
  assert.ok(diskPath);
  fs.unlinkSync(diskPath);
  return ref(url, bytes, name);
}

function readErrorRef(fixture: Fixture, name: string): TestRef {
  const bytes = Buffer.from(`read-error-${name}`);
  const url = save(fixture.media, 'u-default', bytes, name);
  const diskPath = fixture.media.resolveUrlToPath(url);
  assert.ok(diskPath);
  fs.unlinkSync(diskPath);
  fs.mkdirSync(diskPath);
  return ref(url, bytes, name);
}

async function withFixture(fn: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-pending-products-'));
  try {
    const media = new MediaStore(root);
    const pending = new PendingDeliveryStore(root);
    const owners: MediaOwnerDirectory = {
      accounts: () => [
        { username: 'admin', profileDir: 'default', role: 'admin' },
        { username: 'default', profileDir: 'u-default', role: 'user' },
      ],
      workspaceKeysOf: (username) => [username],
    };
    registerMediaOwnerDirectory(media, owners);
    const access = mediaAccessForWorkspace(media, 'default', true);
    const ownBytes = Buffer.from('own-normal-product');
    const deniedBytes = Buffer.from('admin-default-secret-product');
    const ownUrl = save(media, 'u-default', ownBytes, 'own');
    const deniedUrl = save(media, 'default', deniedBytes, 'denied');
    await fn({ root, media, pending, access, ownBytes, deniedBytes, ownUrl, deniedUrl });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function queued(pending: PendingDeliveryStore, text: string): PendingItem {
  const item = pending.peek('default', 'dingtalk').find((candidate) => candidate.text === text);
  assert.ok(item, `队列应保留 ${text}`);
  return item;
}

function queuedWecom(pending: PendingDeliveryStore, text: string): PendingItem {
  const item = pending.peek('default', 'wecom').find((candidate) => candidate.text === text);
  assert.ok(item, `企微队列应保留 ${text}`);
  return item;
}

test('详细反解区分 denied/missing/invalid/读取异常，兼容入口仍只返回正常 ChannelProducts', async () => {
  await withFixture(async (fixture) => {
    const missing = missingRef(fixture, 'missing-detailed');
    const readError = readErrorRef(fixture, 'read-detailed');
    const invalid = ref('not-a-media-url', Buffer.from('invalid-detailed'), 'invalid');
    const own = ref(fixture.ownUrl, fixture.ownBytes, 'own');
    const denied = ref(fixture.deniedUrl, fixture.deniedBytes, 'denied');
    const refs = [own, denied, missing, invalid, readError];
    const resolved = resolveChannelProductRefs(fixture.media, refs, fixture.access);
    assert.deepEqual(resolved.map((item) => item.status), ['ok', 'denied', 'missing', 'invalid', 'error']);
    assert.equal(resolved[0].deliveryHash, own.hash);
    const compatible = refsToChannelProducts(fixture.media, refs, fixture.access);
    assert.deepEqual(compatible.images, []);
    assert.equal(compatible.files.length, 1);
    assert.equal(compatible.files[0].b64, fixture.ownBytes.toString('base64'));
    assert.equal(compatible.files.some((file) => file.b64 === fixture.deniedBytes.toString('base64')), false);
  });
});

test('公共 drain：default 撞名 denied 不 ack，混合项正常字节只发一次，missing 出队且异常留队', async () => {
  await withFixture(async (fixture) => {
    const mixedOk = ref(fixture.ownUrl, fixture.ownBytes, 'mixed-ok');
    const mixedDenied = ref(fixture.deniedUrl, fixture.deniedBytes, 'mixed-denied');
    const mixedMissing = missingRef(fixture, 'mixed-missing');
    const normalBytes = Buffer.from('normal-item-product');
    const normal = ref(save(fixture.media, 'u-default', normalBytes, 'normal'), normalBytes, 'normal');
    const missingOnly = missingRef(fixture, 'missing-only');
    const invalid = ref('bad-media-reference', Buffer.from('invalid-item'), 'invalid');
    const invalidEmpty = ref('', Buffer.from('invalid-empty-item'), 'invalid-empty');
    const readError = readErrorRef(fixture, 'read-item');
    fixture.pending.enqueue('default', 'dingtalk', { text: 'mixed', files: [mixedOk, mixedDenied, mixedMissing] });
    fixture.pending.enqueue('default', 'dingtalk', { text: 'normal', files: [normal] });
    fixture.pending.enqueue('default', 'dingtalk', { text: 'missing', files: [missingOnly] });
    fixture.pending.enqueue('default', 'dingtalk', { text: 'invalid', files: [invalid] });
    fixture.pending.enqueue('default', 'dingtalk', { text: 'invalid-empty', files: [invalidEmpty] });
    fixture.pending.enqueue('default', 'dingtalk', { text: 'read', files: [readError] });

    const pushed: ChannelProducts[] = [];
    const hooks = {
      media: fixture.media,
      mediaAccess: fixture.access,
      chunkMax: 4000,
      compose: composePendingItem,
      sendChunk: () => {},
      pushProducts: async (products: ChannelProducts) => { pushed.push(products); },
    };
    await drainPendingDeliveries(fixture.pending, 'default', 'dingtalk', '测试', createLogger('test-drain'), hooks);

    assert.equal(pushed.length, 2, '混合 item 和正常 item 各自只提交可交付产物');
    assert.deepEqual(pushed.map((products) => products.files.length), [1, 1]);
    assert.equal(pushed[0].files[0].b64, fixture.ownBytes.toString('base64'));
    assert.equal(pushed[1].files[0].b64, normalBytes.toString('base64'));
    assert.equal(pushed.some((products) => products.files.some((file) => file.b64 === fixture.deniedBytes.toString('base64'))), false);
    assert.deepEqual(fixture.pending.peek('default', 'dingtalk').map((item) => item.text), ['mixed', 'invalid', 'invalid-empty', 'read']);
    assert.equal(queued(fixture.pending, 'mixed').attempts, 1);
    assert.match(queued(fixture.pending, 'mixed').lastError || '', /denied/);
    assert.match(queued(fixture.pending, 'invalid').lastError || '', /invalid/);
    assert.match(queued(fixture.pending, 'invalid-empty').lastError || '', /invalid/);
    assert.match(queued(fixture.pending, 'read').lastError || '', /error/);
    assert.equal(fixture.pending.isDeliveredRecently(mixedOk.hash), true);
    assert.equal(fixture.pending.isDeliveredRecently(normal.hash), true);
    assert.equal(fixture.pending.isDeliveredRecently(mixedDenied.hash), false);
    assert.equal(fixture.pending.isDeliveredRecently(mixedMissing.hash), false);
    assert.equal(fixture.pending.isDeliveredRecently(invalid.hash), false);
    assert.equal(fixture.pending.isDeliveredRecently(invalidEmpty.hash), false);
    assert.equal(fixture.pending.isDeliveredRecently(readError.hash), false);

    await drainPendingDeliveries(fixture.pending, 'default', 'dingtalk', '测试', createLogger('test-drain-retry'), hooks);
    assert.equal(pushed.length, 2, '重试不得重发混合 item 已成功的正常产物');
    assert.equal(queued(fixture.pending, 'mixed').attempts, 2);
    assert.equal(fixture.pending.isDeliveredRecently(mixedOk.hash), true);
    assert.equal(fixture.pending.isDeliveredRecently(mixedDenied.hash), false);
  });
});

test('公共 drain：单个 push 抛错不记送达，也不阻断其它正常 item；重试只补失败项', async () => {
  await withFixture(async (fixture) => {
    const badBytes = Buffer.from('push-will-fail');
    const goodBytes = Buffer.from('push-will-succeed');
    const bad = ref(save(fixture.media, 'u-default', badBytes, 'bad'), badBytes, 'bad');
    const good = ref(save(fixture.media, 'u-default', goodBytes, 'good'), goodBytes, 'good');
    fixture.pending.enqueue('default', 'dingtalk', { text: 'bad-push', files: [bad] });
    fixture.pending.enqueue('default', 'dingtalk', { text: 'good-push', files: [good] });
    const sent: string[] = [];
    let failBad = true;
    const hooks = {
      media: fixture.media,
      mediaAccess: fixture.access,
      chunkMax: 4000,
      compose: composePendingItem,
      sendChunk: () => {},
      pushProducts: async (products: ChannelProducts) => {
        const name = products.files[0]?.name || '';
        if (failBad && name === 'bad') throw new Error('模拟上传失败');
        sent.push(name);
      },
    };
    await drainPendingDeliveries(fixture.pending, 'default', 'dingtalk', '测试', createLogger('test-push-error'), hooks);
    assert.deepEqual(sent, ['good']);
    assert.equal(fixture.pending.isDeliveredRecently(bad.hash), false);
    assert.equal(fixture.pending.isDeliveredRecently(good.hash), true);
    assert.equal(queued(fixture.pending, 'bad-push').attempts, 1);
    assert.equal(fixture.pending.peek('default', 'dingtalk').some((item) => item.text === 'good-push'), false);

    failBad = false;
    await drainPendingDeliveries(fixture.pending, 'default', 'dingtalk', '测试', createLogger('test-push-retry'), hooks);
    assert.deepEqual(sent, ['good', 'bad']);
    assert.equal(fixture.pending.isDeliveredRecently(bad.hash), true);
    assert.equal(fixture.pending.peek('default', 'dingtalk').length, 0);
  });
});

test('企微实际共用的结算 helper：混合 item 留队、正常 item ack，重试不重发已送达项', async () => {
  await withFixture(async (fixture) => {
    const mixedOk = ref(fixture.ownUrl, fixture.ownBytes, 'wecom-mixed-ok');
    const denied = ref(fixture.deniedUrl, fixture.deniedBytes, 'wecom-denied');
    const normalBytes = Buffer.from('wecom-normal-product');
    const normal = ref(save(fixture.media, 'u-default', normalBytes, 'wecom-normal'), normalBytes, 'wecom-normal');
    fixture.pending.enqueue('default', 'wecom', { text: 'wecom-mixed', files: [mixedOk, denied] });
    fixture.pending.enqueue('default', 'wecom', { text: 'wecom-normal', files: [normal] });
    const drain = await drainPendingDeliveries(fixture.pending, 'default', 'wecom', '企微测试', createLogger('test-wecom-drain'), {
      media: fixture.media,
      mediaAccess: fixture.access,
      chunkMax: 4000,
      compose: composePendingItem,
      sendChunk: () => {},
    });
    assert.equal(drain.productBatches.length, 2);
    const pushed: ChannelProducts[] = [];
    const settle = async (batches: typeof drain.productBatches) => settlePendingProductBatches({
      pending: fixture.pending,
      workspaceKey: 'default',
      platform: 'wecom',
      media: fixture.media,
      access: fixture.access,
      batches,
      deliver: async (products) => { pushed.push(products); return { ok: true }; },
    });
    await settle(drain.productBatches);
    assert.equal(pushed.length, 2);
    assert.equal(fixture.pending.isDeliveredRecently(mixedOk.hash), true);
    assert.equal(fixture.pending.isDeliveredRecently(denied.hash), false);
    assert.equal(fixture.pending.isDeliveredRecently(normal.hash), true);
    assert.equal(fixture.pending.peek('default', 'wecom').some((item) => item.text === 'wecom-normal'), false);
    assert.match(queuedWecom(fixture.pending, 'wecom-mixed').lastError || '', /denied/);

    const retryDrain = await drainPendingDeliveries(fixture.pending, 'default', 'wecom', '企微测试', createLogger('test-wecom-retry'), {
      media: fixture.media,
      mediaAccess: fixture.access,
      chunkMax: 4000,
      compose: composePendingItem,
      sendChunk: () => {},
    });
    await settle(retryDrain.productBatches);
    assert.equal(pushed.length, 2, '企微重试不再提交已 delivered 的正常引用');
    assert.equal(queuedWecom(fixture.pending, 'wecom-mixed').attempts, 2);
  });
});

test('企微结算 helper：deliver 抛错或返回未全部送达都不 ack、不记 delivered', async () => {
  await withFixture(async (fixture) => {
    const throwBytes = Buffer.from('wecom-throw-product');
    const falseBytes = Buffer.from('wecom-false-product');
    const throwing = ref(save(fixture.media, 'u-default', throwBytes, 'throw'), throwBytes, 'throw');
    const falseResult = ref(save(fixture.media, 'u-default', falseBytes, 'false'), falseBytes, 'false');
    fixture.pending.enqueue('default', 'wecom', { text: 'throw-item', files: [throwing] });
    fixture.pending.enqueue('default', 'wecom', { text: 'false-item', files: [falseResult] });
    const drain = await drainPendingDeliveries(fixture.pending, 'default', 'wecom', '企微测试', createLogger('test-wecom-errors'), {
      media: fixture.media,
      mediaAccess: fixture.access,
      chunkMax: 4000,
      compose: composePendingItem,
      sendChunk: () => {},
    });
    const result = await settlePendingProductBatches({
      pending: fixture.pending,
      workspaceKey: 'default',
      platform: 'wecom',
      media: fixture.media,
      access: fixture.access,
      batches: drain.productBatches,
      deliver: async (products) => {
        if (products.files[0]?.name === 'throw') throw new Error('模拟企微上传异常');
        return { ok: false };
      },
    });
    assert.equal(result.delivered, 0);
    assert.equal(result.failed.length, 2);
    assert.equal(fixture.pending.isDeliveredRecently(throwing.hash), false);
    assert.equal(fixture.pending.isDeliveredRecently(falseResult.hash), false);
    assert.match(queuedWecom(fixture.pending, 'throw-item').lastError || '', /模拟企微上传异常/);
    assert.match(queuedWecom(fixture.pending, 'false-item').lastError || '', /平台未确认/);
    assert.equal(fixture.pending.peek('default', 'wecom').length, 2);
  });
});

test('旧 ackProducts 兼容句柄也不能把 denied 显式确认成送达', async () => {
  await withFixture(async (fixture) => {
    const denied = ref(fixture.deniedUrl, fixture.deniedBytes, 'legacy-denied');
    fixture.pending.enqueue('default', 'wecom', { text: 'legacy-denied', files: [denied] });
    const drain = await drainPendingDeliveries(fixture.pending, 'default', 'wecom', '企微测试', createLogger('test-legacy-ack'), {
      media: fixture.media,
      mediaAccess: fixture.access,
      chunkMax: 4000,
      compose: composePendingItem,
      sendChunk: () => {},
    });
    drain.ackProducts();
    assert.equal(fixture.pending.peek('default', 'wecom').length, 1);
    assert.equal(queuedWecom(fixture.pending, 'legacy-denied').attempts, 1);
    assert.match(queuedWecom(fixture.pending, 'legacy-denied').lastError || '', /denied/);
    assert.equal(fixture.pending.isDeliveredRecently(denied.hash), false);
  });
});
