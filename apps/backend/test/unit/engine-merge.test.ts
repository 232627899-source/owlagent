/* 2026-10-21：通道侧两轮合并——逐字段钉着，漏并一个就等于「续跑反而丢东西」。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeChatRounds } from '../../src/channels/engine-merge.js';

test('合并两轮：正文拼接、数组拼接、标量以后一轮为准', () => {
  const prev = {
    text: '第一轮：做了 10 张',
    files: ['a.docx'], images: [{ b64: 'x' }], videos: [{ b64: 'v' }],
    memories: [{ kind: 'fact', text: '偏好蓝色' }], schedules: [{ name: '日报' }],
    knowledgeWrites: [{ title: 'A' }], todos: [{ action: 'add', text: 'B' }],
    toolCalls: [{ name: 'gen_image' }], usage: { inTok: 100, outTok: 50, modelCalls: 1 }, localModels: ['m1'],
  };
  const next = {
    text: '第二轮：剩下 30 张也做完了',
    files: ['b.xlsx'], images: [{ b64: 'y' }],
    knowledgeWrites: [{ title: 'C' }], usage: { inTok: 200, outTok: 80, modelCalls: 1 }, localModels: ['m1', 'm2'],
    codingPlan: { steps: [{ text: '全部完成', status: 'done' }] },
  };
  const out = mergeChatRounds(prev as Record<string, unknown>, next as Record<string, unknown>);
  assert.equal(out.text, '第一轮：做了 10 张' + String.fromCharCode(10, 10) + '第二轮：剩下 30 张也做完了');
  assert.deepEqual(out.files, ['a.docx', 'b.xlsx'], '文件两轮都在');
  assert.equal((out.images as unknown[]).length, 2, '图片两轮都在');
  assert.equal((out.videos as unknown[]).length, 1, '只有第一轮有的视频也不能丢');
  assert.equal((out.memories as unknown[]).length, 1);
  assert.equal((out.knowledgeWrites as unknown[]).length, 2);
  assert.equal((out.todos as unknown[]).length, 1);
  assert.deepEqual(out.localModels, ['m1', 'm2'], '模型去重合并');
  assert.ok(out.codingPlan, '计划以后一轮（最新状态）为准');
  assert.equal((out.usage as { inTok?: number }).inTok, 300, '用量相加（输入 100+200）');
  assert.equal((out.usage as { outTok?: number }).outTok, 130, '用量相加（输出 50+80）');
});

test('合并：空/缺字段不炸；「别整理了」哪一轮说过都算', () => {
  const out = mergeChatRounds({ text: '', kbTaskCancel: false } as Record<string, unknown>, { text: '完成' } as Record<string, unknown>);
  assert.equal(out.text, '完成');
  assert.equal(out.files, undefined, '两轮都没有就不编一个空数组出来');
  const c = mergeChatRounds({ text: 'a' } as Record<string, unknown>, { text: 'b', kbTaskCancel: true } as Record<string, unknown>);
  assert.equal(c.kbTaskCancel, true);
  const d = mergeChatRounds({ text: 'a', kbTaskCancel: true } as Record<string, unknown>, { text: 'b' } as Record<string, unknown>);
  assert.equal(d.kbTaskCancel, true, '第一轮说过也算');
});