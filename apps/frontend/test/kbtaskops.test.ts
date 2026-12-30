// 在对话里让 AI 整理文件夹的任务：什么时候给「续跑」、状态怎么写、点了以后列表跟着刷新、失败说得出原因。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ref } from 'vue';
import type { KbTask } from '../src/api/kbtask';
import { canResumeKbTask, kbTaskStatusText, useKbTasks } from '../src/utils/kbtaskops';

const base: KbTask = {
  id: 'a', folder: '/资料', kbTitle: '资料', tags: [], concurrency: 3, status: 'done', phase: 'done', totalFiles: 3, filesProcessed: 3,
  checkpointFiles: 1, partNo: 2, entriesCreated: 1, batchErrors: 1, createdAt: 1, updatedAt: 2,
};

test('续跑：停下的、出错的都给；做完的只有断点还留着才给；在跑的不给', () => {
  for (const status of ['paused', 'cancelled', 'error'] as const) assert.equal(canResumeKbTask({ status }), true, status);
  assert.equal(canResumeKbTask({ status: 'done', retryable: true }), true);
  assert.equal(canResumeKbTask({ status: 'done' }), false, '旧版做完的、都整理成了的，断点已经清掉');
  assert.equal(canResumeKbTask({ status: 'running', retryable: true }), false, '正在补');
});

test('状态：缺几批的不能写得像全做完了；汇总和整理分开说', () => {
  assert.equal(kbTaskStatusText({ status: 'done' }), '已入库');
  assert.equal(kbTaskStatusText({ status: 'done', retryable: true }), '已入库，缺几批');
  assert.equal(kbTaskStatusText({ status: 'running', phase: 'mapping' }), '整理中');
  assert.equal(kbTaskStatusText({ status: 'running', phase: 'reducing' }), '汇总中');
  assert.deepEqual((['paused', 'error', 'cancelled'] as const).map((status) => kbTaskStatusText({ status })), ['已暂停', '出错', '已中止']);
});

test('点续跑：叫后端续跑这一条，列表换成最新的；没成就说原因，下一次点清掉旧的错误', async () => {
  let now: KbTask = { ...base, retryable: true };
  let broken = true;
  const asked: string[] = [];
  const act = (name: string, next: Partial<KbTask>) => async (id: string) => {
    asked.push(`${name} ${id}`);
    if (broken) throw new Error('连不上');
    now = { ...now, ...next };
    return { ok: true, task: now };
  };
  const error = ref('');
  const panel = useKbTasks(error, {
    list: async () => ({ tasks: [now] }),
    cancel: act('中止', { status: 'cancelled' }),
    resume: act('续跑', { status: 'running' }),
    remove: act('删除', {}),
  });
  try {
    await panel.load();
    await panel.resume('a');
    assert.equal(error.value, '连不上');
    assert.equal(panel.tasks.value[0].status, 'done');
    broken = false;
    const first = panel.resume('a');
    await panel.resume('a'); // 连点第二下：前一下还没回来，不再发
    await first;
    assert.deepEqual([error.value, panel.busy.value, panel.tasks.value[0].status], ['', false, 'running']);
    await panel.cancel('a');
    assert.equal(panel.tasks.value[0].status, 'cancelled');
    panel.confirmDel.value = 'a';
    await panel.remove('a');
    assert.equal(panel.confirmDel.value, '');
    assert.deepEqual(asked, ['续跑 a', '续跑 a', '中止 a', '删除 a']);
  } finally {
    panel.dispose();
  }
});
