import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PendingDeliveryStore } from '../../src/jobs/pending-delivery.js';
import { MediaStore } from '../../src/media/store.js';
import { ChannelMessagesStore } from '../../src/channels/messages-store.js';
import { contentHash, type PendingProductRef } from '../../src/channels/channel-products.js';
import type { GatewayReplyStores } from '../../src/channels/gateway-reply.js';
import { WecomGateway } from '../../src/channels/wecom-gateway.js';
import { DingtalkGateway } from '../../src/channels/dingtalk-gateway.js';
import { FeishuGateway } from '../../src/channels/feishu-gateway.js';
import { WechatGateway } from '../../src/channels/wechat-gateway.js';
import { cdnNet, type MediaItem } from '../../src/channels/wechat-media.js';

const WS = 'alice';
const CHANNEL = 'recall-channel';
const BODY_TOKEN = 'RECALL_BODY_TOKEN_7f3c9a';

interface Fixture {
  root: string;
  pending: PendingDeliveryStore;
  media: MediaStore;
  messages: ChannelMessagesStore;
  bad: PendingProductRef & { hash: string };
  good: PendingProductRef & { hash: string };
}

interface Controls {
  failText: boolean;
  failBad: boolean;
}

interface Counts {
  bodyAttempts: number;
  bodySuccess: number;
  good: number;
  bad: number;
}

function counts(): Counts {
  return { bodyAttempts: 0, bodySuccess: 0, good: 0, bad: 0 };
}

function fixture(platform: string): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `owl-recall-${platform}-`));
  const pending = new PendingDeliveryStore(root);
  const media = new MediaStore(root);
  const messages = new ChannelMessagesStore(root);
  const make = (name: string): PendingProductRef & { hash: string } => {
    const bytes = Buffer.from(`${platform}-${name}-product`);
    const url = media.saveFileB64(WS, bytes.toString('base64'), 'txt', 'text/plain', name);
    return { kind: 'file', url, name: `${name}.txt`, mime: 'text/plain', ext: 'txt', hash: contentHash(bytes) };
  };
  const bad = make('bad');
  const good = make('good');
  pending.enqueue(WS, platform, { text: `${BODY_TOKEN} 归档正文`, name: '归档任务', files: [bad, good] });
  const item = pending.peek(WS, platform)[0];
  assert.ok(item);
  assert.ok(pending.archive(WS, platform, item.id!, 'user-cleared'));
  return { root, pending, media, messages, bad, good };
}

function replyStores(f: Fixture): GatewayReplyStores {
  return { pending: f.pending, media: f.media, messages: f.messages, memory: {} } as never;
}

async function exercise(
  platform: string,
  f: Fixture,
  c: Counts,
  run: (controls: Controls) => Promise<void>,
): Promise<void> {
  try {
    await run({ failText: true, failBad: true });
    let archived = f.pending.listArchived(WS, platform)[0];
    assert.equal(archived.recallTextDeliveredAt, undefined, `${platform}: 正文失败不得确认正文`);
    assert.equal(archived.recalledAt, undefined, `${platform}: 首轮失败不得确认 recall`);
    assert.equal(f.pending.isDeliveredRecently(f.good.hash, WS, platform), true, `${platform}: 已成功产物必须记 scoped delivered`);
    assert.equal(f.pending.isDeliveredRecently(f.bad.hash, WS, platform), false, `${platform}: 失败产物不得记 delivered`);
    assert.equal(c.bodySuccess, 0, `${platform}: 首轮正文未成功`);
    assert.equal(c.good, 1, `${platform}: 好产物首轮真实发送一次`);
    assert.equal(c.bad, 1, `${platform}: 坏产物首轮真实尝试一次`);

    await run({ failText: false, failBad: true });
    archived = f.pending.listArchived(WS, platform)[0];
    assert.ok(archived.recallTextDeliveredAt, `${platform}: 次轮正文成功后应单独确认正文`);
    assert.equal(archived.recalledAt, undefined, `${platform}: 坏产物仍失败时不得确认 recall`);
    assert.equal(f.pending.isDeliveredRecently(f.bad.hash, WS, platform), false);
    assert.equal(c.bodySuccess, 1, `${platform}: 次轮正文只成功一次`);
    assert.equal(c.good, 1, `${platform}: 已成功产物不得在次轮重发`);
    assert.equal(c.bad, 2, `${platform}: 坏产物应在次轮重试`);
    const attemptsAfterSecond = c.bodyAttempts;

    await run({ failText: false, failBad: false });
    archived = f.pending.listArchived(WS, platform)[0];
    assert.ok(archived.recalledAt, `${platform}: 正文和全部产物成功后才确认 recall`);
    assert.equal(f.pending.isDeliveredRecently(f.bad.hash, WS, platform), true);
    assert.equal(c.bodyAttempts, attemptsAfterSecond, `${platform}: 已确认正文不得在末轮重复发送`);
    assert.equal(c.bodySuccess, 1, `${platform}: 正文全链只成功发送一次`);
    assert.equal(c.good, 1, `${platform}: 已成功产物全链只发送一次`);
    assert.equal(c.bad, 3, `${platform}: 失败产物应持续重试直到成功`);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
}

function markBody(c: Counts, raw: unknown, controls: Controls): void {
  if (!String(raw).includes(BODY_TOKEN)) return;
  c.bodyAttempts += 1;
  if (controls.failText) throw new Error('模拟正文发送失败');
  c.bodySuccess += 1;
}

test('企微 recall：正文/产物部分失败后按项重试且不重复已成功内容', async () => {
  const f = fixture('wecom');
  const c = counts();
  const store = { setLastPeer: () => {} };
  await exercise('wecom', f, c, async (controls) => {
    const gateway = new WecomGateway(store as never, replyStores(f), f.media, f.pending);
    const ws = { send: (frame: string) => markBody(c, frame, controls) };
    const internal: {
      uploadFile: (socket: unknown, bytes: Buffer, name: string, type: string) => Promise<string>;
      handleMessage: (ctx: unknown, msg: unknown, reqId: string) => Promise<void>;
    } = {
      uploadFile: Reflect.get(gateway, 'uploadFile'),
      handleMessage: Reflect.get(gateway, 'handleMessage'),
    };
    internal.uploadFile = async (_socket, _bytes, name) => {
      if (name.includes('good')) c.good += 1;
      if (name.includes('bad')) {
        c.bad += 1;
        if (controls.failBad) throw new Error('模拟企微产物上传失败');
      }
      return `media-${name}`;
    };
    Reflect.set(gateway, 'uploadFile', internal.uploadFile);
    await internal.handleMessage.call(
      gateway,
      { workspaceKey: WS, channelId: CHANNEL, stopped: false, failures: 0, subscribed: true, ws },
      { msgid: `wecom-${c.bodyAttempts}-${c.bad}-${Math.random()}`, msgtype: 'text', text: '补发', chattype: 'single', fromUserId: 'user' },
      'req-recall',
    );
  });
});

test('钉钉 recall：正文/产物部分失败后按项重试且不重复已成功内容', async () => {
  const f = fixture('dingtalk');
  const c = counts();
  const originalFetch = globalThis.fetch;
  let controls: Controls = { failText: true, failBad: true };
  const appKey = `recall-test-${path.basename(f.root)}`;
  const store = {
    getCredentials: () => ({ clientId: appKey, clientSecret: 'dummy-secret' }),
    setLastPeer: () => {},
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const raw = init?.body || '';
    if (url.startsWith('https://session.test/')) {
      markBody(c, raw, controls);
      return new Response('', { status: 200 });
    }
    if (url.includes('/oauth2/accessToken')) {
      return Response.json({ accessToken: 'dummy-token', expireIn: 7200 });
    }
    if (url.includes('/media/upload')) {
      const body = init?.body;
      const media = body instanceof FormData ? body.get('media') as { name?: string } | null : null;
      return Response.json({ errcode: 0, media_id: `media-${media?.name || 'file'}` });
    }
    if (url.includes('/robot/oToMessages/batchSend') || url.includes('/robot/groupMessages/send')) {
      const body = JSON.parse(String(raw)) as { msgParam?: string };
      const product = body.msgParam || '';
      if (product.includes('good')) c.good += 1;
      if (product.includes('bad')) {
        c.bad += 1;
        if (controls.failBad) return new Response('', { status: 500 });
      }
      return Response.json({});
    }
    throw new Error(`未预期的钉钉测试请求：${url}`);
  }) as typeof fetch;
  try {
    await exercise('dingtalk', f, c, async (next) => {
      controls = next;
      const gateway = new DingtalkGateway(store as never, replyStores(f), f.media, f.pending);
      const internal: { handleMessage: (ctx: unknown, msg: unknown) => Promise<void> } = {
        handleMessage: Reflect.get(gateway, 'handleMessage'),
      };
      await internal.handleMessage.call(
        gateway,
        { workspaceKey: WS, channelId: CHANNEL, stopped: false, failures: 0 },
        {
          msgId: `dingtalk-${c.bodyAttempts}-${c.bad}-${Math.random()}`,
          msgtype: 'text',
          text: { content: '补发' },
          sessionWebhook: 'https://session.test/',
          conversationType: '1',
          senderStaffId: 'user',
          robotCode: 'robot',
        },
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('飞书 recall：正文/产物部分失败后按项重试且不重复已成功内容', async () => {
  const f = fixture('feishu');
  const c = counts();
  let controls: Controls = { failText: true, failBad: true };
  const store = { setLastPeer: () => {} };
  const client = {
    im: {
      message: {
        create: async (req: { data: { msg_type: string; content: string } }) => {
          const { data } = req;
          markBody(c, data.content, controls);
          if (data.msg_type === 'file') {
            const content = JSON.parse(data.content) as { file_key?: string };
            const key = content.file_key || '';
            if (key.includes('good')) c.good += 1;
            if (key.includes('bad')) {
              c.bad += 1;
              if (controls.failBad) throw new Error('模拟飞书文件消息失败');
            }
          }
          return {};
        },
      },
      image: { create: async () => ({ image_key: 'image-key' }) },
      file: {
        create: async (req: { data: { file_name: string } }) => ({ file_key: req.data.file_name }),
      },
    },
  };
  await exercise('feishu', f, c, async (next) => {
    controls = next;
    const gateway = new FeishuGateway(store as never, replyStores(f), f.media, undefined, f.pending);
    const internal: { handleMessage: (ctx: unknown, data: unknown) => Promise<void> } = {
      handleMessage: Reflect.get(gateway, 'handleMessage'),
    };
    await internal.handleMessage.call(
      gateway,
      { workspaceKey: WS, channelId: CHANNEL, stopped: false, starting: false, client },
      {
        message: {
          message_id: `feishu-${c.bodyAttempts}-${c.bad}-${Math.random()}`,
          chat_id: 'chat-recall',
          message_type: 'text',
          content: JSON.stringify({ text: '补发' }),
        },
      },
    );
  });
});

test('个人微信 recall：正文/产物部分失败后按项重试且不重复已成功内容', async () => {
  const f = fixture('wechat');
  const c = counts();
  const originalFetch = globalThis.fetch;
  const originalOwn = cdnNet.own;
  const originalGlobal = cdnNet.global;
  const originalResolve = cdnNet.resolve;
  let controls: Controls = { failText: true, failBad: true };
  globalThis.fetch = (async (input: unknown): Promise<Response> => {
    const url = String(input);
    if (url.includes('/ilink/bot/getuploadurl')) return Response.json({ upload_param: 'dummy-upload-param' });
    throw new Error(`未预期的微信测试请求：${url}`);
  }) as typeof fetch;
  const cdnResponse = () => ({
    status: 200,
    headers: new Headers({ 'x-encrypted-param': 'dummy-download-param' }),
    text: async () => '',
  });
  cdnNet.own = async () => cdnResponse();
  cdnNet.global = async () => cdnResponse();
  cdnNet.resolve = async () => [];
  try {
    await exercise('wechat', f, c, async (next) => {
      controls = next;
      const gateway = new WechatGateway(
        {} as never,
        {} as never,
        f.messages,
        f.media,
        {} as never,
        {} as never,
        {} as never,
        undefined,
        f.pending,
      );
      const internal: {
        setTyping: () => Promise<void>;
        sendMessage: (token: string, to: string, text: string, ctxToken: string) => Promise<boolean>;
        sendMediaItem: (token: string, to: string, item: MediaItem, ctxToken: string, fail?: { reason?: string }) => Promise<boolean>;
        generateAndReply: (username: string, channelId: string, token: string, from: string, ctxToken: string, text: string) => Promise<void>;
      } = {
        setTyping: Reflect.get(gateway, 'setTyping'),
        sendMessage: Reflect.get(gateway, 'sendMessage'),
        sendMediaItem: Reflect.get(gateway, 'sendMediaItem'),
        generateAndReply: Reflect.get(gateway, 'generateAndReply'),
      };
      internal.setTyping = async () => {};
      internal.sendMessage = async (_token, _to, text) => {
        try {
          markBody(c, text, controls);
          return true;
        } catch {
          return false;
        }
      };
      internal.sendMediaItem = async (_token, _to, item, _ctxToken, fail) => {
        const name = item.file_item?.file_name || '';
        if (name.includes('good')) c.good += 1;
        if (name.includes('bad')) {
          c.bad += 1;
          if (controls.failBad) {
            if (fail) fail.reason = '模拟微信媒体消息失败';
            return false;
          }
        }
        return true;
      };
      Reflect.set(gateway, 'setTyping', internal.setTyping);
      Reflect.set(gateway, 'sendMessage', internal.sendMessage);
      Reflect.set(gateway, 'sendMediaItem', internal.sendMediaItem);
      await internal.generateAndReply.call(gateway, WS, CHANNEL, 'dummy-token', 'user', 'dummy-context', '补发');
    });
  } finally {
    globalThis.fetch = originalFetch;
    cdnNet.own = originalOwn;
    cdnNet.global = originalGlobal;
    cdnNet.resolve = originalResolve;
  }
});
