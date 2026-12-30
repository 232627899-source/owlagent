// ★T98 落盘主线程停顿计时（升级方案 2026-09-04·会话库分片的前置基线）：
//   全后端 95 处落盘都汇流到 core/safe-store，那里逐次调 record()，这里按天聚合出 {n, max, p95, convBytes}。
//   本门禁钉死聚合口径（p95/max/n 正确、跨天分桶、环形 30 天、降采样不失真）与告警纪律（阈值命中每天只喊一次）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  record,
  recordConvBytes,
  report,
  resetPersistTiming,
  persistWarnMs,
  PERSIST_WARN_MS_DEFAULT,
  SHARD_TRIGGER,
  type PersistSample,
} from '../../src/core/persist-timing.js';

/** 造一笔样本（只有 totalMs 参与 p95/max；其余字段照真实形态填）。 */
function sample(totalMs: number, over: Partial<PersistSample> = {}): PersistSample {
  return { file: 'x.json', bytes: 100, stringifyMs: 0, writeMs: 0, renameMs: 0, totalMs, ...over };
}

/** 抓一段 stderr（WARN 走 stderr）：照 logger-error.test.ts 的范式，try/finally 必还原。 */
function captureStderr(body: () => void): string {
  let captured = '';
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string): boolean => {
    captured += String(s);
    return true;
  };
  try {
    body();
  } finally {
    (process.stderr as unknown as { write: typeof orig }).write = orig;
  }
  return captured;
}

const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

test('T98 聚合口径：100 条样本 → n/max/p95 正确（p95 取升序第 ceil(0.95n) 条）', () => {
  resetPersistTiming();
  for (let i = 1; i <= 100; i++) record(sample(i));
  const rows = report();
  assert.equal(rows.length, 1, '同一天只有一个桶');
  assert.equal(rows[0].n, 100, 'n＝全量样本数');
  assert.equal(rows[0].max, 100, 'max＝最大停顿');
  assert.equal(rows[0].p95, 95, 'p95＝升序第 95 条');
});

test('T98 跨天分桶：昨天/今天各自成桶，报表按日期升序', () => {
  resetPersistTiming();
  const now = Date.now();
  record(sample(10), now);
  record(sample(20), now - 86_400_000);
  const rows = report();
  assert.equal(rows.length, 2, '两天两个桶');
  assert.notEqual(rows[0].day, rows[1].day, '按天键必须不同');
  assert.ok(rows[0].day < rows[1].day, '报表按日期升序（补零后字典序即时间序）');
  assert.equal(rows[0].n, 1);
  assert.equal(rows[1].n, 1);
});

test('T98 分片立项告警（p95 路径）：命中当天只喊一次，且带 hit/p95Ms', () => {
  resetPersistTiming();
  const first = captureStderr(() => {
    for (let i = 0; i < 30; i++) record(sample(250));
  });
  assert.equal(countOf(first, '已达会话库分片立项条件'), 1, '命中当天恰好告警 1 次（绝不刷屏）');
  assert.match(first, /"hit":"落盘停顿 p95"/, '必须注明命中的是 p95 口径');
  assert.match(first, /"p95Ms":250/, '必须带实测 p95');
  const again = captureStderr(() => {
    for (let i = 0; i < 30; i++) record(sample(250));
  });
  assert.equal(countOf(again, '已达会话库分片立项条件'), 0, '同一天再命中不再重复告警');
});

test('T98 分片立项告警（体量路径）：会话库 >40MB 当天只喊一次，convBytes 按天记账', () => {
  resetPersistTiming();
  const first = captureStderr(() => recordConvBytes(41 * 1024 * 1024));
  assert.equal(countOf(first, '已达会话库分片立项条件'), 1, '体量命中告警 1 次');
  assert.match(first, /"hit":"会话库体量"/, '必须注明命中的是体量口径');
  const again = captureStderr(() => recordConvBytes(42 * 1024 * 1024));
  assert.equal(countOf(again, '已达会话库分片立项条件'), 0, '同一天不再重复告警');
  assert.equal(report()[0].convBytes, 42 * 1024 * 1024, 'convBytes 取当天最大值（盘上真实体量）');
});

test('T98 未达阈值绝不告警（p95 199ms / 体量 39MB 都不喊）', () => {
  resetPersistTiming();
  const out = captureStderr(() => {
    for (let i = 0; i < 30; i++) record(sample(199));
    recordConvBytes(39 * 1024 * 1024);
  });
  assert.equal(countOf(out, '已达会话库分片立项条件'), 0, '没到阈值一声不吭（绝不制造假警报）');
});

test('T98 降采样不失真：6000 条 → n 计全量、max 准、p95 仍在合理区间（内存封顶）', () => {
  resetPersistTiming();
  captureStderr(() => {
    for (let i = 1; i <= 6000; i++) record(sample(i)); // 途中必然命中 p95 阈值告警一次——收进捕获里，别污染测试输出
  });
  const row = report()[0];
  assert.equal(row.n, 6000, '全量计数绝不因降采样缩水');
  assert.equal(row.max, 6000, 'max 走独立字段，永远是真最大值');
  assert.ok(row.p95 >= 5300 && row.p95 <= 6000, `蓄水池抽样的 p95 应落在合理区间（实得 ${row.p95}）`);
});

test('T98 环形保留 30 天：写 40 天只留最近 30 天', () => {
  resetPersistTiming();
  const base = Date.now();
  for (let i = 0; i < 40; i++) record(sample(1), base - i * 86_400_000);
  const rows = report();
  assert.equal(rows.length, 30, '只保留最近 30 天（内存封顶）');
  const oldest = new Date(base - 39 * 86_400_000 + 8 * 3600_000).toISOString().slice(0, 10);
  assert.ok(!rows.some((r) => r.day === oldest), '最老的那天已被环形淘汰');
});

test('T98 阈值常量与配置项钉死；坏参数一律不抛（埋点绝不连累落盘）', () => {
  assert.equal(SHARD_TRIGGER.convBytes, 40 * 1024 * 1024, '分片立项体量阈值＝40MB');
  assert.equal(SHARD_TRIGGER.p95Ms, 200, '分片立项停顿阈值＝p95 200ms');
  assert.equal(persistWarnMs(), PERSIST_WARN_MS_DEFAULT, '默认「落盘停顿」阈值 20ms');
  const old = process.env.OWLAGENT_PERSIST_WARN_MS;
  try {
    process.env.OWLAGENT_PERSIST_WARN_MS = '5';
    assert.equal(persistWarnMs(), 5, '环境变量可热调阈值');
    process.env.OWLAGENT_PERSIST_WARN_MS = 'abc';
    assert.equal(persistWarnMs(), PERSIST_WARN_MS_DEFAULT, '非法值回落默认（绝不因配置写错就不告警）');
  } finally {
    if (old === undefined) delete process.env.OWLAGENT_PERSIST_WARN_MS;
    else process.env.OWLAGENT_PERSIST_WARN_MS = old;
  }
  resetPersistTiming();
  assert.doesNotThrow(() => record({} as unknown as PersistSample), '坏样本绝不抛（埋点岔子不许连累写盘）');
  assert.doesNotThrow(() => recordConvBytes(Number.NaN), 'NaN 体量绝不抛');
  assert.equal(report()[0].max, 0, '坏样本按 0 计入，绝不污染 max');
});
