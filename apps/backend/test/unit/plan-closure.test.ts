// 运行收尾·计划终态收口（黑盒报告 OA-20260819-01·用户 2026-08-20）：
// 正文已完成、计划末步却永远 doing 转圈、计时一直涨——收尾（成功/失败/被停三态）时必须把计划落定终态：
// 已完成的照实保留，没收口的一律 unchecked「未完成·需核对」（绝不假装完成、也绝不无限旋转），并落 ended_at。
import { test } from 'node:test';
import assert from 'node:assert';
import { closePlanSnapshot, PLAN_UNCHECKED_STATUS, PLAN_UNCHECKED_NOTE } from '../../src/chat/plan-closure.js';

test('收口：doing/pending 一律落成 unchecked「未完成·需核对」，done/failed/skip 照实保留', () => {
  const ev = {
    type: 'coding_plan',
    kind: 'office',
    steps: [
      { text: '读原文档', status: 'done', note: '' },
      { text: '生成三份纪要', status: 'done', note: '3 份已生成' },
      { text: '读回成品核对后交付', status: 'doing', note: '', doing_since: 1700000000 },
      { text: '收尾汇报', status: 'pending', note: '' },
      { text: '中途放弃的尝试', status: 'skip', note: '' },
      { text: '失败的一步', status: 'failed', note: '接口 401' },
    ],
  };
  const closed = closePlanSnapshot(ev, 1700001000)!;
  assert.ok(closed, '有未收口步骤时必须产出收口快照');
  const steps = closed.steps as Array<Record<string, unknown>>;
  // 已完成的照实保留（绝不把真完成的改没）
  assert.equal(steps[0].status, 'done');
  assert.equal(steps[1].status, 'done');
  assert.equal(steps[1].note, '3 份已生成');
  // 没收尾的一律 unchecked（绝不假装完成、也绝不无限旋转）
  assert.equal(steps[2].status, PLAN_UNCHECKED_STATUS);
  assert.equal(steps[2].note, PLAN_UNCHECKED_NOTE, '没自带 note 的补「未完成·需核对」');
  assert.equal(steps[3].status, PLAN_UNCHECKED_STATUS);
  assert.equal(steps[3].note, PLAN_UNCHECKED_NOTE);
  // skip/failed 原样保留
  assert.equal(steps[4].status, 'skip');
  assert.equal(steps[5].status, 'failed');
  assert.equal(steps[5].note, '接口 401');
  // doing_since 被摘掉（前端「已 N 分钟」只对 doing 渲染，终态绝不重启计时）
  assert.ok(!('doing_since' in steps[2]), 'unchecked 步骤绝不留 doing_since');
  // ended_at 落定（前端计时冻结的依据）
  assert.equal(closed.ended_at, 1700001000);
  // kind 等其余字段原样透传
  assert.equal(closed.kind, 'office');
  // 原对象不被改动（纯函数）
  assert.equal(ev.steps[2].status, 'doing');
});

test('收口：自带 note 的步骤不覆盖（状态本身已传达「需核对」）', () => {
  const closed = closePlanSnapshot(
    { type: 'coding_plan', steps: [{ text: 'A', status: 'doing', note: '已生成 2/3 份', doing_since: 1 }] },
    100,
  )!;
  const steps = closed.steps as Array<Record<string, unknown>>;
  assert.equal(steps[0].status, 'unchecked');
  assert.equal(steps[0].note, '已生成 2/3 份', '原有进展说明要留住');
});

test('收口幂等：已带 ended_at 的快照不再动；全部已终态的快照只补 ended_at', () => {
  const already = { type: 'coding_plan', ended_at: 123, steps: [{ text: 'A', status: 'unchecked' }] };
  assert.equal(closePlanSnapshot(already, 999), null, '已收口过的快照不再动（重放/补写不叠加）');
  // 全部已终态（模型自己收好了尾）→ 不动步骤，只补 ended_at（冻结总耗时要它）
  const allDone = { type: 'coding_plan', steps: [{ text: 'A', status: 'done' }, { text: 'B', status: 'done' }] };
  const closed = closePlanSnapshot(allDone, 555)!;
  assert.ok(closed, '全终态也要补 ended_at（冻结总耗时显示）');
  assert.deepEqual(
    (closed.steps as Array<Record<string, unknown>>).map((s) => s.status),
    ['done', 'done'],
    '全完成的步骤一个标点都不动',
  );
  assert.equal(closed.ended_at, 555);
});

test('收口边界：非 coding_plan / 无 steps → null（绝不误产事件）', () => {
  assert.equal(closePlanSnapshot({ type: 'end' }, 1), null);
  assert.equal(closePlanSnapshot({ type: 'coding_plan' }, 1), null);
  assert.equal(closePlanSnapshot({ type: 'coding_plan', steps: 'bad' }, 1), null);
  assert.equal(closePlanSnapshot(null as unknown as Record<string, unknown>, 1), null);
});
