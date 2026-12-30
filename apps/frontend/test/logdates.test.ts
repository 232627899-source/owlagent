/* 运行日志「按天看」的日期逻辑（2026-09-20 用户：「可以选择任何日期，点选年月日，就像电脑系统的日期选择一样」）。
   一排日期按钮换成系统原生的日期选择器之后，「哪天有日志 / 前后一天是哪天 / 挑到空档怎么办」全下沉到
   src/utils/logdates.ts，这里**真跑**它——不扫任何源码文本。 */
import test from 'node:test';
import assert from 'node:assert';
import { logDateOf, dayKey, logDates, stepDate, nearestDate, noLogNote } from '../src/utils/logdates';

test('文件名取日期：只认 app-YYYY-MM-DD.log，认不出一律空串（绝不猜）', () => {
  assert.strictEqual(logDateOf('app-2026-09-20.log'), '2026-09-20');
  assert.strictEqual(logDateOf('logs/app-2026-01-02.log'), '2026-01-02');
  assert.strictEqual(logDateOf('app-2026-09-20.log.gz'), '');
  // 只认 app- 这一种命名，和后端那份白名单（logs/store.ts 的 FILE_RE）是同一个口径——
  // 后端对外只暴露 app-日期.log，这边跟着认，绝不各认各的。
  assert.strictEqual(logDateOf('engine-2026-09-20.log'), '');
  assert.strictEqual(logDateOf('backend.log'), '');
  assert.strictEqual(logDateOf(''), '');
});

test('「今天」按本机时区算：东八区半夜绝不算成昨天（用 UTC 就会差一天）', () => {
  // 本机时区的 2026-09-20 00:30（东八区时＝UTC 前一天 16:30）——toISOString 会给出 2026-09-19。
  const midnightish = new Date(2026, 8, 20, 0, 30, 0);
  assert.strictEqual(dayKey(midnightish), '2026-09-20');
  assert.strictEqual(dayKey(new Date(2026, 0, 2, 23, 59, 0)), '2026-01-02', '月/日都要补零');
  assert.strictEqual(dayKey(new Date(2026, 11, 31, 12, 0, 0)), '2026-12-31');
});

test('有日志的日期：升序、去重、认不出的丢掉', () => {
  const got = logDates(['app-2026-09-18.log', 'app-2026-09-20.log', 'readme.txt', 'app-2026-09-18.log', 'app-2026-09-19.log']);
  assert.deepStrictEqual(got, ['2026-09-18', '2026-09-19', '2026-09-20']);
  assert.deepStrictEqual(logDates([]), []);
});

test('前后一天：跳过中间没日志的空档，到头了返回空串', () => {
  const ds = ['2026-09-10', '2026-09-15', '2026-09-20'];
  assert.strictEqual(stepDate(ds, '2026-09-20', -1), '2026-09-15', '往前跳过 16~19 这几天空档');
  assert.strictEqual(stepDate(ds, '2026-09-10', 1), '2026-09-15');
  assert.strictEqual(stepDate(ds, '2026-09-20', 1), '', '已经是最新的一天：再往后没有了');
  assert.strictEqual(stepDate(ds, '2026-09-10', -1), '', '已经是最早的一天：再往前没有了');
  // 当前停在一个空档上（刚在日历里挑了个没日志的日子）：往那个方向找最近的一天
  assert.strictEqual(stepDate(ds, '2026-09-17', -1), '2026-09-15');
  assert.strictEqual(stepDate(ds, '2026-09-17', 1), '2026-09-20');
  assert.strictEqual(stepDate([], '2026-09-17', 1), '');
});

test('挑到空档：给出最近那天（一样近取更早的），并如实说这天没有日志', () => {
  const ds = ['2026-09-10', '2026-09-15', '2026-09-20'];
  assert.strictEqual(nearestDate(ds, '2026-09-16'), '2026-09-15');
  assert.strictEqual(nearestDate(ds, '2026-09-19'), '2026-09-20');
  assert.strictEqual(nearestDate(ds, '2026-09-17'), '2026-09-15', '一样近（都差 2 天）取更早的那天');
  assert.strictEqual(nearestDate(ds, '2025-01-01'), '2026-09-10', '比最早还早：给最早那天');
  assert.strictEqual(nearestDate([], '2026-09-17'), '', '一天日志都没有：空串，绝不编一个日期出来');
  const note = noLogNote('2026-09-17');
  assert.ok(note.includes('2026-09-17'), '话里必须带着你挑的那天');
  assert.ok(note.includes('没有运行日志'), '必须直说那天没有日志，绝不悄悄换一天冒充');
});
