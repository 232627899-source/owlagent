// Z-01（2026-09-11 真机：快通道升级重跑把半截拒绝话术腰斩焊在成稿里）修复门禁：
//   引擎升级时发 turn_reset → 后端落库拼装作废已发正文 → 前端气泡清零重排。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { assembleAssistantReply } from '../../src/chat/delivery.js';

test('Z-01·行为：assembleAssistantReply 见到 turn_reset 就作废此前累的正文', () => {
  const lines = [
    JSON.stringify({ type: 'delta', text: '这活儿得真在您电脑上跑，我这一轮没法执' }),
    JSON.stringify({ type: 'turn_reset' }),
    JSON.stringify({ type: 'delta', text: '完整答复从这里开始。' }),
  ];
  const out = assembleAssistantReply(lines);
  assert.equal(out, '完整答复从这里开始。', 'turn_reset 前的半截绝不能留在成稿里');
  // 没升级的正常路径逐字节不变
  const normal = assembleAssistantReply([
    JSON.stringify({ type: 'delta', text: '你好' }),
    JSON.stringify({ type: 'delta', text: '，我在。' }),
  ]);
  assert.equal(normal, '你好，我在。', '无 turn_reset 时拼接行为逐字节不变');
  // 坏行/其它事件不受影响
  const mixed = assembleAssistantReply(['{坏行', JSON.stringify({ type: 'status', text: 'x' }), JSON.stringify({ type: 'delta', text: 'A' })]);
  assert.equal(mixed, 'A');
});

test('Z-01·源码闸：引擎升级时先 emit turn_reset 再发状态；后端/前端都接得住', () => {
  const cli = readFileSync(new URL('../../../../engine/owlagent_engine/cli_chat.py', import.meta.url), 'utf8');
  const markIdx = cli.indexOf('FAST_LANE_ESCALATION_MARK');
  assert.ok(markIdx > 0);
  const resetIdx = cli.indexOf('"type": "turn_reset"');
  assert.ok(resetIdx > 0, 'cli_chat 升级时必须 emit turn_reset');
  const statusIdx = cli.indexOf('已自动切换、正在重新处理');
  assert.ok(resetIdx < statusIdx, 'turn_reset 必须先于状态行发出（先作废半截再解释）');

  const jobsSrc = readFileSync(new URL('../../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.ok(jobsSrc.includes('this.emit(job, line)'), '主路径兜底转发必须在（turn_reset 经它进 job.lines）');

  const apiSrc = readFileSync(new URL('../../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(apiSrc.includes("obj.type === 'turn_reset'"), '前端 SSE 分发必须认 turn_reset');
  assert.ok(apiSrc.includes('onTurnReset'), '前端必须有 onTurnReset 处理器接口');

  const sendSrc = readFileSync(new URL('../../../frontend/src/utils/chatSend.ts', import.meta.url), 'utf8');
  const resetCount = (sendSrc.match(/onTurnReset/g) || []).length;
  assert.ok(resetCount >= 3, `chatSend 三个发送路径都要接 onTurnReset（实际 ${resetCount} 处）`);

  const bufSrc = readFileSync(new URL('../../../frontend/src/utils/streamingText.ts', import.meta.url), 'utf8');
  assert.ok(bufSrc.includes('clear(): void'), 'StreamingTextBuffer 必须有 clear()（丢弃未刷缓冲）');
});

test('超时落库保留提问和半截结果的中断标记，不把内部错误伪装成模型回答', () => {
  const error = (reason?: string) => JSON.stringify({ type: 'error', interrupted: true, reason, error: 'private/debug/secret' });
  const partial = JSON.stringify({ type: 'delta', text: '收到设备 23 台' });
  const timeout = error('model_idle');
  const notice = assembleAssistantReply([timeout], true);
  assert.match(notice, /等待模型响应超时.*本轮未完成/);
  assert.doesNotMatch(notice, /secret/);
  assert.equal(assembleAssistantReply([partial, timeout, error()], true), '收到设备 23 台\n\n' + notice);
  assert.equal(assembleAssistantReply([partial, timeout]), '收到设备 23 台');
  assert.equal(assembleAssistantReply([timeout, '{"type":"turn_reset"}', partial], true), '收到设备 23 台');
  assert.match(assembleAssistantReply([error('no_progress')], true), /长时间没有进展/);
  assert.match(assembleAssistantReply([error('unknown')], true), /处理程序中途退出/);
  assert.equal(assembleAssistantReply(['{"type":"error","error":"secret"}'], true), '');
});
