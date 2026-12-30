/* 个人微信「账号业务服务地址」（2026-09-26 云端：换了个微信号，文字能通、文件上传却回「成功」而什么都不给）。
   协议约定：扫码登录成功时平台给的 baseurl 与默认地址不同，之后的请求（收发消息、要上传地址）以平台给的为准——官方插件照此记下；
   此前本产品一律连默认地址。钉死：
   ① 只认腾讯自家的 https 地址（不许带账号口令段、不认长得像的别家域名），查询串与末尾斜杠去掉；认不出就不用（口令只往腾讯送）；
   ② 扫码登录确认时把平台给的地址带回来；给的不是腾讯地址就不带；
   ③ 按账号登记：给过就用它；登录核过没给 / 此前版本没核过都用默认地址——三种来源分得开（诊断时只叫「旧版登录」去重新扫码）；
   ④ 真走网关的主动推送：发消息打到这个账号自己的服务地址；老登录、给了别家地址的照旧打默认地址。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { acceptIlinkBase, rememberIlinkBase, ilinkBaseFor, ilinkBaseSource, ILINK_BASE } from '../../src/channels/wechat-text.js';
import { pollWeixinStatus } from '../../src/channels/wechat-ilink.js';
import { WechatGateway } from '../../src/channels/wechat-gateway.js';
import { cdnNet } from '../../src/channels/wechat-media.js';
import { Vault } from '../../src/core/vault.js';
import { ChannelsStore } from '../../src/channels/store.js';
import { ChannelMessagesStore } from '../../src/channels/messages-store.js';
import { createChannelsRouter } from '../../src/channels/routes.js';

test('只认腾讯自家的 https 地址：去掉查询串与末尾斜杠；别家、明文、带口令段、长得像的一律不认', () => {
  assert.equal(acceptIlinkBase('https://sz.ilinkai.weixin.qq.com/'), 'https://sz.ilinkai.weixin.qq.com');
  assert.equal(acceptIlinkBase('  https://ilinkai.weixin.qq.com  '), 'https://ilinkai.weixin.qq.com');
  assert.equal(acceptIlinkBase('https://ilinkai.weixin.qq.com/api/?x=1#y'), 'https://ilinkai.weixin.qq.com/api');
  assert.equal(acceptIlinkBase('https://bot.wechat.com'), 'https://bot.wechat.com');
  for (const bad of [
    'http://ilinkai.weixin.qq.com', // 明文
    'https://ilinkai.weixin.qq.com.evil.example', // 长得像
    'https://evilqq.com',
    'https://user:pass@ilinkai.weixin.qq.com', // 带口令段
    'ftp://ilinkai.weixin.qq.com',
    'not a url',
    '',
  ]) {
    assert.equal(acceptIlinkBase(bad), '', `不认：${bad}`);
  }
  assert.equal(acceptIlinkBase(undefined), '');
  assert.equal(acceptIlinkBase(42), '');
});

test('按账号登记：给过就用它；核过没给 / 此前版本没核过都用默认地址，三种来源分得开', () => {
  rememberIlinkBase('acct-given', 'https://gz.ilinkai.weixin.qq.com', true);
  rememberIlinkBase('acct-none', undefined, true);
  rememberIlinkBase('acct-evil', 'https://evil.example', true);
  rememberIlinkBase('acct-old', undefined);
  try {
    assert.equal(ilinkBaseFor('acct-given'), 'https://gz.ilinkai.weixin.qq.com');
    assert.equal(ilinkBaseSource('acct-given'), 'given');
    assert.equal(ilinkBaseFor('acct-none'), ILINK_BASE);
    assert.equal(ilinkBaseSource('acct-none'), 'none');
    assert.equal(ilinkBaseFor('acct-evil'), ILINK_BASE, '别家地址不用');
    assert.equal(ilinkBaseSource('acct-evil'), 'none');
    assert.equal(ilinkBaseFor('acct-old'), ILINK_BASE);
    assert.equal(ilinkBaseSource('acct-old'), 'unknown', '此前版本的登录没核过');
    assert.equal(ilinkBaseFor('acct-never-seen'), ILINK_BASE);
    assert.equal(ilinkBaseFor(''), ILINK_BASE);
    // 重新登录换了地址：以最新一次为准；同一个口令不串到别的账号
    rememberIlinkBase('acct-given', 'https://sh.ilinkai.weixin.qq.com', true);
    assert.equal(ilinkBaseFor('acct-given'), 'https://sh.ilinkai.weixin.qq.com');
    assert.equal(ilinkBaseFor('acct-none'), ILINK_BASE);
  } finally {
    for (const t of ['acct-given', 'acct-none', 'acct-evil', 'acct-old']) rememberIlinkBase(t);
  }
});

function stubFetch(handler: (url: string, init?: RequestInit) => Response): { urls: string[]; restore: () => void } {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    return handler(url, init);
  }) as typeof fetch;
  return { urls, restore: () => { globalThis.fetch = real; } };
}
const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('扫码登录确认时把平台给的服务地址带回来；给的不是腾讯地址 / 没给就不带', async () => {
  const cases: Array<[Record<string, unknown>, string | undefined]> = [
    [{ status: 'confirmed', bot_token: 'BT', baseurl: 'https://sz.ilinkai.weixin.qq.com/' }, 'https://sz.ilinkai.weixin.qq.com'],
    [{ status: 'confirmed', bot_token: 'BT', baseurl: 'https://ilinkai.weixin.qq.com' }, 'https://ilinkai.weixin.qq.com'],
    [{ status: 'confirmed', bot_token: 'BT', baseurl: 'http://evil.example/' }, undefined],
    [{ status: 'confirmed', bot_token: 'BT' }, undefined],
  ];
  for (const [body, want] of cases) {
    const s = stubFetch(() => json(body));
    try {
      const r = await pollWeixinStatus('Q');
      assert.equal(r.phase, 'confirmed');
      assert.equal(r.token, 'BT');
      assert.equal(r.baseUrl, want, JSON.stringify(body));
    } finally {
      s.restore();
    }
  }
});

test('真起通道接口扫码确认：平台给的服务地址与「这次登录核过」一并记进加密会话；没给就只记核过', async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-wx-base-'));
  const store = new ChannelsStore(appData, new Vault(appData));
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };
    next();
  });
  app.use('/api/channels', createChannelsRouter(store, new ChannelMessagesStore(appData)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/channels`;
  const realFetch = globalThis.fetch;
  try {
    const cases: Array<[Record<string, unknown>, Record<string, string>]> = [
      [{ status: 'confirmed', bot_token: 'BT-1', baseurl: 'https://sz.ilinkai.weixin.qq.com/' }, { baseUrl: 'https://sz.ilinkai.weixin.qq.com', baseChecked: '1' }],
      [{ status: 'confirmed', bot_token: 'BT-2' }, { baseChecked: '1' }],
    ];
    for (const [platform, want] of cases) {
      const c = store.create('admin', { platform: 'wechat', name: '个人微信' });
      assert.ok(c);
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes('/ilink/bot/get_qrcode_status')) return json(platform); // 只换平台那一步，调本机接口照走真连接
        return realFetch(input, init);
      }) as typeof fetch;
      const r = await (await realFetch(`${base}/${c.id}/login-status?qrcode=Q`)).json() as { phase: string };
      globalThis.fetch = realFetch;
      assert.equal(r.phase, 'confirmed');
      const s = store.getSession('admin', c.id)!;
      assert.equal(s.token, platform.bot_token);
      assert.equal(s.baseUrl, want.baseUrl);
      assert.equal(s.baseChecked, want.baseChecked);
    }
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

/** 一台只有一个已连接微信通道的网关：登录会话按 session 给（替身存储；文件记录落进一次性临时目录）。 */
function gatewayWith(session: Record<string, string>): WechatGateway {
  const store = {
    list: () => ({ channels: [{ id: 'ch-base-01', platform: 'wechat', status: 'connected', enabled: true }] }),
    getSession: () => ({ ...session, lastPeerFrom: 'peer@im.wechat', lastPeerCtx: 'ctx' }),
    setSession: () => null,
  };
  const messages = { append: () => undefined, list: () => [] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-wx-base-media-'));
  const media = {
    directory: dir,
    saveFileB64(_ws: string, b64: string, ext: string): string {
      const rel = `f-${Date.now()}.${ext}`;
      fs.writeFileSync(path.join(dir, rel), Buffer.from(b64, 'base64'));
      return `/api/media/${rel}`;
    },
  };
  const none = {} as never;
  return new WechatGateway(store as never, none, messages as never, media as never, none, none, none);
}

test('真走网关的主动推送：发消息打到这个账号自己的服务地址；老登录、别家地址照旧打默认地址', async () => {
  const cases: Array<[Record<string, string>, string]> = [
    [{ token: 'gw-tok-sz', baseUrl: 'https://sz.ilinkai.weixin.qq.com', baseChecked: '1' }, 'https://sz.ilinkai.weixin.qq.com/ilink/bot/sendmessage'],
    [{ token: 'gw-tok-old' }, `${ILINK_BASE}/ilink/bot/sendmessage`],
    [{ token: 'gw-tok-evil', baseUrl: 'https://evil.example', baseChecked: '1' }, `${ILINK_BASE}/ilink/bot/sendmessage`],
  ];
  for (const [session, want] of cases) {
    const s = stubFetch(() => json({ ret: 0 }));
    try {
      const r = await gatewayWith(session).pushScheduledText('u', '日报已生成');
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(s.urls, [want], `${session.token} 发消息打到 ${want}`);
    } finally {
      s.restore();
      rememberIlinkBase(session.token);
    }
  }
});

test('连文件一起推：要上传地址、发文字、发文件三步都打到这个账号自己的服务地址', async () => {
  const SZ = 'https://sz.ilinkai.weixin.qq.com';
  const realOwn = cdnNet.own;
  cdnNet.own = (url, init) => cdnNet.global(url, init); // 上传的独立连接也走下面这套假接口
  const s = stubFetch((url) => {
    if (url.includes('/ilink/bot/getuploadurl')) return json({ ret: 0, upload_full_url: 'https://cdn.invalid/upload?x=1' });
    if (url.startsWith('https://cdn.invalid/')) return new Response('', { status: 200, headers: { 'x-encrypted-param': 'dl' } });
    return json({ ret: 0 });
  });
  try {
    const gw = gatewayWith({ token: 'gw-tok-file', baseUrl: SZ, baseChecked: '1' });
    const file = { name: '日报', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', b64: Buffer.from('内容').toString('base64') };
    const r = await gw.pushScheduledProducts('u', '日报已生成', { files: [file], images: [] });
    assert.equal(r.ok, true, JSON.stringify(r));
    const ilink = s.urls.filter((u) => u.includes('/ilink/bot/'));
    assert.deepEqual(ilink, [`${SZ}/ilink/bot/sendmessage`, `${SZ}/ilink/bot/getuploadurl`, `${SZ}/ilink/bot/sendmessage`], '文字、要上传地址、发文件三步');
  } finally {
    s.restore();
    cdnNet.own = realOwn;
    rememberIlinkBase('gw-tok-file');
  }
});
