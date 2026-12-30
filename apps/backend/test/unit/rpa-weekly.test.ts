/** RPA 使用周报文本·单测：真计量排版（有账/没账/失败原因/TOP3）——绝不编造数字。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWeeklyText, type WeeklyStats } from '../../src/rpa/weekly.js';

test('没运行时如实说没账', () => {
  const t = buildWeeklyText({ total: 0, start: 1755302400000, end: 1755907200000 });
  assert.ok(t.includes('上周没有 RPA 运行记录'));
});

test('有账时五要素齐全：次数/成功率/TOP/失败最多+原因/识图', () => {
  const s: WeeklyStats = {
    start: 1755302400000, end: 1755907200000,
    total: 10, ok: 7, failed: 3, other: 0, success_rate: 70, vision_calls: 12,
    top: [{ name: '查库存', count: 6, ok: 5 }, { name: '出日报', count: 4, ok: 2 }],
    most_failed: { name: '出日报', count: 2, reason: '校验失败：期望「好」实际「坏」' },
  };
  const t = buildWeeklyText(s);
  assert.ok(t.includes('运行 10 次'));
  assert.ok(t.includes('成功 7'));
  assert.ok(t.includes('成功率 70%'));
  assert.ok(t.includes('识图调用 12 次'));
  assert.ok(t.includes('1.查库存（6 次·成 5）'));
  assert.ok(t.includes('失败最多：「出日报」败 2 次'));
  assert.ok(t.includes('校验失败'));
});

// 2026-08-20 黑盒 OA-20260819-04：周报标题「8月10日～8月17日」把周一到周日写成 8 天——
// end 是半开窗口的本周一零点，展示端必须减一天显示上周日。参数化钉死周一/周三/周日+跨月。
test('周报标题区间＝上周日收尾（参数化：周三/周日/周一/跨月）', () => {
  // 引擎窗口口径：start=上周一00:00、end=本周一00:00（epoch ms，本地时区）。
  // 时刻一律用「本地时区构造」（年月日时分直给）：用例标签（周一/周日…）在任何时区的机器上都成立——
  // 原先钉 +08:00 时刻，机器时区一换（2026-09-03 实证 UTC-8）「周一 08:00」就滑成当地周日、窗口翻上一周。
  const cases: Array<[Date, string]> = [
    [new Date(2026, 7, 19, 12), '8月10日～8月16日'],  // 周三（黑盒实证日）
    [new Date(2026, 7, 23, 8), '8月10日～8月16日'],   // 周日
    [new Date(2026, 7, 24, 8), '8月17日～8月23日'],   // 周一
    [new Date(2026, 8, 2, 12), '8月24日～8月30日'],   // 跨月（周三）
  ];
  for (const [now, expectRange] of cases) {
    // 复刻引擎 _week_window 的本地时区算法（node 进程的本地时区）
    const d = now;
    const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime();
    const start = monday - 7 * 86400000;
    const text = buildWeeklyText({ start, end: monday, total: 1, ok: 1, failed: 0 });
    assert.ok(text.includes(expectRange), `now=${now.toISOString()} 期望「${expectRange}」，实得「${text.split('：')[0]}」`);
  }
});

test('空账简报的结束日同样减一天', () => {
  const d = new Date(2026, 7, 19, 12); // 本地构造（周三）——时区无关，同上
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime();
  const text = buildWeeklyText({ start: monday - 7 * 86400000, end: monday, total: 0 });
  assert.ok(text.includes('8月10日～8月16日'));
  assert.ok(text.includes('上周没有'));
});
