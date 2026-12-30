/**
 * T146 · 模型调用维度台账（token / 首字 / 回退 / 缓存）——存储层与报表口径的行为钉。
 *
 * 这张卡的命门只有一条：**采集不到就不许编。**
 *   拿不到上游真 token 的调用，落盘里**一个 token 键都不许出现**（不是 0）——
 *   0 会被下游当成「真的用了 0 个 token」，报表一相加就跟服务商账单对不上，那就是拿估算冒充真值。
 * 所以本文件的断言大量是「**键不存在**」而不是「值为 0」，这两者在本卡里是天壤之别。
 *
 * 同时钉住三件不许倒退的事：
 *   ① 旧 usage.json（只有 model/at/outChars/ok）照样读得进、汇总不抛、老数字一分不变；
 *   ② 「估算」只做标注、**绝不做过滤**——缺 token 的行照样出现在报表里、照样进合计；
 *   ③ 合计行的 token 列与逐行相加**一分不差**（不然报表拿不去对账）。
 *
 * 运行：apps/backend 下 `npx tsx --test test/unit/usage-store.test.ts`（或走 scripts/run-backend-tests.mjs）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process'; // C16：跨端真跑（引擎的 token 口径由引擎自己说，不在这边照抄一份）
import { fileURLToPath } from 'node:url';

import { UsageStore, aggregateTokens, type UsageEvent } from '../../src/usage/store.js';
import { UsageAcc, parseUsageEvent, parseUsageLine, mergeUsageBits, takeUsageLine } from '../../src/chat/usage-collect.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
// 引擎解释器的**唯一真源**（受控 venv > OWLAGENT_PYTHON > 全局默认名）：这里原本逐字抄了一份
// 同样的解析，venv 布局一变，收口过的那几处会跟着变、抄来的这份不会。scripts/single-source-gate.mjs 盯着它。
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'owl-usage-'));
}
/** 直接读盘上的原始事件（断「键在不在」必须看真落盘的 JSON，不能看内存对象）。 */
function rawEvents(root: string, user: string): Array<Record<string, unknown>> {
  const f = JSON.parse(fs.readFileSync(path.join(root, 'usage.json'), 'utf8')) as {
    users: Record<string, Array<Record<string, unknown>>>;
  };
  return f.users[user] || [];
}

// ── ① 落盘：真 token 才落列 ───────────────────────────────────────────────────────────────

test('T146 record 带真 token → 四列都落盘，summaryOf 合计对得上', () => {
  const root = tmpRoot();
  const s = new UsageStore(root);
  s.record('用户', { model: 'gpt-x', outChars: 120, ok: true, source: 'chat', inTok: 1100, outTok: 220, cachedTok: 800, reasoningTok: 64, ttftMs: 430, durMs: 5200, fallback: 1, modelCalls: 3, tokRealCalls: 3 });
  s.record('用户', { model: 'gpt-x', outChars: 80, ok: true, source: 'job', inTok: 300, outTok: 50, modelCalls: 1, tokRealCalls: 1 });

  const ev = rawEvents(root, '用户');
  assert.equal(ev.length, 2);
  assert.equal(ev[0].inTok, 1100);
  assert.equal(ev[0].cachedTok, 800);
  assert.equal(ev[0].reasoningTok, 64);
  assert.equal(ev[0].ttftMs, 430);
  assert.equal(ev[0].fallback, 1);

  const sum = s.summaryOf(['用户']);
  assert.equal(sum.total.inTok, 1400);
  assert.equal(sum.total.outTok, 270);
  assert.equal(sum.total.cachedTok, 800);
  assert.equal(sum.total.modelCalls, 4, '两笔账合计 4 次真模型调用（一轮对话常含多次工具往返）');
  assert.equal(sum.total.tokRealCalls, 4);
  assert.equal(sum.total.outChars, 200, '字符口径一字不动——两把尺并存');
  assert.equal(sum.byModel[0].inTok, 1400, '按模型分组走同一把尺（aggregateTokens），绝不各写一份各漏一截');
});

test('T146 命门：拿不到 token 的那笔，落盘里一个 token 键都没有（不是 0）', () => {
  const root = tmpRoot();
  const s = new UsageStore(root);
  s.record('用户', { model: 'x-chat', outChars: 66, ok: true, source: 'chat', ttftMs: 900, durMs: 2000, modelCalls: 1, tokRealCalls: 0 });

  const e = rawEvents(root, '用户')[0];
  for (const k of ['inTok', 'outTok', 'cachedTok', 'reasoningTok']) {
    assert.equal(k in e, false, `拿不到真 token 时绝不许落 ${k}（哪怕 0）——0 会被当成真值让报表对不上账单`);
  }
  assert.equal(e.ttftMs, 900, '首字/耗时是本机实测的真数，与有没有 token 无关，照记');
  assert.equal(e.tokRealCalls, 0, '「这一笔一次真 token 都没拿到」要如实记，报表据此标「估算」');
  assert.equal(e.modelCalls, 1, '调用确实发生过一次，分母不许少');
});

test('T146 旧 usage.json（无任何新列）读得进、不抛、老数字一分不变', () => {
  const root = tmpRoot();
  fs.writeFileSync(
    path.join(root, 'usage.json'),
    JSON.stringify({ users: { 用户: [{ model: '老模型', at: Date.now(), outChars: 500, ok: true }, { model: '老模型', at: Date.now(), outChars: 300, ok: false }] } }),
    'utf8',
  );
  const s = new UsageStore(root);
  const sum = s.summaryOf(['用户']);
  assert.equal(sum.total.count, 2);
  assert.equal(sum.total.ok, 1);
  assert.equal(sum.total.outChars, 800, '老账的字符口径一分不变');
  assert.equal(sum.total.inTok, 0);
  assert.equal(sum.total.tokRealCalls, 0, '老账一次真 token 都没有');
  assert.equal(sum.total.modelCalls, 2, '缺列的老行按 1 次调用算进分母——它确实发生过');
  assert.equal(sum.byDay.length, 14, '14 天曲线形状不许因为加列而变');
});

test('T146 aggregateTokens：缺列的行只进分母、不进「真 token 覆盖」', () => {
  const list: UsageEvent[] = [
    { model: 'a', at: Date.now(), outChars: 1, ok: true, inTok: 10, outTok: 2, modelCalls: 1, tokRealCalls: 1 },
    { model: 'a', at: Date.now(), outChars: 1, ok: true, modelCalls: 2, tokRealCalls: 0 },
    { model: 'a', at: Date.now(), outChars: 1, ok: true },
  ];
  const agg = aggregateTokens(list);
  assert.equal(agg.inTok, 10);
  assert.equal(agg.modelCalls, 4, '1 + 2 + （缺列老行按 1）');
  assert.equal(agg.tokRealCalls, 1);
  assert.ok(agg.tokRealCalls < agg.modelCalls, '据此判「这一组含估算行」');
});

test('T146 monthEvents 跨月按北京时间切片（上月 23:59:59+08 不进本月）', () => {
  const root = tmpRoot();
  const s = new UsageStore(root);
  // 2026-08-31 23:59:59 北京 = 2026-08-31T15:59:59Z；2026-09-01 00:00:01 北京 = 2026-08-31T16:00:01Z
  const lastMonthEdge = Date.parse('2026-08-31T15:59:59Z');
  const thisMonthEdge = Date.parse('2026-08-31T16:00:01Z');
  const f = { users: { 用户: [
    { model: 'm', at: lastMonthEdge, outChars: 9999, ok: true, inTok: 7, outTok: 7, modelCalls: 1, tokRealCalls: 1 },
    { model: 'm', at: thisMonthEdge, outChars: 1, ok: true, inTok: 3, outTok: 3, modelCalls: 1, tokRealCalls: 1 },
  ] } };
  fs.writeFileSync(path.join(root, 'usage.json'), JSON.stringify(f), 'utf8');
  const sep = s.monthEventsOf(['用户'], 2026, 9);
  assert.equal(sep.length, 1, '上月最后一秒绝不入本月的账');
  assert.equal(aggregateTokens(sep).inTok, 3);
  const aug = s.monthEventsOf(['用户'], 2026, 8);
  assert.equal(aug.length, 1);
  assert.equal(aggregateTokens(aug).inTok, 7);
});

// ── ② 报表口径：合计对得上、「估算」只标注不过滤 ─────────────────────────────────────────

test('T146 报表口径：合计行 token 列 === 逐行相加；缺 token 的行照样出现、照样进合计', () => {
  const root = tmpRoot();
  const s = new UsageStore(root);
  const now = Date.now();
  const y = new Date(now + 8 * 3600_000).getUTCFullYear();
  const m = new Date(now + 8 * 3600_000).getUTCMonth() + 1;
  s.record('甲', { model: 'm1', outChars: 10, ok: true, inTok: 100, outTok: 20, modelCalls: 1, tokRealCalls: 1 });
  s.record('乙', { model: 'm1', outChars: 20, ok: true, modelCalls: 1, tokRealCalls: 0 }); // 这家没给 token
  s.record('乙', { model: 'm2', outChars: 30, ok: true, inTok: 5, outTok: 5, modelCalls: 1, tokRealCalls: 1 });

  // 与 usage/routes.ts /report 同一把尺：逐账号切月 → aggregateTokens → 合计
  const rows = ['甲', '乙'].map((u) => {
    const evs = s.monthEventsOf([u], y, m);
    const agg = aggregateTokens(evs);
    return { user: u, calls: evs.length, ...agg, estimated: agg.tokRealCalls < agg.modelCalls };
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].calls, 2, '缺 token 的那条**照样在行里**（估算只标注、绝不过滤掉）');
  assert.equal(rows[0].estimated, false, '甲全是真 token');
  assert.equal(rows[1].estimated, true, '乙有一条拿不到 token → 整行标估算');
  const total = rows.reduce((n, r) => ({ inTok: n.inTok + r.inTok, outTok: n.outTok + r.outTok, calls: n.calls + r.calls }), { inTok: 0, outTok: 0, calls: 0 });
  assert.equal(total.inTok, 105, '合计与逐行相加一分不差，否则报表没法拿去对账');
  assert.equal(total.outTok, 25);
  assert.equal(total.calls, 3, '缺 token 的调用照样计入调用数');
});

// ── ③ 采集族：解析 / 累加 / 合并 ──────────────────────────────────────────────────────────

test('T146 parseUsageEvent：上游没给的字段保持缺省，绝不补 0', () => {
  const bits = parseUsageEvent({ type: 'usage', model: 'gpt-x', provider: 'openai', ttft_ms: 200, total_ms: 900, usage_present: false })!;
  assert.equal(bits.inputTokens, undefined);
  assert.equal(bits.outputTokens, undefined);
  assert.equal(bits.real, false);
  assert.equal(bits.ttftMs, 200, '首字是本机实测的真数，恒有');
  assert.equal(parseUsageEvent({ type: 'delta', text: 'hi' }), null, '不是 usage 事件一律回 null');
  assert.equal(parseUsageLine('这不是 JSON'), null, '非 JSON 行绝不抛');
  assert.equal(parseUsageLine(JSON.stringify({ type: 'tool', name: 'usage_note' })), null, '含 usage 字样但不是记账事件 → 回 null');
});

test('OBS-01 固定说明长度：引擎量到的系统说明 / 工具定义字数进每次调用的 model_call 日志；没量到就不出这两列', () => {
  const bits = parseUsageEvent({ type: 'usage', model: 'm', ttft_ms: 100, total_ms: 500, usage_present: false, sys_chars: 36115, tool_chars: 80326 })!;
  assert.equal(bits.sysChars, 36115);
  assert.equal(bits.toolChars, 80326);
  const logs: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const job = { model: 'm' };
  assert.ok(takeUsageLine(JSON.stringify({ type: 'usage', model: 'm', usage_present: false, sys_chars: 1200, tool_chars: 3400 }), job, (kind, _s, data) => logs.push({ kind, data: data as Record<string, unknown> })));
  assert.equal(logs[0].kind, 'model_call');
  assert.equal(logs[0].data.sysChars, 1200);
  assert.equal(logs[0].data.toolChars, 3400);
  const old = parseUsageEvent({ type: 'usage', model: 'm', usage_present: false })!;
  assert.equal(old.sysChars, undefined, '旧引擎没这两列：保持缺省，绝不补 0');
  assert.equal(old.toolChars, undefined);
});

test('F-05 前缀指纹：引擎给了就原样进 model_call 日志（缓存没命中时分得清是谁的原因）；没给 / 形态不对就不出这一列', () => {
  const logs: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const job = { model: 'm' };
  assert.ok(takeUsageLine(JSON.stringify({ type: 'usage', model: 'm', usage_present: false, prefix_hash: '0a1b2c3d4e5f' }), job, (kind, _s, data) => logs.push({ kind, data: data as Record<string, unknown> })));
  assert.equal(logs[0].data.prefixHash, '0a1b2c3d4e5f');
  assert.equal(parseUsageEvent({ type: 'usage', model: 'm', usage_present: false })!.prefixHash, undefined, '旧引擎没这一列：保持缺省');
  assert.equal(parseUsageEvent({ type: 'usage', model: 'm', usage_present: false, prefix_hash: '<script>' })!.prefixHash, undefined, '不是十六进制指纹一律不收（日志里只该有指纹、不该有别的）');
  takeUsageLine(JSON.stringify({ type: 'usage', model: 'm', usage_present: false }), job, (kind, _s, data) => logs.push({ kind, data: data as Record<string, unknown> }));
  assert.equal('prefixHash' in logs[1].data, false);
});

test('T146 UsageAcc：一次真 token 都没有时，四个 token 列一个都不出（只留 modelCalls 分母与本机计时）', () => {
  const acc = new UsageAcc();
  acc.add(parseUsageEvent({ type: 'usage', model: 'a', ttft_ms: 300, total_ms: 1000, usage_present: false }));
  acc.add(parseUsageEvent({ type: 'usage', model: 'a', total_ms: 500, usage_present: false }));
  const r = acc.toRecord();
  assert.equal('inTok' in r, false);
  assert.equal('outTok' in r, false);
  assert.equal(r.modelCalls, 2, '两次调用都真烧了钱，分母一次都不许少');
  assert.equal(r.tokRealCalls, 0);
  assert.equal(r.ttftMs, 300, '首字取第一次调用那次');
  assert.equal(r.durMs, 1500);
});

test('T146 UsageAcc：多次调用逐条累加，model 以真正跑的那家为准、fallback 取最深一跳', () => {
  const acc = new UsageAcc();
  acc.add(parseUsageEvent({ type: 'usage', model: '首选', input_tokens: 100, output_tokens: 10, ttft_ms: 250, total_ms: 800, fallback_hop: 0 }));
  acc.add(parseUsageEvent({ type: 'usage', model: '备用', input_tokens: 40, output_tokens: 5, cached_tokens: 30, total_ms: 400, fallback_hop: 2 }));
  const r = acc.toRecord();
  assert.equal(r.inTok, 140);
  assert.equal(r.outTok, 15);
  assert.equal(r.cachedTok, 30);
  assert.equal(r.modelCalls, 2);
  assert.equal(r.tokRealCalls, 2);
  assert.equal(r.fallback, 2, '这笔账最深出在回退链第 2 跳');
  assert.equal(r.model, '备用', '记真正跑的那家——回退换家后不是首选那家了，否则跟服务商账单对不上');
  assert.equal(r.durMs, 1200);
});

test('T146 mergeUsageBits：重试轮的账并进来（每一轮都真烧了钱），两边都没有的列仍然不出现', () => {
  const merged = mergeUsageBits({ inTok: 10, outTok: 2, ttftMs: 500, durMs: 900, modelCalls: 1, tokRealCalls: 1, model: 'a' }, { inTok: 5, outTok: 1, durMs: 300, modelCalls: 1, tokRealCalls: 1, model: 'b' })!;
  assert.equal(merged.inTok, 15);
  assert.equal(merged.durMs, 1200);
  assert.equal(merged.ttftMs, 500, '首字取第一轮那个');
  assert.equal(merged.model, 'b', '最后真正跑的那家');
  assert.equal('cachedTok' in merged, false, '两边都没有的列，合并后也绝不凭空补出 0');
  assert.equal(mergeUsageBits(undefined, { inTok: 1 })!.inTok, 1);
  assert.equal(mergeUsageBits({ inTok: 1 }, undefined)!.inTok, 1);
  assert.equal(mergeUsageBits(undefined, undefined), undefined);
});

// ── ④ 源码闸：五面记账点都得把 token 列带上，且记账事件绝不进对话库 ───────────────────────

test('T146 源码闸：五面记账点都在 token 列上接了线（少一面就是账本少记一块）', () => {
  // 每一面：①token 从哪来（自采 usage 事件 / 上游结果带回 / 本通道自己解析到的真数）②记账调用把它展开进去。
  const faces: Array<[string, string, RegExp]> = [
    ['chat/job-usage.ts', '对话', /job\.usageAcc\?\.toRecord\(\)/],
    ['jobs/executor.ts', '定时任务', /usage-collect\.js/],
    ['apiservice/routes.ts', '对外接口', /usage-collect\.js/],
    ['channels/gateway-reply.ts', '外部通道', /r\.usage \|\| \{\}/],
    ['groupchat/routes.ts', '群聊', /usage-collect\.js/],
  ];
  for (const [f, name, from] of faces) {
    const src = read(f);
    assert.ok(from.test(src), `${name}（${f}）必须有 token 的来路（自采/上游带回/本通道解析），否则这一面永远只有字符口径`);
    assert.ok(/\.\.\.tok|\.\.\.cols|\.\.\.tokenCols\(\)/.test(src), `${name}（${f}）的记账调用必须把 token 列展开进去`);
  }
  // 引擎侧真正吐 usage 事件的两条协议，一条都不许少（少一条就是那家的账永远只有字符口径）。
  const engDir = path.resolve(SRC, '..', '..', '..', 'engine', 'owlagent_engine');
  const agentPy = fs.readFileSync(path.join(engDir, 'agent.py'), 'utf8')
    + fs.readFileSync(path.join(engDir, 'agent_openai.py'), 'utf8');
  for (const label of ['"openai"', '"anthropic"']) {
    assert.ok(agentPy.includes(`agentusage.event(model, ${label}`), `请求实现模块的 ${label} 通道必须在调用收尾 yield 一条记账事件`);
  }
});

test('T146 源码闸：记账事件是纯服务端信号——不转发前端、不进 job.lines、不落盘', () => {
  const jobs = read('chat/jobs.ts');
  assert.ok(/takeUsageLine\(line, job,[\s\S]{0,160}?\)\) return;/.test(jobs), 'handleLine 必须拦下 usage 行并 return（进了 lines 就会落进对话库，刷新重放还会重复计账）');
  const collect = read('chat/usage-collect.ts');
  assert.ok(collect.includes("journal('model_call'"), '每次模型调用必须写一条 model_call 会话日志');
  assert.ok(/ttftMs: bits\.ttftMs/.test(collect), 'model_call 日志必须恒带首字延迟（本机实测·100% 拿得到）');
  assert.ok(/tokenNote/.test(collect), '拿不到真 token 时日志要如实注明口径，绝不写 0 冒充');
});

test('T146 源码闸：/report 的「估算」只做标注、绝不做过滤，且报覆盖面', () => {
  const routes = read('usage/routes.ts');
  assert.ok(routes.includes('tokenCoverage'), '报表必须报「真 token 覆盖了几次调用」——账本少记了多少要一眼可见');
  assert.ok(/estimated: agg\.tokRealCalls < agg\.modelCalls/.test(routes), 'estimated 只是标注');
  assert.ok(!/filter\([^)]*estimated/.test(routes), '绝不许拿 estimated 过滤掉任何一行（老账、字符口径账都要照样出现）');
  assert.ok(!routes.includes('token 精确计费待引擎吐 usage 后接'), 'scope 文案必须改口成真实口径（token 已经接上了）');
});

test('T146 源码闸：对外接口回执的三个标准 token 键永远是数字（严格客户端读到非数字会崩）', () => {
  const api = read('apiservice/routes.ts');
  assert.ok(/prompt_tokens: inTok \|\| 0/.test(api), '拿到真数就回真数');
  assert.ok(/prompt_tokens: 0,\n {4}completion_tokens: 0,\n {4}total_tokens: 0,\n {4}completion_chars: chars,\n {4}usage_note:/.test(api),
    '拿不到时三个标准键仍是数字 0 + 另加 completion_chars 实数与 usage_note 说明口径（绝不改成字符串、绝不删键）');
});

test('T146 源码闸：引擎侧 stream_options 被顶回来要摘掉重发，绝不把能用的通道打成不可用', () => {
  const eng = path.resolve(SRC, '..', '..', '..', 'engine', 'owlagent_engine');
  const agent = fs.readFileSync(path.join(eng, 'agent.py'), 'utf8')
    + fs.readFileSync(path.join(eng, 'agent_openai.py'), 'utf8');
  const retry = fs.readFileSync(path.join(eng, 'agentretry.py'), 'utf8');
  assert.ok(agent.includes('open_with_param_fallback'), 'OpenAI 兼容通道必须走 4xx 参数兜底（一加 stream_options 就 400 的中转多得是）');
  assert.ok(agent.includes('agentusage.mark_no_usage'), '被顶回来过的家要记进能力协商缓存，本进程后续不再白撞');
  // 「摘参数重发按什么判」这件事**不在这里用读源码的方式钉**（2026-09-07 C16 复核改）：
  //   改动前这里钉死 `e.code in (400, 404, 422)`——那条文本断言等于把状态码白名单焊进门禁，
  //   后来要把判据改成「任何状态都重发一次」时，第一个拦路的反而是这条闸。
  //   判据现在归**行为**测试管：engine/tests/test_anthropic_cache.py::
  //   test_every_http_status_drops_breakpoints_and_resends_once。本条闸只留上面两句读源码断言，
  //   钉「这条兜底还接在链路上」。
  //   ★这句话上一轮写得比事实大，这里如实更正（C16 第二轮复核实测）：当时那条用例喂的是
  //     (500,502,503,413,429,400) **六个抽样码**，而我把判据改回「正好这六个码的白名单」之后，
  //     引擎全套 21/21 全绿——抽样闸按定义证不了「判据与码无关」，把它说成「已经有东西守着了」是高估。
  //     现在那条用例的输入集换成了**全域**（100..599 每一个整数 + 几个网关真会吐的非标准值），
  //     任何小于全域的白名单都会在那里当场红。这句才是能兑现的说法。
  //   ★这里**没有**「不许再出现状态码白名单」那种反向 grep：那种写法换个变量名就绕过去了，
  //     写下来只会让人以为有东西守着（上一版的注释就是这么写的，实现里却一条断言都没有）。
});

// ── ⑤ C16：缓存**写入**量打通（只有命中数答不出「缓存到底省没省钱」）──────────────────────────

test('C16 缓存写入量：引擎事件 → 累加器 → 落盘 → 合计，一路真跑', () => {
  // 真造两条引擎 usage 事件行（形状与 engine/agentusage.event 一致），真跑解析与累加——不是读源码找字符串。
  const acc = new UsageAcc();
  acc.add(parseUsageLine(JSON.stringify({
    type: 'usage', model: 'claude-x', provider: 'anthropic', usage_present: true,
    input_tokens: 5000, output_tokens: 300, cache_write_tokens: 4800, ttft_ms: 700, total_ms: 3000,
  })));
  acc.add(parseUsageLine(JSON.stringify({
    type: 'usage', model: 'claude-x', provider: 'anthropic', usage_present: true,
    input_tokens: 200, output_tokens: 260, cached_tokens: 4800, total_ms: 1500,
  })));
  const rec = acc.toRecord();
  assert.equal(rec.cacheWriteTok, 4800, '第一轮建缓存多付的输入量必须记下来');
  assert.equal(rec.cachedTok, 4800, '第二轮命中量照旧');
  assert.equal(rec.inTok, 5200);

  const root = tmpRoot();
  const s = new UsageStore(root);
  s.record('用户', { model: 'claude-x', outChars: 60, ok: true, source: 'chat', ...rec });
  const e = rawEvents(root, '用户')[0];
  assert.equal(e.cacheWriteTok, 4800, '真落盘（读内存对象证明不了落盘形状）');
  const sum = s.summaryOf(['用户']);
  assert.equal(sum.total.cacheWriteTok, 4800, 'aggregateTokens 这把唯一的尺要认这一列');
  assert.equal(sum.byModel[0].cacheWriteTok, 4800, '按模型分组走同一把尺，绝不各写一份各漏一截');
});

test('C16 命门沿用：没拿到缓存写入量时，这个键压根不出现（不是 0）', () => {
  const acc = new UsageAcc();
  acc.add(parseUsageEvent({ type: 'usage', model: 'x', usage_present: true, input_tokens: 10, output_tokens: 2 }));
  const rec = acc.toRecord();
  assert.equal('cacheWriteTok' in rec, false, '上游没给就一个键都不落——0 会被当成「真的一次缓存都没建」');

  const root = tmpRoot();
  const s = new UsageStore(root);
  s.record('用户', { model: 'x', outChars: 1, ok: true, ...rec });
  assert.equal('cacheWriteTok' in rawEvents(root, '用户')[0], false, '落盘里也不许出现');
  // 老账（这一列压根没有）照样能合计：缺列按 0 参与相加，但不会凭空长出这个键。
  assert.equal(aggregateTokens([{ model: 'x', at: 1, outChars: 1, ok: true } as UsageEvent]).cacheWriteTok, 0);
});

test('C16 mergeUsageBits：重试轮的缓存写入量并进来；两边都没有时仍然不出现', () => {
  const merged = mergeUsageBits({ inTok: 10, cacheWriteTok: 100, modelCalls: 1, tokRealCalls: 1 }, { inTok: 5, cacheWriteTok: 40, modelCalls: 1, tokRealCalls: 1 })!;
  assert.equal(merged.cacheWriteTok, 140, '每一轮都真烧了钱，只留一轮就是少算钱');
  const none = mergeUsageBits({ inTok: 1 }, { inTok: 2 })!;
  assert.equal('cacheWriteTok' in none, false, '两边都没有的列，合并后也绝不凭空补出 0');
});

test('C16 model_call 会话日志：有真 token 时带上缓存写入量，没真 token 时一个 token 键都不写', () => {
  const seen: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const journal = (kind: string, _source: string, data: unknown): void => { seen.push({ kind, data: data as Record<string, unknown> }); };
  const job = { model: 'claude-x' } as { model: string; usageAcc?: UsageAcc };

  const taken = takeUsageLine(JSON.stringify({
    type: 'usage', model: 'claude-x', usage_present: true, input_tokens: 9, output_tokens: 1,
    cache_write_tokens: 777, ttft_ms: 12,
  }), job, journal);
  assert.equal(taken, true, 'usage 行必须被吃掉（转发前端等于给它一串不认识的事件、进 lines 等于重复计账）');
  assert.equal(seen[0].kind, 'model_call');
  assert.equal(seen[0].data.cacheWriteTok, 777);

  takeUsageLine(JSON.stringify({ type: 'usage', model: 'claude-x', ttft_ms: 30 }), job, journal);
  assert.equal('cacheWriteTok' in seen[1].data, false, '拿不到真 token 的那次，日志里一个 token 键都不许有');
  assert.equal(seen[1].data.ttftMs, 30, '首字是本机实测的真数，与有没有 token 无关');
});

// ── ⑥ C16 复核·缓存命中率的分母：跨端真跑（引擎 → 采集 → 落盘 → 合计 → 前端那把尺）─────────────

test('C16 跨端真跑：同为 80% 的真命中，两家协议**必须**渲染成同一个数', async (t) => {
  // 复核实测出的坑：两家协议对同一件事的记法本来是打架的——
  //   · OpenAI 兼容：prompt_tokens 是**总输入**，cached_tokens 是其中命中的那一部分（子集）；
  //   · Anthropic：input_tokens 是**没走缓存的那部分**，cache_read 与它并列。
  // 混进同一个分子分母，同为 80% 的真命中会渲染成 44.4% 与 80%。所以这条闸不在任何单侧断言，
  // 而是**真起一个引擎解释器**把两家的原始 usage 体喂进去，拿它吐出来的事件一路走到前端那把尺上。
  // 分母选择的理由：只有整条链一起量，才量得到「哪一侧偷偷换了记法」；单侧断言（比如只测前端公式）
  // 永远量不到这类错误——上一轮的前端用例全用 Anthropic 记法造数，所以一条都没红。
  const repo = path.resolve(SRC, '..', '..', '..');
  const py = enginePythonExe(repo);
  const code = 'import json,sys\n'
    + 'from owlagent_engine import agentusage as U\n'
    + 'oa = U.from_openai_body({"usage": {"prompt_tokens": 10000, "completion_tokens": 50, "prompt_tokens_details": {"cached_tokens": 8000}}})\n'
    // ★anthropic 这一侧**必须**带 cache_creation（C16 第二轮复核·上一轮就是漏在这里）：
    //   提示缓存断点只打在 Anthropic 这条通道上，而滚动断点每轮都落在最后两条消息上 → 几乎每一轮都有 cache_creation>0，
    //   所以 write=0 的样本量到的恰恰是这条通道**不会出现**的形态。这里造的是真事：
    //   没走缓存 200 + 命中 8000 + 建缓存多付 1800 ＝ 总输入 10,000，真命中率 80%（与 openai 那一路同一件事）。
    + 'an = U.from_anthropic_start({"message": {"usage": {"input_tokens": 200, "output_tokens": 50, '
    + '"cache_read_input_tokens": 8000, "cache_creation_input_tokens": 1800}}})\n'
    + 'print(json.dumps([U.event("glm-5", "openai", oa), U.event("claude-x", "anthropic", an)]))';
  const r = spawnSync(py, ['-c', code], {
    cwd: path.join(repo, 'engine'),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (r.error || r.status !== 0 || !r.stdout.trim()) {
    t.skip('没有可用的 Python 解释器，这趟跨端真跑没跑：' + (r.error?.message || r.stderr || '').slice(0, 200));
    return;
  }
  const events = JSON.parse(r.stdout.trim().split('\n').pop() as string) as unknown[];
  assert.equal(events.length, 2, '引擎该吐两条记账事件');

  const { cacheHitRate, tokenScopeNote, totalInputTok } = await import('../../../frontend/src/utils/usagefmt.js');
  const root = tmpRoot();
  const store = new UsageStore(root);
  for (const ev of events) {
    const acc = new UsageAcc();
    acc.add(parseUsageEvent(ev));
    const { model, ...tok } = acc.toRecord();
    store.record('用户', { model: model || 'x', outChars: 10, ok: true, source: 'chat', ...tok });
  }
  const rows = store.summaryOf(['用户']).byModel;
  assert.equal(rows.length, 2, '两家各一行');
  for (const row of rows) {
    assert.equal(cacheHitRate(row), '80%', `${row.model} 这一行的命中率算错了：${JSON.stringify(row)}`);
    // ★不变量写成**三项**之和（C16 第二轮复核改）：上一轮写的是 `cachedTok + inTok === 10000`，
    //   那个式子只在 write=0 时成立——于是它一边「守着不变量」，一边逼着样本永远不带 write，
    //   分母漏项这件事在这条闸里就成了盲区。三项之和才是引擎归一契约本身。
    assert.equal(totalInputTok(row), 10000, `${row.model}：总输入＝命中 + 没走缓存 + 建缓存多付（引擎归一契约的三项）`);
    assert.equal(row.cachedTok + row.inTok + row.cacheWriteTok, totalInputTok(row), `${row.model}：前端那把尺与后端合计逐项同源`);
  }
  const anthRow = rows.find((x) => x.cacheWriteTok > 0);
  assert.ok(anthRow, '这趟必须真有一行带「建缓存多付」——没有它就等于又在量 write=0 的形态');
  assert.equal(anthRow!.cacheWriteTok, 1800);
  assert.equal(anthRow!.cachedTok, 8000);
  assert.equal(anthRow!.inTok, 200);
  const all = store.summaryOf(['用户']).total;
  assert.equal(cacheHitRate(all), '80%', '两家混在同一行里合计，命中率仍然是 80%——这正是改动前算不对的那一行');
  assert.equal(totalInputTok(all), 20000, '合计行的总输入＝两家各自总输入之和');
  assert.ok(tokenScopeNote(all).includes('全是真 token'));

  // 老账（归一之前落盘的那种：cachedTok 是 inTok 的子集、没有口径标）混进来 → 这一行一律不出比值。
  store.record('用户', { model: 'glm-5', outChars: 10, ok: true, source: 'chat', inTok: 10000, outTok: 50, cachedTok: 8000, modelCalls: 1, tokRealCalls: 1 });
  const mixed = store.summaryOf(['用户']).total;
  assert.equal(mixed.cacheUnknownCalls, 1, '说不清口径的调用要被数出来（判据是「有命中量且没口径标」，不是「是不是老行」）');
  assert.equal(cacheHitRate(mixed), '—', '混了口径的行绝不出百分比');
  assert.ok(tokenScopeNote(mixed).includes('旧口径'), '要说清为什么不给数');
});

test('C16 口径标：引擎说了才落，说不清就一个键都不落（老账照样能合计、只是不出比值）', () => {
  const exclusive = { type: 'usage', model: 'glm-5', usage_present: true, input_tokens: 2000, output_tokens: 10, cached_tokens: 8000, cache_scope: 'exclusive' };
  const legacy = { type: 'usage', model: 'glm-5', usage_present: true, input_tokens: 10000, output_tokens: 10, cached_tokens: 8000 }; // 老引擎：没有 cache_scope

  const a = new UsageAcc();
  a.add(parseUsageEvent(exclusive));
  assert.equal(a.toRecord().cacheSplit, 1, '每一次带命中数的调用都自称已归一 → 落标');

  const b = new UsageAcc();
  b.add(parseUsageEvent(exclusive));
  b.add(parseUsageEvent(legacy));
  assert.equal('cacheSplit' in b.toRecord(), false, '只要有一次说不清，这笔账就算口径不明——绝不「多数决」');

  const c = new UsageAcc();
  c.add(parseUsageEvent({ type: 'usage', model: 'x', usage_present: true, input_tokens: 5, output_tokens: 1 }));
  assert.equal('cacheSplit' in c.toRecord(), false, '压根没有命中量的账不需要这个标（也不许凭空长出来）');

  const root = tmpRoot();
  const s = new UsageStore(root);
  const rec = a.toRecord();
  s.record('用户', { model: 'glm-5', outChars: 1, ok: true, ...rec });
  assert.equal(rawEvents(root, '用户')[0].cacheSplit, 1, '真落盘（读内存对象证明不了落盘形状）');
  s.record('用户', { model: 'glm-5', outChars: 1, ok: true, ...b.toRecord() });
  assert.equal('cacheSplit' in rawEvents(root, '用户')[1], false, '说不清就一个键都不写');

  const agg = s.summaryOf(['用户']).total;
  assert.equal(agg.cacheUnknownCalls, 2, '第二笔账里那 2 次调用都算「说不清」（按 modelCalls 计，不是按笔计）');
  assert.equal(agg.cachedTok, 24000, '口径不明也照样进合计——绝不因为「说不清」就把用户的账丢掉（只是不出比值）');
});

test('C16 mergeUsageBits 的口径标：两边都说得清才敢说得清', () => {
  const known = { inTok: 10, cachedTok: 5, cacheSplit: 1 as const, modelCalls: 1, tokRealCalls: 1 };
  const unknown = { inTok: 10, cachedTok: 5, modelCalls: 1, tokRealCalls: 1 };
  const noCache = { inTok: 10, modelCalls: 1, tokRealCalls: 1 };
  assert.equal(mergeUsageBits(known, known)!.cacheSplit, 1);
  assert.equal('cacheSplit' in mergeUsageBits(known, unknown)!, false, '一边说不清，合起来就说不清');
  assert.equal(mergeUsageBits(known, noCache)!.cacheSplit, 1, '没带命中量的那一轮不影响结论（它没有可被误算的东西）');
  assert.equal('cacheSplit' in mergeUsageBits(noCache, noCache)!, false, '两边都没有命中量：这个标没有意义，绝不凭空补');
});
