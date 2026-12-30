// other-1-26（2026-09-12 审查发现）：首响数据后端一直在收（日志「首响计时」三段），前端始终没有展示——
// 补上「消息页脚首响耗时」。闸：字段 + 三处计时接线 + 页脚渲染，一处都不能缺。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

test('other-1-26：首响耗时从计时到页脚的全链接线', () => {
  const conv = readFileSync(new URL('../src/utils/conversation.ts', import.meta.url), 'utf8');
  assert.ok(/firstDeltaMs\?: number/.test(conv), 'ViewMessage 必须有 firstDeltaMs 字段');

  const send = readFileSync(new URL('../src/utils/chatSend.ts', import.meta.url), 'utf8');
  const wireCount = (send.match(/firstDeltaMs === undefined/g) || []).length;
  assert.ok(wireCount >= 3, `三条发送路径的 onDelta 都要记首响（实际 ${wireCount} 处）`);
  const startCount = (send.match(/const sendStartMs = Date\.now\(\)/g) || []).length;
  assert.ok(startCount >= 3, `三条发送路径都要有计时起点（实际 ${startCount} 处）`);

  const thread = readFileSync(new URL('../src/components/chat/ChatThread.vue', import.meta.url), 'utf8');
  assert.ok(thread.includes('msg-ttft') && thread.includes('首响'), '页脚必须渲染首响耗时');
});
