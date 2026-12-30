import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelMessage } from '../src/api/channels';
import { channelTasks, filterChannelMessages, sameMessages } from '../src/utils/channelRecords';

const request: ChannelMessage = { id: 'q', direction: 'in', ts: 1, text: '核对\n返航记录' };
const response: ChannelMessage = {
  id: 'a', direction: 'out', ts: 2, text: '已读取',
  envelope: { codingPlan: { steps: [{ text: '核对资料', status: 'failed', note: '缺少现场照片' }] } },
};

test('只有计划的回复仍显示任务，阶段记录不代表步骤完成', () => {
  const [task] = channelTasks([request, response]);
  assert.equal(task.title, '核对 返航记录');
  assert.equal(task.steps[0].status, 'failed');
  const statuses = Array.from({ length: 16 }, (_, i) => String(i));
  const [record] = channelTasks([{ ...response, envelope: { statuses } }]);
  assert.deepEqual(record.steps, []);
  assert.equal(record.statuses.length, 16);
});

test('每个文件只挂到最近的任务，下一轮无正文时不会串标题和文件', () => {
  const file: ChannelMessage = { ...response, id: 'f', kind: 'file', url: '/api/media/test', envelope: undefined };
  const tasks = channelTasks([request, response, { ...response, id: 'b' }, file,
    { ...request, text: '', fileName: '记录.docx' }, file, { ...response, id: 'c' }]);
  assert.deepEqual(tasks.map(t => [t.key, t.files.length]), [['c', 0], ['b', 1], ['a', 0]]);
  assert.equal(tasks[0].title, '记录.docx');
});

test('正文相同也能刷新历史任务的失败原因和工具信息，检索只包含公开内容', () => {
  const changed = structuredClone(response);
  assert.equal(sameMessages([response], [changed]), true);
  changed.envelope!.codingPlan!.steps[0].note = '缺少文件';
  assert.equal(sameMessages([response, request], [changed, request]), false);
  const trace = { ...response, envelope: { statuses: ['核对工时'], skills: [{ name: '检查排班', prompt: '内部说明' }] } };
  assert.equal(sameMessages([response], [trace]), false);
  for (const query of ['核对资料', '现场照片', '核对工时', '检查排班']) {
    assert.equal(filterChannelMessages([response, trace], query).length, 1);
  }
  assert.deepEqual(filterChannelMessages([trace], '内部说明'), []);
});

test('正文不变时也能同步来源、工具说明、反馈和思考更新', () => {
  const changed = [
    { ...response, envelope: { ...response.envelope, sources: [{source: 'mem', ref: '更新后的依据'}] } },
    { ...response, envelope: { ...response.envelope, toolCalls: [{name:'read_file', summary:'读取新记录'}] } },
    { ...response, feedback: { rating: 'up' as const, at: 10 } },
    { ...response, envelope: { ...response.envelope, think: '已核对' } },
  ];
  for (const next of changed) {
    assert.equal(sameMessages([response, request], [next, request]), false);
    assert.equal(sameMessages([next], [structuredClone(next)]), true);
  }
});
