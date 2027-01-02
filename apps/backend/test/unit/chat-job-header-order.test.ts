// stability-24 防线（2026-09-12 e2e 真机抓到）：X-OwlAgent-Job 响应头必须在 setSSE **之前**——
//   setSSE 里 flushHeaders() 一发，之后再 setHeader 会当场抛 ERR_HTTP_HEADERS_SENT、POST /api/chat 整个挂死
//   （气泡永远「等模型应答」、第二发被在飞标记卡死——发送链全断）。
// 源级闸的正当理由：这条是「两行代码的先后次序」接线，行为级已被 e2e（headless-send-flow）真跑覆盖；
//   这里再钉一道便宜的次序闸，让改路由的人在单测阶段就撞上、不必等 e2e。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../src/chat/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('stability-24·次序闸：X-OwlAgent-Job 响应头必须先于 setSSE（flushHeaders 后 setHeader 必炸）', () => {
  const headerIdx = src.indexOf("res.setHeader('X-OwlAgent-Job', jobId)");
  assert.ok(headerIdx > 0, '作业号响应头必须在（stability-24 的断流接回全靠它先到）');
  // 同一个路由处理函数里，这行之后最近的一次 setSSE 调用必须出现在它**之后**
  const sseIdx = src.indexOf("setSSE(res, 'job')", headerIdx);
  assert.ok(sseIdx > headerIdx, 'setSSE（内含 flushHeaders）必须排在 setHeader 之后——反过来会在 e2e 真机上把发送链挂死');
});

test('stability-24·首条 SSE 仍是 job 事件（事件通道零回归——响应头是加餐不是替代）', () => {
  assert.ok(src.includes("res.write(`data: ${JSON.stringify({ type: 'job', jobId, convId })}\\n\\n`)"), 'job 事件必须照旧首发');
});
