// 「外部通道」页面叠上实时断线状态（2026-09-18·真机：个人微信通道断了一整夜，这页还挂着绿色「已连接」——
//   通道记录里存的状态断网时不会变，只有网关管理页按实时判断）。真起通道接口 + 真通道存储 + 断线看守，钉死：
//   ① 看守记着「从什么时候开始连不上」（记最早那次），连上即清，没登记看守时一律没有；
//   ② 通道列表回应里：连不上满 2 分钟才带上 outage.since（重连的一两下不闪红），不满 2 分钟 / 连得上都不带；
//   ③ 只读——通道记录里存的状态一个字没改（个人微信收消息的循环只认记录里的「已连接」，改了会把它停掉）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Vault } from '../../src/core/vault.js';
import { ChannelsStore } from '../../src/channels/store.js';
import { ChannelMessagesStore } from '../../src/channels/messages-store.js';
import { createChannelsRouter } from '../../src/channels/routes.js';
import { GatewayOutageWatch, setActiveOutageWatch, channelOutageSince } from '../../src/gateways/outage-watch.js';
import type { GatewayRuntime } from '../../src/gateways/routes.js';

const MIN = 60_000;

function fakeRuntime(state: { live: boolean; attempting: boolean }): GatewayRuntime {
  return { startLoop: () => {}, stopLoop: () => {}, isLive: () => state.live, isAttempting: () => state.attempting };
}

async function serve(store: ChannelsStore, appData: string): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };
    next();
  });
  app.use('/api/channels', createChannelsRouter(store, new ChannelMessagesStore(appData)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/api/channels`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('①看守记着「从什么时候开始连不上」：记最早那次、连上即清、没登记看守时一律没有', async () => {
  const state = { live: false, attempting: true };
  let now = 1_000_000_000;
  const ch = { id: 'ch-dd-0001', platform: 'dingtalk', name: '群机器人', enabled: true, hasCredentials: true, status: 'connected' };
  const watch = new GatewayOutageWatch({
    store: { list: () => ({ channels: [ch as never] }) },
    runtimes: { dingtalk: fakeRuntime(state) },
    keys: () => ['admin'],
    raise: () => {},
    clear: () => {},
    now: () => now,
    fakeIpOf: async () => false,
  });
  assert.equal(channelOutageSince('dingtalk', 'admin', ch.id), undefined, '没登记看守：一律没有');
  setActiveOutageWatch(watch);
  try {
    await watch.check();
    const first = now;
    now += 3 * MIN;
    await watch.check();
    assert.equal(channelOutageSince('dingtalk', 'admin', ch.id), first, '记的是最早看见连不上的那次');
    assert.equal(watch.outageSince('dingtalk', 'admin', ch.id), first);
    state.live = true;
    state.attempting = false;
    await watch.check();
    assert.equal(channelOutageSince('dingtalk', 'admin', ch.id), undefined, '连上即清');
  } finally {
    setActiveOutageWatch(null);
  }
});

test('②③通道列表：连不上满 2 分钟才带上 outage.since，不满 / 连得上都不带；通道记录里存的状态一字不改', async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-ch-outage-'));
  const store = new ChannelsStore(appData, new Vault(appData));
  const c = store.create('admin', { platform: 'dingtalk', name: '销售群机器人', credentials: { clientId: 'dingfake', clientSecret: 'fake' } });
  assert.ok(c?.hasCredentials, '建好一个带凭据的钉钉通道');
  store.setStatus('admin', c!.id, 'connected');
  const state = { live: false, attempting: true };
  let fakeNow = Date.now() - 5 * MIN; // 看守的时钟：5 分钟前第一次看见它连不上
  const watch = new GatewayOutageWatch({
    store,
    runtimes: { dingtalk: fakeRuntime(state) },
    keys: () => ['admin'],
    raise: () => {},
    clear: () => {},
    now: () => fakeNow,
    fakeIpOf: async () => false,
  });
  setActiveOutageWatch(watch);
  const srv = await serve(store, appData);
  try {
    await watch.check();
    const since = fakeNow;
    const list = async () => ((await (await fetch(srv.base)).json()) as { channels: Array<{ id: string; status: string; outage?: { since: number } }> }).channels;
    let got = (await list()).find((x) => x.id === c!.id);
    assert.deepEqual(got?.outage, { since }, '已经连不上 5 分钟：列表带上从什么时候开始连不上');
    assert.equal(got?.status, 'connected', '通道记录里存的状态一字没改（只读叠加）');
    // 换一只「刚看见 1 分钟」的看守：不满 2 分钟不带（重连的一两下不闪红）
    const fresh = new GatewayOutageWatch({
      store,
      runtimes: { dingtalk: fakeRuntime(state) },
      keys: () => ['admin'],
      raise: () => {},
      clear: () => {},
      now: () => Date.now() - MIN,
      fakeIpOf: async () => false,
    });
    await fresh.check();
    setActiveOutageWatch(fresh);
    got = (await list()).find((x) => x.id === c!.id);
    assert.equal(got?.outage, undefined, '连不上才 1 分钟：不带');
    // 连上了：不带
    setActiveOutageWatch(watch);
    state.live = true;
    state.attempting = false;
    fakeNow = Date.now();
    await watch.check();
    got = (await list()).find((x) => x.id === c!.id);
    assert.equal(got?.outage, undefined, '连上了：不带');
    assert.equal(store.list('admin').channels.find((x) => x.id === c!.id)?.status, 'connected', '记录里的状态始终没被动过');
  } finally {
    setActiveOutageWatch(null);
    await srv.close();
    fs.rmSync(appData, { recursive: true, force: true });
  }
});
