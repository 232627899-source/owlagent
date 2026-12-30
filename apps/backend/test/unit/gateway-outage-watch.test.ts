// 外部通道「持续连不上」看守（2026-09-18·真机：本机代理软件开着虚拟网卡模式、把国内聊天工具的连接拦坏了，
//   个人微信一整夜收不到消息、钉钉企业微信同病，系统一声没吭）。钉死：
//   ① 认得出代理软件的替身地址（198.18.0.0/15）；查 DNS 最多等 3 秒、绝不抛；
//   ② 什么算「连不上」：个人微信看最近一轮成功取消息（超 2 分钟没成功 / 拉起后一轮都没成功）；长连接看「一直在连」；
//      没启用 / 没凭据 / 没在跑的不归这里管；
//   ③ 连不上满 10 分钟才提醒、只提醒一次；连上即收回；再断再提醒；停用 / 删除也收回；重启后首次确认连得上会清掉旧提醒；
//   ④ 提醒的话：认出替身地址就叫你去代理软件设直连、说明改好自动恢复；否则带上最近一次出错信息、叫你查网络；
//   ⑤ 巡查出任何岔子都不抛；真告警总线上走得通（落台账、收回即删）；
//   ⑥ 联网失败的真原因从 cause 链里取出来（日志排障用）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayOutageWatch, downSinceOf, outageAlertText, resolvesToFakeIp, OUTAGE_ALERT_AFTER_MS } from '../../src/gateways/outage-watch.js';
import { isFakeIp } from '../../src/core/netcheck.js'; // 「替身地址」判断 2026-09-20 起归网络自检那一处
import type { GatewayRuntime } from '../../src/gateways/routes.js';
import type { PublicChannel } from '../../src/channels/store.js';
import { netErrorDetail } from '../../src/channels/gateway-common.js';
import * as alerts from '../../src/core/alerts.js';

const MIN = 60_000;

const chan = (over: Partial<PublicChannel> = {}): PublicChannel => ({
  id: 'ch-0001-abcdef',
  platform: 'dingtalk',
  platformLabel: '钉钉',
  authMethod: 'credentials',
  name: '销售群机器人',
  status: 'connected',
  enabled: true,
  hasCredentials: true,
  requireMention: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
} as PublicChannel);

/** 一个可随时改状态的假网关运行时。 */
function fakeRuntime(state: { live: boolean; attempting: boolean; connectedAt?: number; lastHeartbeat?: number }): GatewayRuntime {
  return {
    startLoop: () => {},
    stopLoop: () => {},
    isLive: () => state.live,
    isAttempting: () => state.attempting,
    connectedAt: () => state.connectedAt,
    lastHeartbeat: () => state.lastHeartbeat,
  };
}

function harness(opts: { channels: PublicChannel[]; state: { live: boolean; attempting: boolean; connectedAt?: number; lastHeartbeat?: number }; platform?: string; fakeIp?: boolean }) {
  let now = 1_000_000_000;
  const raised: Array<{ key: string; text: string; fp?: string }> = [];
  const cleared: string[] = [];
  const box = { channels: opts.channels };
  const watch = new GatewayOutageWatch({
    netCheck: async () => '', // 单元测试不真发握手（自检本身另有用例）
    store: { list: () => ({ channels: box.channels }) },
    runtimes: { [opts.platform || 'dingtalk']: fakeRuntime(opts.state) },
    keys: () => ['admin'],
    raise: (key, _level, text, o) => { raised.push({ key, text, fp: o?.fp }); },
    clear: (key) => { cleared.push(key); },
    now: () => now,
    fakeIpOf: async () => !!opts.fakeIp,
  });
  return { watch, raised, cleared, box, advance: (ms: number) => { now += ms; }, now: () => now };
}

test('①替身地址：198.18.0.0/15 才算；查 DNS 认得出、查不到 / 超时都按「不是」且绝不抛', async () => {
  for (const ip of ['198.18.0.50', '198.19.255.1', '198.18.0.135']) assert.equal(isFakeIp(ip), true, ip);
  for (const ip of ['198.17.0.1', '198.20.0.1', '8.8.8.8', '::1', '', 'abc']) assert.equal(isFakeIp(ip), false, ip);
  assert.equal(await resolvesToFakeIp('ilinkai.weixin.qq.com', async () => [{ address: '198.18.0.50' }]), true);
  assert.equal(await resolvesToFakeIp('ilinkai.weixin.qq.com', async () => [{ address: '101.91.22.57' }]), false);
  assert.equal(await resolvesToFakeIp('x', async () => { throw new Error('ENOTFOUND'); }), false, '查不到按「不是」');
  const slow = await resolvesToFakeIp('x', () => new Promise(() => {}), 50);
  assert.equal(slow, false, '最多等一会儿，绝不卡住巡查');
  assert.equal(await resolvesToFakeIp('', async () => [{ address: '198.18.0.1' }]), false, '没有域名不查');
});

test('②什么算「连不上」：个人微信看最近一轮成功；长连接看一直在连；不归这里管的不算', () => {
  const now = 10 * MIN;
  const wx = chan({ platform: 'wechat' });
  assert.equal(downSinceOf(wx, { live: true, attempting: false, connectedAt: 1, lastHeartbeat: now - 30_000 }, now), 'up', '半分钟前刚取过一轮＝连着');
  assert.equal(downSinceOf(wx, { live: true, attempting: false, connectedAt: 1, lastHeartbeat: now - 3 * MIN }, now), now - 3 * MIN, '3 分钟没成功过一轮＝从那一轮起连不上');
  assert.equal(downSinceOf(wx, { live: true, attempting: true, connectedAt: now - 5 * MIN }, now), now - 5 * MIN, '拉起后一轮都没成功：从拉起算');
  assert.equal(downSinceOf(wx, { live: false, attempting: false }, now), 'n/a', '循环没在跑（未登录 / 已停）不归这里管');
  const dt = chan();
  assert.equal(downSinceOf(dt, { live: true, attempting: false }, now), 'up');
  assert.equal(downSinceOf(dt, { live: false, attempting: true }, now), now, '一直在连：从这次看见算起');
  assert.equal(downSinceOf(dt, { live: false, attempting: false }, now), 'n/a');
  assert.equal(downSinceOf(chan({ enabled: false }), { live: false, attempting: true }, now), 'n/a', '停用的不管');
  assert.equal(downSinceOf(chan({ hasCredentials: false }), { live: false, attempting: true }, now), 'n/a', '没凭据的不管');
  assert.equal(downSinceOf(dt, undefined, now), 'n/a');
});

test('③长连接一直连不上：满 10 分钟才提醒、只提醒一次；连上即收回；再断再提醒', async () => {
  const state = { live: false, attempting: true };
  const h = harness({ channels: [chan()], state, fakeIp: true });
  assert.equal(await h.watch.check(), 0, '刚看见连不上，不提醒');
  h.advance(9 * MIN);
  assert.equal(await h.watch.check(), 0, '9 分钟还不提醒（抖一下的不吵人）');
  h.advance(MIN);
  assert.equal(await h.watch.check(), 1, '满 10 分钟提醒一次');
  assert.equal(h.raised.length, 1);
  assert.match(h.raised[0].key, /^gateway:down:dingtalk:admin:ch-0001-/);
  assert.equal(h.raised[0].fp, 'channel-down-tun');
  h.advance(5 * MIN);
  assert.equal(await h.watch.check(), 0, '还没好也不重复提醒');
  // 连上了
  state.live = true;
  state.attempting = false;
  await h.watch.check();
  assert.ok(h.cleared.includes(h.raised[0].key), '连上即把提醒收回');
  // 再断
  state.live = false;
  state.attempting = true;
  await h.watch.check();
  h.advance(10 * MIN);
  assert.equal(await h.watch.check(), 1, '恢复后再断，满 10 分钟照常再提醒');
  assert.equal(h.raised.length, 2);
});

test('③个人微信：最近一轮成功已是 11 分钟前——第一次巡查就提醒（从那一轮起算，不再干等 10 分钟）', async () => {
  const state = { live: true, attempting: false, connectedAt: 1, lastHeartbeat: 1_000_000_000 - 11 * MIN };
  const h = harness({ channels: [chan({ platform: 'wechat', name: '用户的微信' })], state, platform: 'wechat', fakeIp: true });
  assert.equal(await h.watch.check(), 1);
  assert.match(h.raised[0].text, /个人微信通道「用户的微信」已经 11 分钟连不上/);
});

test('③停用 / 删除 / 退出登录：提醒一并收回；重启后首次确认连得上，清掉重启前留下的旧提醒', async () => {
  const state = { live: false, attempting: true };
  const h = harness({ channels: [chan()], state });
  await h.watch.check();
  h.advance(10 * MIN);
  await h.watch.check();
  const key = h.raised[0].key;
  h.box.channels = [chan({ enabled: false })];
  await h.watch.check();
  assert.ok(h.cleared.includes(key), '停用了：提醒收回');
  // 删除
  h.box.channels = [chan()];
  await h.watch.check();
  h.advance(10 * MIN);
  await h.watch.check();
  const before = h.cleared.length;
  h.box.channels = [];
  await h.watch.check();
  assert.equal(h.cleared.length, before + 1, '整条通道删了：提醒收回');
  // 重启：新看守头一回看见它连得上 → 清一次（重启前留下的旧提醒），之后不再反复清
  const up = { live: true, attempting: false };
  const fresh = harness({ channels: [chan()], state: up });
  await fresh.watch.check();
  await fresh.watch.check();
  assert.equal(fresh.cleared.length, 1, '只在首次确认连得上时清一次');
});

test('④提醒的话：认出替身地址 → 叫你去代理软件设直连；否则带上最近一次出错信息、叫你查网络', () => {
  const tun = outageAlertText({ platform: 'wechat', channelName: '我的微信', minutes: 12, fakeIp: true });
  assert.match(tun, /个人微信通道「我的微信」已经 12 分钟连不上个人微信的服务器了/);
  assert.match(tun, /代理软件/);
  assert.match(tun, /虚拟网卡（TUN）/);
  assert.match(tun, /直连/);
  assert.match(tun, /自动恢复，不用重新扫码/);
  assert.match(tun, /把个人微信（以及企业微信、钉钉、飞书这类国内服务）设成「直连」/, '「以及…」只列另外几家，不把自己再列一遍');
  assert.match(outageAlertText({ platform: 'dingtalk', channelName: '群', minutes: 10, fakeIp: true }), /把钉钉（以及微信、企业微信、飞书这类国内服务）/);
  const plain = outageAlertText({ platform: 'feishu', channelName: '', minutes: 10, fakeIp: false, lastError: 'connect ETIMEDOUT' });
  assert.match(plain, /飞书通道「飞书」已经 10 分钟连不上/, '没起名就用平台名');
  assert.match(plain, /最近一次的出错信息：connect ETIMEDOUT/);
  assert.match(plain, /检查这台电脑能不能正常上网/);
  assert.doesNotMatch(plain, /不用重新配置/, '原因不明时不打包票「不用重新配置」（可能真是配置错了）');
});

test('⑤巡查出任何岔子都不抛：工作区列表、通道列表、运行时各自抛错都照常返回', async () => {
  const bad = new GatewayOutageWatch({
    netCheck: async () => '',
    store: { list: () => { throw new Error('读不到'); } },
    runtimes: {},
    keys: () => { throw new Error('读不到'); },
  });
  assert.equal(await bad.check(), 0);
  const throwingRt: GatewayRuntime = { startLoop: () => {}, stopLoop: () => {}, isLive: () => { throw new Error('x'); } };
  const w = new GatewayOutageWatch({ store: { list: () => ({ channels: [chan()] }) }, runtimes: { dingtalk: throwingRt }, keys: () => ['admin'], raise: () => {}, clear: () => {}, netCheck: async () => '' });
  assert.equal(await w.check(), 0);
});

test('⑤真告警总线：满 10 分钟落进告警台账（带替身地址的说法），连上即从台账删掉', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-outage-alerts-'));
  try {
    alerts.initAlerts(root);
    let now = 5_000_000_000;
    const state = { live: false, attempting: true };
    const w = new GatewayOutageWatch({
      netCheck: async () => '',
      store: { list: () => ({ channels: [chan({ platform: 'wecom', name: '客服企微' })] }) },
      runtimes: { wecom: fakeRuntime(state) },
      keys: () => ['admin'],
      now: () => now,
      fakeIpOf: async () => true,
    });
    await w.check();
    now += OUTAGE_ALERT_AFTER_MS;
    await w.check();
    const open = alerts.issues().filter((i) => i.key.startsWith('gateway:down:wecom:admin:'));
    assert.equal(open.length, 1, '台账里有这一条');
    assert.match(open[0].text, /企业微信通道「客服企微」已经 10 分钟连不上/);
    assert.match(open[0].text, /直连/);
    state.live = true;
    state.attempting = false;
    await w.check();
    assert.equal(alerts.issues().filter((i) => i.key.startsWith('gateway:down:')).length, 0, '连上即删');
  } finally {
    fs.rmSync(root, { recursive: true, force: true }); // 本文件其余用例都注入了 raise / clear，不再碰告警台账
  }
});

test('⑥联网失败的真原因：顺着 cause / error 链取出错误码与说明，拼成一行', () => {
  const undiciLike = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('54790000:error:0A0000C6:SSL routines:tls_get_more_records:packet length too long'), { code: 'ERR_SSL_PACKET_LENGTH_TOO_LONG' }),
  });
  const d = netErrorDetail(undiciLike);
  assert.match(d, /^fetch failed ← ERR_SSL_PACKET_LENGTH_TOO_LONG：/);
  assert.match(d, /packet length too long/);
  assert.equal(netErrorDetail({ type: 'error', error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }), 'ECONNRESET：read ECONNRESET', '连接出错事件：从 error 里取');
  assert.equal(netErrorDetail({ message: 'write EPROTO 644A0000:error:0A0000C6' }), 'write EPROTO 644A0000:error:0A0000C6');
  assert.equal(netErrorDetail(undefined), '');
  assert.equal(netErrorDetail('随便一句'), '', '不是对象就不猜');
  assert.ok(netErrorDetail({ message: 'x'.repeat(500) }).length <= 240, '一行封顶，不刷屏');
});
