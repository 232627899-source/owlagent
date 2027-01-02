import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ref } from 'vue';
import { compileStyle, parse } from 'vue/compiler-sfc';
import type { ViewMessage } from '../src/utils/conversation';
import {
  canStopDockTask, collectDockTasks, confirmationTurn, isCurrentDockTask, taskBucket, taskProgress, type DockScope,
} from '../src/utils/dockTasks';

test('任务列表的缩进和错误颜色经 Vue 编译后仍只作用在本组件', () => {
  const filename = 'DockTasks.vue';
  const file = new URL('../src/components/chat/DockTasks.vue', import.meta.url);
  const { descriptor, errors } = parse(readFileSync(file, 'utf8'), { filename });
  if (errors.length) throw new AggregateError(errors, 'Vue 组件解析失败');
  const rules = new Map<string, Set<string>>();
  for (const style of descriptor.styles) {
    const compiled = compileStyle({ source: style.content, scoped: style.scoped, filename, id: 'data-v-task' });
    if (!compiled.rawResult || compiled.errors.length) throw new AggregateError(compiled.errors, '任务样式编译失败');
    compiled.rawResult.root.walkRules(rule => {
      for (const selector of rule.selectors) {
        const props = rules.get(selector) ?? new Set<string>();
        rule.walkDecls(decl => { if (decl.value) props.add(decl.prop); });
        rules.set(selector, props);
      }
    });
  }
  assert.ok(rules.get('.task-detail .steps[data-v-task]')?.has('padding-inline-start'));
  for (const selector of ['.task-detail .issue', '.dock-meta.issue']) {
    assert.ok(rules.get(selector + '[data-v-task]')?.has('color'), selector);
    assert.equal(rules.has(selector), false, '不能影响对话区的同名元素');
  }
});

const scope: DockScope = { convId: 'one', sessionTitle: '演示', sending: false, confirmation: false };
const running: DockScope = { ...scope, sending: true, activeJobId: 'job' };
const ask = (content: string): ViewMessage => ({ role: 'user', content });
const answer = (extra: Partial<ViewMessage> = {}): ViewMessage => ({ role: 'assistant', content: '', ...extra });

test('只聚合本会话可定位的任务，重连后的同一作业只算一次', () => {
  const messages = [
    ask('没有执行记录的旧回复'), answer({ content: '旧回复' }),
    ask('生成表格'), answer({ jobId: 'a', error: true }),
    answer({ jobId: 'a', content: '表格已生成' }),
    ask('整理报告'), answer({ jobId: 'b', content: '报告已生成' }),
  ];
  const list = collectDockTasks(messages, scope);
  assert.deepEqual(list.map(t => [t.index, t.title, t.state]), [[6, '整理报告', 'ended'], [4, '生成表格', 'ended']]);
  assert.deepEqual(collectDockTasks(messages, { ...scope, convId: '' }), []);
  assert.deepEqual(collectDockTasks([], { ...scope, convId: 'two' }), []);
  assert.equal(isCurrentDockTask(list[0], messages, 'two'), false);
});

test('任务数据保留超过 160 字的完整标题，供展开和继续时使用', () => {
  const text = '长标题'.repeat(80) + '末尾';
  const rows = collectDockTasks([ask(text), answer({ jobId: 'a' }), ask('请继续'), answer({ jobId: 'b' })], scope);
  assert.deepEqual(rows.map(t => t.title), [text, text]);
});

test('继续、重试和中途补充沿用原题；末尾补充不抢走真正运行任务的停止操作', () => {
  const messages = [
    ask('  校对\n清单  '), answer({ jobId: 'old' }),
    ask('请继续。'), answer({ jobId: 'again' }),
    ask('請重試！'), answer({ jobId: 'job' }), { ...ask('顺便排序'), steer: true },
  ];
  const list = collectDockTasks(messages, running);
  assert.deepEqual(list.map(t => t.title), ['校对 清单', '校对 清单', '校对 清单']);
  assert.deepEqual(list.map(taskBucket), ['current', 'ended', 'ended']);
  assert.equal(canStopDockTask(list[0], messages, running, 0), true);
  assert.equal(canStopDockTask(list[1], messages, running, 0), false);
  messages.push(ask('另一个问题'));
  assert.equal(canStopDockTask(list[0], messages, running, 0), false);
  assert.equal(collectDockTasks(messages, running).some(t => t.state === 'running'), false);
});

test('停同一作业要求会话、消息对象、作业编号和生成状态均匹配，且不能连带清空队列', () => {
  const messages = ref([ask('任务一'), answer({ jobId: 'job' })]);
  const [task] = collectDockTasks(messages.value, running);
  const allowed = (overrides: Partial<DockScope> = {}, queue = 0) =>
    canStopDockTask(task, messages.value, { ...running, ...overrides }, queue);
  assert.equal(allowed(), true);
  for (const change of [{ convId: 'two' }, { activeJobId: 'new' }, { activeJobId: undefined },
    { confirmation: true }, { sending: false }]) assert.equal(allowed(change), false);
  assert.equal(allowed({}, 1), false);
  task.message.status = '排队中…';
  assert.equal(allowed(), false);
  task.message.status = '';
  task.message.jobId = 'new';
  assert.equal(allowed({ activeJobId: 'new' }), false);
  messages.value[1] = answer({ jobId: 'job' });
  assert.equal(allowed(), false);
  const pending = [ask('未分配作业'), answer({ status: '正在生成' })];
  assert.equal(canStopDockTask(collectDockTasks(pending, running)[0], pending, running, 0), false);
});

test('确认入口只对应最后一轮尚未解决的操作；确认、用户停止、失败各自独立', () => {
  const messages = [
    ask('旧操作'), answer({ jobId: 'past', confirm: { command: 'first' } }),
    ask('中断'), answer({ error: true }),
    ask('主动停止'), answer({ error: true, stoppedByUser: true }),
    ask('新操作'), answer({ jobId: 'job', plans: { question: '选择方案' } }),
  ];
  const live = { ...running, confirmation: true };
  const list = collectDockTasks(messages, live);
  assert.deepEqual(list.map(t => t.state), ['confirm', 'stopped', 'failed', 'ended']);
  assert.equal(canStopDockTask(list[0], messages, live, 0), false);
  messages[7].plans!.done = 'confirmed';
  assert.equal(collectDockTasks(messages, live).some(t => t.state === 'confirm'), false);
});

test('连续补充后到达的确认和方案都能定位原助手，完成或下一轮提问后不再提示', () => {
  const message = answer({ jobId: 'job' });
  const messages = [ask('整理清单'), message, { ...ask('按时间'), steer: true }, { ...ask('加编号'), steer: true }];
  const rows = () => collectDockTasks(messages, { ...running, confirmation: confirmationTurn(messages) >= 0 });
  const checkWaiting = () => {
    assert.equal(confirmationTurn(messages), 1);
    assert.deepEqual(rows().map(t => [t.index, t.title, t.state]), [[1, '整理清单', 'confirm']]);
  };
  assert.equal(confirmationTurn(messages), -1);
  message.confirm = { command: 'check' };
  checkWaiting();
  delete message.confirm;
  assert.equal(confirmationTurn(messages), -1);
  message.plans = { question: '如何处理？' };
  checkWaiting();
  message.plans.done = '已选择';
  assert.equal(confirmationTurn(messages), -1);
  assert.equal(rows()[0].state, 'running');
  message.confirm = { command: 'check' };
  messages.push(ask('下一轮'), answer(), { ...ask('按序号'), steer: true });
  assert.equal(confirmationTurn(messages), -1);
  assert.equal(rows().some(t => t.state === 'confirm'), false);
});

test('旧计划、子任务或工具未收尾时只提示核对，不延续运行态或伪造成功', () => {
  const plan = answer({ codingPlan: [{ text: '未完成', status: 'doing' }] });
  const delegated = answer({ delegateProgress: [{ title: '等待中', status: 'pending' }] });
  const tools = answer({ tools: [{ name: 'tool', done: false }] });
  const rows = collectDockTasks([plan, delegated, tools], scope);
  assert.deepEqual(rows.map(t => t.state), ['review', 'review', 'review']);
  assert.equal(plan.codingPlan?.[0].status, 'doing');
  assert.equal(delegated.delegateProgress?.[0].status, 'pending');
  assert.equal(collectDockTasks([plan], running)[0].state, 'running');
  const untitled = answer({ codingPlan: [{ text: '', status: 'pending' }] });
  assert.equal(collectDockTasks([untitled], scope)[0].state, 'review');
});

test('独立子任务、文件变更、验证和命令都有记录，失败项按任务计数，不重复算各子项', () => {
  const rows = collectDockTasks([
    answer({ delegateProgress: [{ title: '子任务一', status: 'done', elapsed: 6 }] }),
    answer({ filesChanged: [{ path: 'example.txt', op: 'write' }] }),
    answer({ codingVerify: { cmd: 'verify', ok: false } }),
    answer({ shellRuns: [{ code: 1, cmd: 'check', cwd: '', out: '', err: '', saved: '' }] }),
    answer({ delegateProgress: [{ title: '子任务二', status: 'failed' }, { title: '子任务三', status: 'failed' }] }),
  ], scope);
  assert.deepEqual(rows.map(t => t.state), ['issues', 'issues', 'issues', 'ended', 'ended']);
  assert.equal(rows.filter(t => taskBucket(t) === 'failed').length, 3);
  assert.equal(rows[0].issue, '子任务二');
});

test('进度优先读取实际计划，只统计已完成的步骤，不把跳过或失败算作完成', () => {
  const m = answer({
    codingPlan: ['done', 'failed', 'skip', 'doing'].map(status => ({ text: status, status })),
    codingSummary: { done: 2, total: 2, failed: 0, files: [] },
  });
  assert.deepEqual(taskProgress(m), { done: 1, total: 4 });
  delete m.codingPlan;
  assert.deepEqual(taskProgress(m), { done: 2, total: 2 });
  m.codingSummary!.total = 1;
  assert.equal(taskProgress(m), undefined);
  assert.equal(taskProgress(answer()), undefined);
});
