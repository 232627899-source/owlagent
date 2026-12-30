// 网关管理·能力矩阵（OA-20260819-03 状态失真修复）单测：
// 库存 status 绝不等于真在线——库存 connected 但无循环/无心跳 → 如实归「已配置待接入」（不挂绿）；
// lastHeartbeat/connectedAt 有就真值、没有就不给；supportsHealth/supportsRestart 按平台能力给布尔。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChannelsStore } from '../../src/channels/store.js';
import { Vault } from '../../src/core/vault.js';
import {
  toGateway,
  mapChannelsToGateways,
  gatewayDisplayStatus,
  runtimeStateOf,
  canRestartGateway,
  restartUnavailableReason,
  restartOneGateway,
  restartAllGatewayLoops,
  RESTART_PLACEHOLDER_REASON,
  DISPLAY_STATUS_TEXT,
  type GatewayRuntime,
  type GatewayRuntimes,
} from '../../src/gateways/routes.js';

function mkStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-gw-unit-'));
  const store = new ChannelsStore(dir, new Vault(dir));
  return { dir, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** mock 运行时：可指定 live/attempting/时间戳，并记录 start/stop 调用顺序。 */
function mkRuntime(init: { live?: boolean; attempting?: boolean; connectedAt?: number; lastHeartbeat?: number } = {}) {
  const calls: string[] = [];
  const rt: GatewayRuntime = {
    startLoop: (wk, id) => calls.push(`start:${wk}:${id}`),
    stopLoop: (wk, id) => calls.push(`stop:${wk}:${id}`),
    isLive: () => init.live === true,
    isAttempting: () => init.attempting === true,
    connectedAt: () => (init.live ? init.connectedAt : undefined),
    lastHeartbeat: () => (init.live ? init.lastHeartbeat : undefined),
  };
  return { rt, calls };
}

test('★ 核心口径：库存 connected 但无运行时（telegram 类无常驻网关平台）→ 已配置待接入·不挂绿·无双能力', () => {
  const { dir, store, cleanup } = mkStore();
  try {
    const c = store.create('alice', { platform: 'telegram', name: 'TG', credentials: { botToken: 'X' } })!;
    store.setStatus('alice', c.id, 'connected'); // 库存被置过 connected（历史记录）
    const g = toGateway(store.list('alice').channels[0], {}, 'alice');
    assert.equal(g.status, 'connected', '库存原样透出（可溯源）');
    assert.equal(g.displayStatus, 'configured', '★ 但展示档如实归「已配置待接入」');
    assert.equal(g.live, false);
    assert.equal(g.runtime, false);
    assert.equal(g.supportsHealth, false, '无常驻网关 → 无实时健康探针');
    assert.equal(g.supportsRestart, false, '无常驻网关 → 不可重启');
    assert.equal(g.restartReason, RESTART_PLACEHOLDER_REASON);
    assert.equal(g.connectedAt, undefined, '时间戳没真值就不给');
    assert.equal(g.lastHeartbeat, undefined);
  } finally {
    cleanup();
  }
});

test('★ 库存 connected + 有运行时但循环没在跑（重启后/掉线未回）→ 已配置待接入·可重启拉起复活', () => {
  const { dir, store, cleanup } = mkStore();
  try {
    const c = store.create('alice', { platform: 'dingtalk', name: '钉钉', credentials: { clientId: 'a', clientSecret: 'b' } })!;
    store.setStatus('alice', c.id, 'connected');
    const { rt } = mkRuntime({ live: false, attempting: false });
    const g = toGateway(store.list('alice').channels[0], { dingtalk: rt }, 'alice');
    assert.equal(g.displayStatus, 'configured', '★ 无循环无心跳 → 已配置待接入（绝不挂绿）');
    assert.equal(g.live, false);
    assert.equal(g.runtime, true);
    assert.equal(g.supportsHealth, true, '有运行时 → 有实时探针');
    assert.equal(g.supportsRestart, true, '库存 connected → 可重启（停旧拉新＝拉起复活）');
    assert.equal(g.restartReason, undefined);
  } finally {
    cleanup();
  }
});

test('真在线（live）：库存 connected + 循环在跑 → 已连接·时间戳真值透出', () => {
  const { dir, store, cleanup } = mkStore();
  try {
    const c = store.create('alice', { platform: 'wecom', name: '企微' })!;
    store.setStatus('alice', c.id, 'connected');
    const { rt } = mkRuntime({ live: true, connectedAt: 1000, lastHeartbeat: 2000 });
    const g = toGateway(store.list('alice').channels[0], { wecom: rt }, 'alice');
    assert.equal(g.displayStatus, 'connected');
    assert.equal(g.live, true);
    assert.equal(g.connectedAt, 1000);
    assert.equal(g.lastHeartbeat, 2000);
    assert.equal(g.supportsRestart, true);
  } finally {
    cleanup();
  }
});

test('正在连（attempting）：库存 configured/connecting + 循环在连 → 连接中；库存 connecting 但啥都没有 → 已配置待接入', () => {
  assert.equal(gatewayDisplayStatus({ status: 'configured' }, { live: false, attempting: true }), 'connecting');
  assert.equal(gatewayDisplayStatus({ status: 'connecting' }, { live: false, attempting: true }), 'connecting');
  assert.equal(gatewayDisplayStatus({ status: 'connecting' }, { live: true, attempting: false }), 'connected');
  assert.equal(gatewayDisplayStatus({ status: 'connecting' }, undefined), 'configured', '★ 库存 connecting 无运行时 → 已配置待接入');
  assert.equal(gatewayDisplayStatus({ status: 'connecting' }, { live: false, attempting: false }), 'configured');
});

test('六档映射全覆盖：unconfigured/configured/error + 未知值兜底', () => {
  assert.equal(gatewayDisplayStatus({ status: 'unconfigured' }, undefined), 'unconfigured');
  assert.equal(gatewayDisplayStatus({ status: 'configured' }, undefined), 'configured');
  assert.equal(gatewayDisplayStatus({ status: 'error' }, { live: true, attempting: false }), 'disconnected', '库存 error 即便有循环也如实「已断开」（lastError 另显）');
  assert.equal(gatewayDisplayStatus({ status: 'weird' as never }, undefined), 'configured');
  assert.deepEqual(Object.keys(DISPLAY_STATUS_TEXT).sort(), ['configured', 'connected', 'connecting', 'degraded', 'disconnected', 'unconfigured']);
});

test('canRestart：无运行时/停用/无循环且库存未连接 → 皆不可；停用原因说「停用」', () => {
  const base = { enabled: true, status: 'connected' as const };
  assert.equal(canRestartGateway(base, false, undefined), false, '平台无运行时 → 不可重启');
  assert.equal(canRestartGateway({ ...base, enabled: false }, true, { live: true, attempting: false }), false, '停用 → 不可重启');
  assert.equal(canRestartGateway({ enabled: true, status: 'configured' }, true, { live: false, attempting: false }), false, '库存仅 configured 且无循环 → 不可重启');
  assert.equal(canRestartGateway(base, true, { live: false, attempting: false }), true, '库存 connected 无循环 → 可重启拉起');
  assert.equal(canRestartGateway({ enabled: true, status: 'configured' }, true, { live: false, attempting: true }), true, '在连 → 可重启（打断重拉）');
  assert.ok(restartUnavailableReason({ platform: 'wecom', enabled: false, status: 'connected' }, true).includes('停用'));
  assert.ok(restartUnavailableReason({ platform: 'wechat', enabled: true, status: 'configured' }, true).includes('扫码'));
  assert.ok(restartUnavailableReason({ platform: 'dingtalk', enabled: true, status: 'configured' }, true).includes('尚未连接'));
  assert.equal(restartUnavailableReason({ platform: 'qq', enabled: true, status: 'connected' }, false), RESTART_PLACEHOLDER_REASON);
});

test('restartOne：可重启 → stop 先于 start；无运行时平台 → ok:false 诚实说明且不动钩子', () => {
  const { dir, store, cleanup } = mkStore();
  try {
    const c = store.create('carol', { platform: 'feishu', name: '飞书', credentials: { appId: 'x', appSecret: 'y' } })!;
    store.setStatus('carol', c.id, 'connected');
    const pub = () => store.list('carol').channels[0];
    const { rt, calls } = mkRuntime({ live: true, connectedAt: 1 });
    const r1 = restartOneGateway({ feishu: rt }, 'carol', pub());
    assert.equal(r1.ok, true);
    assert.equal(r1.restarted, 1);
    assert.deepEqual(calls, [`stop:carol:${c.id}`, `start:carol:${c.id}`], '★ 先停旧再拉新');
    // 无运行时平台（telegram）即便库存 connected 也绝不伪造重启
    const tg = store.create('carol', { platform: 'telegram', name: 'TG', credentials: { botToken: 't' } })!;
    store.setStatus('carol', tg.id, 'connected');
    calls.length = 0;
    const r2 = restartOneGateway({ feishu: rt }, 'carol', store.list('carol').channels.find((x) => x.id === tg.id)!);
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, RESTART_PLACEHOLDER_REASON);
    assert.equal(calls.length, 0, '★ 不可重启时绝不动钩子');
  } finally {
    cleanup();
  }
});

test('restartAll：只汇总可重启的；一个都没有 → ok:false 诚实说明', () => {
  const { dir, store, cleanup } = mkStore();
  try {
    const wx = store.create('dave', { platform: 'wechat', name: '微信' })!;
    store.setStatus('dave', wx.id, 'connected');
    const tg = store.create('dave', { platform: 'telegram', name: 'TG', credentials: { botToken: 't' } })!;
    store.setStatus('dave', tg.id, 'connected');
    const { rt, calls } = mkRuntime({ live: true });
    const runtimes: GatewayRuntimes = { wechat: rt };
    const r = restartAllGatewayLoops(runtimes, 'dave', store.list('dave').channels);
    assert.equal(r.ok, true);
    assert.equal(r.restarted, 1, '★ 只重启有运行时且可重启的（telegram 被跳过）');
    assert.equal(calls.length, 2);
    const none = restartAllGatewayLoops({}, 'dave', store.list('dave').channels);
    assert.equal(none.ok, false);
    assert.equal(none.restarted, 0);
    assert.ok(none.reason!.includes('待引擎接入'));
  } finally {
    cleanup();
  }
});

test('runtimeStateOf：运行时抛错 → 安全回 false/不给时间戳（绝不把探针故障变成假在线）', () => {
  const bad: GatewayRuntime = {
    startLoop: () => {},
    stopLoop: () => {},
    isLive: () => {
      throw new Error('boom');
    },
    isAttempting: () => {
      throw new Error('boom');
    },
  };
  const st = runtimeStateOf(bad, 'u', 'c');
  assert.ok(st);
  assert.equal(st!.live, false);
  assert.equal(st!.attempting, false);
  assert.equal(st!.connectedAt, undefined);
  assert.equal(runtimeStateOf(undefined, 'u', 'c'), undefined);
});

test('列表映射：按用户隔离 + 条目不含凭据字段 + lastError 透传', () => {
  const { dir, store, cleanup } = mkStore();
  try {
    store.create('alice', { platform: 'telegram', name: 'TG网关', credentials: { botToken: 'X' } });
    const wx = store.create('alice', { platform: 'wechat', name: '我的微信' })!;
    store.setStatus('alice', wx.id, 'error', 'boom');
    store.create('bob', { platform: 'telegram', name: 'bobTG', credentials: { botToken: 'Y' } });
    const aGw = mapChannelsToGateways(store.list('alice').channels, {}, 'alice');
    assert.equal(aGw.length, 2);
    const bGw = mapChannelsToGateways(store.list('bob').channels, {}, 'bob');
    assert.equal(bGw.length, 1, '★ 按用户隔离');
    assert.equal(bGw[0].name, 'bobTG');
    const errG = aGw.find((g) => g.id === wx.id)!;
    assert.equal(errG.displayStatus, 'disconnected');
    assert.equal(errG.lastError, 'boom');
    const keys = Object.keys(aGw[0]).sort().join(',');
    assert.ok(!keys.includes('credential'), '★ 条目绝不含凭据字段');
    assert.ok(keys.includes('displayStatus') && keys.includes('supportsHealth') && keys.includes('supportsRestart'));
    assert.equal(mapChannelsToGateways(store.list('nobody').channels, {}, 'nobody').length, 0);
  } finally {
    cleanup();
  }
});

// ★Y-06（2026-09-12 审查发现）：微信「假绿」——循环对象在跑但拉消息持续失败三天，面板照显「已连接」。
// ① 降档闸：轮询平台（微信）live 但最近动静超 10 分钟 → 「连接异常」；长连接平台静默期绝不误伤。
test('Y-06①：微信 live 但动静超 10 分钟 → 连接异常（降档不挂绿）；新鲜照旧已连接', () => {
  const now = Date.now();
  const stale = { live: true, attempting: false, lastHeartbeat: now - 11 * 60 * 1000 };
  const fresh = { live: true, attempting: false, lastHeartbeat: now - 60 * 1000 };
  assert.equal(gatewayDisplayStatus({ status: 'connected', platform: 'wechat' }, stale, now), 'degraded', '微信假绿必须降档');
  assert.equal(gatewayDisplayStatus({ status: 'connected', platform: 'wechat' }, fresh, now), 'connected', '动静新鲜的微信照常已连接');
  assert.equal(gatewayDisplayStatus({ status: 'connected', platform: 'wechat' }, { live: true, attempting: false }, now), 'connected', '没有心跳读数（拿不到）不乱降档');
  // 长连接平台静默期心跳按设计不刷（Y-02 口径已在面板说破）——同样陈旧绝不误伤
  assert.equal(gatewayDisplayStatus({ status: 'connected', platform: 'feishu' }, stale, now), 'connected', '飞书静默期不误伤');
  assert.equal(gatewayDisplayStatus({ status: 'connected', platform: 'dingtalk' }, stale, now), 'connected', '钉钉不误伤');
  assert.equal(gatewayDisplayStatus({ status: 'connected', platform: 'wecom' }, stale, now), 'connected', '企微不误伤');
  // 不传 platform 的老调用零回归
  assert.equal(gatewayDisplayStatus({ status: 'connected' }, stale, now), 'connected', '老调用形状（无 platform）行为不变');
  // 循环没了照旧塌到「已配置待接入」（既有口径）
  assert.equal(gatewayDisplayStatus({ status: 'connected', platform: 'wechat' }, { live: false, attempting: false }, now), 'configured');
});

test('Y-06①：六档文案表有「连接异常」且与前端徽标同词', () => {
  assert.equal(DISPLAY_STATUS_TEXT.degraded, '连接异常');
});
