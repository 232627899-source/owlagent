/**
 * 发送主流程行为测试（2026-09-16）：此前 utils/chatSend.ts（发送管线·一千二百多行）只有「读源码看接线在不在」的检查，
 *   真跑一遍的只有它底下那层流式网络（stream-recover.test.ts）。这里补上真跑：
 *   **真的** createSendPipeline + **真的** streamChat / subscribeJob / 流式解析，只把网络换成按剧本推事件的假服务端，
 *   依赖用真的状态库与响应式对象组装（不强转），断言全落在「用户看得见的结果」上——消息数组、提示、排队、落盘、发给后端的请求。
 *
 * 钉的是这几件事（每件都是真机踩过、改一处就可能悄悄坏掉的）：
 *  ① 正常一轮：用户消息 + 助手占位即刻出现、输入框与草稿清掉、正文按流拼齐、作业号随消息落盘、收尾清掉在飞标记；
 *  ② 生成中再发＝排队（刷新不丢），前一条结束后自动接着发；
 *  ③ 停止：通知后端真中止、回复挂「已停止」、排队的一并清掉、刷新后也记得停过；
 *  ④ 出错：没配模型 / 会话过期 / 可重试的空回合，各给各的按钮（不是一律死路「重试」）；
 *  ⑤ 发不出去的拦下来、一个字不丢：音视频还在上传、换 LOGO 缺文档；
 *  ⑥ 同时最多 10 路在生成，第 11 路「排队中」、前面完成自动开始；排队中停止＝「（已取消）」、从没发出去；
 *  ⑦ 定向发送（方案卡超时补齐）只写目标对话，绝不碰眼前这条对话的输入框、附件、草稿和技能；
 *  ⑧ 编程任务中途补充：递给在跑的作业、不打断；补充没赶上就如实改排队；
 *  ⑨ 工具轨迹 / 文档卡片 / 生成图都落到这一条回复上并落盘；
 *  ⑩ 生成途中切走对话，结果只回到发起的那条，不串到眼前这条；
 *  ⑪ 刷新后重连补回正文；已有真结果的已完成作业不重连（不毁真结果）；重试把失败那条换成新回复；刷新后排队任务恢复；
 *  ⑫ 首发 / 重试 / 刷新后续看是三份各写各的流式回调块：同一串服务端事件喂进去，落到回复上的结果必须一模一样
 *     （写这组测试时当场抓到重试路径漏了方案卡——2026-08-17 首发补过同一个洞，重试那份没跟上）；
 *  ⑬ 重试发给后端的本轮设定与首发一致：极简模式、这条对话手动选的技能、助手消息时间戳（同样是当场抓到漏带）；
 *  ⑭ 刷新后续看一条还在跑的编程任务：已存下的终端命令卡不重复（重放前清干净再按事件重建），同一条命令真跑两次、输出一样也照样记两条
 *     （三条路径逐个回调比对时发现续看漏清这一项，写成用例当场红；「按内容去重」那种修法同样会被它抓红）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ref, reactive, computed } from 'vue';
import { serializeConv, type ViewMessage, type Conversation } from '../src/utils/conversation';
import type { Attachment } from '../src/utils/attachments';
import type { SendPipelineDeps } from '../src/utils/chatSend';

// ① localStorage 桩（真存取语义：排队持久化、停止账都要读得回来）——必须先于任何模块求值（stores/auth 模块顶层就 getItem）
const lsData = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string): string | null => (lsData.has(k) ? (lsData.get(k) ?? null) : null),
  setItem: (k: string, v: string): void => {
    lsData.set(k, String(v));
  },
  removeItem: (k: string): void => {
    lsData.delete(k);
  },
};
// ② window 桩：发送管线只用到 setInterval / clearInterval（等待秒表、专路计时）；unref 住，绝不拖住测试进程退出
(globalThis as { window?: unknown }).window = {
  setInterval: (fn: () => void, ms: number) => {
    const t = setInterval(fn, ms);
    t.unref();
    return t;
  },
  clearInterval: (t: ReturnType<typeof setInterval>) => clearInterval(t),
};
// ③ pinia：真的状态库（app / auth）
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { useAppStore } = await import('../src/stores/app');
const { useAuthStore } = await import('../src/stores/auth');
const { createSendPipeline, loadStoppedConvs } = await import('../src/utils/chatSend');

// —— 假服务端：/api/chat 与 /api/chat/jobs/<id> 回可控的流；其余接口记账后回 JSON ——
class FakeStream {
  private ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  private closed = false;
  readonly response: Response;
  constructor(signal: AbortSignal | null | undefined) {
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.ctrl = c;
      },
    });
    this.response = new Response(body, { status: 200 });
    // 用户点停止＝请求被中断：和真浏览器一样，读流那一端收到中断错误
    signal?.addEventListener('abort', () => {
      if (this.closed || !this.ctrl) return;
      this.closed = true;
      try {
        this.ctrl.error(new DOMException('aborted', 'AbortError'));
      } catch {
        /* 已关 */
      }
    });
  }
  send(ev: Record<string, unknown>): void {
    if (this.closed || !this.ctrl) return;
    this.ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(ev)}\n\n`));
  }
  end(): void {
    if (this.closed || !this.ctrl) return;
    this.send({ type: 'end' });
    this.closed = true;
    this.ctrl.close();
  }
  disconnect(): void {
    if (this.closed || !this.ctrl) return;
    this.closed = true;
    this.ctrl.close();
  }
}
interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  stream: FakeStream | null;
}
const calls: Call[] = [];
let steerReply: { ok: boolean; alive: boolean } = { ok: true, alive: true };
let chatStatus = 200;
let videoReply: Promise<Response> | undefined;
let logoReply: Record<string, unknown> | undefined;
const json = (o: unknown, status = 200): Response => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method || 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
  const isStream = (url === '/api/chat' && method === 'POST') || (/^\/api\/chat\/jobs\/[^/?]+(\?|$)/.test(url) && method === 'GET');
  if (isStream && url === '/api/chat' && chatStatus !== 200) {
    calls.push({ url, method, body, stream: null });
    return json({ error: '未登录或登录已过期' }, chatStatus);
  }
  if (isStream) {
    const s = new FakeStream(init?.signal);
    calls.push({ url, method, body, stream: s });
    return s.response;
  }
  calls.push({ url, method, body, stream: null });
  if (url === '/api/chat/steer') return json(steerReply);
  if (url === '/api/chat/download-video' && videoReply) return videoReply;
  if (url === '/api/chat/replace-logo' && logoReply) return json(logoReply);
  return json({ ok: true });
}) as typeof fetch;

async function waitFor(cond: () => boolean, what: string, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('等不到：' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const chatCalls = (): Call[] => calls.filter((c) => c.url === '/api/chat');
const lastChat = (): Call => {
  const c = chatCalls();
  const last = c[c.length - 1];
  if (!last || !last.stream) throw new Error('还没有发到 /api/chat 的请求');
  return last;
};
const streamOf = (c: Call): FakeStream => {
  if (!c.stream) throw new Error('这次请求没有流');
  return c.stream;
};
const historyOf = (c: Call): Array<{ role: string; content: string }> => {
  const m = c.body?.messages;
  return Array.isArray(m) ? m.filter((x): x is { role: string; content: string } => !!x && typeof x === 'object' && 'role' in x && 'content' in x) : [];
};

function resetWorld(): void {
  lsData.clear();
  calls.length = 0;
  steerReply = { ok: true, alive: true };
  chatStatus = 200;
  videoReply = undefined;
  logoReply = undefined;
}

function makeHarness(init: {
  pendingSelection?: SendPipelineDeps['pendingSelection'];
  expectedSelection?: SendPipelineDeps['expectedSelection'];
  convId?: string;
  messages?: ViewMessage[];
  conversations?: Conversation[];
} = {}) {
  const app = useAppStore();
  const auth = useAuthStore();
  const currentId = ref(init.convId ?? 'c1');
  const messages = ref<ViewMessage[]>(init.messages ?? []);
  const conversations = ref<Conversation[]>(init.conversations ?? []);
  const input = ref('');
  const entered = ref(false);
  const inflight = reactive<Record<string, boolean>>({});
  // 与 ChatHome 同一算法（它就是这么把在飞标记算成「在发送」「哪些对话在生成」的）
  const sending = computed(() => !!inflight[currentId.value]);
  const generatingIds = computed(() => Object.keys(inflight).filter((id) => inflight[id]));
  const isCodingRun = ref(false);
  const operateOn = ref(false);
  const attachments = ref<Attachment[]>([]);
  const activeSkillIds = ref<string[]>([]);
  const liveArrays = new Map<string, ViewMessage[]>();
  const toasts: string[] = [];
  const persisted: Array<{ convId: string; snapshot: string }> = [];
  const draftClears: number[] = [];
  const speakStops: string[] = [];
  const speakAborts: ViewMessage[] = [];
  const aborters = new Map<string, AbortController>();
  const activeJobs = new Map<string, string>();
  const stoppedConvs = new Set<string>();
  const deps: SendPipelineDeps = {
    pendingSelection: init.pendingSelection,
    expectedSelection: init.expectedSelection,
    app,
    messages,
    conversations,
    currentId,
    input,
    entered,
    sending,
    isCodingRun,
    operateOn,
    attachments,
    activeSkillIds,
    inflight,
    liveArrays,
    showToast: (m) => {
      toasts.push(m);
    },
    markStatus: (m, s) => {
      m.status = s;
    },
    settlePlanTerminal: () => false,
    startPlansCountdown: () => {},
    mergeSources: () => {},
    lastAssistant: (arr) => [...arr].reverse().find((m) => m.role === 'assistant'),
    scrollToBottom: () => {},
    clearDraft: () => {
      draftClears.push(Date.now());
    },
    persistConv: (convId, msgs) => {
      persisted.push({ convId, snapshot: JSON.stringify(msgs) });
    },
    saveConversations: async () => {},
    normalizeImagesToDisk: async () => false,
    syncConvsFromServer: async () => {},
    speakFeedDone: () => {},
    speakFeedAbort: (m) => {
      speakAborts.push(m);
    },
    autoSpeakOnDelta: () => {},
    stopSpeakForConv: (id) => {
      speakStops.push(id);
    },
    ensureConvLoaded: async (id) => conversations.value.find((c) => c.id === id) ?? null,
    auth,
    generatingIds,
    aborters,
    activeJobs,
    stoppedConvs,
  };
  const pipe = createSendPipeline(deps);
  return { pipe, operateOn, currentId, messages, conversations, input, entered, inflight, sending, isCodingRun, attachments, activeSkillIds, liveArrays, toasts, persisted, draftClears, speakStops, speakAborts, aborters, activeJobs, stoppedConvs };
}
type Harness = ReturnType<typeof makeHarness>;

function enableDevice(h: Harness) {
  useAuthStore().user = { username: 'isolated', role: 'admin', profileDir: '', permissions: {} };
  h.operateOn.value = true;
}

function assertDevice(call: Call, allowed: boolean) {
  assert.equal(call.body?.allowOperate, allowed);
  assert.equal(call.body?.allowOperateAct, allowed);
}

test('当前对话显式开启后允许查看，切换、新建或切回都不沿用授权', async (t) => {
  resetWorld();
  t.after(() => { useAuthStore().user = null; });
  const h = makeHarness();
  enableDevice(h);
  const first = await sendAndWaitRequest(h, '核对当前窗口');
  assertDevice(first.call, true);
  streamOf(first.call).end();
  await first.done;
  h.currentId.value = 'other';
  assert.equal(h.operateOn.value, false);
  h.currentId.value = 'c1';
  assert.equal(h.operateOn.value, false);
});

test('后台定向发送不能使用前台会话的操作授权', async (t) => {
  resetWorld();
  t.after(() => { useAuthStore().user = null; });
  const h = makeHarness({ conversations: [{ id: 'other', title: '另一条对话', updatedAt: 1, messages: [] }] });
  enableDevice(h);
  const sending = h.pipe.sendToConv('other', '我的选择：方案一');
  await waitFor(() => chatCalls().length === 1, '定向请求到达');
  const call = lastChat();
  streamOf(call).end();
  await sending;
  assertDevice(call, false);
  assert.equal(h.operateOn.value, true);
});

test('检查历史期间切换会话，不能把原提问发到新会话或清除新草稿', async () => {
  resetWorld();
  const h = makeHarness();
  h.input.value = '原提问';
  const pending = h.pipe.onSend();
  h.currentId.value = 'other';
  h.input.value = '新对话的草稿';
  await waitFor(() => chatCalls().length > 0 || h.toasts.length > 0, '切换后结束发送前检查');
  if (chatCalls().length) streamOf(lastChat()).end();
  await pending;
  assert.equal(chatCalls().length, 0);
  assert.equal(h.input.value, '新对话的草稿');
  assert.equal(h.draftClears.length, 0);
});

test('排队期间关闭后再开启，旧任务不能使用新授权，队列不保存授权信息', async (t) => {
  resetWorld();
  t.after(() => { useAuthStore().user = null; });
  const h = makeHarness();
  enableDevice(h);
  const first = await sendAndWaitRequest(h, '第一条');
  h.input.value = '待办';
  await h.pipe.onSend();
  await waitFor(() => !!lsData.get('owlagent-queues:isolated'), '队列写入');
  assert.deepEqual(JSON.parse(lsData.get('owlagent-queues:isolated')!), { c1: [{ text: '待办', attachments: [] }] });
  h.operateOn.value = false;
  h.operateOn.value = true;
  streamOf(first.call).end();
  await first.done;
  await waitFor(() => chatCalls().length === 2, '排队请求到达');
  const second = lastChat();
  streamOf(second).end();
  await waitFor(() => !h.sending.value, '排队请求结束');
  assertDevice(second, false);
});

test('自动发送排队任务时保留后来写的草稿、附件和技能选择', async () => {
  resetWorld();
  const h = makeHarness();
  const first = await sendAndWaitRequest(h, '第一条');
  h.input.value = '只发这条待办';
  h.activeSkillIds.value = ['排队时的技能'];
  await h.pipe.onSend();
  h.input.value = '还没写完的下一条';
  h.attachments.value = [{ name: '未发送.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AAAA' }];
  h.activeSkillIds.value = ['草稿的技能'];
  const clears = h.draftClears.length;
  streamOf(first.call).end();
  await first.done;
  await waitFor(() => chatCalls().length === 2, '排队请求到达');
  const second = lastChat();
  streamOf(second).end();
  await waitFor(() => !h.sending.value, '排队请求结束');
  assert.equal(historyOf(second).at(-1)?.content, '只发这条待办');
  assert.equal(h.input.value, '还没写完的下一条');
  assert.equal(h.attachments.value[0]?.name, '未发送.png');
  assert.equal(h.draftClears.length, clears);
  assert.deepEqual(second.body?.skillIds, ['排队时的技能']);
  assert.deepEqual(h.activeSkillIds.value, ['草稿的技能']);
});

test('队首缺少原文件时，空输入框恢复待补充的文字和图片', async () => {
  resetWorld();
  const h = makeHarness();
  const first = await sendAndWaitRequest(h, '第一条');
  h.input.value = '把文档里的logo换成这张新的';
  h.attachments.value = [{ name: '新logo.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AAAA' }];
  await h.pipe.onSend();
  streamOf(first.call).end();
  await first.done;
  await waitFor(() => !!h.input.value, '恢复未发送的队首');
  assert.equal(h.input.value, '把文档里的logo换成这张新的');
  assert.equal(h.attachments.value[0].name, '新logo.png');
  assert.equal(h.pipe.queuedTasks.value.length, 0);
  assert.equal(chatCalls().length, 1);
});

test('视频准备完成时用户已换会话，转写仍发到原会话，保留新草稿并撤销屏幕授权', async (t) => {
  resetWorld();
  t.after(() => { useAuthStore().user = null; videoReply = undefined; });
  const h = makeHarness({ conversations: [{ id: 'c1', title: '原会话', updatedAt: 1, messages: [] }] });
  enableDevice(h);
  let finish!: (r: Response) => void;
  videoReply = new Promise(resolve => { finish = resolve; });
  h.input.value = '整理视频 https://douyin.example.test/fixture';
  const pending = h.pipe.onSend();
  await waitFor(() => calls.some(c => c.url === '/api/chat/download-video'), '模拟视频下载');
  h.currentId.value = 'other';
  h.messages.value = [];
  h.input.value = '新会话里写了一半';
  h.operateOn.value = true;
  finish(json({ ok: true, url: '/fixture/sample.mp4', title: '视频' }));
  await waitFor(() => chatCalls().length === 1, '视频转写请求');
  const call = lastChat();
  streamOf(call).end();
  await pending;
  assertDevice(call, false);
  assert.equal(call.body?.convId, 'c1');
  assert.match(JSON.stringify(call.body?.messages), /sample\.mp4/);
  assert.equal(h.currentId.value, 'other');
  assert.equal(h.input.value, '新会话里写了一半');
  assert.deepEqual(h.messages.value, []);
});

/** 在当前对话发一句，等后端真收到这次请求（返回发送本身的 Promise 与那次请求）。 */
async function sendAndWaitRequest(h: Harness, text: string): Promise<{ done: Promise<void>; call: Call }> {
  const before = chatCalls().length;
  h.input.value = text;
  const done = h.pipe.onSend();
  await waitFor(() => chatCalls().length > before, `「${text}」发到后端`);
  return { done, call: lastChat() };
}
const lastPersistedOf = (h: Harness, convId: string): ViewMessage[] => {
  const p = [...h.persisted].reverse().find((x) => x.convId === convId);
  return p ? (JSON.parse(p.snapshot) as ViewMessage[]) : [];
};

test('发送按钮换成停止按钮时，同一位置的双击或双触不能停止刚发出的请求', async () => {
  for (const detail of [1, 2]) {
    resetWorld();
    const h = makeHarness();
    h.input.value = '请继续回答';
    const start = { clientX: 316, clientY: 770, timeStamp: 100, detail: 1 };
    const done = h.pipe.onSendClick(start);
    await waitFor(() => chatCalls().length === 1, '开始回答');
    h.pipe.onStopClick({ ...start, clientX: 319, timeStamp: detail === 1 ? 235 : 520, detail });
    assert.equal(h.sending.value, true);
    assert.equal(loadStoppedConvs().has('c1'), false);
    h.pipe.onStopClick({ ...start, timeStamp: 860 });
    await done;
    assert.equal(h.messages.value[1].stoppedByUser, true, '稍后仍能主动停止');
    assert.equal(chatCalls().length, 1);
  }
});

test('键盘、不同位置或已切换对话时，停止不受上一下鼠标点击影响', async () => {
  for (const reason of ['keyboard', 'position', 'conversation']) {
    resetWorld();
    const h = makeHarness();
    h.input.value = '请回答';
    const start = { clientX: 240, clientY: 700, timeStamp: 100, detail: 1 };
    const done = h.pipe.onSendClick(start);
    await waitFor(() => chatCalls().length === 1, '开始回答');
    if (reason === 'conversation') {
      h.currentId.value = 'c2';
      h.currentId.value = 'c1';
    }
    h.pipe.onStopClick({ ...start, timeStamp: 130, detail: reason === 'keyboard' ? 0 : 1, clientX: reason === 'position' ? 192 : 240 });
    await done;
    assert.equal(h.messages.value[1].stoppedByUser, true, reason);
  }
});

test('暂停读取的文件、缺少内容的图片和空附件都不会被悄悄丢掉或发送空消息', async () => {
  const paused: Attachment = { name: '截图.png', mime: 'image/png', kind: 'file', error: '已暂停', retryable: true };
  const alternatives: Attachment[] = [paused, { name: '照片.png', mime: 'image/png', kind: 'image' },
    { name: '空文件.txt', mime: 'text/plain', kind: 'text', text: '' }];
  for (const att of alternatives) {
    for (const text of ['', '看看这份附件']) {
      resetWorld();
      const h = makeHarness();
      h.input.value = text;
      h.attachments.value = [att];
      await h.pipe.onSend();
      assert.equal(h.input.value, text);
      assert.deepEqual(h.attachments.value, [att]);
      assert.ok(h.toasts.some(t => t.includes(att.retryable ? '重试' : '移除')));
      assert.equal(chatCalls().length, 0);
      assert.equal(h.messages.value.length, 0);
    }
  }
  const h = makeHarness();
  const first = await sendAndWaitRequest(h, '上一条消息');
  h.attachments.value = [{ name: '成功.txt', mime: 'text/plain', kind: 'text', text: '已就绪' }, paused];
  await h.pipe.onSend();
  assert.equal(h.pipe.queuedTasks.value.length, 0);
  assert.equal(h.attachments.value.length, 2);
  streamOf(first.call).send({ type: 'delta', text: '结束' });
  streamOf(first.call).end();
  await first.done;
});

test('选完三维素材立即发送或排队，不丢附件、不产生空任务', async () => {
  resetWorld();
  const h = makeHarness();
  const first = await sendAndWaitRequest(h, '车间拍摄计划');
  h.input.value = '装配四轮底盘';
  h.attachments.value = [{ name: '搬运车.glb', mime: 'model/gltf-binary', kind: 'file', phase: 'processing' }];
  await h.pipe.onSend();
  assert.ok(h.toasts.some(t => t.includes('准备附件')));
  h.attachments.value = [{ name: '搬运车.glb', mime: 'model/gltf-binary', kind: 'media', phase: 'uploading' }];
  await h.pipe.onSend();
  assert.ok(h.toasts.some(t => t.includes('三维模型还在上传')));
  h.attachments.value[0].phase = undefined;
  h.attachments.value[0].error = '上传取消';
  await h.pipe.onSend();
  assert.equal(h.pipe.queuedTasks.value.length, 0);
  assert.equal(h.input.value, '装配四轮底盘');
  assert.equal(h.attachments.value[0].name, '搬运车.glb');
  streamOf(first.call).send({ type: 'delta', text: '准备就绪' });
  streamOf(first.call).end();
  await first.done;
  assert.equal(chatCalls().length, 1);
});

test('发送①：正常一轮——用户消息与助手占位即刻出现、输入框与草稿清掉；正文按流拼齐、作业号随消息落盘、收尾清掉在飞标记', async () => {
  resetWorld();
  const h = makeHarness();
  const { done, call } = await sendAndWaitRequest(h, '帮我写三句开场白');
  // 请求真发出去那一刻：界面上已经有「我说的话 + 一个等回复的气泡」
  assert.equal(h.messages.value.length, 2);
  assert.equal(h.messages.value[0].role, 'user');
  assert.equal(h.messages.value[0].content, '帮我写三句开场白');
  assert.equal(h.messages.value[1].role, 'assistant');
  assert.ok(h.messages.value[1].id, '助手占位在创建时就有稳定 ID，不能等服务端回写才补');
  assert.equal(h.input.value, '', '发出去就清输入框');
  assert.equal(h.draftClears.length, 1, '发出去就清草稿（刷新不会再把它当草稿恢复）');
  assert.equal(h.entered.value, true, '首屏发出第一条后进入对话页布局');
  assert.equal(h.sending.value, true, '在飞');
  assert.equal(historyOf(call).at(-1)?.content, '帮我写三句开场白', '发给后端的历史末条就是这句');
  const sentUser = (call.body?.messages as Array<{ id?: string; role?: string }> | undefined)?.at(-1);
  assert.ok(sentUser?.id, '用户消息的稳固 ID 必须随请求发给后端');
  assert.equal(sentUser?.id, h.messages.value[0].id, '后端与页面必须认同一条用户消息');
  assert.equal(call.body?.routingText, '帮我写三句开场白', '编程识别只看用户真正打的那句话');
  assert.equal(call.body?.convId, 'c1');
  const s = streamOf(call);
  s.send({ type: 'job', jobId: 'job-1' });
  s.send({ type: 'status', text: '正在思考…' });
  s.send({ type: 'delta', text: '第一句：' });
  s.send({ type: 'delta', text: '欢迎来到这里。' });
  s.end();
  await done;
  const ai = h.messages.value[1];
  assert.equal(ai.content, '第一句：欢迎来到这里。', '正文按流拼齐、一个字不丢');
  assert.equal(ai.status, '', '收尾清掉状态文字');
  assert.equal(ai.jobId, 'job-1', '作业号记在这条回复上（服务端落库与本地对得上同一条）');
  assert.equal(typeof ai.firstDeltaMs, 'number', '记下首字耗时');
  assert.equal(h.sending.value, false, '收尾后不在飞');
  assert.equal(h.liveArrays.has('c1'), false, '活数组登记已撤');
  assert.equal(h.activeJobs.has('c1'), false);
  assert.equal(lastPersistedOf(h, 'c1')[1]?.content, '第一句：欢迎来到这里。', '最终结果已落盘');
  assert.equal(calls.some((c) => c.url === '/api/home/suggestions/use'), false, '发送内容不得另存为首屏推荐');
});

test('发送②：生成中再发＝排队（写进本地、刷新不丢），前一条结束后自动接着发，发完队列清空', async () => {
  resetWorld();
  const h = makeHarness();
  const first = await sendAndWaitRequest(h, '第一个任务');
  h.input.value = '第二个任务';
  await h.pipe.onSend();
  assert.equal(chatCalls().length, 1, '排队的那条这时还没发');
  assert.ok(h.toasts.some((t) => t.includes('已排队') && t.includes('待办 1 个')), '如实告诉用户排上队了、第几个');
  assert.equal(h.input.value, '', '排上队也清输入框');
  assert.equal(h.pipe.queuedTasks.value.length, 1);
  await waitFor(() => (lsData.get('owlagent-queues:default') || '').includes('第二个任务'), '排队任务写进本地');
  streamOf(first.call).send({ type: 'delta', text: '一' });
  streamOf(first.call).end();
  await first.done;
  await waitFor(() => chatCalls().length === 2, '前一条结束后自动发出排队的那条');
  const second = lastChat();
  assert.equal(historyOf(second).at(-1)?.content, '第二个任务', '自动发出的就是排队的那句');
  assert.equal(h.pipe.queuedTasks.value.length, 0, '出队了');
  streamOf(second).send({ type: 'delta', text: '二' });
  streamOf(second).end();
  await waitFor(() => !h.sending.value, '第二条也收尾');
  await waitFor(() => !lsData.has('owlagent-queues:default'), '队列空了，本地记录也清掉');
  assert.deepEqual(h.messages.value.map((m) => m.content), ['第一个任务', '一', '第二个任务', '二']);
});

test('发送③：停止——通知后端真中止、回复挂「已停止」、排队的一并清掉不再自动发、刷新后也记得停过', async () => {
  resetWorld();
  const h = makeHarness();
  const run = await sendAndWaitRequest(h, '写一篇长文');
  const s = streamOf(run.call);
  s.send({ type: 'job', jobId: 'job-9' });
  s.send({ type: 'delta', text: '开头写到一半' });
  await waitFor(() => h.activeJobs.get('c1') === 'job-9', '拿到作业号');
  h.input.value = '排着的下一个';
  await h.pipe.onSend();
  assert.equal(h.pipe.queuedTasks.value.length, 1);
  h.pipe.stopGeneration('c1');
  await run.done;
  const ai = h.messages.value[1];
  assert.equal(ai.stoppedByUser, true, '被停的回复挂「已停止」');
  assert.ok((ai.content || '').includes('开头写到一半'), '已经生成的半截正文留着');
  assert.ok(calls.some((c) => c.url === '/api/chat/jobs/job-9/cancel' && c.method === 'POST'), '通知后端真中止（别让引擎在后台空烧额度）');
  assert.ok(h.toasts.some((t) => t.includes('已停止，并清空 1 个排队任务')), '排队的一并清掉并说清楚');
  assert.deepEqual(h.speakStops, ['c1'], '这条对话的朗读也一起停');
  assert.equal(h.sending.value, false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(chatCalls().length, 1, '停止之后排队的那条没有被自动发出去');
  assert.ok(loadStoppedConvs().has('c1'), '停过的对话记在本地——刷新后不再自动重连它');
});

test('发送④：出错——没配模型给「去配置模型」、会话过期给「请重新登录」、可重试的空回合给「重新生成」', async () => {
  resetWorld();
  const h = makeHarness();
  const a = await sendAndWaitRequest(h, '你好');
  streamOf(a.call).send({ type: 'error', error: '还没配置模型，请先到模型设置里添加' });
  streamOf(a.call).end();
  await a.done;
  const ai1 = h.messages.value[1];
  assert.equal(ai1.error, true);
  assert.ok((ai1.content || '').startsWith('⚠️'), '气泡里如实亮出错误');
  assert.equal(ai1.noModel, true, '没配模型 → 直达「去配置模型」');
  assert.equal(h.speakAborts.length, 1, '出错时自动朗读收火（错误提示绝不被念出来）');

  const b = await sendAndWaitRequest(h, '再试一次');
  streamOf(b.call).send({ type: 'error', error: '这一轮模型没有给出内容', retryable: true });
  streamOf(b.call).end();
  await b.done;
  const ai2 = h.messages.value[3];
  assert.equal(ai2.error, true);
  assert.equal(ai2.noModel, false, '可重试的空回合不给死路按钮');
  assert.equal(ai2.authExpired, false);

  chatStatus = 401;
  h.input.value = '过期了还发';
  await h.pipe.onSend();
  const ai3 = h.messages.value[5];
  assert.equal(ai3.error, true);
  assert.equal(ai3.authExpired, true, '会话过期 → 给「请重新登录」而不是死路「重试」');
  assert.equal(h.sending.value, false, '出错也收尾');
});

test('空流快速失败：一条命令只发一次、只显示一次，收尾后不再显示生成中', async () => {
  resetWorld();
  const h = makeHarness();
  const command = '帮我写10篇新闻报道，每篇不低于1000字，word文档发我';
  const run = await sendAndWaitRequest(h, command);
  streamOf(run.call).disconnect();
  await run.done;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(chatCalls().length, 1, '空流失败不得自动重新 POST 原命令');
  assert.equal(h.messages.value.filter((m) => m.role === 'user' && m.content === command).length, 1, '原命令只显示一次');
  assert.equal(h.inflight.c1, false, '失败后必须清除在飞状态');
  assert.equal(h.sending.value, false, '失败后不得一直显示生成中');
  assert.equal(h.activeJobs.has('c1'), false);
  assert.equal(h.pipe.queuedTasks.value.length, 0, '不得把原命令重新放回队列');
  assert.equal(h.messages.value[1]?.error, true, '空流必须显示真实错误，而不是干净空回复');
});

test('发送⑤：发不出去的拦下来、一个字不丢——音视频还在上传；要换 LOGO 却没带原文档', async () => {
  resetWorld();
  const h = makeHarness();
  h.input.value = '帮我整理这段录音';
  h.attachments.value = [{ name: '会议.mp3', mime: 'audio/mpeg', kind: 'media', phase: 'uploading' }];
  await h.pipe.onSend();
  assert.ok(h.toasts.some((t) => t.includes('音视频还在上传')), '如实提示等它传完');
  assert.equal(chatCalls().length, 0, '没有发出去');
  assert.equal(h.messages.value.length, 0, '对话里没多出半截消息');
  assert.equal(h.input.value, '帮我整理这段录音', '输入的话留着');
  assert.equal(h.attachments.value.length, 1, '附件留着');

  h.input.value = '把文档里的logo换成这张新的';
  h.attachments.value = [{ name: '新logo.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AAAA' }];
  await h.pipe.onSend();
  assert.ok(h.toasts.some((t) => t.includes('.docx')), '缺原文档 → 请把 Word 一起发来');
  assert.equal(chatCalls().length, 0, '绝不放行去「抽文字重生新 Word」（那会把原文档毁掉）');
  assert.equal(h.input.value, '把文档里的logo换成这张新的');
  assert.equal(h.attachments.value.length, 1);
});

test('要存到桌面：存成了说存好了，没存成把原因写在回复下面，没要求存就只给下载卡片', async () => {
  const saveNote = '没能存到 /Users/u/Desktop：macOS 没有允许 OwlAgent 写这个文件夹。文件已经做好，可以从下载卡片取。';
  const savedPath = '/Users/u/Desktop/成品';
  const docx = { name: '合同.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'text', dataUrl: 'data:application/octet-stream;base64,AAAA' } as const;
  const logo = { name: '新logo.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AAAA' } as const;
  async function answer(text: string, files: Attachment[], reply: Record<string, unknown>): Promise<ViewMessage> {
    resetWorld();
    logoReply = { ok: true, url: '/api/media/a.docx', name: '合同.docx', ...reply };
    videoReply = Promise.resolve(json({ ok: true, url: '/api/media/a.mp4', name: '样片.mp4', ...reply }));
    const h = makeHarness();
    h.input.value = text;
    h.attachments.value = files;
    await h.pipe.onSend();
    const last = lastPersistedOf(h, 'c1').at(-1);
    assert.ok(last, '回复要落盘');
    assert.equal(last.docs?.length, 1, '下载卡片一直都在');
    return last;
  }
  for (const [ask, files] of [
    ['替换文档里的logo，存到桌面', [docx, logo]],
    ['下载这个视频到桌面 https://douyin.example.test/fixture', []],
  ] as const) {
    const failed = await answer(ask, [...files], { saveNote });
    assert.ok(failed.content.endsWith('\n\n（' + saveNote + '）'), failed.content);
    assert.doesNotMatch(failed.content, /已保存到桌面|点下面卡片/);
    const saved = await answer(ask, [...files], { savedPath });
    assert.match(saved.content, /已保存到桌面。$/);
    const plain = await answer(ask, [...files], {});
    assert.doesNotMatch(plain.content, /桌面|没能/);
  }
});

test('发送⑥：同时最多 10 路在生成——第 11 路显示「排队中」、前面完成自动开始；排队中点停止＝「（已取消）」、从没发出去', async () => {
  resetWorld();
  const h = makeHarness();
  const runs: Array<{ done: Promise<void>; call: Call }> = [];
  for (let i = 1; i <= 10; i++) {
    h.currentId.value = 'c' + i;
    h.messages.value = [];
    runs.push(await sendAndWaitRequest(h, '任务' + i));
  }
  // 第 11、12 路：没有名额，只排队
  const queued: Array<{ convId: string; msgs: ViewMessage[]; done: Promise<void> }> = [];
  for (const i of [11, 12]) {
    h.currentId.value = 'c' + i;
    const msgs: ViewMessage[] = [];
    h.messages.value = msgs;
    h.input.value = '任务' + i;
    const done = h.pipe.onSend();
    await waitFor(() => h.liveArrays.has('c' + i), `第 ${i} 路登记上`);
    queued.push({ convId: 'c' + i, msgs: h.liveArrays.get('c' + i) ?? msgs, done });
  }
  assert.equal(chatCalls().length, 10, '同时只发出 10 路');
  assert.equal(queued[0].msgs[1]?.status, '排队中…', '多出来的如实显示「排队中」');
  // 第 12 路排队中点停止：取消、名额不占
  h.pipe.stopGeneration('c12');
  await queued[1].done;
  assert.equal(queued[1].msgs[1]?.content, '（已取消）');
  // 第 1 路完成 → 第 11 路自动开始
  streamOf(runs[0].call).end();
  await runs[0].done;
  await waitFor(() => chatCalls().length === 11, '前面完成后第 11 路自动开始');
  assert.equal(historyOf(lastChat()).at(-1)?.content, '任务11');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(chatCalls().length, 11, '被取消的第 12 路从没发出去');
  for (const r of runs.slice(1)) streamOf(r.call).end();
  streamOf(lastChat()).end();
  await Promise.all([...runs.map((r) => r.done), queued[0].done]);
});

test('发送⑦：定向发送（方案卡超时补齐）只写目标对话——眼前这条对话的输入框、附件、草稿、技能一个都不碰', async () => {
  resetWorld();
  const aMsgs: ViewMessage[] = [
    { role: 'user', content: '帮我定个方案', at: 1 },
    { role: 'assistant', content: '请选一个方案', at: 2 },
  ];
  const bMsgs: ViewMessage[] = [{ role: 'user', content: '我在另一条对话里', at: 3 }];
  const h = makeHarness({ convId: 'B', messages: bMsgs, conversations: [{ id: 'A', title: 'A', updatedAt: 2, messages: aMsgs }] });
  h.input.value = '我正在打的字';
  h.attachments.value = [{ name: '资料.txt', mime: 'text/plain', kind: 'text', text: '资料正文' }];
  h.activeSkillIds.value = ['skill-1'];
  const done = h.pipe.sendToConv('A', '我的选择：方案二');
  await waitFor(() => chatCalls().length === 1, '定向发送发到后端');
  const call = lastChat();
  assert.equal(call.body?.convId, 'A', '发到目标对话');
  assert.deepEqual(call.body?.skillIds, [], '眼前这条对话选的技能不带过去（带了就是串）');
  assert.equal(aMsgs.at(-2)?.content, '我的选择：方案二', '用户那句写进目标对话');
  assert.equal(bMsgs.length, 1, '眼前这条对话一条都没多');
  assert.equal(h.input.value, '我正在打的字', '输入框原样');
  assert.equal(h.attachments.value.length, 1, '附件原样');
  assert.equal(h.draftClears.length, 0, '草稿没被清');
  streamOf(call).send({ type: 'delta', text: '好的，按方案二来' });
  streamOf(call).end();
  await done;
  assert.equal(aMsgs.at(-1)?.content, '好的，按方案二来', '回复落在目标对话');
});

test('发送⑧：编程任务中途补充——递给在跑的作业、不打断不新开一轮；补充没赶上就如实改排队', async () => {
  resetWorld();
  const h = makeHarness();
  h.isCodingRun.value = true;
  const run = await sendAndWaitRequest(h, '做一个待办小程序');
  streamOf(run.call).send({ type: 'job', jobId: 'job-s' });
  await waitFor(() => h.activeJobs.get('c1') === 'job-s', '拿到作业号');
  h.input.value = '顺便加上单元测试';
  await h.pipe.onSend();
  const steer = calls.find((c) => c.url === '/api/chat/steer');
  assert.equal(steer?.body?.jobId, 'job-s', '补充递给正在跑的那个作业');
  assert.equal(steer?.body?.text, '顺便加上单元测试');
  assert.equal(chatCalls().length, 1, '不新开一轮');
  const steerMsg = h.messages.value.find((m) => m.steer === true);
  assert.equal(steerMsg?.content, '顺便加上单元测试', '补充的话以「补充」形态出现在对话里');
  assert.ok(h.toasts.some((t) => t.includes('已补充给它了')));
  assert.equal(h.input.value, '');

  steerReply = { ok: true, alive: false }; // 作业刚好做完这一轮
  h.input.value = '再改个颜色';
  await h.pipe.onSend();
  assert.ok(h.toasts.some((t) => t.includes('补充没赶上') && t.includes('已为您排队')), '如实说补充没赶上、改成排队了');
  assert.equal(h.pipe.queuedTasks.value.length, 1);
  streamOf(run.call).end();
  await run.done;
  await waitFor(() => chatCalls().length === 2, '排队的补充在这一轮结束后发出');
  streamOf(lastChat()).end();
  await waitFor(() => !h.sending.value, '收尾');
});

test('发送⑨：工具轨迹、文档卡片、生成图都落到这一条回复上并落盘', async () => {
  resetWorld();
  const h = makeHarness();
  const run = await sendAndWaitRequest(h, '做一份产品介绍 Word，再配一张图');
  const s = streamOf(run.call);
  s.send({ type: 'tool', name: 'make_document', args: '{"format":"docx"}' });
  s.send({ type: 'tool_result', name: 'make_document', summary: '已生成 产品介绍.docx' });
  s.send({ type: 'file', url: '/api/media/u/产品介绍.docx', name: '产品介绍', ext: 'docx' });
  s.send({ type: 'image', images: [{ url: '/api/media/u/配图.png' }] });
  s.send({ type: 'delta', text: '做好了' });
  s.end();
  await run.done;
  const ai = h.messages.value[1];
  assert.equal(ai.tools?.[0]?.name, 'make_document');
  assert.equal(ai.tools?.[0]?.done, true, '工具轨迹标完成');
  assert.equal(ai.tools?.[0]?.summary, '已生成 产品介绍.docx');
  assert.equal(ai.docs?.[0]?.url, '/api/media/u/产品介绍.docx', '文档卡片');
  assert.deepEqual(ai.images, ['/api/media/u/配图.png'], '生成图');
  const saved = lastPersistedOf(h, 'c1')[1];
  assert.equal(saved?.docs?.[0]?.name, '产品介绍', '文档卡片已落盘（刷新 / 换机仍在）');
  assert.deepEqual(saved?.images, ['/api/media/u/配图.png'], '生成图已落盘');
});

test('发送⑩：生成途中切走对话——结果只回到发起的那条对话，绝不串到眼前这条', async () => {
  resetWorld();
  const h = makeHarness({ convId: 'A' });
  const run = await sendAndWaitRequest(h, '在 A 里问的问题');
  const aMsgs = h.messages.value;
  const bMsgs: ViewMessage[] = [{ role: 'user', content: 'B 里原有的', at: 1 }];
  h.currentId.value = 'B';
  h.messages.value = bMsgs;
  streamOf(run.call).send({ type: 'delta', text: 'A 的回答' });
  streamOf(run.call).send({ type: 'image', images: [{ url: '/api/media/u/a.png' }] });
  streamOf(run.call).end();
  await run.done;
  assert.equal(aMsgs[1].content, 'A 的回答', '回答回到 A');
  assert.deepEqual(aMsgs[1].images, ['/api/media/u/a.png']);
  assert.equal(bMsgs.length, 1, 'B 一条都没多');
  assert.equal(h.currentId.value, 'B', '眼前仍是 B');
  assert.deepEqual(h.messages.value.map((m) => m.content), ['B 里原有的'], '眼前这条对话内容原样');
  assert.equal(lastPersistedOf(h, 'A')[1]?.content, 'A 的回答', '落盘也落在 A');
});

test('发送⑪：刷新后重连补回正文；已完成且有真结果的不重连（不毁真结果）；重试把失败那条换成新回复；刷新后排队任务恢复', async () => {
  resetWorld();
  // 刷新后重连：本地只有「我说的话 + 空占位」，作业还在跑
  const h = makeHarness({ messages: [{ role: 'user', content: '长任务', at: 1 }, { role: 'assistant', content: '', at: 2 }] });
  const re = h.pipe.reconnectJob({ jobId: 'job-r', convId: 'c1', done: false });
  await waitFor(() => calls.some((c) => c.url === '/api/chat/jobs/job-r'), '重连到作业');
  const rs = calls.find((c) => c.url === '/api/chat/jobs/job-r');
  if (!rs?.stream) throw new Error('重连没有流');
  rs.stream.send({ type: 'delta', text: '续上的正文' });
  rs.stream.end();
  await re;
  assert.equal(h.messages.value[1].content, '续上的正文', '重连把正文补回来');
  assert.equal(h.messages.value[1].jobId, 'job-r');
  assert.equal(h.sending.value, false);

  // 已完成、且本地已有真结果 → 不重连
  resetWorld();
  const h2 = makeHarness({ messages: [{ role: 'user', content: '问', at: 1 }, { role: 'assistant', content: '真答案', at: 2 }] });
  await h2.pipe.reconnectJob({ jobId: 'job-done', convId: 'c1', done: true });
  assert.equal(calls.length, 0, '不去重连');
  assert.equal(h2.messages.value[1].content, '真答案', '真结果原样');

  // 重试：失败那条被新回复替换
  resetWorld();
  const failed: ViewMessage = { role: 'assistant', content: '⚠️ 出错了', at: 2, error: true };
  const h3 = makeHarness({ messages: [{ role: 'user', content: '写首诗', at: 1 }, failed] });
  const retry = h3.pipe.retryTurn(failed);
  await waitFor(() => chatCalls().length === 1, '重试发出');
  assert.deepEqual(historyOf(lastChat()).map((m) => m.content), ['写首诗'], '重发的历史里不带失败那条');
  await retry; // 重试是「发出去不等结果」的写法：函数返回只代表已发起，结果要等这一轮收尾
  streamOf(lastChat()).send({ type: 'delta', text: '春眠不觉晓' });
  streamOf(lastChat()).end();
  await waitFor(() => !h3.sending.value, '重试这一轮收尾');
  assert.equal(h3.messages.value.length, 2, '失败那条被换掉、不是多一条');
  assert.equal(h3.messages.value[1].content, '春眠不觉晓');
  assert.equal(h3.messages.value.includes(failed), false);

  // 刷新后排队任务恢复
  resetWorld();
  lsData.set('owlagent-queues:default', JSON.stringify({ c1: [{ text: '刷新前排着的', attachments: [] }] }));
  const h4 = makeHarness();
  h4.pipe.restoreQueues();
  assert.equal(h4.pipe.queuedTasks.value.length, 1, '刷新前排着的任务还在');
  assert.equal(h4.pipe.queuedTasks.value[0].text, '刷新前排着的');
});

// —— 三条路径（首发 / 重试 / 刷新后续看）是三份各写各的流式回调块：以后谁只改一处，这里当场红 ——
const RICH_SCRIPT: Array<Record<string, unknown>> = [
  { type: 'job', jobId: 'job-p' },
  { type: 'coding', signal: 'edit' },
  { type: 'skills', applied: [{ name: '品牌文案', reason: '命中关键词', confidence: 'high' }] },
  { type: 'plans', question: '选哪种做法？', items: [{ title: '方案一', detail: '快' }, { title: '方案二', detail: '稳' }], recommended: 1 },
  { type: 'coding_plan', steps: [{ text: '写代码', status: 'done' }, { text: '跑测试', status: 'doing' }], kind: 'coding', verify: { cmd: 'npm test', ok: true } },
  { type: 'delegate_progress', tasks: [{ title: '查资料', status: 'done' }], kind: 'research' },
  { type: 'files_changed', path: 'src/app.ts', op: 'edit', backup: 'b1' },
  { type: 'shell', cmd: 'npm test', code: 0, cwd: '.', out: 'ok', err: '' },
  { type: 'status', text: '正在整理…' },
  { type: 'tool', name: 'make_document', args: '{}' },
  { type: 'tool_result', name: 'make_document', summary: '已生成' },
  { type: 'file', url: '/api/media/u/a.docx', name: 'a', ext: 'docx' },
  { type: 'image', images: [{ url: '/api/media/u/a.png' }] },
  { type: 'video', url: '/api/media/u/a.mp4', mime: 'video/mp4' },
  { type: 'confirm', command: 'rm -rf build', title: '删目录', risk: 'high' },
  { type: 'delta', text: '全部做完了' },
];
/** 回复里「用户看得见、会落盘」的那些字段（时间类字段三条路径本就各记各的时刻，不比）。 */
function visibleProjection(m: ViewMessage | undefined): unknown {
  if (!m) return null;
  return JSON.parse(
    JSON.stringify({
      content: m.content,
      status: m.status || '',
      error: !!m.error,
      tools: m.tools,
      docs: m.docs,
      images: m.images,
      videos: m.videos,
      plans: m.plans ? { question: m.plans.question, items: (m.plans.items ?? []).map((i) => i.title), recommended: m.plans.recommended, steps: (m.plans.steps ?? []).map((s) => ({ question: s.question, items: (s.items ?? []).map((i) => i.title), recommended: s.recommended })) } : null,
      codingPlan: m.codingPlan,
      codingPlanKind: m.codingPlanKind,
      codingVerify: m.codingVerify,
      delegateProgress: m.delegateProgress,
      delegateKind: m.delegateKind,
      filesChanged: m.filesChanged,
      shellRuns: m.shellRuns,
      skills: m.skills,
      coding: m.coding,
      confirm: m.confirm,
    }),
  );
}
function feed(s: FakeStream): void {
  for (const ev of RICH_SCRIPT) s.send(ev);
  s.end();
}

test('发送⑫：同一串服务端事件，首发 / 重试 / 刷新后续看三条路径落到回复上的结果一模一样（方案卡、计划、终端、文件改动、产物一个都不漏）', async () => {
  resetWorld();
  const a = makeHarness();
  const sent = await sendAndWaitRequest(a, '做个东西');
  feed(streamOf(sent.call));
  await sent.done;
  const viaSend = visibleProjection(a.messages.value[1]);
  if (!viaSend || !a.messages.value[1].plans) throw new Error('夹具没造出方案卡（首发这条都没有，下面的比对会空转）');

  resetWorld();
  const failed: ViewMessage = { role: 'assistant', content: '⚠️ 出错了', at: 2, error: true };
  const b = makeHarness({ messages: [{ role: 'user', content: '做个东西', at: 1 }, failed] });
  await b.pipe.retryTurn(failed);
  await waitFor(() => chatCalls().length === 1, '重试发出');
  feed(streamOf(lastChat()));
  await waitFor(() => !b.sending.value, '重试收尾');
  assert.deepEqual(visibleProjection(b.messages.value[1]), viaSend, '重试这条路径必须和首发一样（此前漏了方案卡）');

  resetWorld();
  const c = makeHarness({ messages: [{ role: 'user', content: '做个东西', at: 1 }, { role: 'assistant', content: '', at: 2 }] });
  const re = c.pipe.reconnectJob({ jobId: 'job-p', convId: 'c1', done: false });
  await waitFor(() => calls.some((x) => x.url === '/api/chat/jobs/job-p' && !!x.stream), '续看连上');
  const rc = calls.find((x) => x.url === '/api/chat/jobs/job-p' && !!x.stream);
  if (!rc) throw new Error('续看没有流');
  feed(streamOf(rc));
  await re;
  assert.deepEqual(visibleProjection(c.messages.value[1]), viaSend, '刷新后续看这条路径必须和首发一样');
});

test('发送⑬：重试发给后端的本轮设定和首发一致——极简模式、这条对话手动选的技能、助手消息时间戳都带上', async () => {
  resetWorld();
  const a = makeHarness();
  a.activeSkillIds.value = ['skill-x'];
  const app = useAppStore();
  const prevMinimal = app.minimalMode;
  app.minimalMode = true;
  try {
    const sent = await sendAndWaitRequest(a, '用极简模式问一句');
    const sendBody = sent.call.body;
    if (sendBody?.minimal !== true) throw new Error('夹具没打开极简模式（首发都没带，下面的比对会空转）');
    streamOf(sent.call).send({ type: 'error', error: '模型开小差了' });
    streamOf(sent.call).end();
    await sent.done;
    const failed = a.messages.value[1];
    const before = chatCalls().length;
    await a.pipe.retryTurn(failed);
    await waitFor(() => chatCalls().length === before + 1, '重试发出');
    const retryCall = lastChat();
    assert.equal(retryCall.body?.minimal, true, '极简模式下重试仍按极简跑（不偷偷换回完整加注）');
    assert.deepEqual(retryCall.body?.skillIds, ['skill-x'], '这条对话手动选的技能，重试时照样带上');
    assert.equal(typeof retryCall.body?.assistantAt, 'number', '助手消息时间戳随请求带上（服务端落库与本地同一时刻）');
    assert.equal(a.messages.value[1].minimal, true, '重试出的回复同样挂「极简」角标');
    streamOf(retryCall).send({ type: 'delta', text: '好了' });
    streamOf(retryCall).end();
    await waitFor(() => !a.sending.value, '重试收尾');
  } finally {
    app.minimalMode = prevMinimal;
  }
});

test('发送⑭：刷新后续看一条还在跑的编程任务——刷新前已落盘的终端记录不重复（重放前清干净、按事件重建）；同一条命令真跑了两次、输出一样，照样记两条', async () => {
  resetWorld();
  const failRun = { cmd: 'npm test', code: 1, cwd: '.', out: '2 failed', err: '', saved: '' };
  const passRun = { cmd: 'npm test', code: 0, cwd: '.', out: 'all passed', err: '', saved: '' };
  // 刷新前已经落盘的样子：正文写了半截，同一条测试命令跑了两次、两次都失败（两条记录一模一样，但确实是两次）
  const before: ViewMessage = {
    role: 'assistant',
    content: '先跑两遍测试',
    at: 2,
    jobId: 'job-s',
    tools: [
      { name: 'run_command', args: '{}', done: true, summary: '2 failed' },
      { name: 'run_command', args: '{}', done: true, summary: '2 failed' },
    ],
    shellRuns: [{ ...failRun }, { ...failRun }],
    filesChanged: [{ path: 'src/a.ts', op: 'edit' }],
  };
  const h = makeHarness({ messages: [{ role: 'user', content: '修好测试', at: 1 }, before] });
  const re = h.pipe.reconnectJob({ jobId: 'job-s', convId: 'c1', done: false });
  await waitFor(() => calls.some((c) => c.url === '/api/chat/jobs/job-s' && !!c.stream), '续看连上');
  const rs = calls.find((c) => c.url === '/api/chat/jobs/job-s' && !!c.stream);
  if (!rs?.stream) throw new Error('续看没有流');
  // 服务端从头重放这条作业：刷新前那几件原样再来一遍，再加上刷新后新发生的（改文件、又连跑两遍测试都通过——两次输出一字不差）
  for (let k = 0; k < 2; k++) {
    rs.stream.send({ type: 'tool', name: 'run_command', args: '{}' });
    rs.stream.send({ type: 'shell', ...failRun });
    rs.stream.send({ type: 'tool_result', name: 'run_command', summary: '2 failed' });
  }
  rs.stream.send({ type: 'delta', text: '先跑两遍测试' });
  rs.stream.send({ type: 'files_changed', path: 'src/a.ts', op: 'write' });
  rs.stream.send({ type: 'files_changed', path: 'src/a.ts', op: 'edit', backup: 'b1', backup2: 'b0' });
  rs.stream.send({ type: 'files_changed', path: 'src/b.ts', op: 'edit', backup: 'other-b' });
  for (let k = 0; k < 2; k++) {
    rs.stream.send({ type: 'tool', name: 'run_command', args: '{}' });
    rs.stream.send({ type: 'shell', ...passRun });
    rs.stream.send({ type: 'tool_result', name: 'run_command', summary: 'all passed' });
  }
  rs.stream.send({ type: 'delta', text: '，修好了' });
  rs.stream.end();
  await re;
  const m = h.messages.value[1];
  assert.deepEqual(m.shellRuns, [failRun, failRun, passRun, passRun], '终端记录按事件重建：刷新前那两次不重复，刷新后连跑的两次也不被并成一次');
  assert.equal(m.tools?.length, 4, '工具轨迹不翻倍');
  assert.equal(m.content, '先跑两遍测试，修好了', '正文不翻倍');
  assert.deepEqual(m.filesChanged, [
    { path: 'src/a.ts', op: 'edit', backup: 'b1', backup2: 'b0' },
    { path: 'src/b.ts', op: 'edit', backup: 'other-b', backup2: undefined },
  ], '重放不重复，且同一文件真实修改的最新操作与备份链都保留');
  assert.deepEqual(lastPersistedOf(h, 'c1')[1]?.shellRuns, [failRun, failRun, passRun, passRun], '落盘的也是这四条（重复的不会被存下来）');
});

test('发送⑮：引擎每轮都发的「本轮结束」不再被当成没见过的事件告警；真没见过的类型照样告警、同一种只报一次（排障信号不被噪音淹没）', async () => {
  resetWorld();
  const h = makeHarness();
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  };
  try {
    const { done, call } = await sendAndWaitRequest(h, '你好');
    const s = streamOf(call);
    s.send({ type: 'delta', text: '你好呀' });
    s.send({ type: 'done' });
    s.send({ type: 'future_kind_15', n: 1 });
    s.send({ type: 'future_kind_15', n: 2 });
    s.end();
    await done;
    assert.equal(h.messages.value[1].content, '你好呀', '正文照常拼齐');
    assert.equal(warns.filter((w) => w.includes('「done」')).length, 0, '「本轮结束」是已知事件，不告警（此前每个页面第一轮对话都要报一次）');
    assert.equal(warns.filter((w) => w.includes('「future_kind_15」')).length, 1, '真没见过的类型照样告警，同一种只报一次');
  } finally {
    console.warn = origWarn;
  }
});

function feedTemporaryRecovery(s: FakeStream): void {
  s.send({ type: 'delta', text: '错误前的正文 ⚠️ 前置合法提醒\n' });
  s.send({ type: 'error', error: '服务暂时出了点问题，请稍后再试' });
  s.send({ type: 'status', text: '连接已恢复，继续生成' });
  s.send({ type: 'delta', text: '恢复后的正文 ⚠️ 合法提醒' });
  s.send({ type: 'image', images: [{ url: '/api/media/u/recovered.png' }] });
  s.send({ type: 'video', url: '/api/media/u/recovered.mp4', mime: 'video/mp4' });
  s.send({ type: 'file', url: '/api/media/u/recovered.docx', name: 'recovered', ext: 'docx' });
  s.end();
}

function assertTemporaryRecovery(m: ViewMessage | undefined): void {
  assert.ok(m, '助手消息存在');
  assert.equal(m.content, '错误前的正文 ⚠️ 前置合法提醒\n恢复后的正文 ⚠️ 合法提醒', '只精确撤销本次错误后缀，错误前后的合法 ⚠️ 文本都原样保留');
  assert.equal(!!m.error, false, '有效产出后最终撤销错误态');
  assert.equal(!!m.authExpired, false);
  assert.equal(!!m.noModel, false);
  assert.equal(m.errorDetail, undefined);
  assert.deepEqual(m.images, ['/api/media/u/recovered.png']);
  assert.deepEqual(m.videos, ['/api/media/u/recovered.mp4']);
  assert.equal(m.docs?.[0]?.url, '/api/media/u/recovered.docx');
}

test('P1-23：error→status→真实 delta/image/video/file→end，首发 / 重试 / 重连三路都撤销本次错误后缀和错误态', async () => {
  resetWorld();
  const a = makeHarness();
  const sent = await sendAndWaitRequest(a, '首发恢复');
  feedTemporaryRecovery(streamOf(sent.call));
  await sent.done;
  assertTemporaryRecovery(a.messages.value[1]);

  resetWorld();
  const failed: ViewMessage = { role: 'assistant', content: '⚠️ 上一次失败', at: 2, error: true };
  const b = makeHarness({ messages: [{ role: 'user', content: '重试恢复', at: 1 }, failed] });
  await b.pipe.retryTurn(failed);
  await waitFor(() => chatCalls().length === 1, '重试发出');
  feedTemporaryRecovery(streamOf(lastChat()));
  await waitFor(() => !b.sending.value, '重试收尾');
  assertTemporaryRecovery(b.messages.value[1]);

  resetWorld();
  const c = makeHarness({ messages: [{ role: 'user', content: '重连恢复', at: 1 }, { role: 'assistant', content: '', at: 2 }] });
  const re = c.pipe.reconnectJob({ jobId: 'job-recovery', convId: 'c1', done: false });
  await waitFor(() => calls.some((x) => x.url === '/api/chat/jobs/job-recovery' && !!x.stream), '重连连上');
  const rc = calls.find((x) => x.url === '/api/chat/jobs/job-recovery' && !!x.stream);
  if (!rc) throw new Error('重连没有流');
  feedTemporaryRecovery(streamOf(rc));
  await re;
  assertTemporaryRecovery(c.messages.value[1]);
});

function assertTerminalError(m: ViewMessage | undefined): void {
  assert.ok(m, '助手消息存在');
  assert.equal(m.error, true, '真正 error→end 仍保留错误态与重试入口');
  assert.ok((m.content || '').includes('服务暂时出了点问题'), '错误后缀仍如实显示');
  assert.ok(!(m.content || '').includes('合法提醒'), '没有真实产出就不能伪报恢复');
}

function feedTerminalError(s: FakeStream): void {
  s.send({ type: 'error', error: '服务暂时出了点问题，请稍后再试' });
  s.send({ type: 'status', text: '只是状态，不是产出' });
  s.send({ type: 'done' });
  s.end();
}

test('P1-23：真正 error→status/done→end 在三路都仍显示错误与重试，status/done 不无脑清错', async () => {
  resetWorld();
  const a = makeHarness();
  const sent = await sendAndWaitRequest(a, '首发真错误');
  feedTerminalError(streamOf(sent.call));
  await sent.done;
  assertTerminalError(a.messages.value[1]);

  resetWorld();
  const failed: ViewMessage = { role: 'assistant', content: '⚠️ 上一次失败', at: 2, error: true };
  const b = makeHarness({ messages: [{ role: 'user', content: '重试真错误', at: 1 }, failed] });
  await b.pipe.retryTurn(failed);
  await waitFor(() => chatCalls().length === 1, '重试发出');
  feedTerminalError(streamOf(lastChat()));
  await waitFor(() => !b.sending.value, '重试收尾');
  assertTerminalError(b.messages.value[1]);

  resetWorld();
  const c = makeHarness({ messages: [{ role: 'user', content: '重连真错误', at: 1 }, { role: 'assistant', content: '', at: 2 }] });
  const re = c.pipe.reconnectJob({ jobId: 'job-terminal-error', convId: 'c1', done: false });
  await waitFor(() => calls.some((x) => x.url === '/api/chat/jobs/job-terminal-error' && !!x.stream), '重连连上');
  const rc = calls.find((x) => x.url === '/api/chat/jobs/job-terminal-error' && !!x.stream);
  if (!rc) throw new Error('重连没有流');
  feedTerminalError(streamOf(rc));
  await re;
  assertTerminalError(c.messages.value[1]);
});

test('首屏已发送的对话不再从头订阅，正文和表格各写入一次', async () => {
  resetWorld();
  const h = makeHarness();
  const run = await sendAndWaitRequest(h, '设备交接时，现场核对哪些内容？');
  const stream = streamOf(run.call);
  const job = { jobId: 'initial', convId: 'c1', done: false };
  const owner = h.aborters.get('c1');
  stream.send({ type: 'job', jobId: job.jobId });
  await waitFor(() => h.activeJobs.has('c1'), '已拿到本页作业');
  const other = h.pipe.reconnectJob(job);
  await new Promise(resolve => setTimeout(resolve, 0));
  const extras = calls.filter(c => c.url === '/api/chat/jobs/initial');
  const sameOwner = h.aborters.get('c1') === owner;
  const chunks = ['交接时，', '逐一核对。', '\n\n| 项目 | 内容 |\n|---|---|\n| 设备 | 编号 |'];
  for (const text of chunks) {
    stream.send({ type: 'delta', text });
    for (const subscriber of extras) streamOf(subscriber).send({ type: 'delta', text });
  }
  stream.end();
  for (const subscriber of extras) streamOf(subscriber).end();
  await Promise.all([run.done, other]);
  assert.equal(h.messages.value[1].content, chunks.join(''));
  assert.equal(lastPersistedOf(h, 'c1')[1].content, chunks.join(''));
  assert.equal(extras.length, 0);
  assert.equal(sameOwner, true);
  assert.equal(h.sending.value, false);
});

test('两个恢复请求同时等历史，只接一路，模型真发两次相同片段则保留两次', async () => {
  resetWorld();
  const h = makeHarness({ messages: [{ role: 'user', content: '原样重复', at: 1 }, { role: 'assistant', content: '', at: 2 }] });
  const job = { jobId: 'restore-once', convId: 'c1', done: false };
  const runs = [h.pipe.reconnectJob(job), h.pipe.reconnectJob(job)];
  await waitFor(() => calls.some(c => !!c.stream), '开始重连');
  const streams = calls.filter(c => c.url === '/api/chat/jobs/restore-once');
  for (const c of streams) {
    streamOf(c).send({ type: 'delta', text: '好' });
    streamOf(c).send({ type: 'delta', text: '好' });
    streamOf(c).end();
  }
  await Promise.all(runs);
  assert.equal(streams.length, 1);
  assert.equal(h.messages.value[1].content, '好好');
});

test('加载期间用户停止，或末条回复已换成另一个作业，旧重连不得覆盖正文', async () => {
  for (const mode of ['stop', 'change', 'dispose']) {
    resetWorld();
    const h = makeHarness({ messages: [{ role: 'user', content: '新一轮', at: 1 }, { role: 'assistant', content: '新内容', at: 2 }] });
    const pending = h.pipe.reconnectJob({ jobId: 'old', convId: 'c1', done: false });
    if (mode === 'stop') h.stoppedConvs.add('c1');
    if (mode === 'change') h.messages.value[1].jobId = 'new';
    if (mode === 'dispose') h.pipe.disposeSendTimers();
    await new Promise(resolve => setTimeout(resolve, 0));
    const extras = calls.filter(c => c.url === '/api/chat/jobs/old');
    for (const c of extras) streamOf(c).end();
    await pending;
    assert.equal(extras.length, 0, mode);
    assert.equal(h.messages.value[1].content, '新内容', mode);
  }
});

test('刷新同一对话的多轮任务时按消息上的作业号续接，不把早先的结果填给本轮', async () => {
  resetWorld();
  const h = makeHarness({ messages: [{ role: 'user', content: '继续', at: 1 }, { role: 'assistant', content: '', at: 2, jobId: 'current' }] });
  const finished = h.pipe.reconnectJob(['first', 'current', 'other'].map(jobId => ({ jobId, convId: 'c1', done: true })));
  await waitFor(() => calls.some(c => !!c.stream), '等待当前续接');
  const streams = calls.filter(c => !!c.stream);
  for (const c of streams) {
    streamOf(c).send({ type: 'delta', text: c.url.endsWith('/current') ? '本轮' : '旧内容' });
    streamOf(c).end();
  }
  await finished;
  assert.deepEqual(streams.map(c => c.url), ['/api/chat/jobs/current']);
  assert.equal(h.messages.value[1].content, '本轮');
});

function switchingModel() {
  resetWorld();
  let resolve!: (ok: boolean) => void;
  let selection: Promise<boolean> | undefined = new Promise<boolean>(done => { resolve = done; });
  const h = makeHarness({ pendingSelection: () => selection });
  h.input.value = '只发给新模型';
  return { h, settle(ok: boolean) { selection = undefined; resolve(ok); } };
}

test('同一草稿在发送准备期间重复回车只提交一次，下一条输入仍能排队', async () => {
  resetWorld();
  const h = makeHarness();
  h.input.value = '只要一份';
  const sends = [h.pipe.onSend(), h.pipe.onSend()];
  await waitFor(() => chatCalls().length > 0, '首次发送');
  const count = chatCalls().length;
  for (const call of chatCalls()) streamOf(call).end();
  await Promise.all(sends);
  assert.equal(count, 1);
  assert.equal(h.messages.value.filter(m => m.role === 'user').length, 1);
  assert.equal(h.draftClears.length, 1);
  const next = await sendAndWaitRequest(h, '下一条');
  h.input.value = '待办';
  await Promise.all([h.pipe.onSend(), h.pipe.onSend()]);
  assert.equal(h.pipe.queuedTasks.value.length, 1);
  h.pipe.cancelQueued(0);
  streamOf(next.call).end();
  await next.done;
});

test('本会话卡片发送指定文字时，不能附带正在编辑的文件、技能或清除草稿', async () => {
  resetWorld();
  const h = makeHarness();
  h.input.value = '确认';
  h.attachments.value = [{ kind: 'text', name: '下一个任务.txt', mime: 'text/plain', text: '与当前卡片无关' }];
  h.activeSkillIds.value = ['只用于下一条'];
  const pending = h.pipe.onSend({ text: '确认' });
  await waitFor(() => chatCalls().length === 1, '卡片消息');
  const call = lastChat();
  streamOf(call).end();
  await pending;
  assert.equal(historyOf(call).at(-1)?.content, '确认');
  assert.equal(JSON.stringify(call.body).includes('与当前卡片无关'), false);
  assert.equal(JSON.stringify(call.body).includes('只用于下一条'), false);
  assert.equal(h.input.value, '确认');
  assert.equal(h.attachments.value.length, 1);
  assert.equal(h.draftClears.length, 0);
});

test('切换模型时连点发送，等默认模型确认后只提交一次', async () => {
  const { h, settle } = switchingModel();
  const first = h.pipe.onSend();
  const second = h.pipe.onSend();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(chatCalls().length, 0);
  assert.equal(h.input.value, '只发给新模型');
  settle(true);
  await waitFor(() => chatCalls().length === 1, '新模型确认后发送');
  const call = lastChat();
  streamOf(call).end();
  await Promise.all([first, second]);
  assert.equal(historyOf(call).at(-1)?.content, '只发给新模型');
  assert.equal(h.draftClears.length, 1);
  assert.equal(h.pipe.queuedTasks.value.length, 0);
  assert.equal(chatCalls().length, 1);
});

test('切换失败时保留原稿、附件和技能，不能把内容交给旧模型', async () => {
  const { h, settle } = switchingModel();
  h.attachments.value = [{ name: '原件.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AAAA' }];
  h.activeSkillIds.value = ['工作'];
  const send = h.pipe.onSend();
  settle(false);
  await send;
  assert.equal(chatCalls().length, 0);
  assert.equal(h.input.value, '只发给新模型');
  assert.equal(h.attachments.value[0]?.name, '原件.png');
  assert.deepEqual(h.activeSkillIds.value, ['工作']);
  assert.equal(h.draftClears.length, 0);
});

test('等待切换时改写输入、增删附件或切换对话，不再代发先前的内容', async () => {
  for (const update of ['text', 'attachment', 'skill', 'conv', 'dispose']) {
    const { h, settle } = switchingModel();
    const pending = h.pipe.onSend();
    if (update === 'text') h.input.value = '改了内容';
    if (update === 'attachment') h.attachments.value = [{ name: '新件.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AAAA' }];
    if (update === 'skill') h.activeSkillIds.value = ['新技能'];
    if (update === 'conv') h.currentId.value = 'next';
    if (update === 'dispose') h.pipe.disposeSendTimers();
    settle(true);
    await pending;
    assert.equal(chatCalls().length, 0, update);
    assert.equal(h.draftClears.length, 0, update);
  }
});

test('推理设置保存期间不删除待重试的消息', async () => {
  const { h, settle } = switchingModel();
  h.messages.value = [{ role: 'user', content: '重试' }, { role: 'assistant', content: '错误提示' }];
  const failed = h.messages.value[1];
  const retry = h.pipe.retryTurn(failed);
  settle(false);
  await retry;
  assert.equal(h.messages.value[1], failed);
  assert.equal(chatCalls().length, 0);
});

const selectedA = { workspace: 'team', providerId: 'a', model: 'same', routing: 'v1' };
const selectedB = { ...selectedA, providerId: 'b', routing: 'v2' };

test('等历史消息时撤回图片、追加文件、改写正文、切换技能或模型，发送前重新确认', async () => {
  for (const change of ['remove', 'add', 'text', 'skill', 'model']) {
    resetWorld();
    let selected = selectedA;
    const h = makeHarness({ expectedSelection: () => selected });
    h.input.value = '请读这张图';
    h.attachments.value = [{ kind: 'image', name: '附件.png', mime: 'image/png', dataUrl: 'data:image/png;base64,YWJj' }];
    const done = h.pipe.onSend();
    if (change === 'remove') h.attachments.value.splice(0, 1);
    if (change === 'add') h.attachments.value.push({ kind: 'text', name: '说明', mime: 'text/plain', text: '补充' });
    if (change === 'text') h.input.value = '改过的正文';
    if (change === 'skill') h.activeSkillIds.value = ['新技能'];
    if (change === 'model') selected = selectedB;
    await waitFor(() => !!h.toasts.length || !!chatCalls().length, change);
    if (chatCalls().length) streamOf(lastChat()).end();
    await done;
    assert.equal(chatCalls().length, 0, change);
    assert.equal(h.draftClears.length, 0, change);
    assert.equal(h.input.value, change === 'text' ? '改过的正文' : '请读这张图');
    assert.equal(h.attachments.value.length, change === 'add' ? 2 : change === 'remove' ? 0 : 1);
  }
});

test('首发锁定当前选择，备用服务商只取自回执，响应式历史可写入本地存储', async () => {
  resetWorld();
  let current = selectedA;
  const h = makeHarness({ expectedSelection: () => current });
  const first = await sendAndWaitRequest(h, '报表');
  assert.deepEqual(first.call.body?.expected, selectedA);
  current = selectedB;
  const receipt = { provider: '备用通道', model: 'same', fallback: true };
  const stream = streamOf(first.call);
  stream.send({ type: 'delta', text: '已完成' });
  stream.send({ type: 'end', replyModel: { ...receipt, key: 'omit' } });
  stream.disconnect();
  await first.done;
  assert.deepEqual(h.messages.value[1]?.replyModel, receipt);
  const conv = reactive({ id: 'c1', title: '测试', updatedAt: 1, messages: h.messages.value });
  assert.deepEqual(structuredClone(serializeConv(conv)).messages[1]?.replyModel, receipt);
});

test('排队期间同名型号切换服务商，或同一服务商更改分配，待办还原为草稿', async () => {
  for (const next of [selectedB, { ...selectedA, routing: 'v3' }]) {
    resetWorld();
    let current = selectedA;
    const h = makeHarness({ expectedSelection: () => current });
    const first = await sendAndWaitRequest(h, '第一条');
    h.input.value = '留在原模型';
    await h.pipe.onSend();
    assert.deepEqual(h.pipe.queuedTasks.value[0]?.expected, selectedA);
    current = next;
    streamOf(first.call).end();
    await first.done;
    await waitFor(() => h.input.value === '留在原模型', '过期任务恢复草稿');
    assert.equal(chatCalls().length, 1);
    assert.equal(h.pipe.queuedTasks.value.length, 0);
    assert.ok(h.toasts.some(t => t.includes('排队消息未发送')));
  }
});

test('切换同名模型后编程补充不进入上一服务商，在新选择下另起一轮', async () => {
  resetWorld();
  let current = selectedA;
  const h = makeHarness({ expectedSelection: () => current });
  h.isCodingRun.value = true;
  const first = await sendAndWaitRequest(h, '写代码');
  streamOf(first.call).send({ type: 'job', jobId: 'job-old' });
  await waitFor(() => h.activeJobs.get('c1') === 'job-old', '获取作业号');
  current = selectedB;
  h.input.value = '写测试';
  await h.pipe.onSend();
  assert.equal(calls.some(c => c.url === '/api/chat/steer'), false);
  streamOf(first.call).end();
  await first.done;
  await waitFor(() => chatCalls().length === 2, '新服务商接收请求');
  assert.deepEqual(lastChat().body?.expected, selectedB);
  streamOf(lastChat()).end();
  await waitFor(() => !h.sending.value, '第二次回复结束');
});

test('模型尚未确认时保留草稿和失败记录，手动重试使用新选择', async () => {
  resetWorld();
  let current: typeof selectedA | null = null;
  const h = makeHarness({ expectedSelection: () => current });
  h.input.value = '未发送';
  await h.pipe.onSend();
  assert.equal(h.input.value, '未发送');
  h.messages.value = [{ role: 'user', content: '重试' }, { role: 'assistant', content: '错误提示' }];
  const failed = h.messages.value[1];
  await h.pipe.retryTurn(failed);
  assert.equal(h.messages.value[1], failed);
  assert.equal(chatCalls().length, 0);
  current = selectedB;
  const retry = h.pipe.retryTurn(failed);
  await waitFor(() => chatCalls().length === 1, '重试请求到达');
  assert.deepEqual(lastChat().body?.expected, selectedB);
  streamOf(lastChat()).end();
  await retry;
});
