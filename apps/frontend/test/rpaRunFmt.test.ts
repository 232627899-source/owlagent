// 离线回归测试：utils/rpaRunFmt.ts（2026-09-10 从 RpaPanel.vue 拆出的运行账「人话层」）——
// 耗时/时刻/相对时间格式化、成本一行、历史摘要、待核对与已核对计数、干跑报告文本、批量三句人话，
// 以及两次运行并排对比的全部数学（配对排序、逐步对齐、变糟/变慢阈值、结论一句）。
// 全是真调函数看返回值：老账缺字段必须显示「—」，停止/暂停绝不并进失败，阈值一格都不许飘。
import { test } from 'node:test';
import assert from 'node:assert';
import {
  pad2, todayStr, localDateStr, fmtMs, fmtDur, costLine, fmtRunTime, relTime,
  runsSummaryOf, refillNamesOf, refillSpecsOf, refillCardOf, chainText, runVarsOf, pendingVerifyCountOf, verifiedCountOf, auditLine, dryReportText,
  batchVarsBrief, batchConfirmSummary, batchSummaryOf, lostFilesText,
  pickCmpPair, buildCmpRows, cmpDur, cmpSummaryText, cmpDiffNoteText,
} from '../src/utils/rpaRunFmt';

test('补零与日期串：按本地时区切天，绝不用 UTC', () => {
  assert.equal(pad2(7), '07');
  assert.equal(pad2(12), '12');
  const d = new Date(2026, 0, 5, 23, 30); // 本地 1 月 5 日深夜——按 UTC 会切到 6 日
  assert.equal(localDateStr(d.getTime()), '2026-01-05');
  assert.equal(todayStr(d), '2026-01-05');
});

test('耗时格式化：老账没有的一律「—」，毫秒/秒/分秒三档', () => {
  assert.equal(fmtMs(undefined), '—');
  assert.equal(fmtMs(-1), '—');
  assert.equal(fmtMs(0), '0ms');
  assert.equal(fmtMs(999), '999ms');
  assert.equal(fmtMs(1500), '1.5秒');
  assert.equal(fmtMs(90_000), '1分30秒');
});

test('起止耗时：缺一头或倒序就空着，绝不算出负数', () => {
  assert.equal(fmtDur(undefined, 100), '');
  assert.equal(fmtDur(100, undefined), '');
  assert.equal(fmtDur(500, 100), '');
  assert.equal(fmtDur(1000, 3500), '2.5秒');
});

test('成本一行：缺字段显示「—」而不是 0；整条为空则整行为空', () => {
  assert.equal(costLine(null), '');
  assert.equal(costLine({ duration_ms: 1200, step_count: 3, vision_calls: 2 }), '1.2秒 · 3 步 · 识图 2 次');
  assert.equal(costLine({}), '— · — 步 · 识图 — 次');
  assert.equal(costLine({ step_count: 0, vision_calls: 0 }), '— · 0 步 · 识图 0 次', '真的是 0 就报 0，别被 ?? 吞成「—」');
});

test('时刻与相对时间：跨过一天就回落到具体时刻', () => {
  const t = new Date(2026, 8, 10, 9, 5).getTime();
  assert.equal(fmtRunTime(t), '09-10 09:05');
  assert.equal(fmtRunTime(undefined), '');
  assert.equal(relTime(t, t + 30_000), '刚刚');
  assert.equal(relTime(t, t + 5 * 60_000), '5 分钟前');
  assert.equal(relTime(t, t + 3 * 3600_000), '3 小时前');
  assert.equal(relTime(t, t + 2 * 86400_000), '09-10 09:05');
  assert.equal(relTime(undefined), '');
});

test('历史摘要：暂停单列一档，不并进失败；一条都没有就整行不出', () => {
  assert.equal(runsSummaryOf([]), '');
  const s = runsSummaryOf([
    { status: 'succeeded', duration_ms: 1000, step_count: 2, vision_calls: 0 },
    { status: 'failed' }, { status: 'waiting' }, { status: 'succeeded' },
  ]);
  assert.match(s, /近 4 次：成功 2 · 失败 1 · 暂停 1/);
  assert.match(s, /上次运行 1\.0秒 · 2 步 · 识图 0 次/, '上次运行取列表第一条（新的在前）');
});

test('待核对/已核对计数：已核对优先取账上汇总数，没有才逐步数', () => {
  const runs = [
    { steps: [{ status: 'pending_check' }, { status: 'verified' }, { status: 'succeeded' }] },
    { verified: 5, steps: [{ status: 'pending_check' }, { status: 'pending_check' }] },
    { },
  ];
  assert.equal(pendingVerifyCountOf(runs), 3);
  assert.equal(verifiedCountOf(runs), 6, '第一条逐步数出 1、第二条用汇总数 5');
});

test('审计一行：动作没登记就回显原文，绝不空着', () => {
  const at = new Date(2026, 8, 10, 8, 0).getTime();
  assert.equal(auditLine({ at, user: '王', action: 'run', flow: '发周报', summary: '成功' }),
    '09-10 08:00　王　运行「发周报」　成功');
  assert.match(auditLine({ at, user: '王', action: 'brand-new', flow: 'X', summary: '' }), /brand-new/);
});

test('干跑报告文本：没报告就空串；问题步标 ✗、注记接在破折号后', () => {
  assert.equal(dryReportText(null), '');
  const txt = dryReportText({
    flow_name: '发周报', total: 2, issues: 1,
    steps: [
      { index: 0, id: 's1', kind: 'browser.open', risk: 'low', status: 'passed', notes: [], params_brief: 'url=x' },
      { index: 1, id: 's2', kind: 'file.write', risk: 'high', status: 'problem', notes: ['路径不存在', '高危'] },
    ],
  });
  const lines = txt.split('\n');
  assert.match(lines[0], /干跑报告：发周报（2 步 · 1 处问题）/);
  assert.match(lines[1], /不真执行任何动作、不联网/);
  assert.equal(lines[2], '✓ 1. browser.open（url=x）');
  assert.equal(lines[3], '✗ 2. file.write——路径不存在；高危');
});

test('批量·变量摘要：没变量报「—」，超过 4 个如实说共几个', () => {
  assert.equal(batchVarsBrief({}), '—');
  assert.equal(batchVarsBrief({ variables: { a: { default: '1' }, b: {} } }), 'a=1 · b');
  const many = batchVarsBrief({ variables: { a: {}, b: {}, c: {}, d: {}, e: {}, f: {} } });
  assert.match(many, /…共6个/);
  assert.equal(many.split(' · ').length, 4, '最多平铺 4 个');
});

test('批量·风险汇总：都干净就明说可以放心跑', () => {
  assert.match(batchConfirmSummary([{ highRisk: 0, fragile: 0 }, { highRisk: 0, fragile: 0 }]), /2 个流程都没有高危步骤和易碎定位/);
  const s = batchConfirmSummary([{ highRisk: 2, fragile: 0 }, { highRisk: 0, fragile: 1 }]);
  assert.match(s, /1 个含高危步骤/);
  assert.match(s, /1 个定位器易碎/);
});

test('批量·跑完汇总：暂停/停止归「其他」，失败即停如实标注', () => {
  assert.equal(batchSummaryOf(null), '');
  const b = {
    items: [{ status: 'succeeded' }, { status: 'failed' }, { status: 'waiting' }, { status: 'stopped' }],
    startedAt: 1000, stoppedByFail: true,
  };
  const s = batchSummaryOf(b, 1000 + 65_000);
  assert.match(s, /批量跑完：4 个 · 成 1 · 败 1/);
  assert.match(s, /其他（暂停\/停止）2/);
  assert.match(s, /总耗时 1分5秒/);
  assert.match(s, /失败即停：后面的没再跑/);
});

test('批量汇总：没收到结果的单列，不算成功也不算失败；中途选了不再往下跑的，写明还有几个没跑', () => {
  const b = { items: [{ status: 'succeeded' }, { status: 'lost' }], startedAt: 1000, stoppedByFail: false, n: 5, quit: true };
  const s = batchSummaryOf(b, 2000);
  assert.match(s, /批量跑完：2 个 · 成 1 · 败 0 · 没收到结果 1 · /);
  assert.match(s, /还有 3 个没跑/);
  assert.doesNotMatch(s, /其他/);
  assert.doesNotMatch(batchSummaryOf({ ...b, n: 2 }, 2000), /没跑/, '都跑完了才点的，不用说');
});

test('没能保存下来的文件：说清几个、哪个、为什么；都保存好了就不说', () => {
  assert.equal(lostFilesText(undefined), '');
  assert.equal(lostFilesText([{ name: '一.docx', url: '/a' }]), '');
  assert.equal(lostFilesText([{ name: '一.docx', url: '/a' }, { name: '二.pptx', error: '磁盘满了' }, {}]), '有 2 个做好的文件没有保存下来：「二.pptx」（磁盘满了）、「文件」');
});

// ── 两次运行并排对比 ──────────────────────────────────────────────────────
const runA = { started_at: 200, finished_at: 1200, duration_ms: 1000, status: 'succeeded', steps: [
  { kind: 'open', status: 'succeeded', duration_ms: 100 },
  { kind: 'click', status: 'succeeded', duration_ms: 100 },
] };
const runB = { started_at: 5000, finished_at: 25000, duration_ms: 20000, status: 'failed', steps: [
  { kind: 'open', status: 'succeeded', duration_ms: 3000 },
  { kind: 'click', status: 'failed', duration_ms: 100 },
  { kind: 'save', status: 'succeeded', duration_ms: 50 },
] };

test('配对：不是恰好两条就不出对比；勾中的两条按开始时刻排成（旧, 新）', () => {
  const runs = [runB, runA]; // 列表里新的在前
  assert.deepEqual(pickCmpPair(runs, new Set([0])), {});
  assert.deepEqual(pickCmpPair(runs, new Set([0, 1, 2])), {});
  const pair = pickCmpPair(runs, new Set([0, 1]));
  assert.equal(pair.a, runA, '旧的排前');
  assert.equal(pair.b, runB);
});

test('逐步并排：按下标对齐，缺的那边算「（无此步）」并标 diff', () => {
  const rows = buildCmpRows(runA, runB);
  assert.equal(rows.length, 3, '取两边步数的大者');
  assert.equal(rows[0].diff, false);
  assert.equal(rows[1].diff, true);
  assert.equal(rows[1].worse, true, '这轮由成功变失败＝变糟');
  assert.equal(rows[2].diff, true);
  assert.equal(rows[2].worse, false, '旧版没这步，不算「变糟」');
  assert.equal(rows[2].a, undefined);
});

test('逐步变慢：>2 倍且 >1 秒才点名；老账没耗时一律不算', () => {
  const rows = buildCmpRows(runA, runB);
  assert.equal(rows[0].slower, true, '100ms → 3000ms 又超 2 倍又超 1 秒');
  assert.equal(rows[1].slower, false, '同为 100ms');
  const edge = buildCmpRows(
    { steps: [{ duration_ms: 400 }, { duration_ms: 100 }] },
    { steps: [{ duration_ms: 1200 }, { duration_ms: 5000 }] },
  );
  assert.equal(edge[0].slower, false, '3 倍但只慢 800ms——不到 1 秒不点名');
  assert.equal(edge[1].slower, true);
  const noDur = buildCmpRows({ steps: [{ status: 'succeeded' }] }, { steps: [{ status: 'succeeded' }] });
  assert.equal(noDur[0].slower, false, '老账没有耗时字段就不算慢');
});

test('单步耗时列：没有耗时的老账显示「—」', () => {
  assert.equal(cmpDur(undefined), '—');
  assert.equal(cmpDur({ status: 'succeeded' }), '—');
  assert.equal(cmpDur({ duration_ms: 2000 }), '2.0秒');
});

test('对比头一行与结论一句：变糟、变慢、整轮变长都点名；都一致就明说', () => {
  assert.equal(cmpSummaryText(runA, undefined), '');
  const head = cmpSummaryText(runA, runB);
  assert.match(head, /成功/);
  assert.match(head, /失败/);
  assert.match(head, /对比/);
  const note = cmpDiffNoteText(buildCmpRows(runA, runB), runA, runB);
  assert.match(note, /这轮多了 1 个失败步/);
  assert.match(note, /第 1 步这轮明显变慢/);
  assert.match(note, /这轮耗时明显变长/);
  const same = cmpDiffNoteText(buildCmpRows(runA, runA), runA, runA);
  assert.equal(same, '两轮逐步骤状态一致');
});

test('接着跑之前要重新填哪几项：只看最近一次真跑起来过的运行', () => {
  const paused = { status: 'waiting', resume_refill: ['密码'] };
  assert.deepEqual(refillNamesOf([{ status: 'succeeded' }, paused]), ['密码']);
  assert.deepEqual(refillNamesOf([paused, { status: 'failed', not_started: true }]), ['密码'], '续跑被拦下的那条不算，断点还在');
  assert.deepEqual(refillNamesOf([paused, { status: 'succeeded' }]), [], '后面又跑完了，旧断点作废');
  assert.deepEqual(refillNamesOf([{ status: 'waiting' }]), [], '都有留底就不打扰用户');
  assert.deepEqual(refillNamesOf([]), []);
});

test('接着跑之前：这次刚填好的内容不再问一遍，没填的才问', () => {
  const runs = [{ status: 'waiting', resume_refill: ['input', '密码'] }];
  assert.deepEqual(refillNamesOf(runs, { resume: true, input: '张三' }), ['密码'], '再弹一张密码卡问 input，用户会把密码填进收件人');
  assert.deepEqual(refillNamesOf(runs, { resume: true, input: '' }), ['input', '密码']);
  assert.deepEqual(refillNamesOf(runs, { resume: true }), ['input', '密码']);
});

test('续跑前的填参卡：屏幕上已经开着别的卡就不弹，说清楚接下来怎么办', () => {
  const flow = { id: 'a', name: '发日报', variables: { 名单: { type: 'list' } } };
  const card = refillCardOf(flow, ['名单', '密码'], { resume: true, input: '张三' }, false);
  assert.deepEqual(card, { ...flow, resume: { resume: true, input: '张三' }, variables: { 名单: { type: 'list' }, 密码: { type: 'credential' } } });
  const wait = refillCardOf(flow, ['密码'], { resume: true }, true);
  assert.ok(typeof wait === 'string');
  assert.match(wait, /「发日报」还没有继续.*再点一次/);
});

test('自动触发的下一个流程：成功、失败、没有跑都写出来，后两种带原因', () => {
  assert.equal(chainText([{ flow_name: '对账', status: 'succeeded' }, { flow_name: '归档', status: 'failed', reason: '流程已归档' }]), '「对账」成功 → 「归档」失败（流程已归档）');
  assert.equal(chainText([{ flow_name: '对账', status: 'skipped', reason: '它正在执行中，这次没有再触发' }]), '「对账」没有跑（它正在执行中，这次没有再触发）');
  assert.equal(chainText([{ flow_name: '对账', status: 'succeeded' }, { flow_name: '', status: 'failed', reason: '没查到设的是哪个' }]), '「对账」成功 → 没查到设的是哪个');
});

test('重新填的几项照原类型填：列表填完还是列表，不会变成一整串文字', () => {
  const declared = { keywords: { type: 'list', desc: '要搜的词' }, 口令: { type: 'credential' }, 备注: { desc: '没写类型' } };
  const specs = refillSpecsOf(['keywords', '口令', '备注', '密码'], declared);
  assert.deepEqual(specs, {
    keywords: { type: 'list', desc: '要搜的词' }, 口令: { type: 'credential' },
    备注: { desc: '没写类型', type: 'credential' }, 密码: { type: 'credential' },
  }, '没声明类型的按密码填');
  assert.deepEqual(refillSpecsOf(['密码'], undefined), { 密码: { type: 'credential' } }, '流程一个变量都没声明');
  const typed = { keywords: '甲,乙，丙\n 丁 ,', 口令: ' a,b ', 密码: 'x,y' };
  assert.deepEqual(runVarsOf(specs, typed), { keywords: ['甲', '乙', '丙', '丁'], 口令: 'a,b', 密码: 'x,y' }, '密码里的逗号不拆');
  assert.deepEqual(runVarsOf(declared, typed).keywords, runVarsOf(specs, typed).keywords, '和第一次执行时填同样的内容，得到同样的值');
});

test('填参卡：留空用默认值，没有默认值就不带', () => {
  const specs = { 城市: { type: 'text', default: '杭州' }, 名单: { type: 'list', default: '甲,乙' }, 备注: { type: 'text' } };
  assert.deepEqual(runVarsOf(specs, { 城市: '  ' }), { 城市: '杭州', 名单: ['甲', '乙'] });
  assert.deepEqual(runVarsOf(specs, { 城市: '宁波', 名单: '丙' }), { 城市: '宁波', 名单: ['丙'] });
});
