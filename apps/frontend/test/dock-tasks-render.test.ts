import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createPinia, setActivePinia } from 'pinia';
import { h, nextTick, provide, ref, watch } from 'vue';
import { listJobs, type JobInfo } from '../src/api/chat';
import { CHAT_THREAD_CTX, WORKBENCH_DOCK_CTX, type ThreadCtx, type WorkbenchDockCtx } from '../src/components/chat/ctx';
import { createSchedPreview } from '../src/utils/chatSched';
import type { ViewMessage } from '../src/utils/conversation';
import { selectScheduledPreviews } from '../src/utils/coopWatch';
import { render, El, loadVueSfc, settle } from './helpers/vueSfc';

const DockTasks = await loadVueSfc(() => import('../src/components/chat/DockTasks.vue'));

function mount(t: TestContext, history: ViewMessage[], live = false) {
  const root = new El('root');
  const messages = ref(history), currentId = ref('a'), sending = ref(live), nowTs = ref(Date.now());
  const activeJobs = new Map([['a', 'work']]);
  let preview!: ReturnType<typeof createSchedPreview>;
  const unmount = () => render(null, root);
  t.after(unmount);
  render(h({
    setup() {
      preview = createSchedPreview({ messages, currentId, nowTs, scrollToBottom() {} });
      provide<Partial<ThreadCtx>>(CHAT_THREAD_CTX, preview);
      provide<Partial<WorkbenchDockCtx>>(WORKBENCH_DOCK_CTX, { messages, currentId, sending, activeJobs, nowTs });
      return () => h(DockTasks, { sessionTitle: '任务验收', confirmation: false });
    },
  }), root);
  const row = (title: string) => root.one(el => el.tag === 'button' && el.children.some(c => c.has('dock-name') && c.text === title));
  const detail = () => root.one(el => el.has('task-detail'));
  return { root, messages, currentId, sending, preview, unmount, row, detail };
}

test('T171 真实任务详情保留步骤列表，进行中随收尾变为待核对，失败标记只落在对应步骤和任务行', async t => {
  const s = mount(t, [
    { role: 'user', content: '核对库存' },
    { role: 'assistant', content: '', jobId: 'work', codingPlan: [
      { text: '读取清单', status: 'done' }, { text: '核对数量', status: 'doing' }, { text: '生成汇总', status: 'failed' },
      { text: '交付报告', status: 'pending' },
    ] },
  ], true);
  const task = () => s.row('核对库存');
  assert.equal(task().props['aria-expanded'], false);
  await task().click();
  assert.equal(task().props['aria-controls'], s.detail().props.id);
  const steps = () => s.detail().one(el => el.tag === 'ol' && el.has('steps')).find(el => el.tag === 'li');
  assert.deepEqual(steps().map(el => el.text.trim()), ['完成 · 读取清单', '进行中 · 核对数量', '失败 · 生成汇总', '等待执行 · 交付报告']);
  assert.deepEqual(steps().map(el => el.find(n => n.has('issue')).length), [0, 0, 1, 0]);
  assert.equal(task().one(el => el.has('dock-meta')).has('issue'), false);
  s.sending.value = false;
  await nextTick();
  assert.equal(s.row('含失败项').props['aria-expanded'], true, '收尾后原本展开的详情要跟到历史分组');
  assert.deepEqual(steps().map(el => el.text.trim()), ['完成 · 读取清单', '待核对 · 核对数量', '失败 · 生成汇总', '待核对 · 交付报告']);
  assert.equal(steps()[2].one(el => el.has('issue')).text.trim(), '失败 · 生成汇总');
  assert.equal(task().one(el => el.has('dock-meta') && el.has('issue')).text, '含失败项');
  assert.equal(s.messages.value[1].codingPlan?.[1].status, 'doing', '展示未收口状态不能篡改原始记录');
});

test('定时任务右栏与消息流共用一条只读订阅，实时显示工具与正文，切换、报错和卸载不重发', async t => {
  setActivePinia(createPinia());
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_700_000_000_000 });
  const globals = { window: { setInterval }, localStorage: { getItem: () => null } };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); });
  }
  const jobs: JobInfo[] = [
    { jobId: 'normal', convId: 'a', kind: 'chat', done: false },
    { jobId: 'first', convId: 'a', kind: 'scheduled', done: false },
    { jobId: 'second', convId: 'b', kind: 'scheduled', done: false },
  ];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    requests.push((init?.method ?? 'GET') + ' ' + url);
    if (url.startsWith('/api/chat/jobs?')) return Response.json({ jobs });
    if (url === '/api/chat/jobs/denied') return new Response(null, { status: 401 });
    return new Response(new ReadableStream<Uint8Array>({ start(c) { streams.set(url, c); } }),
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  async function send(id: string, ...events: { type: string; [key: string]: unknown }[]) {
    const stream = streams.get('/api/chat/jobs/' + id);
    assert.ok(stream);
    stream.enqueue(new TextEncoder().encode(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
    await settle();
    t.mock.timers.tick(16); // 只推进一帧，远不到秒表刷新时间。
    await nextTick();
  }
  const s = mount(t, [{ role: 'assistant', content: '已送达的正式回复' }]);
  const changes: number[] = [];
  const stop = watch(s.messages, m => changes.push(m.length), { deep: true, flush: 'sync' });
  t.after(stop);
  const running = await listJobs(['a', 'b'], undefined, true);
  const picked = selectScheduledPreviews(running, s.preview.scheduledWatching);
  assert.deepEqual(picked.map(j => j.jobId), ['first', 'second']);
  const subscriptions = picked.map(j => s.preview.attachScheduledPreview(j));
  await settle();
  const controllers = [...s.preview.scheduledAborters.values()];
  assert.equal(new Set(controllers).size, 2, '同账号的两条独立作业不能共用中止器');
  const expected = ['GET /api/chat/jobs?convIds=a%2Cb&kinds=chat,scheduled', 'GET /api/chat/jobs/first', 'GET /api/chat/jobs/second'];
  assert.deepEqual(requests, expected);
  const open = async () => s.row('定时任务').click();
  await open();
  await send('first', { type: 'tool', name: 'read_file' }, { type: 'delta', text: '<think>隐藏</think>第一段' });
  assert.ok(s.detail().text.includes('读取文件'));
  assert.equal(s.detail().one(el => el.has('scheduled-text')).text, '第一段');
  await send('first', { type: 'tool_result', name: 'read_file', summary: '文件已读取' },
    { type: 'delta', text: '<system_warning>隐藏</system_warning>第二段' });
  assert.ok(s.detail().text.includes('文件已读取'));
  assert.equal(s.detail().one(el => el.has('scheduled-text')).text, '第一段第二段');
  await send('second', { type: 'delta', text: '另一个会话' });
  assert.ok(!s.root.text.includes('另一个会话'));
  s.currentId.value = 'b';
  await nextTick();
  assert.equal(s.row('定时任务').props['aria-expanded'], false);
  await open();
  assert.equal(s.detail().one(el => el.has('scheduled-text')).text, '另一个会话');
  assert.ok(!s.root.text.includes('第一段'));
  await send('second', { type: 'error', error: '检查中断' });
  assert.ok(s.detail().text.includes('检查中断'));
  assert.deepEqual(selectScheduledPreviews(running, s.preview.scheduledWatching), []);
  const duplicate = s.preview.attachScheduledPreview(picked[1]);
  t.mock.timers.tick(12_000);
  await settle();
  assert.deepEqual(requests, expected, '报错帧后到结束帧前仍归原连接所有');
  await duplicate;
  await send('second', { type: 'end' });
  await subscriptions[1];
  assert.equal(s.preview.currentScheduledPreview.value, null);
  assert.equal(s.root.find(el => el.has('task-detail')).length, 0);
  assert.deepEqual([...s.preview.scheduledWatching], ['first']);
  await s.preview.attachScheduledPreview({ ...picked[1], jobId: 'denied' });
  assert.equal(s.preview.currentScheduledPreview.value, null, '订阅被拒绝且没有 end 帧，也要撤下预览');
  assert.deepEqual([...s.preview.scheduledAborters.keys()], ['first']);
  assert.deepEqual([...s.preview.scheduledWatching], ['first']);
  s.currentId.value = 'a';
  await nextTick();
  await open();
  assert.equal(s.detail().one(el => el.has('scheduled-text')).text, '第一段第二段');
  assert.deepEqual(changes, [], '哪怕随后撤回的占位也不能写入会话');
  assert.deepEqual(s.messages.value, [{ role: 'assistant', content: '已送达的正式回复' }]);
  s.unmount();
  await subscriptions[0];
  assert.equal(controllers[0].signal.aborted, true);
  assert.equal(s.preview.scheduledWatching.size, 0);
  assert.equal(s.preview.scheduledAborters.size, 0);
  assert.deepEqual(requests, [...expected, 'GET /api/chat/jobs/denied'], '右栏不能轮询、重发、写回或另起旁观订阅');
});
