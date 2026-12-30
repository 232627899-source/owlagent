// frontend-u-09（2026-09-11 审查发现）：点「停止」的回复气泡上看不出被停过——修复闸：
//   持久化标记字段 + 三处生成收尾都接线 + 气泡角标渲染。
// 源级闸的正当理由：这条链是「三个收尾点都写同一个标记」的接线完整性，行为级要起整条 SSE 流；
// 钉的是接线在不在，与既有文本闸同型。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

test('frontend-u-09：已停止标记三层接线全在', () => {
  const conv = readFileSync(new URL('../src/utils/conversation.ts', import.meta.url), 'utf8');
  assert.ok(/stoppedByUser\?: boolean/.test(conv), 'ViewMessage 必须有持久化标记 stoppedByUser');

  const send = readFileSync(new URL('../src/utils/chatSend.ts', import.meta.url), 'utf8');
  const wireCount = (send.match(/stoppedByUser = true/g) || []).length;
  assert.ok(wireCount >= 3, `三处生成收尾（onDone）都要接线（实际 ${wireCount} 处）`);
  assert.ok(send.includes('stoppedConvs.has('), '收尾必须读停止账（stoppedConvs）判这条是不是被截停的');

  const thread = readFileSync(new URL('../src/components/chat/ChatThread.vue', import.meta.url), 'utf8');
  assert.ok(thread.includes('stopped-badge') && thread.includes('已停止'), '气泡必须有「已停止」角标');
  assert.ok(thread.includes('.stopped-badge{'), '角标样式必须定义');
});
