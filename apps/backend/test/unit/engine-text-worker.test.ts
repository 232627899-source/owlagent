// 取文本型引擎调用接常驻进程（首响加速⑪·2026-08-24）行为测试：
// 错误回执与一次性 spawn 同口径；两轮同进程复用（常驻实证）；池不可用回退一次性 spawn（零回归）。
import { test } from 'node:test';
import assert from 'node:assert';
import { pickTextWorkerSlot, runEngineChatText } from '../../src/core/engine-run.js';

test('常驻进程路：无 providers 错误回执与一次性 spawn 同口径（两轮秒回·常驻复用）', async () => {
  const payload = { messages: [{ role: 'user', content: 'hi' }] };
  const t1 = Date.now();
  const a = await runEngineChatText(payload, { timeoutMs: 20000 });
  const t2 = Date.now();
  const b = await runEngineChatText(payload, { timeoutMs: 20000 });
  const t3 = Date.now();
  assert.ok(a.error, '无 providers 必须回错误（缺少 baseURL 或 model）');
  assert.ok(b.error, '第二轮同口径');
  assert.ok(!a.text && !b.text, '错误时无正文');
  assert.ok(t3 - t2 < t2 - t1 + 500, '第二轮（常驻复用）不比第一轮慢出量级（冷启动已免）');
});

test('超时参数语义不变（timeoutMs 到点如实回报·绝不悬挂）', async () => {
  // 用一个会触发的空 payload 验证 timeout 参数被尊重（不会因常驻路径而悬挂无界）
  const r = await runEngineChatText({ messages: [{ role: 'user', content: 'x' }] }, { timeoutMs: 20000 });
  assert.ok(r.error, '到点有交代（错误回执）');
});

// —— T114（2026-09-05）：常驻工位跨轮不死，监听器与代理都要跟着轮次走 ——
test('多轮之后 close/error 监听器不叠加（once 不自摘·逐轮叠一对会撞 MaxListeners 并扣住整轮闭包）', async (t) => {
  if (process.env.OWLAGENT_NO_CHAT_WORKER === '1') return t.skip('常驻路已关（OWLAGENT_NO_CHAT_WORKER=1）——本条只钉常驻路的行为，一次性路零回归由其余用例覆盖');
  const { __textWorkersForTest } = await import('../../src/core/engine-run.js');
  const payload = { messages: [{ role: 'user', content: 'hi' }] };
  const liveOne = (): NonNullable<ReturnType<typeof __textWorkersForTest>[number]> => {
    const w = __textWorkersForTest().find((x) => x && !x.child.killed && x.child.exitCode === null);
    assert.ok(w, '工位必须在（常驻复用实证）');
    return w!;
  };
  await runEngineChatText(payload, { timeoutMs: 20000 });
  // 基线里本来就有 pid 台账（trackEngineChild）挂的那一份 close/exit/error——它是进程级、只挂一次，
  // 要钉的是「**每轮**那一对绝不残留」，故比的是「多跑几轮之后计数一点没涨」。
  const base = { close: liveOne().child.listenerCount('close'), error: liveOne().child.listenerCount('error') };
  for (let i = 0; i < 3; i++) await runEngineChatText(payload, { timeoutMs: 20000 });
  const w = liveOne();
  assert.strictEqual(w.child.listenerCount('close'), base.close, '每轮的 close 监听器必须在收尾时解绑（绝不逐轮叠加）');
  assert.strictEqual(w.child.listenerCount('error'), base.error, '每轮的 error 监听器必须在收尾时解绑');
  assert.ok(base.close <= 2, `进程级基线监听器应当极少（实测 ${base.close}）——多了说明有别的地方在逐轮挂`);
});

test('_env 逐轮带代理、且**绝不**带按用户的工作区根（两工位跨用户共用·带了就是越界）', async (t) => {
  if (process.env.OWLAGENT_NO_CHAT_WORKER === '1') return t.skip('常驻路已关（OWLAGENT_NO_CHAT_WORKER=1）——本条只钉常驻路的行为，一次性路零回归由其余用例覆盖');
  const { __textWorkersForTest } = await import('../../src/core/engine-run.js');
  const { setUiProxy } = await import('../../src/core/proxy.js');
  const payload = { messages: [{ role: 'user', content: 'hi' }] };
  await runEngineChatText(payload, { timeoutMs: 20000 }); // 先把工位拉起来
  const w = __textWorkersForTest().find((x) => x && !x.child.killed && x.child.exitCode === null);
  assert.ok(w, '工位必须在（否则下面抓不到下发内容）');
  const sent: string[] = [];
  const orig = w!.child.stdin.write.bind(w!.child.stdin);
  (w!.child.stdin as unknown as { write: (c: string) => boolean }).write = (chunk: string): boolean => {
    sent.push(String(chunk));
    return orig(chunk as never);
  };
  const old = process.env.OWLAGENT_PROXY;
  setUiProxy('127.0.0.1:7890');
  try {
    await runEngineChatText(payload, { timeoutMs: 20000 });
  } finally {
    setUiProxy('');
    if (old === undefined) delete process.env.OWLAGENT_PROXY;
    else process.env.OWLAGENT_PROXY = old;
    (w!.child.stdin as unknown as { write: unknown }).write = orig;
  }
  assert.ok(sent.length >= 1, '必须抓到一次下发');
  const req = JSON.parse(sent[0]) as { _env?: Record<string, string> };
  assert.strictEqual(req._env?.OWLAGENT_PROXY, 'http://127.0.0.1:7890', '改了代理不重启后端也要当轮生效');
  assert.ok(!('OWLAGENT_FS_ROOT' in (req._env || {})), '两工位跨用户共用：绝不许带按用户/按对话的键（越界红线）');
});

// —— 工位分道（2026-09-16）：批量整理占满通用工位时，交互调用照样有热工位；批量整理永远不碰交互专用位 ——
test('工位分道·挑位规则：批量整理只用 0、1 号；交互调用先复用任何空闲热工位，没有才新拉（优先 2 号）；本道都在飞才回一次性 spawn', () => {
  const idle = { alive: true, busy: false };
  const busy = { alive: true, busy: true };
  const dead = { alive: false, busy: false };
  assert.deepStrictEqual(pickTextWorkerSlot([busy, busy, undefined], 'batch'), null, '批量整理把通用工位跑满：回一次性 spawn，绝不占交互专用位');
  assert.deepStrictEqual(pickTextWorkerSlot([busy, busy, undefined], 'interactive'), { spawn: 2 }, '批量整理跑满时交互调用新拉专用位（之后就一直是热的）');
  assert.deepStrictEqual(pickTextWorkerSlot([busy, busy, idle], 'interactive'), { reuse: 2 }, '专用位热着就直接用');
  assert.deepStrictEqual(pickTextWorkerSlot([busy, busy, busy], 'interactive'), null, '三个工位都在飞才回一次性 spawn');
  assert.deepStrictEqual(pickTextWorkerSlot([idle, undefined, undefined], 'interactive'), { reuse: 0 }, '已经热着的通用工位优先复用（不为了分道白拉一个进程）');
  assert.deepStrictEqual(pickTextWorkerSlot([undefined, undefined, undefined], 'interactive'), { spawn: 2 }, '全空时交互调用拉专用位');
  assert.deepStrictEqual(pickTextWorkerSlot([undefined, undefined, idle], 'batch'), { spawn: 0 }, '批量整理看见专用位空闲也不用');
  assert.deepStrictEqual(pickTextWorkerSlot([busy, undefined, idle], 'batch'), { spawn: 1 }, '批量整理照旧有两个通用工位');
  assert.deepStrictEqual(pickTextWorkerSlot([dead, busy, undefined], 'batch'), { spawn: 0 }, '死掉的工位当空位重拉');
  assert.deepStrictEqual(pickTextWorkerSlot([busy, idle, undefined], 'batch'), { reuse: 1 });
});

test('工位分道·真进程：批量整理的调用不落在交互专用位上，交互调用复用热工位', async (t) => {
  if (process.env.OWLAGENT_NO_CHAT_WORKER === '1') return t.skip('常驻路已关（OWLAGENT_NO_CHAT_WORKER=1）——本条只钉常驻路的行为');
  const { __textWorkersForTest } = await import('../../src/core/engine-run.js');
  const payload = { messages: [{ role: 'user', content: 'hi' }] };
  await runEngineChatText(payload, { timeoutMs: 20000 }); // 交互调用：把一个工位拉热
  const before = __textWorkersForTest().map((w) => (w ? w.idleSince : undefined));
  await new Promise((r) => setTimeout(r, 5));
  await runEngineChatText(payload, { timeoutMs: 20000, lane: 'batch' });
  const after = __textWorkersForTest();
  const special = after[2];
  if (!special || before[2] === undefined) throw new Error('前置不成立：交互调用没把专用位拉热，下面这条会空转');
  assert.strictEqual(special.idleSince, before[2], '批量整理那一轮绝不能用交互专用位（它的空闲时刻不该被刷新）');
  assert.ok(after.slice(0, 2).some((w) => w && !w.child.killed && w.child.exitCode === null), '批量整理那一轮落在通用工位上（常驻复用实证）');
});
