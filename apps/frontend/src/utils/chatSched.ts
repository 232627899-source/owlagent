// T52 定时任务瞬态旁观浮层（2026-09-03 自 ChatHome.vue 下沉·函数体逐字节未动）：镜像订阅 + 「AI 正在处理…」预览
// + 「已用时」心跳（照看首字等待、正文长阶段与旁观预览、空闲即停）。瞬态铁律不变：只攒内存、绝不入会话数组、绝不持久化。
import { reactive, computed, ref, watch, onBeforeUnmount, type Ref } from 'vue';
import { stripHarnessTags, stripThink } from './markdown';
import { subscribeJob, type JobInfo, type StreamHandlers } from '../api/chat';
import { StreamingTextBuffer } from './streamingText';
import { fmtElapsed, isTimedStatus, isWaitingStatus } from './timedStatus';
import { toolStatus } from './chatfmt';
import type { ViewMessage } from './conversation';

export interface SchedPreview {
  jobId: string;
  text: string;
  status: string;
  tools: Array<{ name: string; done: boolean; summary?: string }>;
  startedAt: number;
}

export function createSchedPreview(deps: {
  currentId: Ref<string>;
  messages: Ref<ViewMessage[]>;
  nowTs: Ref<number>;
  scrollToBottom: () => void;
}) {
  const { currentId, messages, nowTs, scrollToBottom } = deps;

// —— 定时任务·瞬态旁观浮层（用户 2026-07-05「包括定时任务也是一样的看到 AI 干活过程」）——
//   定时任务到点是「另一端在本账号里替用户干活」，结果最终由权威收件箱补进对话（pollScheduledDeliveries）。
//   过程呢？后端把这轮 AI 干活的展示事件（正文/状态/工具轨迹）镜像广播出来，这里订阅它、在顶上淡淡飘一句「AI 正在处理…」＋实时预览。
//   铁律：**瞬态**——只攒在内存、绝不写进会话数组、绝不持久化、绝不计次；镜像收尾（end）即撤下，权威结果随后由收件箱补齐。
//   与代登旁观（reconnectJob）的根本差异：定时任务送达的对话**多半已有一条真答案**，一旦走 reconnectJob 就会把那条真答案误当占位覆盖——故这里另开一路、只读不写。
/** 当前对话上正在旁观的定时任务预览（键＝对话 id）。仅内存瞬态，绝不入库。 */
const scheduledPreviews = reactive<Record<string, SchedPreview>>({});
const scheduledWatching = new Set<string>(); // 已在旁观的镜像作业 id（去重，防重复订阅同一路）
const scheduledAborters = new Map<string, AbortController>(); // 镜像订阅的中止器（按 jobId），离开页面时统一撤订阅
/** 当前正开着的这条对话上，是否有定时任务在跑（有则顶上飘「AI 正在处理…」＋实时预览）。 */
const currentScheduledPreview = computed(() => scheduledPreviews[currentId.value] || null);
/** 当前旁观的定时任务已用时的人话标签（"42 秒" / "2:05"）；没有旁观预览时返回空串。 */
const schedElapsedLabel = computed(() => {
  const p = currentScheduledPreview.value;
  return p ? fmtElapsed(nowTs.value - p.startedAt) : '';
});
// 「已用时」心跳（从上方 elapsedLabel 旁挪来）：首字等待、正文长阶段与定时任务旁观期间，
// 每秒跳 nowTs 刷新等待秒数和已用时；都结束后即停，绝不空闲时整页每秒空转重渲染。
// 放在这里而非上方，是因为它要照看紧邻上面这条 currentScheduledPreview；提前引用会在 setup 期（watch 建立时先求一次源值）撞上未初始化。
const needElapsedTick = computed(
  () =>
    messages.value.some((m) => isWaitingStatus(m.status) || (m.statusSince != null && isTimedStatus(m.status))) ||
    currentScheduledPreview.value != null,
);
let statusTicker: number | undefined;
let disposed = false;
watch(needElapsedTick, (on) => {
  if (on && statusTicker === undefined) {
    nowTs.value = Date.now();
    statusTicker = window.setInterval(() => {
      nowTs.value = Date.now();
    }, 1000);
  } else if (!on && statusTicker !== undefined) {
    clearInterval(statusTicker);
    statusTicker = undefined;
  }
});
onBeforeUnmount(() => {
  disposed = true;
  if (statusTicker !== undefined) clearInterval(statusTicker);
  for (const aborter of scheduledAborters.values()) aborter.abort();
});
/**
 * 起一条定时任务瞬态旁观：订阅镜像作业，把展示事件（正文/状态/工具）攒进内存预览、绝不碰会话数组。
 * 镜像收尾（end/error）或订阅结束即撤下预览；权威结果随后由 pollScheduledDeliveries 补进对话（届时也会顺手清掉残留预览）。
 */
async function attachScheduledPreview(job: JobInfo): Promise<void> {
  if (disposed || scheduledWatching.has(job.jobId)) return;
  scheduledWatching.add(job.jobId);
  const aborter = new AbortController();
  scheduledAborters.set(job.jobId, aborter);
  // 通过同一个响应式对象写入实时进展，不能依赖秒表或用户操作触发刷新。
  const rawText = ref('');
  const view: SchedPreview = reactive({
    jobId: job.jobId, status: 'AI 正在处理…', tools: [] as SchedPreview['tools'], startedAt: Date.now(),
    text: computed(() => stripHarnessTags(stripThink(rawText.value))),
  });
  scheduledPreviews[job.convId] = view;
  // 流式正文攒一帧再刷（同主回复流式口径），只写进这条瞬态预览、绝不入会话数组、绝不持久化。
  const textBuf = new StreamingTextBuffer((chunk) => {
    if (disposed || scheduledPreviews[job.convId] !== view) return;
    rawText.value += chunk;
    if (job.convId === currentId.value) scrollToBottom();
  });
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (disposed || aborter.signal.aborted) textBuf.clear();
    else textBuf.flush();
    scheduledWatching.delete(job.jobId);
    scheduledAborters.delete(job.jobId);
    // 只在「这条对话此刻的预览确是本作业」时撤下（别误删刚起的另一路）。
    if (scheduledPreviews[job.convId]?.jobId === job.jobId) delete scheduledPreviews[job.convId];
  };
  const handlers: StreamHandlers = {
    onDelta: (tk) => {
      textBuf.push(tk);
      view.status = '';
    },
    onStatus: (s) => {
      if (s) view.status = s;
    },
    onTool: (name) => {
      view.tools = [...view.tools, { name, done: false }];
      const st = toolStatus(name);
      if (st) view.status = st;
    },
    onToolResult: (name, summary) => {
      for (let k = view.tools.length - 1; k >= 0; k--) {
        if (view.tools[k].name === name && !view.tools[k].done) {
          view.tools[k].done = true;
          view.tools[k].summary = summary;
          break;
        }
      }
    },
    // error 是数据帧，连接仍可能等待 end。提前释放作业号会让下轮轮询重复订阅。
    onError: message => { view.status = message; },
    onDone: () => cleanup(),
  };
  try {
    await subscribeJob(job.jobId, handlers, { signal: aborter.signal });
  } finally {
    cleanup();
  }
}
  return { currentScheduledPreview, schedElapsedLabel, attachScheduledPreview, scheduledPreviews, scheduledWatching, scheduledAborters };
}
