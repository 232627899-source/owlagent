/* 2026-10-21（目标：任务没做完就停）：服务端自动续跑的纯判定与历史拼装。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldServerAutoContinue, serverContinuationText, openPlanStepsFromLines, planOpenFromStored, withContinuation, countToolCallsSince, userAskedToStop, payloadChars, isTransientEngineError, errorLinesText, openStepsOfPlan, isRecoverableRestart } from '../../src/chat/auto-continue.js';

test('该不该续：有计划未完成 + 没到 3 轮 → 续；其余一律不续', () => {
  assert.equal(shouldServerAutoContinue({ openSteps: 2, rounds: 0 }), true);
  assert.equal(shouldServerAutoContinue({ openSteps: 2, rounds: 2 }), true);
  assert.equal(shouldServerAutoContinue({ openSteps: 2, rounds: 3 }), false, '到上限就停');
  assert.equal(shouldServerAutoContinue({ openSteps: 0, rounds: 0 }), false, '做完了就正常收尾');
  assert.equal(shouldServerAutoContinue({ openSteps: 1, rounds: 0, maxRounds: 1 }), true, '上限 1：第一轮仍允许');
  assert.equal(shouldServerAutoContinue({ openSteps: 1, rounds: 1, maxRounds: 1 }), false, '可配更小的上限（用尽即停）');
});

test('从事件流里取最后一份计划数未完成步（认 doing/pending/unchecked/空；done/failed/skipped 不算）', () => {
  const lines = [
    JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'doing' }] }),
    '{"type":"delta","text":"中间正文"}',
    JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'unchecked' }, { status: 'pending' }, { status: 'failed' }, { status: 'skipped' }] }),
  ];
  assert.equal(openPlanStepsFromLines(lines), 2, '只认最后一份计划');
  assert.equal(openPlanStepsFromLines([]), 0);
  assert.equal(openPlanStepsFromLines(['坏行', '{"type":"coding_plan","steps":[]}']), 0);
});

test('续跑历史：原 messages + 上一轮助手正文 + 续跑指令（不乱序、不改原数组）', () => {
  const base = [{ role: 'user', content: '把 40 张图做完' }];
  const out = withContinuation(base, '已完成 30 张，我继续', serverContinuationText(2));
  assert.equal(out.length, 3);
  assert.equal(out[1].role, 'assistant');
  assert.equal(out[2].role, 'user');
  assert.ok(out[2].content.includes('2/3'), '指令里带轮次');
  assert.ok(out[2].content.includes('一小批'), '指令里要求小批推进');
  assert.equal(base.length, 1, '原数组不动');
  const noAssistant = withContinuation(base, '   ', serverContinuationText(1));
  assert.equal(noAssistant.length, 2, '没有正文就不塞空的助手消息');
});

test('跨作业：本轮流里没有计划事件时，从会话里存的那份数未完成步（取最后一条带计划的助手消息）', () => {
  const msgs = [
    { role: 'assistant', codingPlan: [{ status: 'done' }, { status: 'done' }] },
    { role: 'user' },
    { role: 'assistant', codingPlan: [{ status: 'done' }, { status: 'doing' }, { status: 'pending' }] },
    { role: 'assistant' }, // 最后一条助手没有计划：要往前找，不能当成 0
  ];
  assert.equal(planOpenFromStored(msgs), 2);
  assert.equal(planOpenFromStored([]), 0);
  assert.equal(planOpenFromStored(undefined), 0);
  assert.equal(planOpenFromStored([{ role: 'assistant' }]), 0);
});

test('空转闸：从 mark 起数工具调用（只数 tool，不数 delta/status）', () => {
  const lines = [
    JSON.stringify({ type: 'tool', name: 'a' }),
    JSON.stringify({ type: 'delta', text: '收到' }),
    JSON.stringify({ type: 'status', text: '正在搜索文件…' }),
    JSON.stringify({ type: 'tool', name: 'b' }),
  ];
  assert.equal(countToolCallsSince(lines, 0), 2);
  assert.equal(countToolCallsSince(lines, 2), 1, '只数 mark 之后的');
  assert.equal(countToolCallsSince([], 0), 0);
  assert.equal(countToolCallsSince(lines, 99), 0, 'mark 越界按 0');
});

test('用户喊停：只认明确的收束语；长文里的只言片语不算（绝不靠猜）', () => {
  for (const t of ['先这样', '就到这里吧', '先到这', '别做了', '不用做了', '停止吧', '到此为止']) {
    assert.equal(userAskedToStop(t), true, t + ' 应判为收束');
  }
  assert.equal(userAskedToStop('继续'), false);
  assert.equal(userAskedToStop('把剩下的做完'), false);
  assert.equal(userAskedToStop(''), false);
  assert.equal(userAskedToStop(undefined), false);
  assert.equal(userAskedToStop('x'.repeat(300) + '先这样'), false, '长文里的只言片语不算');
});

test('量 payload：纯文本与分段（多模态）都算上，非字符串忽略', () => {
  assert.equal(payloadChars([{ content: 'abc' }, { content: 'de' }]), 5);
  assert.equal(payloadChars([{ content: [{ type: 'text', text: 'abcd' }, { type: 'image', url: 'x' }] }]), 4);
  assert.equal(payloadChars([]), 0);
  assert.equal(payloadChars(undefined), 0);
});

test('临时错误判据：网关/传输层才算，权限与工具拒绝绝不算（宁可报错，不装没事）', () => {
  for (const t of ['HTTP 502 Bad Gateway', 'socket hang up', 'ECONNRESET 连接被重置', 'request timed out', 'fetch failed']) {
    assert.equal(isTransientEngineError(t), true, t + ' 应判为临时');
  }
  for (const t of ['没有权限执行该命令', '用户拒绝了这个操作', '参数不合法：path 必填', '']) {
    assert.equal(isTransientEngineError(t), false, t + ' 不该判成临时');
  }
});

test('错误行提取：只认带 error 的 JSON 行，非 JSON 与别的类型一律忽略', () => {
  const lines = [
    JSON.stringify({ type: 'delta', text: 'error 这个词在正文里' }),
    JSON.stringify({ type: 'error', error: 'HTTP 502' }),
    'plain text line with error',
    JSON.stringify({ type: 'error', error: '权限不足' }),
  ];
  assert.deepEqual(errorLinesText(lines), ['HTTP 502', '权限不足']);
  assert.deepEqual(errorLinesText([]), []);
});

test('通道侧数计划：doing/pending/unchecked/空 都算没做完，done/failed/skipped 不算', () => {
  assert.equal(openStepsOfPlan([{ status: 'done' }, { status: 'pending' }, { status: 'doing' }, { status: 'skipped' }]), 2);
  assert.equal(openStepsOfPlan([{ status: 'done' }, { status: 'failed' }]), 0);
  assert.equal(openStepsOfPlan([{ text: '无状态' } as { status?: string }]), 1);
  assert.equal(openStepsOfPlan(undefined), 0);
});

test('整轮重来判据：退出码 75 或流里出现过 recoverable_restart 才算', () => {
  assert.equal(isRecoverableRestart([], 75), true, 'EX_TEMPFAIL 退出码');
  assert.equal(isRecoverableRestart([JSON.stringify({ type: 'delta', text: 'x' })], 0), false, '正常结束');
  assert.equal(isRecoverableRestart([JSON.stringify({ type: 'recoverable_restart', error: '挂死' })], null), true, '事件痕迹');
  assert.equal(isRecoverableRestart([], null), false);
});

test('引擎缩进和字段顺序不影响判断，引用的事件或用户正文不能触发重发', () => {
  const quote = JSON.stringify({ type: 'delta', text: '接口文档举例：recoverable_restart', example: { type: 'tool' } });
  const padded = '{ "name": "read_file", "type": "tool" }';
  assert.equal(countToolCallsSince([padded, quote], 0), 1);
  assert.equal(countToolCallsSince([quote], 0), 0);
  assert.equal(countToolCallsSince([padded], 0), 1);
  assert.equal(isRecoverableRestart([quote], 0), false);
  assert.equal(isRecoverableRestart(['{"type":"recoverable_restart"'], null), false);
  assert.equal(isRecoverableRestart(['{"note":"a","type": "recoverable_restart"}'], null), true);
});

test('繁體的結束要求會阻止下一輪，不誤判引文、示例或繼續要求', () => {
  for (const text of ['請先到這裡', '先這樣吧', '請先暫停', '終止任務', '請停止執行', '請停止目前的任務']) {
    assert.equal(userAskedToStop(text), true, text);
  }
  for (const text of ['繼續', '把「到此為止」翻譯成英文', '請勿停止', '別停止，繼續工作', '先把工作整理好']) {
    assert.equal(userAskedToStop(text), false, text);
  }
});
