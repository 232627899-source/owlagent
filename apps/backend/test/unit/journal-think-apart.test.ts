// 会话日志里思考过程与正文分开放（2026-09-27 云端自检 F-11：turn.completed 的 text 里「<think>Let me start…</think>正文」连在一起，
//   搜日志满屏英文思考；长思考还会把真正的回答挤出 6 万字的封顶）。钉死：
//   ① text 只留给用户看的正文；思考过程一个字不丢，放进 think；
//   ② 没有思考块时逐字节照旧（没有 think 这一项）；
//   ③ 长思考不再挤掉正文：各自封顶。
import test from 'node:test';
import assert from 'node:assert/strict';
import { turnCompletedRecord } from '../../src/chat/job-usage.js';

const delta = (text: string) => JSON.stringify({ type: 'delta', text });

test('思考过程单独放进 think，正文只留回答', () => {
  const r = turnCompletedRecord([delta('<think>Let me start by understanding the task.'), delta('</think>'), delta('自检已完成，共发现 3 处问题。')]);
  assert.equal(r.text, '自检已完成，共发现 3 处问题。');
  assert.equal(r.think, 'Let me start by understanding the task.');
  assert.equal(r.truncated, false);
});

test('没有思考块：逐字节照旧、没有 think', () => {
  const r = turnCompletedRecord([delta('你好，'), delta('已生成文件。')]);
  assert.equal(r.text, '你好，已生成文件。');
  assert.equal('think' in r, false);
});

test('很长的思考不再把正文挤出封顶', () => {
  const r = turnCompletedRecord([delta('<think>' + '想'.repeat(70_000) + '</think>'), delta('这是真正的回答。')]);
  assert.equal(r.text, '这是真正的回答。');
  assert.equal(r.think?.length, 60_000);
  assert.equal(r.thinkTruncated, true);
});
