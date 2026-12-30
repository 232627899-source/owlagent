/* 2026-10-20：PUT 整表替换时「服务端独有」的助手消息要能被数出来（只留痕、不改行为）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { serverOnlyMessages } from '../../src/chat/conversations.js';

test('服务端有、本地这版没有的助手消息（按 jobId）要被识别出来', () => {
  const prev = [
    { role: 'user', content: '问' },
    { role: 'assistant', content: '答一', jobId: 'j1' },
    { role: 'assistant', content: '答二', jobId: 'j2' },
    { role: 'assistant', content: '没有 jobId 的老消息' },
  ] as never;
  const next = [
    { role: 'user', content: '问' },
    { role: 'assistant', content: '答一', jobId: 'j1' },
  ] as never;
  const out = serverOnlyMessages(prev as never, next as never);
  assert.equal(out.length, 1);
  assert.equal((out[0] as { jobId?: string }).jobId, 'j2');
});

test('本地没有删任何东西时返回空（不误报）', () => {
  const both = [
    { role: 'assistant', content: 'a', jobId: 'j1' },
    { role: 'assistant', content: 'b', jobId: 'j2' },
  ] as never;
  assert.deepEqual(serverOnlyMessages(both, both), []);
  assert.deepEqual(serverOnlyMessages(undefined, both), []);
  assert.deepEqual(serverOnlyMessages(both, undefined), []);
});