import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createPinia, setActivePinia } from 'pinia';
import { createRenderer, h, nextTick, ref } from 'vue';
import { createSchedPreview, type SchedPreview } from '../src/utils/chatSched';
import type { ViewMessage } from '../src/utils/conversation';

const { render } = createRenderer<object, object>({
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
  parentNode: () => null, nextSibling: () => null,
});
const settle = async () => { await new Promise<void>(resolve => setImmediate(resolve)); await nextTick(); };
const delta = (text: string) => ({ type: 'delta', text });
const end = { type: 'end' };
const original = { role: 'assistant', content: '已送达的正式结果' } as const;

function mountPreview(t: TestContext) {
  // 动画帧手动派发，秒表永不触发。生产订阅和 SSE 解析照常工作，仅把 fetch 换成内存流。
  const frames = new Map<number, () => void>();
  const timers = new Set<number>();
  let serial = 0;
  const browser = {
    setInterval(_fn: () => void, ms: number) {
      assert.equal(ms, 1000);
      timers.add(++serial);
      return serial;
    },
    clearInterval(id: number) { timers.delete(id); },
    requestAnimationFrame(fn: () => void) { frames.set(++serial, fn); return serial; },
    cancelAnimationFrame(id: number) { frames.delete(id); },
  };
  const globals = { ...browser, window: browser, localStorage: { getItem: () => null } };
  const restore = Object.keys(globals).map(key => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    return () => old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key);
  });
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 });
  setActivePinia(createPinia());
  const requests: string[] = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    requests.push(input);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { streams.set(input, controller); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });

  const currentId = ref('a');
  const messages = ref<ViewMessage[]>([{ ...original }]);
  const nowTs = ref(Date.now());
  let scrolls = 0;
  let api!: ReturnType<typeof createSchedPreview>;
  let painted: SchedPreview | null = null;
  const root = {};
  render(h({
    setup() {
      api = createSchedPreview({ currentId, messages, nowTs, scrollToBottom: () => { scrolls++; } });
      return () => {
        // 保存每次渲染得到的值。直接读响应式对象会掩盖“数据变了，右栏没有刷新”。
        const v = api.currentScheduledPreview.value;
        painted = v ? { ...v, tools: v.tools.map(tool => ({ ...tool })) } : null;
        return null;
      };
    },
  }), root);
  const unmount = () => render(null, root);
  const jobs = new Map<string, Promise<void>>();
  const aborters = new Set<AbortController>();
  t.after(async () => {
    try {
      unmount();
      for (const ctrl of aborters) ctrl.abort();
      await Promise.allSettled(jobs.values());
    } finally {
      for (const reset of restore) reset();
    }
  });
  async function attach(id: string, convId = currentId.value) {
    const done = api.attachScheduledPreview({ jobId: id, convId, kind: 'scheduled', done: false });
    if (!jobs.has(id)) jobs.set(id, done);
    const controller = api.scheduledAborters.get(id);
    if (controller) aborters.add(controller);
    await settle();
  }
  async function send(id: string, ...events: Array<{ type: string; [key: string]: unknown }>) {
    const stream = streams.get('/api/chat/jobs/' + id);
    assert.ok(stream);
    const data = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
    stream.enqueue(new TextEncoder().encode(data));
    await settle();
    if (events.includes(end)) await jobs.get(id);
  }
  async function frame() {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const fn of callbacks) fn();
    await nextTick();
  }
  return {
    api, currentId, messages, requests, attach, send, frame, unmount, timers, frames,
    painted: (): SchedPreview | null => painted, scrolls: () => scrolls,
  };
}

test('定时预览不靠秒表刷新工具、状态和正文，分片到达的思考与控制标签逐帧隐藏', async t => {
  const s = mountPreview(t);
  await s.attach('preview');
  await s.attach('preview');
  assert.deepEqual(s.requests, ['/api/chat/jobs/preview']);
  assert.equal(s.timers.size, 1);
  await s.send('preview', { type: 'status', text: '读取附件' });
  assert.equal(s.painted()?.status, '读取附件');
  await s.send('preview', { type: 'tool', name: 'read_file' });
  assert.deepEqual(s.painted()?.tools, [{ name: 'read_file', done: false }]);
  await s.send('preview', { type: 'tool_result', name: 'read_file', summary: '读取成功' });
  assert.deepEqual(s.painted()?.tools, [{ name: 'read_file', done: true, summary: '读取成功' }]);
  for (const [part, expected] of [
    ['<thi', ''], ['nk data-k', ''], ['ey="test">草稿', ''], ['</think>第一段<system_wa', '第一段'],
    ['rning data-fi', '第一段'], ['eld="note"', '第一段'], ['>内部提示', '第一段'],
    ['</system_warning>第二段', '第一段第二段'],
    ['<thinking>草稿二</thinking>。', '第一段第二段。'],
  ]) {
    await s.send('preview', delta(part));
    assert.equal(s.frames.size, 1);
    await s.frame();
    assert.equal(s.painted()?.text, expected);
  }
  assert.equal(s.painted()?.status, '');
  assert.equal(s.api.schedElapsedLabel.value, '0 秒');
  assert.deepEqual(s.messages.value, [original]);
  await s.send('preview', end);
  assert.equal(s.painted(), null);
  assert.equal(s.timers.size, 0);
  assert.equal(s.frames.size, 0);
  assert.equal(s.api.scheduledWatching.size, 0);
  assert.equal(s.api.scheduledAborters.size, 0);
});

test('切换对话后只展示当前作业，后台帧不滚动当前对话，切回保留进展', async t => {
  const s = mountPreview(t);
  await s.attach('one');
  await s.send('one', delta('甲'));
  s.currentId.value = 'b';
  await s.frame();
  assert.equal(s.painted(), null);
  assert.equal(s.timers.size, 0);
  assert.equal(s.scrolls(), 0);
  await s.attach('two');
  await s.send('two', delta('乙'));
  await s.send('one', delta('完成'));
  await s.frame();
  assert.equal(s.painted()?.text, '乙');
  assert.equal(s.scrolls(), 1);
  s.currentId.value = 'a';
  await nextTick();
  assert.equal(s.painted()?.text, '甲完成');
  await s.send('two', end);
  assert.equal(s.painted()?.jobId, 'one');
  assert.equal(s.timers.size, 1);
  await s.send('one', end);
  assert.equal(s.timers.size, 0);
  assert.deepEqual(s.messages.value, [original]);
});

test('同会话的新作业不会被旧作业的迟到工具、待刷正文、报错和结束回调覆盖或撤下', async t => {
  const s = mountPreview(t);
  await s.attach('old');
  await s.send('old', delta('上一轮'));
  await s.attach('new');
  await s.send('new', { type: 'tool', name: 'read_file' }, delta('新内容'));
  await s.send('old', { type: 'tool_result', name: 'read_file', summary: '旧结果' }, { type: 'status', text: '旧状态' });
  await s.frame();
  assert.equal(s.scrolls(), 1);
  assert.equal(s.painted()?.text, '新内容');
  assert.equal(s.painted()?.status, '');
  assert.deepEqual(s.painted()?.tools, [{ name: 'read_file', done: false }]);
  await s.send('old', delta('最后一帧'), { type: 'error', error: '旧作业中断' }, end);
  assert.equal(s.frames.size, 0);
  assert.equal(s.scrolls(), 1);
  assert.equal(s.painted()?.jobId, 'new');
  assert.deepEqual([...s.api.scheduledWatching], ['new']);
  assert.deepEqual([...s.api.scheduledAborters.keys()], ['new']);
  await s.send('new', delta('继续'));
  await s.frame();
  assert.equal(s.painted()?.text, '新内容继续');
  await s.send('new', end);
  assert.equal(s.timers.size, 0);
});

test('error 先于 end 到达时，下一轮旁观同一作业不会发起第二条 GET', async t => {
  const s = mountPreview(t);
  await s.attach('interrupted');
  const controller = s.api.scheduledAborters.get('interrupted');
  assert.ok(controller);
  await s.send('interrupted', { type: 'error', error: '镜像流提前报错' });
  assert.equal(s.painted()?.status, '镜像流提前报错');
  assert.equal(s.api.scheduledAborters.get('interrupted'), controller);
  assert.ok(s.api.scheduledWatching.has('interrupted'));
  await s.attach('interrupted');
  assert.deepEqual(s.requests, ['/api/chat/jobs/interrupted']);
  assert.equal(s.painted()?.status, '镜像流提前报错');
  assert.equal(controller.signal.aborted, false);
  await s.send('interrupted', end);
  assert.equal(s.painted(), null);
  assert.equal(s.timers.size, 0);
  assert.equal(s.api.scheduledWatching.size, 0);
  assert.equal(s.api.scheduledAborters.size, 0);
  assert.deepEqual(s.messages.value, [original]);
});

test('等待正文与定时预览共用一个计时器，最后一项结束时释放', async t => {
  const s = mountPreview(t);
  s.messages.value[0].status = '正在等模型应答';
  await nextTick();
  assert.equal(s.timers.size, 1);
  await s.attach('first');
  assert.equal(s.timers.size, 1);
  await s.send('first', end);
  assert.equal(s.timers.size, 1);
  s.messages.value[0].status = '';
  await nextTick();
  assert.equal(s.timers.size, 0);
});

test('卸载主动中止当前和后台的订阅，释放秒表和未刷帧，迟到回调不能再滚动或订阅', async t => {
  const s = mountPreview(t);
  await s.attach('second');
  await s.attach('other', 'b');
  await s.send('second', delta('未刷的一帧'));
  await s.send('other', delta('后台未刷的一帧'));
  assert.equal(s.frames.size, 2);
  assert.equal(s.timers.size, 1);
  const controllers = [...s.api.scheduledAborters.values()];
  assert.equal(controllers.length, 2);
  assert.ok(controllers.every(c => !c.signal.aborted));
  const before = s.scrolls();
  s.unmount();
  assert.equal(s.timers.size, 0);
  await settle();
  assert.ok(controllers.every(c => c.signal.aborted), '组合函数卸载应撤销它负责的所有镜像订阅');
  assert.equal(s.scrolls(), before, '卸载后收尾不得再滚动原对话');
  assert.equal(s.frames.size, 0);
  assert.equal(s.api.scheduledAborters.size, 0);
  assert.equal(s.api.scheduledWatching.size, 0);
  await s.attach('late');
  assert.deepEqual(s.requests, ['/api/chat/jobs/second', '/api/chat/jobs/other']);
});
