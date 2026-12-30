/**
 * 门禁：官方网关连接生命周期基类 OfficialWsGateway（2026-08-30 收口·台账「剩余大件」第一刀）。
 * 企微/飞书/钉钉三网关的 syncAll/startLoop/stopLoop/stopByKey/stop + isLive/isAttempting/
 * connectedAt/lastHeartbeat 原本三份逐字重复，现只在基类一份——本门禁用**桩子类真跑**钉死行为
 * （复审制度：文本/类型检查防不住行为级回归，必须有功能断言）：
 * ①syncAll 只拉起「本平台+启用+有凭据」的通道、停掉不再需要的（含 onConnStop 平台清理钩子被调）；
 * ②startLoop 幂等（同 key 二次调用不再建连）；
 * ③真在线分层：就绪谓词 connReady 决定 isLive/isAttempting 互补；未就绪时 connectedAt/lastHeartbeat 不给假值；
 * ④stop() 进程级停：之后 syncAll/startLoop 全部不再做事；
 * ⑤ws.close() 抛异常不冒泡（停连接绝不被关不掉的坏 socket 顶垮）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { OfficialWsGateway, gatewayConnKey, type GatewayConnCtx } from '../../src/channels/gateway-common.js';
import { createLogger, type Logger } from '../../src/core/logger.js';
import type { ChannelsStore } from '../../src/channels/store.js';

interface StubCtx extends GatewayConnCtx {
  /** 就绪标记（模拟「订阅成功/长连接就绪」）。 */
  ready?: boolean;
}

/** 桩网关：记 connect/onConnStop 调用，不碰任何网络。 */
class StubGateway extends OfficialWsGateway<StubCtx> {
  connectedKeys: string[] = [];
  stopCleanups: string[] = [];
  constructor(store: ChannelsStore) {
    super(store, 'stub', '测试', createLogger('stub-gw'));
  }
  protected makeCtx(workspaceKey: string, channelId: string): StubCtx {
    return { workspaceKey, channelId, stopped: false };
  }
  protected async connect(ctx: StubCtx): Promise<void> {
    this.connectedKeys.push(gatewayConnKey(ctx.workspaceKey, ctx.channelId));
  }
  protected connReady(c: StubCtx): boolean {
    return c.ready === true;
  }
  protected onConnStop(ctx: StubCtx): void {
    this.stopCleanups.push(ctx.channelId);
  }
  /** 测试辅助：拿到内部 ctx（只测试用·生产代码不碰）。 */
  peek(wk: string, cid: string): StubCtx | undefined {
    return (this as unknown as { conns: Map<string, StubCtx> }).conns.get(gatewayConnKey(wk, cid));
  }
}

/** 造假库存：list(wk).channels 返回给定条目（platform/enabled/hasCredentials 任意组合）。 */
function fakeStore(channels: Array<{ id: string; platform: string; enabled: boolean; hasCredentials?: boolean }>): ChannelsStore {
  return { list: () => ({ channels }) } as unknown as ChannelsStore;
}

test('基类.syncAll：只拉起本平台+启用+有凭据的通道，停掉不再需要的（含平台清理钩子）', async () => {
  const store = fakeStore([
    { id: 'a', platform: 'stub', enabled: true, hasCredentials: true },
    { id: 'b', platform: 'stub', enabled: false, hasCredentials: true }, // 停用 → 不拉
    { id: 'c', platform: 'stub', enabled: true, hasCredentials: false }, // 没凭据 → 不拉
    { id: 'd', platform: 'other', enabled: true, hasCredentials: true }, // 别的平台 → 不拉
  ]);
  const gw = new StubGateway(store);
  gw.startLoop('ws1', 'old'); // 先有一条已不再需要的连接
  gw.syncAll(['ws1']);
  await new Promise((r) => setTimeout(r, 0)); // 让 void connect(...) 微任务跑完
  assert.deepEqual(gw.connectedKeys.sort(), ['ws1::a', 'ws1::old'].sort(), '拉起 a + 此前的 old');
  // 再对账一次：old 不在 wanted → 停掉（清理钩子被调、真在线探针归零）
  const store2 = fakeStore([
    { id: 'a', platform: 'stub', enabled: true, hasCredentials: true },
  ]);
  const gw2 = new StubGateway(store2);
  gw2.startLoop('ws1', 'old');
  gw2.startLoop('ws1', 'a');
  gw2.syncAll(['ws1']);
  assert.ok(gw2.stopCleanups.includes('old'), '停掉的连接走了平台清理钩子 onConnStop');
  assert.equal(gw2.isLive('ws1', 'old'), false, '已停连接不再真在线');
  assert.equal(gw2.isLive('ws1', 'a'), false, 'a 尚未就绪（ready 未置）');
});

test('基类.startLoop 幂等：同 key 二次调用不再建连', async () => {
  const gw = new StubGateway(fakeStore([]));
  gw.startLoop('ws1', 'a');
  gw.startLoop('ws1', 'a');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gw.connectedKeys.length, 1, 'connect 只被调一次');
});

test('基类.真在线分层：就绪谓词决定 isLive/isAttempting 互补；未就绪不给 connectedAt/lastHeartbeat', () => {
  const gw = new StubGateway(fakeStore([]));
  gw.startLoop('ws1', 'a');
  const ctx = gw.peek('ws1', 'a')!;
  assert.equal(gw.isLive('ws1', 'a'), false, '未就绪＝不真在线');
  assert.equal(gw.isAttempting('ws1', 'a'), true, '未就绪＝正在连');
  assert.equal(gw.connectedAt('ws1', 'a'), undefined, '未就绪不给建立时间假值');
  assert.equal(gw.lastHeartbeat('ws1', 'a'), undefined, '未就绪不给心跳假值');
  ctx.ready = true;
  ctx.connectedAt = 123;
  ctx.lastHeartbeat = 456;
  assert.equal(gw.isLive('ws1', 'a'), true, '就绪＝真在线');
  assert.equal(gw.isAttempting('ws1', 'a'), false, '就绪＝不在「正在连」');
  assert.equal(gw.connectedAt('ws1', 'a'), 123, '就绪给建立时间真值');
  assert.equal(gw.lastHeartbeat('ws1', 'a'), 456, '就绪给心跳真值');
  // 停掉后（stopLoop）：一切归零，绝不拿已停连接冒充在线
  gw.stopLoop('ws1', 'a');
  assert.equal(gw.isLive('ws1', 'a'), false, '已停＝不真在线');
  assert.equal(gw.isAttempting('ws1', 'a'), false, '已停≠正在连');
  assert.equal(gw.connectedAt('ws1', 'a'), undefined);
  assert.equal(gw.lastHeartbeat('ws1', 'a'), undefined);
  assert.ok(gw.stopCleanups.includes('a'), 'stopLoop 也走平台清理钩子');
});

test('基类.stop() 进程级停：之后 syncAll/startLoop 全部不再做事', async () => {
  const gw = new StubGateway(fakeStore([{ id: 'a', platform: 'stub', enabled: true, hasCredentials: true }]));
  gw.stop();
  gw.syncAll(['ws1']);
  gw.startLoop('ws1', 'a');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gw.connectedKeys.length, 0, '停了就绝不再建连');
});

test('基类.停连接护栏：ws.close() 抛异常不冒泡、连接照样移除', () => {
  const gw = new StubGateway(fakeStore([]));
  gw.startLoop('ws1', 'a');
  const ctx = gw.peek('ws1', 'a')!;
  ctx.ws = { close(): void { throw new Error('socket 已坏'); } };
  assert.doesNotThrow(() => gw.stopLoop('ws1', 'a'), '坏 socket 关不掉也不顶垮停连接');
  assert.equal(gw.peek('ws1', 'a'), undefined, '连接条目已移除（不残留幽灵）');
});

// ★T93（升级方案 2026-09-04·stability-2）：写「通道状态」绝不顶垮长连接。
//   channels.json 落盘可能撞杀软占用（EPERM/EBUSY）；三网关此前全是裸 store.setStatus，一抛就沿事件回调
//   冒泡成未捕获异常（拆连接甚至带走进程）。现在统一走基类 safeSetStatus：只记 WARN、返回 null、连接照常跑。
/** 记事日志器：只收 warn 文案（T93 safeSetStatus 门禁用）。 */
function recordingLogger(): { logger: Logger; warns: string[] } {
  const warns: string[] = [];
  const noop = (): void => {};
  return {
    logger: {
      debug: noop,
      info: noop,
      warn: (m: string) => {
        warns.push(m);
      },
      error: noop,
    },
    warns,
  };
}

/** 桩网关：connect 里走 safeSetStatus（模拟三网关真实接线形态）。 */
class SafeStatusGateway extends OfficialWsGateway<StubCtx> {
  constructor(store: ChannelsStore, log: Logger) {
    super(store, 'stub', '测试', log);
  }
  protected makeCtx(workspaceKey: string, channelId: string): StubCtx {
    return { workspaceKey, channelId, stopped: false };
  }
  protected async connect(ctx: StubCtx): Promise<void> {
    this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connected');
  }
  protected connReady(c: StubCtx): boolean {
    return c.ready === true;
  }
  /** 测试辅助：拿到内部 ctx（只测试用）。 */
  peek(wk: string, cid: string): StubCtx | undefined {
    return (this as unknown as { conns: Map<string, StubCtx> }).conns.get(gatewayConnKey(wk, cid));
  }
  /** 测试辅助：直接调受保护的 safeSetStatus。 */
  callSafe(wk: string, cid: string, st: 'connected' | 'error', err?: string): unknown {
    return this.safeSetStatus(wk, cid, st, err);
  }
}

test('T93 基类.safeSetStatus：store.setStatus 抛错绝不冒泡——连接照常保留、WARN 恰 1 条', async () => {
  const { logger, warns } = recordingLogger();
  const boomStore = {
    list: () => ({ channels: [] }),
    setStatus: () => {
      throw new Error('EPERM: channels.json 被占用');
    },
  } as unknown as ChannelsStore;
  const gw = new SafeStatusGateway(boomStore, logger);
  assert.doesNotThrow(() => gw.startLoop('ws1', 'a'), '写状态失败绝不顶垮建连');
  await new Promise((r) => setTimeout(r, 0)); // 让 void connect(...) 跑完
  assert.ok(gw.peek('ws1', 'a'), 'conns 表仍含该连接（绝不因写盘失败拆连接）');
  assert.equal(warns.length, 1, '向上抛出 0 次、WARN 恰 1 条');
  assert.match(warns[0], /ws1/, 'WARN 必须带通道定位（工作区）');
  assert.match(warns[0], /connected/, 'WARN 必须带目标状态');
  assert.equal(gw.callSafe('ws1', 'a', 'error', 'x'), null, '写盘失败返回 null（调用方可辨，不是静默）');
});

test('T93 基类.safeSetStatus：正常路径原样透传返回值、零 WARN', () => {
  const { logger, warns } = recordingLogger();
  const okStore = {
    list: () => ({ channels: [] }),
    setStatus: (u: string, id: string, st: string) => ({ id, status: st }),
  } as unknown as ChannelsStore;
  const gw = new SafeStatusGateway(okStore, logger);
  assert.deepEqual(gw.callSafe('ws1', 'a', 'connected'), { id: 'a', status: 'connected' }, '成功时返回值一字不改');
  assert.equal(warns.length, 0, '正常路径绝不刷 WARN');
});

test('T93 源码闸：企微/钉钉/飞书三网关状态写入全部走 safeSetStatus，不留裸 store.setStatus', () => {
  for (const [f, label] of [
    ['../../src/channels/wecom-gateway.ts', '企微'],
    ['../../src/channels/dingtalk-gateway.ts', '钉钉'],
    ['../../src/channels/feishu-gateway.ts', '飞书'],
  ] as const) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(
      src,
      /this\.store\.setStatus\(/,
      `${label}：状态写入必须走基类 safeSetStatus（写盘失败绝不顶垮长连接）`,
    );
    assert.match(src, /this\.safeSetStatus\(/, `${label}：已接线 safeSetStatus`);
  }
});
