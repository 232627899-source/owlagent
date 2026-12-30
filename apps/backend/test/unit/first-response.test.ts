import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isEngineFirstEvent, makeFirstResponseTimer, makeLateSkills, mergeAppliedSkills } from '../../src/chat/first-response.js';
import { UsageStore } from '../../src/usage/store.js';
import { createUsageRouter } from '../../src/usage/routes.js';

/**
 * T117 首响口径修正 + 三段毫秒台账。
 *
 * 病根：旧口径「跳过第 1 笔 res.write、第 2 笔就算首事件」——可作业一起就先发了 skills/sources 两条**瞬时壳事件**，
 * 于是日志里的「首事件」中位数恒 ≈0ms，量的根本不是首响。新口径只认引擎真产出的可见正文。
 */

test('T117 首事件口径：只认引擎 delta/text/thinking；作业起始的壳事件一律不算（否则首响恒量成 0ms）', () => {
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'delta', text: '你' })), true);
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'text', text: '整段正文' })), true, '不流式的模型走 text——不认它就永远量不到这类模型的首响');
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'thinking', text: '想…' })), true);
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'job', jobId: 'x' })), false, '作业标识行是即时的');
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'skills', applied: [] })), false, '★病根：skills 是作业起始瞬时壳事件');
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'sources', items: [] })), false, '★病根：sources 同上');
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'coding', signal: '' })), false);
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'status', text: '正在联网' })), false);
  assert.equal(isEngineFirstEvent('不是 JSON'), false, '坏行绝不当首事件');
  assert.equal(isEngineFirstEvent(''), false);
  // SSE 行（带 data: 前缀）与裸事件行是同一把尺——res.write 钩子与 jobs.emit 共用这一个函数
  assert.equal(isEngineFirstEvent(`data: ${JSON.stringify({ type: 'delta', text: '你' })}\n\n`), true);
  assert.equal(isEngineFirstEvent(`data: ${JSON.stringify({ type: 'skills', applied: [] })}\n\n`), false);
});

test('T117 分段计时器：三段小卡交给作业（同一个对象后填）；只有引擎首个可见事件才记一次并打一行日志', async () => {
  const lines: string[] = [];
  const t0 = Date.now() - 120;
  const tAssemble = Date.now() - 100;
  const timer = makeFirstResponseTimer({ t0, tAssemble, fastLane: false, log: { info: (s) => lines.push(s) } });
  assert.ok(timer.timing.assembleMs >= 15, '装配那一段建时就知道');
  assert.equal(timer.timing.jobMs, 0, '起作业那一段要等 markJobStarted 才落定');
  await new Promise((r) => setTimeout(r, 20));
  timer.markJobStarted();
  assert.ok(timer.timing.jobMs >= 15, 'markJobStarted 后「起作业」落定（作业收尾读到的就是填好的值）');

  const written: string[] = [];
  const res = { write: (c: unknown) => { written.push(String(c)); return true; } } as unknown as Parameters<typeof timer.wrap>[0];
  timer.wrap(res);
  res.write(`data: ${JSON.stringify({ type: 'job', jobId: 'j' })}\n\n`);
  res.write(`data: ${JSON.stringify({ type: 'skills', applied: [{ name: 'a' }] })}\n\n`);
  assert.equal(timer.snapshot(), null, '壳事件一概不算——此刻还没量到首事件');
  assert.equal(lines.length, 0, '也不该打计时日志');
  await new Promise((r) => setTimeout(r, 20));
  res.write(`data: ${JSON.stringify({ type: 'delta', text: '你' })}\n\n`);
  res.write(`data: ${JSON.stringify({ type: 'delta', text: '好' })}\n\n`);
  assert.equal(lines.length, 1, '只记一次（后续 delta 不再重复打）');
  assert.match(lines[0], /首响计时（完整通道）：装配 \d+ms · 起作业 \d+ms · 首事件 \d+ms/, '日志文案口径不变');
  const snap = timer.snapshot()!;
  assert.ok(snap.firstEventMs > 0, '★首事件必须 >0（旧口径恒 ≈0ms＝根本没在量首响）');
  assert.equal(written.length, 4, '写钩子必须原样放行每一笔（只观测、绝不拦）');
});

test('T117 晚到技能结论收集器：注册在前/在后都送得到，且至多送达一次', () => {
  // ① 注册在前
  const a = makeLateSkills();
  const gotA: string[] = [];
  a.onArrive((r) => gotA.push(r.block));
  a.capture({ block: 'B1', applied: [] });
  a.capture({ block: 'B2', applied: [] });
  assert.deepEqual(gotA, ['B1'], '至多送一次（绝不重复补注）');
  // ② 结论比 jobId 还快：先缓着，注册后立刻回放
  const b = makeLateSkills();
  b.capture({ block: 'B3', applied: [{ name: '甲', reason: 'r', confidence: '高' }] });
  const gotB: Array<{ block: string; applied: Array<{ name: string }> }> = [];
  b.onArrive((r) => gotB.push(r));
  assert.equal(gotB.length, 1);
  assert.equal(gotB[0].block, 'B3');
  assert.equal(gotB[0].applied[0].name, '甲', '可见标识随块一起交回（display==injection）');
});

function withUsage(fn: (u: UsageStore) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-latency-'));
  try {
    fn(new UsageStore(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('T117 用量事件三段毫秒：传了才落、不传三列一个不出（老数据形态一字不变）', () => {
  withUsage((u) => {
    u.record('u1', { model: 'm', outChars: 3, ok: true, assembleMs: 12, jobMs: 3, firstEventMs: 800 });
    u.record('u1', { model: 'm', outChars: 3, ok: true });
    const evs = u.monthEventsOf(['u1'], new Date(Date.now() + 8 * 3600_000).getUTCFullYear(), new Date(Date.now() + 8 * 3600_000).getUTCMonth() + 1);
    assert.equal(evs.length, 2);
    assert.equal(evs[0].assembleMs, 12);
    assert.equal(evs[0].jobMs, 3);
    assert.equal(evs[0].firstEventMs, 800);
    assert.ok(!('assembleMs' in evs[1]) && !('jobMs' in evs[1]) && !('firstEventMs' in evs[1]), '没传就不落新字段——老数据形态一字不变');
  });
});

test('T117 latencyOf：p50/p95 + 样本数；★缺值行不当 0 统计（否则把 p50 生生拉低成假象）', () => {
  withUsage((u) => {
    for (let i = 1; i <= 100; i++) u.record('u1', { model: 'm', outChars: 1, ok: true, assembleMs: i, jobMs: i * 2, firstEventMs: i * 10 });
    for (let i = 0; i < 50; i++) u.record('u1', { model: 'm', outChars: 1, ok: true }); // 老数据/非对话链路：没量过首响
    const r = u.latencyOf(['u1'], 7);
    assert.equal(r.samples, 100, '样本数只算真量到的那些');
    assert.ok(r.firstEvent.p50 >= 500 && r.firstEvent.p50 <= 520, `p50 应在 1..1000 的中位附近（实测 ${r.firstEvent.p50}）——缺值行若被当 0 会把它砸到 300 出头`);
    assert.ok(r.firstEvent.p95 >= r.firstEvent.p50, 'p95 不小于 p50');
    assert.ok(r.assemble.p50 > 0 && r.job.p50 > 0, '三段各自成列');
    // 时间窗：14 天前的账不该进 7 天窗
    assert.equal(u.latencyOf(['u1'], 7, Date.now() + 14 * 86400_000).samples, 0, '超出天数窗的样本一律不计');
  });
});

test('T117 GET /api/usage/latency：样本 <100 只报趋势；普通用户看自己、管理员看全量', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-latency-api-'));
  try {
    const usage = new UsageStore(dir);
    const router = createUsageRouter(usage);
    const stack = (router as unknown as {
      stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
    }).stack;
    const layer = stack.find((l) => l.route?.path === '/latency' && l.route.methods?.get);
    assert.ok(layer?.route, '应能找到 GET /latency');
    const handle = layer!.route!.stack[layer!.route!.stack.length - 1]!.handle;
    const call = async (auth: Record<string, unknown>, days?: string): Promise<Record<string, unknown>> => {
      let body: Record<string, unknown> = {};
      await handle({ query: days ? { days } : {} }, { locals: { auth }, json: (o: unknown) => { body = o as Record<string, unknown>; } }, () => {});
      return body;
    };
    const me = { username: 'u1', workspaceKey: 'u1', role: 'user', permissions: { usage: true } };

    for (let i = 0; i < 10; i++) usage.record('u1', { model: 'm', outChars: 1, ok: true, assembleMs: 10, jobMs: 5, firstEventMs: 700 });
    const few = await call(me);
    assert.equal(few.trend, true, '样本 <100：只报趋势——绝不拿几条数据冒充分布（诚实收口）');
    assert.equal((few.firstEvent as { p50: number }).p50, 700);
    assert.equal(few.days, 7, '缺省 7 天');
    assert.equal((await call(me, '400')).days, 90, '天数封顶 90');
    assert.equal((await call(me, '0')).days, 7, '非法天数回缺省');

    for (let i = 0; i < 95; i++) usage.record('u1', { model: 'm', outChars: 1, ok: true, assembleMs: 10, jobMs: 5, firstEventMs: 700 });
    const many = await call(me);
    assert.equal(many.trend, false, '样本 ≥100：可以当分布看');
    assert.equal(many.samples, 105);

    // 别的账号的账，普通用户看不到；管理员看全量
    usage.record('u2', { model: 'm', outChars: 1, ok: true, assembleMs: 99, jobMs: 99, firstEventMs: 9999 });
    assert.equal((await call(me)).samples, 105, '普通用户只看自己');
    const admin = { username: 'root', workspaceKey: 'root', role: 'admin', permissions: { usage: true } };
    assert.equal((await call(admin)).samples, 106, '管理员看全量');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T117 显示 == 真注入：晚到那批是**追加**进上下文的，可见标识必须取两批并集（按名去重·绝不少报真被注入的）', () => {
  const base = [{ name: '合同审阅', reason: '关键词命中', confidence: '中' }];
  const late = [{ name: '合同审阅', reason: '模型判定', confidence: '高' }, { name: '发票核对', reason: '模型判定', confidence: '高' }];
  const merged = mergeAppliedSkills(base, late);
  assert.deepEqual(merged.map((m) => m.name), ['合同审阅', '发票核对'], '并集去重、初轮那批在前');
  assert.equal(merged[0].reason, '关键词命中', '同名不重复、以先注入的那条为准（它确实先进了上下文）');
  assert.deepEqual(mergeAppliedSkills([], late).map((m) => m.name), ['合同审阅', '发票核对']);
  assert.deepEqual(mergeAppliedSkills(base, []).map((m) => m.name), ['合同审阅'], '没晚到就原样不动');
});
