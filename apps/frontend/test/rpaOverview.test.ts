// 离线回归测试：utils/rpaOverview.ts（2026-09-10 从 RpaPanel.vue 拆出的概览/日历/链路图聚合）——
// 顶部一行统计、月历格子（周一开头·前后补空）、今日卡片+近 14 天趋势+最常跑的 5 个、链路连线。
// 口径逐条钉死：14 天窗口之外不硬凑、老账缺字段按没有计、断链如实画、成环不许死循环。
import { test } from 'node:test';
import assert from 'node:assert';
import {
  overviewStatsOf, buildCalCells, summarizeOverview, ovTrendMaxOf, buildChainLines,
} from '../src/utils/rpaOverview';

test('顶部统计：一个都没跑过就只报总数，不硬凑一行 0', () => {
  assert.equal(overviewStatsOf([]), '共 0 个流程');
  assert.equal(overviewStatsOf([{}, {}]), '共 2 个流程');
  const s = overviewStatsOf([
    { last_run: { status: 'succeeded' } }, { last_run: { status: 'failed' } },
    { last_run: { status: 'waiting' } }, { last_run: { status: 'running' } }, {},
  ]);
  assert.match(s, /共 5 个流程/);
  assert.match(s, /上次执行：✓1 ✗1 ⏸1/);
});

test('月历：周一开头、月首补空、末尾补到整周、每格带条数', () => {
  // 2026-09-01 是周二 → 前面补 1 个空；9 月 30 天 → 1 + 30 = 31，补到 35
  const cells = buildCalCells(new Date(2026, 8, 15), { '2026-09-03': [{}, {}], '2026-09-20': [{}] });
  assert.equal(cells.length, 35);
  assert.equal(cells[0], null, '9/1 是周二，前面该有一个空格');
  assert.deepEqual(cells[1], { date: '2026-09-01', day: 1, count: 0 });
  assert.deepEqual(cells[3], { date: '2026-09-03', day: 3, count: 2 });
  assert.equal(cells.filter((c) => c && c.day === 30).length, 1, '9 月有 30 天');
  assert.equal(cells[34], null, '末尾补到整周');
});

test('月历：周一开头的边界——2026-02-01 是周日，前面该补满 6 个空', () => {
  const cells = buildCalCells(new Date(2026, 1, 10), {});
  assert.equal(cells.slice(0, 6).every((c) => c === null), true);
  assert.deepEqual(cells[6], { date: '2026-02-01', day: 1, count: 0 });
});

const NOW = new Date(2026, 8, 10, 12, 0); // 固定「今天」＝2026-09-10
const at = (dayOffset: number, h = 10): number => {
  const d = new Date(NOW.getTime()); d.setDate(d.getDate() - dayOffset); d.setHours(h, 0, 0, 0);
  return d.getTime();
};

test('概览·今日卡片：只算今天的账，缺 duration_ms/vision_calls 的老账按 0 计', () => {
  const sum = summarizeOverview([
    { status: 'succeeded', started_at: at(0), duration_ms: 1000, vision_calls: 2 },
    { status: 'failed', started_at: at(0) },
    { status: 'waiting', started_at: at(0), duration_ms: 500 },
    { status: 'succeeded', started_at: at(1), duration_ms: 9999 }, // 昨天，不进今日卡片
    { status: 'succeeded' }, // 没有开始时刻，一律不算
  ], NOW);
  assert.deepEqual(sum.today, { count: 3, ok: 1, fail: 1, totalMs: 1500, vision: 2 });
});

test('概览·趋势：恰好 14 天且今天在最后；窗口之外的账不硬凑进来', () => {
  const sum = summarizeOverview([
    { status: 'succeeded', started_at: at(0) },
    { status: 'failed', started_at: at(0) },
    { status: 'succeeded', started_at: at(13) },
    { status: 'failed', started_at: at(14) }, // 第 15 天，窗口之外
    { status: 'failed', started_at: at(400) },
  ], NOW);
  assert.equal(sum.trend.length, 14);
  assert.equal(sum.trend[13].date, '2026-09-10');
  assert.deepEqual({ total: sum.trend[13].total, fail: sum.trend[13].fail }, { total: 2, fail: 1 });
  assert.equal(sum.trend[0].total, 1, '第 14 天前那条要落进第一格');
  assert.equal(sum.trend.reduce((n, d) => n + d.total, 0), 3, '窗口外的两条一条都不许混进来');
  assert.match(sum.trend[13].label, /^9\/10$/);
});

test('概览·最常跑：按次数降序取前 5，lastOk 取按时刻排完的最后一条', () => {
  const runs = [
    { flow_name: 'A', status: 'succeeded', started_at: at(3) },
    { flow_name: 'A', status: 'failed', started_at: at(1) }, // A 的最近一次＝失败
    { flow_name: 'A', status: 'succeeded', started_at: at(2) },
    { flow_name: 'B', status: 'succeeded', started_at: at(1) },
    { status: 'succeeded', started_at: at(1) }, // 没名字 → （未命名）
  ];
  const sum = summarizeOverview(runs, NOW);
  assert.equal(sum.top[0].name, 'A');
  assert.equal(sum.top[0].count, 3);
  assert.equal(sum.top[0].lastOk, false, '最近一次失败');
  assert.equal(sum.top.find((x) => x.name === 'B')?.lastOk, true);
  assert.ok(sum.top.some((x) => x.name === '（未命名）'));
});

test('概览·最常跑：超过 5 个只留前 5', () => {
  const runs = Array.from({ length: 8 }, (_, i) => Array.from({ length: 8 - i }, () => ({
    flow_name: 'F' + i, status: 'succeeded', started_at: at(1),
  }))).flat();
  const sum = summarizeOverview(runs, NOW);
  assert.equal(sum.top.length, 5);
  assert.deepEqual(sum.top.map((x) => x.name), ['F0', 'F1', 'F2', 'F3', 'F4']);
});

test('趋势柱基准：全零也至少是 1（不许除以 0）', () => {
  assert.equal(ovTrendMaxOf([]), 1);
  assert.equal(ovTrendMaxOf([{ total: 0 }, { total: 0 }]), 1);
  assert.equal(ovTrendMaxOf([{ total: 3 }, { total: 7 }]), 7);
});

test('链路图：从链头起走成一条线，没设链的流程整个不出现', () => {
  const lines = buildChainLines([
    { id: 'a', on_success_flow: 'b' },
    { id: 'b', on_success_flow: 'c' },
    { id: 'c' },
    { id: 'lonely' },
  ]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].id, 'a');
  assert.deepEqual(lines[0].nodes.map((n) => n.flow?.id), ['a', 'b', 'c']);
});

test('链路图：目标流程被删就如实补一个断链节点', () => {
  const lines = buildChainLines([{ id: 'a', on_success_flow: '已删掉的' }]);
  assert.equal(lines[0].nodes.length, 2);
  assert.equal(lines[0].nodes[0].flow?.id, 'a');
  assert.equal(lines[0].nodes[1].broken, true);
  assert.equal(lines[0].nodes[1].flow, undefined);
});

test('链路图：纯环没有链头，靠兜底补画且绝不死循环', () => {
  const lines = buildChainLines([
    { id: 'x', on_success_flow: 'y' },
    { id: 'y', on_success_flow: 'x' },
  ]);
  assert.equal(lines.length, 1, '环里两个互为目标，第一趟一条都画不出，靠第二趟补一条');
  assert.deepEqual(lines[0].nodes.map((n) => n.flow?.id), ['x', 'y']);
});
