import { ui as uiText } from '../i18n/ui.js';
import { recordFileEvent } from './changeLedger';
import { reactive, computed, watch, type Ref } from 'vue';
import { streamChat, subscribeJob, type ModelExpectation, type JobInfo, type StreamHandlers } from '../api/chat';
import { apiPost } from '../api/client';
import { StreamingTextBuffer } from './streamingText';
import { withStreamErrorRecovery } from './chatStreamRecovery';
import { SEND_TO_WECHAT_RE, recentWechatTargets } from './wechatTargets';
import { isOfficeImgDoc, type Attachment } from './attachments';
import { friendlyError, isAuthExpiredError } from './friendlyError';
import { cloneMessages, normalizePlans, type ViewMessage, type Conversation } from './conversation';
import { ensureConversationMessageIds, freshMessageId } from './conversationSync';
import { toolStatus, isDryRunCall } from './chatfmt';
import { isWaitingStatus, waitingStatusText } from './timedStatus';

export function loadStoppedConvs(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem('owlagent.stoppedConvs') || '[]'));
  } catch {
    return new Set();
  }
}

function sameSelection(a: ModelExpectation | undefined, b: ModelExpectation | undefined) {
  return a?.workspace === b?.workspace && a?.providerId === b?.providerId && a?.model === b?.model && a?.routing === b?.routing;
}

/** 交付后接在正文后面的话：存到桌面了就接 saved；没存成另起一段写明原因；没要求存就接 card。 */
function saveOutcome(r: { savedPath?: string; saveNote?: string }, saved: string, card: string): string {
  if (r.savedPath) return saved;
  return r.saveNote ? `。\n\n（${r.saveNote}）` : card;
}

export interface QueuedTask {
  expected?: ModelExpectation;
  text: string;
  attachments: Attachment[];
  // 仅在本次开启期间有效。Symbol 不会随 JSON 队列写入本地。
  operationGrant?: symbol;
  skillIds?: string[];
}

export interface SendPipelineDeps {
  pendingSelection?: () => Promise<boolean> | undefined;
  expectedSelection?: () => ModelExpectation | null | undefined;
  app: ReturnType<typeof import('../stores/app').useAppStore>;
  messages: Ref<ViewMessage[]>;
  conversations: Ref<Conversation[]>;
  currentId: Ref<string>;
  input: Ref<string>;
  entered: Ref<boolean>;
  sending: Ref<boolean>;
  isCodingRun: Ref<boolean>;
  operateOn: Ref<boolean>;
  attachments: Ref<Attachment[]>;
  activeSkillIds: Ref<string[]>;
  inflight: Record<string, boolean>;
  liveArrays: Map<string, ViewMessage[]>;
  showToast: (msg: string, ms?: number) => void;
  markStatus: (m: ViewMessage, s: string) => void;
  settlePlanTerminal: (m: ViewMessage) => boolean;
  startPlansCountdown: (m: ViewMessage, convId: string) => void; // T116：卡片属于哪条对话，倒计时按卡登记
  mergeSources: (msg: ViewMessage, items: Array<{ source: string; ref: string; score?: number; title?: string }>, stats?: { mem: number; kb: number; skill: number; memTruncated: boolean; kbTruncated: boolean; empty: boolean } | null) => void;
  lastAssistant: (arr: ViewMessage[]) => ViewMessage | undefined;
  scrollToBottom: (force?: boolean) => void;
  clearDraft: () => void;
  persistConv: (convId: string, msgs: ViewMessage[]) => void;
  saveConversations: () => Promise<void>;
  normalizeImagesToDisk: () => Promise<boolean>;
  syncConvsFromServer: () => Promise<unknown>;
  speakFeedDone: (msg: ViewMessage) => void;
  speakFeedAbort: (msg: ViewMessage) => void;
  autoSpeakOnDelta: (aiMsg: ViewMessage, arr: ViewMessage[], convId: string) => void;
  stopSpeakForConv: (convId: string) => void;
  ensureConvLoaded: (convId: string) => Promise<import('./conversation').Conversation | null>; // T55 懒加载：后台写入方先拉体
  auth: ReturnType<typeof import('../stores/auth').useAuthStore>;
  generatingIds: Ref<string[]>;
  aborters: Map<string, AbortController>;
  activeJobs: Map<string, string>;
  stoppedConvs: Set<string>;
  onFileTouched?: (path: string) => void;
}


export function createSendPipeline(deps: SendPipelineDeps) {
  const { app, messages, conversations, currentId, input, entered, sending, isCodingRun, operateOn, attachments, activeSkillIds, inflight, liveArrays, showToast, markStatus, settlePlanTerminal, startPlansCountdown, mergeSources, lastAssistant, scrollToBottom, clearDraft, persistConv, saveConversations, normalizeImagesToDisk, syncConvsFromServer, speakFeedDone, speakFeedAbort, autoSpeakOnDelta, stopSpeakForConv, ensureConvLoaded, auth, generatingIds, aborters, activeJobs, stoppedConvs, onFileTouched } = deps;

  // 关掉再开启也算一次新授权。旧的排队请求、后台会话和等待并发名额的请求都不能借用。
  let operationGrant: symbol | undefined;
  let conversationVersion = 0;
  // 发送后，同一位置会换成停止按钮。只合并来自同一处的连点，键盘和辅助技术仍能立即停止。
  // 记在会话层，这样首屏切换到对话输入框时也能识别第二下。
  type Click = Pick<MouseEvent, 'clientX' | 'clientY' | 'timeStamp' | 'detail'>;
  let sendClick: { x: number; y: number; at: number } | undefined;
  function onSendClick(e: Click) {
    sendClick = e.detail > 0 ? { x: e.clientX, y: e.clientY, at: e.timeStamp } : undefined;
    return onSend();
  }
  function onStopClick(e: Click) {
    const last = sendClick;
    if (last && e.detail > 0) {
      const elapsed = e.timeStamp - last.at;
      const close = Math.hypot(e.clientX - last.x, e.clientY - last.y) <= 18;
      if (close && elapsed >= 0 && elapsed < (e.detail > 1 ? 600 : 350)) return;
    }
    sendClick = undefined;
    stopGeneration(currentId.value);
  }
  watch(currentId, () => {
    conversationVersion++;
    sendClick = undefined;
    operateOn.value = false;
  }, { flush: 'sync' });
  watch(() => auth.can('operate_computer'), allowed => {
    if (!allowed) operateOn.value = false;
  }, { flush: 'sync' });
  watch(operateOn, enabled => {
    operationGrant = enabled && auth.can('operate_computer') ? Symbol() : undefined;
  }, { immediate: true, flush: 'sync' });
  function deviceOptions(convId: string, grant?: symbol) {
    const enabled = !!grant && grant === operationGrant && currentId.value === convId && auth.can('operate_computer');
    return { allowOperate: enabled, allowOperateAct: enabled };
  }

  type IntervalHandle = ReturnType<Window['setInterval']>;
  const activeTimers = new Set<IntervalHandle>();
  function trackInterval(fn: () => void, ms: number): IntervalHandle {
    const id = window.setInterval(fn, ms);
    activeTimers.add(id);
    return id;
  }
  function clearTrackedInterval(id: IntervalHandle | undefined): void {
    if (!id) return;
    window.clearInterval(id);
    activeTimers.delete(id);
  }
  let disposed = false;
  const waitingDrafts = new Set<number>();
  const activeSelections = new Map<string, ModelExpectation>();
  function disposeSendTimers(): void {
    disposed = true;
    for (const id of activeTimers) window.clearInterval(id);
    activeTimers.clear();
  }
  function startWaitingTicker(aiMsg: ViewMessage): void {
    aiMsg.status = waitingStatusText(0);
    const waitT0 = Date.now();
    let slowed = false;
    let waitTimer: IntervalHandle | undefined;
    const tickWait = (): void => {
      if (!isWaitingStatus(aiMsg.status)) {
        clearTrackedInterval(waitTimer);
        return;
      }
      const ms = Date.now() - waitT0;
      aiMsg.status = waitingStatusText(ms);
      if (!slowed && ms >= 120_000) {
        slowed = true;
        clearTrackedInterval(waitTimer);
        waitTimer = trackInterval(tickWait, 5000);
      }
    };
    waitTimer = trackInterval(tickWait, 500);
  }

// —— 任务排队（用户 2026-06-13：生成中可继续输入新任务，按对话排队，上一个完成自动接着做下一个）——
// 队列按对话维度（与 inflight/liveArrays 同构）：A 对话排的队只在 A 里跑，切到别的对话不串。

const taskQueues = reactive<Record<string, QueuedTask[]>>({});
/** 当前对话排队中的任务（给输入框上方"排队条"显示/取消用）。 */
const queuedTasks = computed<QueuedTask[]>(() => taskQueues[currentId.value] || []);
/** 取消一条还没开始的排队任务（直接出队）。 */
function cancelQueued(i: number) {
  const q = taskQueues[currentId.value];
  if (q && i >= 0 && i < q.length) q.splice(i, 1);
}
/**
 * 放行下一条排队任务：仅当该对话此刻不在生成、且用户正停留在该对话时，
 * 直接发送队首快照，校验通过才移出队列，不用输入框中转。
 * 不在该对话时按兵不动——回到该对话时由 openConversation 再放行，绝不串改别的对话输入框。
 */
function drainQueue(convId: string) {
  const q = taskQueues[convId];
  if (!q || !q.length) return;
  if (inflight[convId]) return; // 还在生成 → 等它结束（由下方 watch 兜底放行）
  if (currentId.value !== convId) return; // 不在该对话 → 留着，回来再放
  const next = q[0];
  void onSend({ queued: next }).then(() => {
    // 队首没通过校验时，空输入框可继续补附件。有新草稿则保留原队列。
    if (currentId.value !== convId || inflight[convId] || taskQueues[convId]?.[0] !== next) return;
    if (input.value || attachments.value.length) return;
    q.shift();
    input.value = next.text;
    attachments.value = next.attachments;
  });
}
// ★ 单一放行触发器（用户反馈"上一个完成后没马上往下做、有时失败卡住"）：
// 任何对话从"生成中→结束"（正常完成 / 出错 / 作业过期 / 断连重连失败 / 被停止）都会让 generatingIds 变化，
// 在这里统一放行当前对话的下一条排队。比"只在某个 onDone 里调 drainQueue"稳得多——onSend、reconnectJob、
// 各错误路径全覆盖，不再漏（runJobStream 的 finally 保证每条路径终会 onDone→inflight=false→本 watch 触发）。
// 注意：因有此 watch，各 onDone 内**不再**单独调 drainQueue，避免“onDone 同步放行 + watch 微任务再放行”双发race。
watch(
  () => generatingIds.value.join(','),
  () => {
    const cid = currentId.value;
    if (cid && !inflight[cid]) drainQueue(cid);
  },
);

// —— 排队持久化（用户："刷新页面排队的任务就不见了"）——按用户存 localStorage，刷新/重开后接着排。
const QUEUE_KEY = (): string => 'owlagent-queues:' + (auth.user?.username || 'default');
function saveQueues(): void {
  try {
    const data: Record<string, QueuedTask[]> = {};
    for (const [cid, q] of Object.entries(taskQueues)) if (q && q.length) data[cid] = q;
    if (Object.keys(data).length) localStorage.setItem(QUEUE_KEY(), JSON.stringify(data));
    else localStorage.removeItem(QUEUE_KEY());
  } catch {
    /* 配额满/不可用 → 忽略（最坏退化成刷新丢队列，与改动前一致，绝不挡主流程） */
  }
}
function restoreQueues(): void {
  try {
    const raw = localStorage.getItem(QUEUE_KEY());
    if (!raw) return;
    const data = JSON.parse(raw) as Record<string, QueuedTask[]>;
    for (const [cid, q] of Object.entries(data)) {
      if (Array.isArray(q) && q.length) {
        taskQueues[cid] = q
          .filter((it) => it && typeof it.text === 'string')
          .map(it => ({
            expected: it.expected && {
              workspace: it.expected.workspace, providerId: it.expected.providerId, model: it.expected.model, routing: it.expected.routing,
            },
            text: it.text, attachments: Array.isArray(it.attachments) ? it.attachments : [],
            skillIds: Array.isArray(it.skillIds) ? it.skillIds.filter(id => typeof id === 'string') : undefined,
          }));
      }
    }
  } catch {
    /* 解析失败 → 忽略 */
  }
}
// 队列任何变化都落盘（深听）：入队/出队/取消/清空都持久化，刷新不丢。
watch(taskQueues, () => saveQueues(), { deep: true });

/**
 * 「下载无水印短视频」专路（用户 2026-06-12）：命中 = 文案里有抖音/快手等视频链接 + 含"下载/无水印"意图。
 * 命中则调后端（引擎解析无水印直链→流式下载到媒体库+可存桌面），结果作一条助手消息(带下载卡片)，返回 true。
 * 不命中返回 false（照常走普通对话——如"整理视频内容"是分析、不是下载，不会误触）。
 */
async function maybeDownloadVideo(text: string, consume: () => void): Promise<boolean> {
  const m = text.match(/https?:\/\/[^\s]+/);
  const url = m ? m[0] : '';
  const isVideoLink = /douyin|iesdouyin|kuaishou|kwai|chenzhongtech/i.test(url);
  // 「评论 / 评论区 / 留言」是读网页评论（交给 AI 用内置浏览器），不是下载视频——别误触。
  if (!url || !isVideoLink || /(评论|评论区|留言)/.test(text) || !/(下载|无水印|下下来|扒下来|保存视频)/.test(text)) return false;

  entered.value = true;
  consume();
  const convId = currentId.value;
  const workingMsgs = messages.value;
  workingMsgs.push({ role: 'user', content: text, at: Date.now() });
  const aiMsg: ViewMessage = {
    role: 'assistant',
    content: uiText('正在解析并下载无水印视频…（大视频可能要等一会，先别关页面）'),
    at: Date.now(),
  };
  workingMsgs.push(aiMsg);
  liveArrays.set(convId, workingMsgs);
  persistConv(convId, workingMsgs);
  scrollToBottom(true);

  const saveTo = /桌面|desktop|本地|下载到/i.test(text) ? '桌面' : '';
  // 大视频下载可能要几十秒，用计时器实时刷"已 N 秒"让用户知道在干活、不是卡死（体验第一）。
  const t0 = Date.now();
  const timer = trackInterval(() => {
    aiMsg.content = `正在解析并下载无水印视频…（已 ${Math.round((Date.now() - t0) / 1000)} 秒，大视频请耐心等）`;
  }, 1000);
  try {
    const r = await apiPost<{
      ok?: boolean;
      url?: string;
      name?: string;
      savedPath?: string;
      saveNote?: string;
      title?: string;
      author?: string;
      bytes?: number;
      error?: string;
    }>('/api/chat/download-video', { link: text, saveTo }, { timeoutMs: 30 * 60_000 });
    if (r && r.ok) {
      const mb = r.bytes ? (r.bytes / 1024 / 1024).toFixed(1) + ' MB' : '';
      aiMsg.content =
        (r.author ? uiText('已下载 @{0} 的无水印视频', [r.author]) : uiText('已下载无水印视频')) +
        (mb ? `（${mb}）` : '') +
        saveOutcome(r, uiText('，已保存到桌面。'), uiText('，点下面卡片即可保存。'));
      aiMsg.docs = [
        { url: r.url || '', name: (r.name || '视频').replace(/\.mp4$/i, ''), ext: 'mp4', savedPath: r.savedPath },
      ];
    } else {
      aiMsg.content = uiText('没下成：') + ((r && r.error) || uiText('未知原因')) + '。';
    }
  } catch (e) {
    aiMsg.content = uiText('没下成：') + ((e as Error).message || uiText('请求失败')) + '。';
  } finally {
    clearTrackedInterval(timer);
    liveArrays.delete(convId);
  }
  persistConv(convId, workingMsgs);
  if (currentId.value === convId) scrollToBottom(true);
  return true;
}
/**
 * 「分析/整理短视频内容」专路（用户 2026-06-12：包括分析视频内容）：有抖音/快手链接 + 分析意图(整理/分析/总结/脚本…)
 * 且非下载意图。复用已有能力：先把视频下载到媒体库(拿同源 url) → 作为媒体附件走正常对话(自动转写 + AI 整理)。
 * 纯前端、零后端改动（下载 + 转写都是已部署能力）。返回 true=已接管。
 */
async function maybeAnalyzeVideo(task: QueuedTask, consume: () => void): Promise<boolean> {
  const { text } = task;
  const m = text.match(/https?:\/\/[^\s]+/);
  const url = m ? m[0] : '';
  const isVideoLink = /douyin|iesdouyin|kuaishou|kwai|chenzhongtech/i.test(url);
  const analyzeIntent =
    /(整理|分析|总结|提炼|讲(了)?什么|说(了)?什么|内容|脚本|文案|要点|拆解|复盘|讲解)/.test(text);
  const downloadIntent = /(下载|无水印|下下来|扒下来|保存视频)/.test(text);
  // 「评论 / 评论区 / 留言」是要读**网页里的评论**（交给 AI 用内置浏览器开网页读、展开、整理），不是分析视频内容——别误当视频分析去下载视频。
  const commentIntent = /(评论|评论区|留言)/.test(text);
  if (!url || !isVideoLink || downloadIntent || commentIntent || !analyzeIntent) return false;

  entered.value = true;
  const convId = currentId.value;
  const workingMsgs = messages.value;
  consume();
  // 下载期间放一条临时进度消息(带实时计时)，下载完移除再走正常对话(转写有自己的进度)——别让长下载时一片空白像卡死。
  const tmp: ViewMessage = { role: 'assistant', content: uiText('正在下载你发的视频，准备转写分析…'), at: Date.now() };
  workingMsgs.push(tmp);
  liveArrays.set(convId, workingMsgs);
  scrollToBottom(true);
  const t0 = Date.now();
  const timer = trackInterval(() => {
    tmp.content = uiText('正在下载你发的视频，准备转写分析…（已 {0} 秒）', [Math.round((Date.now() - t0) / 1000)]);
  }, 1000);
  let dl: { ok?: boolean; url?: string; title?: string; error?: string } | null = null;
  try {
    dl = await apiPost('/api/chat/download-video', { link: text }, { timeoutMs: 30 * 60_000 });
  } catch (e) {
    dl = { ok: false, error: (e as Error).message };
  } finally {
    clearTrackedInterval(timer);
  }
  const ti = workingMsgs.indexOf(tmp);
  if (ti >= 0) workingMsgs.splice(ti, 1); // 移除临时进度消息
  if (!dl || !dl.ok || !dl.url) {
    liveArrays.delete(convId);
    workingMsgs.push({ role: 'user', content: text, at: Date.now() });
    workingMsgs.push({
      role: 'assistant',
      content: uiText('没法分析：视频没下下来——') + ((dl && dl.error) || uiText('未知原因')) + '。',
      at: Date.now(),
    });
    persistConv(convId, workingMsgs);
    if (currentId.value === convId) scrollToBottom(true);
    return true;
  }
  const cleanText =
    text.replace(/https?:\/\/[^\s]+/g, ' ').replace(/\s+/g, ' ').trim() ||
    '请整理这个视频讲了什么，提炼主要内容和要点。';
  liveArrays.delete(convId);
  // 下载期间可以换对话或编辑新草稿，转写只使用原任务的内容和授权。
  await onSend({ convId, prepared: {
    ...task, text: cleanText,
    attachments: [{ name: (dl.title || '视频') + '.mp4', mime: 'video/mp4', kind: 'media', mediaUrl: dl.url }],
  } });
  return true;
}
// —— 停止生成：按对话维度持有 AbortController，点"停止"即中断本对话的流式接收 ——
// 对话→服务端作业 id：点"停止"时据此通知后端「真·中止」（杀引擎子进程，别再空转烧算力/额度）。
// 已被用户"停止"的对话：刷新后不再自动重连它（避免又卡在"继续生成中"）。本地持久化，跨刷新有效。

function markStopped(convId: string, stopped: boolean) {
  if (stopped) stoppedConvs.add(convId);
  else if (!stoppedConvs.delete(convId)) return;
  localStorage.setItem('owlagent.stoppedConvs', JSON.stringify([...stoppedConvs]));
}

// —— 温和并发上限（用户要求）：同时最多 MAX_CONCURRENT 条真正在生成，多出的"排队中"，
//    前面有任务完成就自动开始下一条——而不是一起挤到一条出口、把最重的那条拖到超时。
//    用户 2026-06-27：把上限从 2 提到 10（超过 10 个任务再排队）。——
const MAX_CONCURRENT = 10;
let activeCount = 0; // 当前真正在生成（含刷新后重连的在飞作业）的条数
const slotWaiters = new Map<string, (v: { cancelled: boolean }) => void>(); // 排队中的对话→放行回调（FIFO）
/** 申请一个生成名额：有空位立即放行；满了则排队，等前面完成自动放行（或被"停止"取消）。 */
function acquireSlot(convId: string): Promise<{ cancelled: boolean }> {
  if (activeCount < MAX_CONCURRENT) {
    activeCount++;
    return Promise.resolve({ cancelled: false });
  }
  return new Promise((resolve) => slotWaiters.set(convId, resolve));
}
/** 释放一个名额：若有排队者且仍有空位，自动放行最早的那个。 */
function releaseSlot() {
  activeCount = Math.max(0, activeCount - 1);
  if (activeCount < MAX_CONCURRENT && slotWaiters.size) {
    const [cid, resolve] = slotWaiters.entries().next().value as [
      string,
      (v: { cancelled: boolean }) => void,
    ];
    slotWaiters.delete(cid);
    activeCount++;
    resolve({ cancelled: false });
  }
}
/** 停止某对话的生成：排队中的→出队取消；已在生成的→中断流式接收。并记下别再自动重连。 */
function stopGeneration(convId: string) {
  const waiter = slotWaiters.get(convId);
  if (waiter) {
    // 还在排队、尚未开始：直接取消，名额不占用（无需 releaseSlot）。
    slotWaiters.delete(convId);
    waiter({ cancelled: true });
  }
  const ac = aborters.get(convId);
  if (ac) ac.abort();
  aborters.delete(convId);
  // 停止生成＝这条对话的自动跟读朗读也一起停（用户要的是"安静下来"，不能嘴上还接着念攒下的句子）。
  stopSpeakForConv(convId);
  // 真·中止：通知后端杀掉引擎子进程，立即释放资源（前端断流只是本地停看，子进程其实还在跑）。
  // fire-and-forget：失败也无妨——最坏退化成"子进程自己跑完"，与改动前一致，绝不卡用户。
  const jid = activeJobs.get(convId);
  if (jid) {
    apiPost(`/api/chat/jobs/${encodeURIComponent(jid)}/cancel`, {}).catch(() => {});
    activeJobs.delete(convId);
  }
  inflight[convId] = false;
  markStopped(convId, true);
  // "停止"＝停掉这一批：把该对话还在排队的任务一并清掉，免得停了又自动蹦出下一个（用户 2026-06-13）。
  if (taskQueues[convId]?.length) {
    const n = taskQueues[convId].length;
    taskQueues[convId] = [];
    showToast(uiText('已停止，并清空 {0} 个排队任务', [n]));
  }
}

// 初次加载、跨端旁观和本页发送可能同时发现同一作业。一次只能有一个接收方写入对话。
function skipReconnect(id: string): boolean {
  return disposed || !!inflight[id] || liveArrays.has(id) || activeJobs.has(id) || aborters.has(id) || stoppedConvs.has(id);
}

/** 加载历史期间可以直接发送。等待前后都要检查，避免把已接收的内容再重放一遍。 */
async function reconnectJob(candidate: JobInfo | JobInfo[]) {
  const jobs = Array.isArray(candidate) ? candidate : [candidate];
  const id = jobs[0]?.convId;
  if (!id || skipReconnect(id)) return;
  await ensureConvLoaded(id);
  if (skipReconnect(id)) return;
  const arr = id === currentId.value ? messages.value : conversations.value.find(c => c.id === id)?.messages;
  if (!arr) return;
  const target = lastAssistant(arr);
  // 同一对话可能还保留多轮已完成的作业。优先按消息上的作业号续接，不能让旧作业覆盖新一轮。
  const eligible = jobs.filter(j => j.convId === id && j.kind !== 'scheduled');
  const job = target?.jobId
    ? eligible.find(j => j.jobId === target.jobId)
    : eligible.find(j => !j.done) ?? eligible.at(-1);
  if (!job) return;
  // "错误占位"判定：要么带 error 标记，要么正文是以"⚠️"开头的早退错误文案（兼容旧数据：早期没持久化 error 标记，
  // 刷新后只剩"⚠️…"正文却没 error 标记，会被误当真回答而跳过重连——这正是用户"刷新还丢"的真凶）。
  const isErrPlaceholder = !!target && (!!target.error || (target.content || '').trimStart().startsWith('⚠️'));
  // ⚠️ 关键：只有作业**已结束**(job.done) 且目标已有"真结果"（正文/图/轨迹）且非错误占位 → 才跳过重连
  //   （结果已定稿、缓冲将随 5 分钟 TTL 回收，重连无益且可能清空——「重连不可毁真结果」即此意）。
  //   作业**仍在跑**(job.done===false) 时，哪怕已持久化了部分轨迹/来源/正文，也必须重连续看实时进度：
  //   否则长任务跑了几步（出了工具轨迹/来源）就刷新 → 看似「中途暂停」、还冒出完成态工具条，实则后端子进程
  //   仍在跑、前端却不再跟它（这正是用户反复踩的「刷新后任务中途暂停」真凶——少了 job.done 这道闸）。
  if (
    job.done &&
    target &&
    !isErrPlaceholder &&
    (target.content?.trim() || target.images?.length || target.tools?.length)
  )
    return;
  const t: ViewMessage = target ?? { role: 'assistant', content: '', at: Date.now() };
  if (!target) arr.push(t);
  // subscribeJob 总是从作业缓冲「整条重放」已生成内容（设计如此：断网/刷新/切对话都能续上、不丢进度）。
  // 作业**仍在跑**、或这是要重新续写的**错误占位** → 重连前先清空所有「可重放」字段，让重放在干净底子上重建；
  // 否则正文/轨迹/图文/文档会叠在已持久化旧值之上「翻倍」（来源 mergeSources 自带去重可幸免，其余都是直接 push 会重复）。
  // （作业「已结束但本地无结果」的情形不在此清：done 缓冲随时可能已回收，清了怕重放补不回；且正文为空时
  //   重放是「追加到空」本就不翻倍、来源也去重，无需清反更稳。）
  const prevFirstDeltaMs = !isErrPlaceholder ? t.firstDeltaMs : undefined;
  if (target && (!job.done || isErrPlaceholder)) {
    t.content = '';
    t.tools = undefined;
    t.sources = undefined;
    t.sourceStats = undefined;
    t.images = undefined;
    t.videos = undefined;
    t.docs = undefined;
    t.skills = undefined;
    t.coding = undefined;
    t.confirm = undefined;
    t.shellRuns = undefined;
    t.filesChanged = undefined;
    t.error = false;
    t.errorDetail = undefined;
  }
  t.status = '继续生成中…';
  const aborter = new AbortController();
  aborters.set(job.convId, aborter);
  activeJobs.set(job.convId, job.jobId); // 记下作业 id：重连中点"停止"也能通知后端真中止
  t.jobId = job.jobId; // T115：随消息落盘——服务端权威落库与本地 PUT 靠它认同一条，绝不产生第二条
  activeCount++; // 重连的在飞作业也占一个并发名额（它在真用出口），完成时 releaseSlot 释放
  inflight[job.convId] = true;
  liveArrays.set(job.convId, arr); // 登记活数组：重连期间切到该对话仍见实时进度
  const commit = () => {
    if (job.convId === currentId.value) persistConv(job.convId, messages.value);
    else saveConversations();
  };
  // 流式正文「攒一帧再刷」：把每来一个 token 就重解析全文(O(n²))降到每帧一次；per-message 实例，绝不串到别的对话。
  // 刻意**不接自动朗读**：重连是把缓冲事件整段快速回放（常见于刷新页面后），若在这里挂 autoSpeakOnDelta，
  // 会把已经听过的前半段从头再念一遍。刷新后想听，点该条的「朗读」即可。
  const textBuf = new StreamingTextBuffer((chunk) => {
    t.content += chunk;
    if (job.convId === currentId.value) scrollToBottom();
  });
  const sendStartMs = Date.now(); // other-1-26：首响计时的起点（订阅即将开始）
  const handlers: StreamHandlers = {
    onConfirm: (c) => {
      t.confirm = c;
    },
    onCoding: (c) => {
      t.coding = c; // 编程模式标识：重连/刷新后也能replay到，持久化让它留着
      commit();
    },
    // ⭐ 方案选择器（用户 2026-08-15）：复杂且需求不明确 → 三方案卡＋自定义输入；点选后执行，30 秒不选自动选推荐。
    onPlans: (p) => {
      t.plans = normalizePlans(p) as unknown as ViewMessage['plans'];
      startPlansCountdown(t, job.convId);
      commit();
    },
    onCodingPlan: (steps, verify, summary, kind, endedAt, startedAt) => {
      t.codingPlan = steps; // 任务计划卡·可见计划：整份快照直接替换，重连/刷新都能replay到，持久化让它留着
      t.codingPlanKind = kind; // 计划类型（coding/office）：中途补充只认编程档
      t.codingVerify = verify; // ② 验证证据：真跑过的命令+成败（步骤卡上看得见）
      t.codingSummary = summary; // ① 完成总结卡（全部步骤有终态时带出）
      if (endedAt) t.codingPlanEndedAt = endedAt; // 运行收尾终态时刻：计时冻结、持久化不回退（OA-20260819-01）
      if (startedAt) t.codingPlanStartedAt = startedAt;
      commit();
    },
    onDelegateProgress: (tasks, kind) => {
      t.delegateProgress = tasks; // 子代理编排·子任务进度：整份快照直接替换，持久化
      if (kind) t.delegateKind = kind; // research/code——卡片标题分得清调研/编程子代理
      commit();
    },
    onFilesChanged: (path, op, backup, backup2, at) => {
      onFileTouched?.(path);
      recordFileEvent(t, { path, op, backup, backup2, at });
      commit();
    },
    onShell: (run) => {
      // 终端可见化：每条真执行的命令进终端卡列表（持久化）
      const list = t.shellRuns || (t.shellRuns = []);
      list.push(run);
      commit();
    },
    onSteer: (text) => {
      showToast(uiText('它已读到你的补充：') + (text.length > 30 ? text.slice(0, 30) + '…' : text));
    },
    onSkills: (applied) => {
      t.skills = applied; // 本轮自动应用了哪些技能（名+理由）：缓冲事件，重连/刷新都能replay到，持久化让它留着
      commit();
    },
    onSources: (items, stats) => {
      mergeSources(t, items, stats); // 模块H·依据来源：后端起始（本地三类+stats）+ 引擎运行时（联网）多次累加，持久化让刷新后仍在
      commit();
    },
    onDelta: (tk) => {
      if (t.firstDeltaMs === undefined) t.firstDeltaMs = prevFirstDeltaMs ?? (Date.now() - sendStartMs);
      textBuf.push(tk); // 攒进缓冲，最多每帧刷一次 t.content（含滚动）；收尾在 onDone/onError 必 flush，绝不丢字
      t.status = '';
    },
    onTurnReset: () => {
      // Z-01：快通道升级重跑——作废已发出的半截正文（缓冲丢弃 + 气泡清零），重跑稿从头写
      textBuf.clear();
      t.content = '';
      commit();
    },
    onReplyModel: value => { t.replyModel = value; },
    onStatus: (s) => {
      markStatus(t, s);
      if (job.convId === currentId.value) scrollToBottom();
    },
    onMedia: (url, _name, txt) => {
      // 重连时也把转写文字补回该用户消息（刷新发生在转写中→重连后字幕仍落到这条消息、持久化）。
      for (const m of arr) {
        if (m.role !== 'user' || !m.files) continue;
        const f = m.files.find((x) => x.mediaUrl === url);
        if (f) {
          f.text = txt;
          f.mediaUrl = undefined;
          break;
        }
      }
      commit();
    },
    onTool: (name, args) => {
      t.tools = [...(t.tools || []), { name, args, done: false, dryRun: isDryRunCall(name, args) || undefined }];
      markStatus(t, toolStatus(name, args));
      if (job.convId === currentId.value) scrollToBottom();
    },
    onToolResult: (name, summary) => {
      const tools = t.tools;
      if (!tools) return;
      for (let k = tools.length - 1; k >= 0; k--) {
        if (tools[k].name === name && !tools[k].done) {
          tools[k].done = true;
          tools[k].summary = summary;
          break;
        }
      }
      if (job.convId === currentId.value) scrollToBottom();
    },
    onImage: (srcs) => {
      t.images = [...(t.images || []), ...srcs];
      t.status = '';
      commit();
      if (job.convId === currentId.value) scrollToBottom();
    },
    onVideo: (v) => {
      t.videos = [...(t.videos || []), v.url];
      t.status = '';
      commit();
      if (job.convId === currentId.value) scrollToBottom();
    },
    onFile: (f) => {
      t.docs = [...(t.docs || []), f];
      t.status = '';
      commit();
      if (job.convId === currentId.value) scrollToBottom();
    },
    onError: (e, retryable, taskNotice) => {
      textBuf.flush(); // 先把攒着的正文刷净，错误提示才排在正文之后、不插队到中间
      const { msg, detail } = friendlyError(e, taskNotice);
      t.content = t.content + (t.content ? '\n\n' : '') + '⚠️ ' + msg;
      t.status = '';
      t.error = true;
      t.authExpired = isAuthExpiredError(e); // 会话过期 → 气泡给「请重新登录」而非死路「重试」
      t.noModel = /还没配置模型/.test(String(e)); // 没配模型 → 给「去配置模型」直达按钮（重试也是死路）
      if (retryable) { t.authExpired = false; t.noModel = false; } // T115：可重试的空回合——界面必须出「重新生成」，不能是死路按钮
      t.errorDetail = detail;
    },
    onDone: () => {
      textBuf.flush(); // 收尾必刷：把最后不到一帧的 token 立刻写出后再持久化，绝不丢字
      inflight[job.convId] = false;
      releaseSlot();
      aborters.delete(job.convId);
      activeJobs.delete(job.convId);
      liveArrays.delete(job.convId);
      t.status = '';
      if (stoppedConvs.has(job.convId)) t.stoppedByUser = true; // frontend-u-09：被用户截停的回复挂「已停止」标记
      settlePlanTerminal(t); // 计划终态兜底：停止/断连时后端收口事件可能没到，就地落定（幂等）
      t.at = Date.now(); // 时间戳＝生成结束时刻
      commit();
    },
  };
  await subscribeJob(job.jobId, withStreamErrorRecovery(t, handlers, textBuf), { signal: aborter.signal });
}

/**
 * 协同旁观·自动接上「另一端正在本账号里跑」的一路作业，把实时过程播到本端眼前。
 * 先与服务端对齐这条对话（另一端已把「用户那句 + 空的助手占位」写进权威库）——没先对齐就接流，reconnectJob 会把本端**上一条真答案**误当占位、被实时进度覆盖。
 * 对齐后只在「这条对话最后一条助手消息确是空占位 / 错误占位」时才接：本端还没对齐到占位（服务端写入还没落）就本轮先不接、下个 tick 再看，绝不冒险盖掉真答案。
 */
async function watchAttach(job: JobInfo): Promise<void> {
  if (skipReconnect(job.convId)) return;
  await ensureConvLoaded(job.convId); // T55：旁观要读/写这条会话，先确保消息体在内存

  // 接前先核闸：本端已在驱动 / 已接上 / 停过的对话一律不接（selectWatchableJobs 已筛过一遍，这里是对齐前后的二次兜底）。
  if (skipReconnect(job.convId)) return;
  await syncConvsFromServer();
  if (skipReconnect(job.convId)) return;
  // T55 起对齐只拉目录：服务端比本端新（另一端刚写进「用户那句 + 空占位」）时这条被换成只有目录的桩——先把最新全文取回来再刷屏、再接
  //   （2026-09-25：原先直接拿桩的空正文刷屏，接进度时在空底子上新建一条助手消息，一保存就把服务端整段历史冲成这一条）。
  //   取不到就本轮不接、下个 tick 再看。
  await ensureConvLoaded(job.convId);
  if (skipReconnect(job.convId)) return;
  const conv = conversations.value.find((c) => c.id === job.convId);
  if (conv && !Array.isArray(conv.messages)) return;
  // 当前正开着这条对话 → 把消息刷成服务端最新（显示另一端刚起的「用户那句 + 空占位」），reconnectJob 随后据 messages.value 接上填实时进度。
  if (job.convId === currentId.value && conv) messages.value = cloneMessages(conv.messages || []);
  const arr = job.convId === currentId.value ? messages.value : conv?.messages;
  if (!arr) return; // 本地还没这条对话（如另一端新建的对话，本端列表尚无）→ 本轮不接，等到点收件箱 / 下次对齐补齐（诚实边界）
  // 只在「末条助手消息是空占位 / 错误占位」时才接：非空的真答案绝不冒险覆盖（还没对齐到占位＝服务端写入未落，下个 tick 再看）。
  const last = lastAssistant(arr);
  const hasRealAnswer =
    !!last &&
    !last.error &&
    !(last.content || '').trimStart().startsWith('⚠️') &&
    !!(last.content?.trim() || last.images?.length || last.tools?.length);
  if (hasRealAnswer) return;
  await reconnectJob(job);
}

/**
 * 「替换文档 LOGO」专路（用户 2026-06-12）：命中 = 含替换 LOGO 意图 + 带 .docx(有原始字节) + 带一张图(新 LOGO)。
 * 命中则调后端**原地换图**（只换那张 LOGO、正文/排版/其它图片一字不动），把结果作为一条助手消息(带下载卡片)呈现，返回 true。
 * 不命中返回 false（照常走普通对话）。彻底替代旧的"抽文字重生新 Word"——那个会把原文档的图和大半内容毁掉。
 */
async function maybeReplaceLogo(text: string, atts: Attachment[], consume: () => void): Promise<boolean> {
  const docxAtt = atts.find((a) => /\.docx$/i.test(a.name) && a.dataUrl);
  const logoImg = atts.find((a) => a.kind === 'image' && a.dataUrl);
  const intent =
    /(替换|换掉|换成|更换).{0,8}(logo|标志|标识|商标)/i.test(text) ||
    /(logo|标志|标识|商标).{0,6}(替换|换成|换掉|更换|换)/i.test(text);
  if (!intent) return false; // 不是"替换 LOGO"请求 → 照常走普通对话
  if (!docxAtt && !logoImg) return false; // 有"替换 LOGO"字样但没带任何附件（可能只是在聊）→ 交普通对话
  // 有替换意图但缺一样 → **引导补齐、绝不放行**：尤其"有 docx 没带新图"若放行会走旧的"抽文字重生"把原文档毁掉。
  //   只提示、不发送、保留用户已输入的文字与附件，让其补上缺的那样再发（不丢工作）。
  if (!docxAtt) {
    showToast(uiText('要替换文档里的 LOGO，请把原来的 Word 文档（.docx）也一起发给我。'));
    return true;
  }
  if (!logoImg) {
    showToast(uiText('要替换 LOGO，请把新的 LOGO 图片也一起发上来——两样齐了我才能原地换图、不动文档其它内容。'));
    return true;
  }

  entered.value = true;
  consume();
  const convId = currentId.value;
  const workingMsgs = messages.value;
  workingMsgs.push({ role: 'user', content: text, images: [logoImg.dataUrl as string], at: Date.now() });
  const aiMsg: ViewMessage = {
    role: 'assistant',
    content: uiText('正在替换文档里的 LOGO（原地换图、不动其它内容）…'),
    at: Date.now(),
  };
  workingMsgs.push(aiMsg);
  liveArrays.set(convId, workingMsgs);
  persistConv(convId, workingMsgs);
  scrollToBottom(true);

  const saveTo = /桌面|desktop/i.test(text) ? '桌面' : '';
  const baseName = docxAtt.name.replace(/\.docx$/i, '') + '（已替换LOGO）';
  try {
    const r = await apiPost<{ ok?: boolean; url?: string; name?: string; savedPath?: string; saveNote?: string; error?: string }>(
      '/api/chat/replace-logo',
      { docxDataUrl: docxAtt.dataUrl, imageDataUrl: logoImg.dataUrl, name: baseName, saveTo },
      // 换 LOGO 走引擎子进程重打包整份 docx（misc-routes.ts 的 runEngineDocedit 自身不设超时、跑完为止）：
      // 大文档过 120s 很常见，前端默认哨会在后端还在干活时先报超时＝白烧一次。给到与下载视频同一档 30 分钟。
      { timeoutMs: 30 * 60_000 },
    );
    if (r && r.ok) {
      aiMsg.content = uiText('已替换 LOGO——只换了文档里那张 LOGO 图，正文、排版、其它图片一字未动') +
        saveOutcome(r, uiText('，并已保存到桌面。'), '。');
      aiMsg.docs = [
        { url: r.url || '', name: (r.name || baseName).replace(/\.docx$/i, ''), ext: 'docx', savedPath: r.savedPath },
      ];
    } else {
      aiMsg.content = uiText('没替换成：') + ((r && r.error) || uiText('未知原因')) + '。';
    }
  } catch (e) {
    aiMsg.content = uiText('没替换成：') + ((e as Error).message || uiText('请求失败')) + '。';
  } finally {
    liveArrays.delete(convId);
  }
  persistConv(convId, workingMsgs);
  if (currentId.value === convId) scrollToBottom(true);
  return true;
}

/**
 * 这条对话能不能接着写（2026-09-25）：新对话 / 正文已在内存 → 能；在列表里却只有目录（打开时没取到、或别处更新过换成了桩）→
 * 先重取全文，取到了（眼前这条就把屏幕换成取到的最新全文）才能写。取不到＝不能写：拿不全的正文接着写会把服务端原有历史冲掉。
 */
async function ensureWritable(convId: string): Promise<boolean> {
  const conv = conversations.value.find((c) => c.id === convId);
  if (!conv || Array.isArray(conv.messages)) return true;
  const loaded = await ensureConvLoaded(convId);
  if (!loaded || !Array.isArray(loaded.messages)) return false;
  if (convId === currentId.value && !liveArrays.has(convId)) messages.value = cloneMessages(loaded.messages);
  return true;
}

/**
 * 发起一轮对话。
 * 普通发送读取当前草稿。队列和已下载的视频使用任务快照，定向发送只写指定会话。
 */
type SendOptions = { convId?: string; text?: string; queued?: QueuedTask; prepared?: QueuedTask };
async function onSend(opts?: SendOptions) {
  if (disposed) return;
  if (opts?.convId || opts?.queued || opts?.prepared || opts?.text !== undefined) return submitMessage(opts);
  // 首次等待历史、模型或附件处理时，还没有进入生成态。此时的双击和连续回车属于同一次提交。
  // 草稿一经取走即可排下一条，旧请求结束时不能解除后一次提交的保护。
  const version = conversationVersion;
  if (waitingDrafts.has(version)) return;
  waitingDrafts.add(version);
  let released = false;
  const release = () => {
    if (!released) waitingDrafts.delete(version);
    released = true;
  };
  try { await submitMessage(opts, release); }
  finally { release(); }
}

async function submitMessage(opts?: SendOptions, releaseDraft?: () => void) {
  // 定向目标（等于当前对话就不算定向，照原路走）
  const toConv = opts?.convId && opts.convId !== currentId.value ? opts.convId : '';
  const convId = toConv || currentId.value;
  const version = conversationVersion;
  const queued = opts?.queued;
  const snapshot = queued ?? opts?.prepared;
  const grant = snapshot ? snapshot.operationGrant : opts?.convId ? undefined : operationGrant;
  const skillIds = snapshot ? snapshot.skillIds || [] : releaseDraft ? activeSkillIds.value.slice() : [];
  const switched = () => !toConv && version !== conversationVersion;
  function interrupted(selectionReady = true) {
    if (disposed) return true;
    if (queued && taskQueues[convId]?.[0] !== queued) return true;
    if (switched()) {
      showToast(uiText('已切换对话，原消息未发送。'));
      return true;
    }
    // 历史加载、模型切换或图片落盘期间，用户可能已撤回附件。发送前重新确认这份草稿。
    if (releaseDraft && (!sameDraft() || operationGrant !== grant || activeSkillIds.value.length !== skillIds.length ||
        skillIds.some((id, i) => activeSkillIds.value[i] !== id))) {
      showToast(uiText('草稿或设置已更改，请确认后再发送。'));
      return true;
    }
    if (releaseDraft && selectionReady) {
      const selected = deps.expectedSelection?.();
      if (selected === null || deps.pendingSelection?.() || !sameSelection(task.expected, selected)) {
        showToast(uiText('模型设置已更改，消息未发送。请确认后再发送。'));
        return true;
      }
    }
    return false;
  }
  const rawText = snapshot?.text ?? opts?.text ?? input.value;
  const text = rawText.trim();
  const atts = snapshot?.attachments.slice() ?? (releaseDraft ? attachments.value.slice() : []);
  const task: QueuedTask = { text, attachments: atts, operationGrant: grant, skillIds: skillIds.length ? skillIds : undefined };
  function sameDraft() {
    return input.value === rawText && attachments.value.length === atts.length &&
      atts.every((att, i) => attachments.value[i] === att);
  }
  function consume() {
    if (queued) {
      if (taskQueues[convId]?.[0] === queued) taskQueues[convId].shift();
      return;
    }
    if (!releaseDraft) return;
    releaseDraft();
    if (switched() || !sameDraft()) return;
    input.value = '';
    attachments.value = [];
    clearDraft();
  }
  if (!text && !atts.length) return;
  // 读文件、探测上传能力或上传未完成时，暂不入队。刷新后队列无法恢复未完成的本地文件。
  if (atts.some(a => a.phase === 'processing')) {
    showToast(uiText('正在准备附件，请稍后再发送。'));
    return;
  }
  const uploading = atts.find(a => a.phase === 'uploading');
  if (uploading) {
    showToast((uploading.mime === 'model/gltf-binary' ? uiText('三维模型') : uiText('音视频')) + uiText('还在上传，请等它传完再发送。'));
    return;
  }
  // 切换对话可能暂停尚未读取的图片或文档。这时没有 phase，也没有可发的内容。
  // 在发送和入队前检查所有附件，不能在下方拼装请求时悄悄过滤掉其中一个。
  const failed = atts.find(a => a.kind === 'image' ? !a.dataUrl : !(a.text || a.dataUrl || a.mediaUrl));
  if (failed) {
    showToast(failed.retryable
      ? uiText('有附件尚未就绪。请点附件旁的“重试”，或移除后再发送。')
      : uiText('有附件为空或未准备好。请移除后重新添加，再发送。'));
    return;
  }
  const pending = deps.pendingSelection?.();
  if (pending) {
    if (releaseDraft) showToast(uiText('模型设置确认后将自动发送。'));
    const saved = await pending;
    if (interrupted(false)) return;
    if (!saved || deps.pendingSelection?.()) {
      showToast(uiText('模型设置未确认，消息未发送。'));
      return;
    }
  }
  // T55：目标会话可能已卸成 meta 桩，先把消息体拉回来。2026-09-25：拉不回来（服务端这会儿连不上）就先不发——
  //   拿不全的正文（屏幕上的空白或本机旧版）接着发，会把服务端原有历史冲掉；输入框、附件原样留着，稍后再发即可。
  // 在加载历史、处理附件和等待并发名额之前固定本轮选择。排队时已经选好的模型不能被覆盖。
  const current = deps.expectedSelection?.();
  if (current === null || (snapshot?.expected && !sameSelection(snapshot.expected, current))) {
    showToast(current === null ? uiText('模型尚未确认，请重新加载模型后发送。') : uiText('模型设置已更改，排队消息未发送，请核对后再发送。'));
    return;
  }
  task.expected = snapshot?.expected ?? current;
  if (!(await ensureWritable(convId))) {
    showToast(uiText('这条对话的历史这会儿没取到（服务可能正在重启或网络不稳），为免把原有记录冲掉先没发——稍后再发一次，输入的内容都还在。'), 6000);
    return;
  }
  if (interrupted()) return;
  // 生成中：本条不打断当前生成，而是**排队**——上一个任务完成后自动接着发（用户 2026-06-13）。
  if (toConv ? !!inflight[toConv] : sending.value) {
    if (queued) return;
    const cid = convId;
    let queuedFallback = false;
    // ★ 中途补充（用户 2026-07-31「像编程 agent 那样随时补充、不打断、一直往下跑」）：
    //   本对话有在跑作业 → 先把话递给它（引擎逐轮读进思路、不打断）；作业刚好结束了/补充失败 → 退回排队。
    const jobId = sameSelection(task.expected, activeSelections.get(cid)) ? activeJobs.get(cid) : undefined;
    if (!toConv && text && !atts.length && jobId && isCodingRun.value) { // ★ 中途补充仅编程任务（非编程任务一律排队·用户 2026-08-04）；定向发送不走补充（isCodingRun 判的是眼前这条对话）
      try {
        const r = await apiPost<{ ok?: boolean; alive?: boolean }>('/api/chat/steer', { jobId, text });
        if (r && r.ok && r.alive !== false) {
          // ★ T116（2026-09-05）：**就地 push 进活数组**，绝不再「新数组替换 messages.value」——
          //   老写法一换数组，正在跑那个作业闭包里的 workingMsgs 还指着**老数组**，它下一次
          //   persistConv(convId, workingMsgs) 就把这条补充整条冲掉（切走切回也立刻消失，因为
          //   openConversation 命中活数组会把 messages.value 换回老数组）。这就是「补充气泡会丢」的真凶。
          const arr = liveArrays.get(cid) ?? (switched() ? conversations.value.find(c => c.id === cid)?.messages : messages.value);
          if (!arr) return;
          arr.push({ role: 'user', content: text, at: Date.now(), steer: true });
          persistConv(cid, arr);
          if (switched()) return;
          scrollToBottom(true);
          consume();
          showToast(uiText('已补充给它了（不打断，它会接着做）'));
          return;
        }
      } catch { /* 补充失败退回排队 */ }
      queuedFallback = true; // ③ steer 回退明示（用户 2026-08-01：作业刚结束/补充没送达时，如实告诉用户改排队了、不再静默）
    }
    if (!taskQueues[cid]) taskQueues[cid] = []; // 显式建键再 push，确保走响应式代理（||= 链式 push 会丢响应式）
    if (interrupted()) return;
    taskQueues[cid].push(task);
    consume();
    showToast(toConv
      // T116 定向发送（方案卡超时补齐）时用户人在别的对话，别拿「已排队」的口径去吓他——说清是哪条对话、怎么才会发出
      ? uiText('那条对话还在忙——你的选择已排队，回到那条对话就会自动发出')
      : queuedFallback
        ? uiText('它刚好做完了这轮、补充没赶上——已为您排队，完成后自动开始（待办 {0} 个）', [taskQueues[cid].length])
        : uiText('已排队，前一个完成后自动开始（待办 {0} 个）', [taskQueues[cid].length]));
    return;
  }
  // 文件和视频入口只处理当前对话的新输入，已经准备好的视频直接进入转写。
  if (!toConv && !opts?.prepared) {
    // 「替换文档 LOGO」专路（用户）：原地换图、绝不重排版/丢内容。命中即走专路、不进普通对话。
    if (await maybeReplaceLogo(text, atts, consume) || interrupted()) return;
    // 「下载无水印短视频」专路（用户）：有抖音/快手链接 + 下载意图即走专路、不进普通对话。
    if (await maybeDownloadVideo(text, consume) || interrupted()) return;
    // 「分析/整理视频内容」专路（用户）：有视频链接 + 分析意图（非下载）→ 下载到媒体库 → 走正常对话转写+整理。
    if (await maybeAnalyzeVideo(task, consume) || interrupted()) return;
  }
  // 「发我微信」前置：把本对话里可能还是 base64 的**新图**就地落盘成同源 URL，
  // 这样 recentWechatTarget 能把"刚生成的图片"当作可精确投递的产物（修：当前对话产出图片时误发了别的对话的文档）。
  if (SEND_TO_WECHAT_RE.test(text)) {
    try {
      await normalizeImagesToDisk();
    } catch {
      /* 落盘失败不挡发送：recentWechatTarget 会跳过未落盘的 base64 图、按现有兜底走 */
    }
  }
  // 篇20：转写是"发送后、AI 回合里的一步"——音视频带着 mediaUrl 随消息发出，由服务端作业转写、
  // 把字幕注入主模型，转写进度在 AI 气泡里显示、且刷新重连不丢（不再上传时抢转、也不再发送前干等）。
  if (interrupted()) return;
  if (!toConv) entered.value = true;
  // 分流：图片→看图(images)；其余（已提取文字 / 原始文件 / 分析好的音视频文字）→ files。
  const imgs = atts.filter((a) => a.kind === 'image' && a.dataUrl).map((a) => a.dataUrl as string);
  // ★多图角色（T123-c）：图片进 images 时文件名当场就丢了，引擎没法按「logo/参考/产品/要改的原图」分清哪张是哪张
  //   （传「背景图+LOGO」会把背景图当 LOGO 贴上去）。这里带一条与 images **同下标**的并行名字数组；
  //   images 仍是 string[]（三条通道构造器/后端 inlineMessageImages/resolveLogo 全按字符串写的，改类型是全链爆炸）。
  const imgNames = atts.filter((a) => a.kind === 'image' && a.dataUrl).map((a) => a.name || '');
  // 含"已上传待服务端转写"的音视频 ref（带 mediaUrl）；上传失败的（无 mediaUrl/text）已在上面拦下。
  const fileAtts = atts.filter((a) => a.kind !== 'image' && (a.text || a.dataUrl || a.mediaUrl));
  // 存储/显示版（精简）：有 text 的(docx/xlsx/文本)正文已够，不把原始字节塞进对话历史/ localStorage(防臃肿)。
  const filesStore = fileAtts.map((a) => ({
    name: a.name,
    mime: a.mime,
    dataUrl: a.text ? undefined : a.dataUrl,
    text: a.text,
    mediaUrl: a.mediaUrl,
  }));
  // 发送版：office 文档(docx/pptx/xlsx)即便已抽出文字，也把原始字节一并带上——让引擎把文档里的内嵌图片也读出来
  // （用户 2026-06-20：文字/图片都要识别）。只带在"本轮"发出、不进存储；其余仍照精简规则（无 text 的原始文件本就带字节）。
  const filesSend = fileAtts.map((a) => ({
    name: a.name,
    mime: a.mime,
    dataUrl: a.text && !isOfficeImgDoc(a.name) ? undefined : a.dataUrl,
    text: a.text,
    mediaUrl: a.mediaUrl,
  }));
  // 捕获本次发送所属的工作数组与对话 id：流式回调只写这个对象，
  // 这样即便用户在出图/回答过程中切到别的对话，结果也只回到本对话，绝不串图（血泪式细节）。
  // 定向发送写**目标对话**的数组：在跑的用活数组，否则用会话记录里的持久数组（上面 ensureConvLoaded 已保证有体）。
  const workingMsgs = toConv
    ? (liveArrays.get(toConv) ?? conversations.value.find((c) => c.id === toConv)?.messages)
    : messages.value;
  if (!workingMsgs) { // 诚实收口：目标会话真拉不回来就明说，绝不静默吞掉这一轮
    showToast(uiText('那条对话暂时打不开，这次没发出去——回到那条对话再点一次就行'));
    return;
  }
  consume();
  workingMsgs.push({
    id: freshMessageId(),
    role: 'user',
    content: text,
    images: imgs.length ? imgs : undefined,
    imageNames: imgs.length ? imgNames : undefined,
    files: filesStore.length ? filesStore : undefined,
  });
  ensureConversationMessageIds({ id: convId, messages: workingMsgs });

  // 历史里把用户带的图片与文件一并发给模型；助手生成的图片不回传。
  const history = workingMsgs.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.role === 'user' && m.id ? { id: m.id } : {}),
    ...(m.role === 'user' && m.images?.length ? { images: m.images } : {}),
    ...(m.role === 'user' && m.imageNames?.length ? { imageNames: m.imageNames } : {}), // 与 images 同下标的文件名（多图角色推断用）
    ...(m.role === 'user' && m.files?.length ? { files: m.files } : {}),
  }));
  // 本轮用户消息发给模型时换成"带原始字节"的版本(filesSend)：让引擎读到 office 文档里的内嵌图片。
  // 只换发送用的 history 末条（当前这轮）；存储/显示仍是精简版 filesStore，历史轮次不重复带字节(防请求臃肿)。
  if (filesSend.length && history.length) {
    const lastH = history[history.length - 1];
    if (lastH && lastH.role === 'user') lastH.files = filesSend;
  }
  // 编程识别专用：在拼技能提示词**之前**先抓下用户"真正打的那句话"——这段才是判"是不是编程任务"的依据。
  //   （技能提示词绝不参与编程判断；否则品牌/文案等技能里的"重构/脚本/接口"等词会把做文档误判成编程模式·用户 2026-06-25 实测坑）
  let routingText = '';
  {
    const lu = history.length ? history[history.length - 1] : null;
    if (lu && lu.role === 'user' && typeof lu.content === 'string') routingText = lu.content;
  }
  // 选用了技能（FR2「这一轮用」/「多个技能配合」）：**不再在前端把 s.prompt 拼到消息前**——只把（可多个、按选用顺序）选用技能的 id
  //   随请求传给后端（下方 opts.skillIds），由后端 renderSelected 渲染成与自动召回**同款**的分层块（指令 + 知识 + 模板）拼到本轮内容前。
  //   这样手动点选与自动注入**层数一致**（过去前端只拼 s.prompt、漏掉知识/模板两层是回归），且"技能分层渲染"逻辑只在后端一处（同一逻辑只留一处）。
  //   前端气泡仍不显示技能指令；routingText 上面已先取用户原话、不被技能污染编程识别；history 末条保持用户原话（后端注入，不动已显示的 workingMsgs）。
  workingMsgs.push({ id: freshMessageId(), role: 'assistant', content: '', at: Date.now(), minimal: app.minimalMode ? true : undefined }); // 极简态发出的回复带「极简」角标（持久化）
  ensureConversationMessageIds({ id: convId, messages: workingMsgs });
  const aiMsg = workingMsgs[workingMsgs.length - 1]; // 捕获助手消息对象引用（不靠下标，切换对话也不会错位）
  const sendStartMs = Date.now(); // other-1-26：首响计时起点
  markStopped(convId, false); // 新发送：清掉该对话可能残留的"已停止"标记
  inflight[convId] = true; // 标记本对话"在进行中"（排队或生成；按对话维度，支持多对话并发）
  liveArrays.set(convId, workingMsgs); // 登记活数组：切走再切回本对话仍见实时进度
  persistConv(convId, workingMsgs);
  if (!toConv) scrollToBottom(true); // 定向发送时用户人在别的对话，绝不把他的视图滚走

  const here = () => currentId.value === convId; // 仍停留在本对话时才滚动
  // 温和并发上限：忙时先"排队中"，等前面的完成自动开始；点"停止"可取消排队。
  aiMsg.status = '排队中…';
  const slot = await acquireSlot(convId);
  if (slot.cancelled) {
    aiMsg.status = '';
    if (!aiMsg.content) aiMsg.content = '（已取消）';
    inflight[convId] = false;
    liveArrays.delete(convId);
    persistConv(convId, workingMsgs);
    return;
  }
  startWaitingTicker(aiMsg);
  const aborter = new AbortController(); // 拿到名额、真正开始：建中断器，点"停止"即 abort
  aborters.set(convId, aborter);
  // 多模态：模型自动判断是否出图——正文走 onDelta，图片走 onImage，过程提示走 onStatus。
  // 流式正文「攒一帧再刷」：每来一个 token 就重解析全文(O(n²))降到每帧一次；per-message 实例，绝不串到别的对话。
  const textBuf = new StreamingTextBuffer((chunk) => {
    aiMsg.content += chunk;
    autoSpeakOnDelta(aiMsg, workingMsgs, convId); // 自动朗读：开了开关就边生成边断句念（凑满一句才开口）
    if (here()) scrollToBottom();
  });
  await streamChat(
    history,
    withStreamErrorRecovery(aiMsg, {
    onReplyModel: value => { aiMsg.replyModel = value; },
    onJob: (jid) => {
      if (task.expected) activeSelections.set(convId, task.expected);
      activeJobs.set(convId, jid); // 记下作业 id：点"停止"时据此通知后端真中止
      aiMsg.jobId = jid; // T115：随消息落盘——服务端权威落库与本地 PUT 靠它认同一条，绝不产生第二条
      persistConv(convId, workingMsgs);
    },
    onConfirm: (c) => {
      aiMsg.confirm = c;
    },
    onCoding: (c) => {
      aiMsg.coding = c; // 编程模式标识，持久化让刷新后仍在
      persistConv(convId, workingMsgs);
    },
    // ⭐ 方案选择器（2026-08-17 真机「没出现方案卡」根治）：首发路径原先漏注册 onPlans——
    //   事件到了前端却被丢弃（只有重连路径有），首聊永不弹卡。补上即与重连路径同语义。
    onPlans: (p) => {
      aiMsg.plans = normalizePlans(p) as unknown as ViewMessage['plans'];
      startPlansCountdown(aiMsg, convId);
      persistConv(convId, workingMsgs);
    },
    onCodingPlan: (steps, verify, summary, kind, endedAt, startedAt) => {
      aiMsg.codingPlan = steps; // 任务计划卡·可见计划（整份快照替换），持久化让刷新后仍在
      aiMsg.codingPlanKind = kind; // 计划类型（coding/office）
      aiMsg.codingVerify = verify; // ② 验证证据
      aiMsg.codingSummary = summary; // ① 完成总结卡
      if (endedAt) aiMsg.codingPlanEndedAt = endedAt; // 运行收尾终态时刻：计时冻结、持久化不回退（OA-20260819-01）
      if (startedAt) aiMsg.codingPlanStartedAt = startedAt;
      persistConv(convId, workingMsgs);
    },
    onDelegateProgress: (tasks, kind) => {
      aiMsg.delegateProgress = tasks; // 子代理编排·子任务进度（整份快照替换），持久化
      if (kind) aiMsg.delegateKind = kind;
      persistConv(convId, workingMsgs);
    },
    onFilesChanged: (path, op, backup, backup2, at) => {
      onFileTouched?.(path);
      recordFileEvent(aiMsg, { path, op, backup, backup2, at });
      persistConv(convId, workingMsgs);
    },
    onShell: (run) => {
      const list = aiMsg.shellRuns || (aiMsg.shellRuns = []);
      list.push(run);
      persistConv(convId, workingMsgs);
    },
    onSteer: (text) => {
      showToast(uiText('它已读到你的补充：') + (text.length > 30 ? text.slice(0, 30) + '…' : text));
    },
    onSkills: (applied) => {
      aiMsg.skills = applied; // 本轮自动应用了哪些技能（名+理由），持久化让刷新后仍在
      persistConv(convId, workingMsgs);
    },
    onSources: (items, stats) => {
      mergeSources(aiMsg, items, stats); // 模块H·依据来源：本地三类 + 联网累加，持久化让刷新后仍在
      persistConv(convId, workingMsgs);
    },
    onDelta: (tk) => {
      if (aiMsg.firstDeltaMs === undefined) aiMsg.firstDeltaMs = Date.now() - sendStartMs; // other-1-26：第一条正文出现的时刻
      textBuf.push(tk); // 攒进缓冲，最多每帧刷一次 aiMsg.content（含滚动）；收尾在 onDone/onError 必 flush，绝不丢字
      aiMsg.status = '';
    },
    onTurnReset: () => {
      // Z-01：快通道升级重跑——作废已发出的半截正文，重跑稿从头写
      textBuf.clear();
      aiMsg.content = '';
      persistConv(convId, workingMsgs);
    },
    onStatus: (s) => {
      markStatus(aiMsg, s);
      if (here()) scrollToBottom();
    },
    onMedia: (url, _name, txt) => {
      // 服务端把这条音视频转写好了 → 写回该用户消息的附件文字、清掉待转写标记，并持久化（后续追问也带着）。
      for (const m of workingMsgs) {
        if (m.role !== 'user' || !m.files) continue;
        const f = m.files.find((x) => x.mediaUrl === url);
        if (f) {
          f.text = txt;
          f.mediaUrl = undefined;
          break;
        }
      }
      persistConv(convId, workingMsgs);
    },
    onTool: (name, args) => {
      aiMsg.tools = [...(aiMsg.tools || []), { name, args, done: false, dryRun: isDryRunCall(name, args) || undefined }];
      markStatus(aiMsg, toolStatus(name, args));
      if (here()) scrollToBottom();
    },
    onToolResult: (name, summary) => {
      const tools = aiMsg.tools;
      if (!tools) return;
      for (let k = tools.length - 1; k >= 0; k--) {
        if (tools[k].name === name && !tools[k].done) {
          tools[k].done = true;
          tools[k].summary = summary;
          break;
        }
      }
      if (here()) scrollToBottom();
    },
    onImage: (srcs) => {
      // 生成图已由服务端落盘、这里收到的是小 URL（高清原图存硬盘）→ 直接存 URL，不压缩。
      aiMsg.images = [...(aiMsg.images || []), ...srcs];
      aiMsg.status = '';
      persistConv(convId, workingMsgs);
      if (here()) scrollToBottom();
    },
    onVideo: (v) => {
      aiMsg.videos = [...(aiMsg.videos || []), v.url];
      aiMsg.status = '';
      persistConv(convId, workingMsgs);
      if (here()) scrollToBottom();
    },
    onFile: (f) => {
      // AI 生成的可下载文档（已落盘小 URL）→ 出下载卡片，持久化。
      aiMsg.docs = [...(aiMsg.docs || []), f];
      aiMsg.status = '';
      persistConv(convId, workingMsgs);
      if (here()) scrollToBottom();
    },
    onError: (e, retryable, taskNotice) => {
      textBuf.flush(); // 先把攒着的正文刷净，错误提示才排在正文之后、不插队到中间
      speakFeedAbort(aiMsg); // 自动朗读收火（在拼 ⚠️ 之前——错误提示绝不被念出来）
      const { msg, detail } = friendlyError(e, taskNotice);
      const cur = aiMsg.content;
      aiMsg.content = cur + (cur ? '\n\n' : '') + '⚠️ ' + msg;
      aiMsg.status = '';
      aiMsg.error = true;
      aiMsg.authExpired = isAuthExpiredError(e); // 会话过期 → 气泡给「请重新登录」而非死路「重试」
      aiMsg.noModel = /还没配置模型/.test(String(e)); // 没配模型 → 给「去配置模型」直达按钮
      if (retryable) { aiMsg.authExpired = false; aiMsg.noModel = false; } // T115：可重试的空回合——界面必须出「重新生成」
      aiMsg.errorDetail = detail;
    },
    onDone: () => {
        textBuf.flush(); // 收尾必刷：把最后不到一帧的 token 立刻写出后再持久化，绝不丢字
        speakFeedDone(aiMsg); // 自动朗读：结尾半句也念上，队列念完自然收尾
        inflight[convId] = false;
        releaseSlot();
        aborters.delete(convId);
        activeSelections.delete(convId);
        activeJobs.delete(convId);
        liveArrays.delete(convId);
        aiMsg.status = '';
        if (stoppedConvs.has(convId)) aiMsg.stoppedByUser = true; // frontend-u-09：被用户截停的回复挂「已停止」标记
        settlePlanTerminal(aiMsg); // 计划终态兜底：停止/断连时后端收口事件可能没到，就地落定（幂等）
        aiMsg.at = Date.now(); // 时间戳＝生成全部结束的时刻（生成中不显示页脚，结束才出现）
        persistConv(convId, workingMsgs);
        if (here()) scrollToBottom();
      },
    }, textBuf),
    // 「发我微信」时精确指定当前对话上方那份产物（后端按 URL 精确投递、不全局取最新）+ 真名（不发 UUID）。
    (() => {
      const tgts = recentWechatTargets(workingMsgs, text);
      return {
        convId,
        signal: aborter.signal,
        wechatFiles: tgts,
        wechatFileUrl: tgts[0]?.url, // 单份兼容（后端两者都认）
        wechatFileName: tgts[0]?.name,
        ...deviceOptions(convId, grant),
        // 编程识别只看用户真正打的那句话（拼技能提示词之前抓的）——防开了技能被误判进编程模式。
        expected: task.expected,
        routingText,
        // 本轮手动点选要用的技能 id（按选用顺序）：后端 renderSelected 渲染同款分层块（指令+知识+模板）拼到本轮内容前。空＝没选、零影响。
        skillIds,
        // 极简模式（2026-08-21 用户）：开着则后端本轮跳过技能/记忆/知识库自动加注+推理档压底——极速直答。
        minimal: app.minimalMode,
        // T115：助手消息时间戳随请求带上——后端作业收尾权威落库用同一个 at（与本地 PUT 的那条对得上、不出第二条）。
        assistantAt: aiMsg.at,
      };
    })(),
  );
}

/** 定向发送到指定对话（T116）：方案卡超时补齐时用户可能早已切到别的对话，
 *  「我的选择」必须回到卡片所在那条对话去发。只是 onSend 的薄壳，绝不另起一份发送管线。 */
async function sendToConv(convId: string, text: string): Promise<void> {
  await onSend({ convId, text });
}

/** 重试：移除失败的助手消息，对之前的用户消息重新生成（15 篇错误恢复）。 */
async function retryTurn(failed: ViewMessage) {
  const convId = currentId.value;
  const grant = operationGrant;
  const skillIds = activeSkillIds.value.slice();
  if (inflight[convId]) return; // 该对话正生成中，不重试
  if (deps.pendingSelection?.()) {
    showToast(uiText('请等模型设置保存后再重试。'));
    return;
  }
  const expected = deps.expectedSelection?.();
  if (expected === null) {
    showToast(uiText('模型尚未确认，请重新加载模型后重试。'));
    return;
  }
  const workingMsgs = messages.value;
  const idx = workingMsgs.indexOf(failed);
  if (idx < 0) return;
  workingMsgs.splice(idx, 1); // 去掉失败这条，末尾即触发它的用户消息
  ensureConversationMessageIds({ id: convId, messages: workingMsgs });
  const history = workingMsgs.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.role === 'user' && m.id ? { id: m.id } : {}),
    ...(m.role === 'user' && m.images?.length ? { images: m.images } : {}),
    ...(m.role === 'user' && m.imageNames?.length ? { imageNames: m.imageNames } : {}), // 与 images 同下标的文件名（多图角色推断用）
    ...(m.role === 'user' && m.files?.length ? { files: m.files } : {}),
  }));
  workingMsgs.push({ id: freshMessageId(), role: 'assistant', content: '', at: Date.now(), minimal: app.minimalMode ? true : undefined }); // 同首发：极简态重试出的回复同样挂「极简」角标
  ensureConversationMessageIds({ id: convId, messages: workingMsgs });
  const aiMsg = workingMsgs[workingMsgs.length - 1];
  const sendStartMs = Date.now(); // other-1-26：首响计时起点（retryTurn 路径）
  markStopped(convId, false);
  inflight[convId] = true;
  liveArrays.set(convId, workingMsgs);
  persistConv(convId, workingMsgs);
  scrollToBottom(true);
  const here = () => currentId.value === convId;
  aiMsg.status = '排队中…';
  const slot = await acquireSlot(convId);
  if (slot.cancelled) {
    aiMsg.status = '';
    if (!aiMsg.content) aiMsg.content = '（已取消）';
    inflight[convId] = false;
    liveArrays.delete(convId);
    persistConv(convId, workingMsgs);
    return;
  }
  startWaitingTicker(aiMsg);
  const aborter = new AbortController();
  aborters.set(convId, aborter);
  // 流式正文「攒一帧再刷」：每来一个 token 就重解析全文(O(n²))降到每帧一次；per-message 实例，绝不串到别的对话。
  const textBuf = new StreamingTextBuffer((chunk) => {
    aiMsg.content += chunk;
    autoSpeakOnDelta(aiMsg, workingMsgs, convId); // 自动朗读：重试的新回复同样边生成边念
    if (here()) scrollToBottom();
  });
  void streamChat(
    history,
    withStreamErrorRecovery(aiMsg, {
      onReplyModel: value => { aiMsg.replyModel = value; },
      onJob: (jid) => {
        if (expected) activeSelections.set(convId, expected);
        activeJobs.set(convId, jid); // 记下作业 id：点"停止"时据此通知后端真中止
        aiMsg.jobId = jid; // T115：同首发——服务端权威落库与本地 PUT 靠它认同一条
        persistConv(convId, workingMsgs);
      },
      onConfirm: (c) => {
        aiMsg.confirm = c;
      },
      onCoding: (c) => {
        aiMsg.coding = c; // 编程模式标识，持久化让刷新后仍在
        persistConv(convId, workingMsgs);
      },
      onSteer: (text) => {
        showToast(uiText('它已读到你的补充：') + (text.length > 30 ? text.slice(0, 30) + '…' : text));
      },
      // ⭐ 方案选择器：2026-08-17 首发路径漏注册 onPlans 已补，这条重试路径当时没跟上——点「重试」后 AI 要给方案时卡片被悄悄丢掉。
      //   2026-09-16 发送主流程行为测试（test/send-pipeline.test.ts 发送⑫：三条路径喂同一串事件、结果必须一样）抓到后补上。
      onPlans: (p) => {
        aiMsg.plans = normalizePlans(p) as unknown as ViewMessage['plans'];
        startPlansCountdown(aiMsg, convId);
        persistConv(convId, workingMsgs);
      },
      onCodingPlan: (steps, verify, summary, kind, endedAt, startedAt) => {
        aiMsg.codingPlan = steps; // 任务计划卡·可见计划（整份快照替换），持久化让刷新后仍在
        aiMsg.codingPlanKind = kind; // 计划类型（coding/office）
        aiMsg.codingVerify = verify; // ② 验证证据
        aiMsg.codingSummary = summary; // ① 完成总结卡
        if (endedAt) aiMsg.codingPlanEndedAt = endedAt; // 运行收尾终态时刻：计时冻结、持久化不回退（OA-20260819-01）
        if (startedAt) aiMsg.codingPlanStartedAt = startedAt;
        persistConv(convId, workingMsgs);
      },
      onDelegateProgress: (tasks, kind) => {
        aiMsg.delegateProgress = tasks; // 子代理编排·子任务进度（整份快照替换），持久化
        if (kind) aiMsg.delegateKind = kind;
        persistConv(convId, workingMsgs);
      },
      onFilesChanged: (path, op, backup, backup2, at) => {
        onFileTouched?.(path);
        recordFileEvent(aiMsg, { path, op, backup, backup2, at });
        persistConv(convId, workingMsgs);
      },
      onShell: (run) => {
        const list = aiMsg.shellRuns || (aiMsg.shellRuns = []);
        list.push(run);
        persistConv(convId, workingMsgs);
      },

      onSkills: (applied) => {
        aiMsg.skills = applied; // 本轮自动应用了哪些技能（名+理由），持久化让刷新后仍在
        persistConv(convId, workingMsgs);
      },
      onSources: (items, stats) => {
        mergeSources(aiMsg, items, stats); // 模块H·依据来源：本地三类 + 联网累加，持久化让刷新后仍在
        persistConv(convId, workingMsgs);
      },
      onDelta: (tk) => {
        if (aiMsg.firstDeltaMs === undefined) aiMsg.firstDeltaMs = Date.now() - sendStartMs; // other-1-26：第一条正文出现的时刻
        textBuf.push(tk); // 攒进缓冲，最多每帧刷一次 aiMsg.content（含滚动）；收尾在 onDone/onError 必 flush，绝不丢字
        aiMsg.status = '';
      },
      onTurnReset: () => {
        // Z-01：快通道升级重跑——作废已发出的半截正文，重跑稿从头写
        textBuf.clear();
        aiMsg.content = '';
        persistConv(convId, workingMsgs);
      },
      onStatus: (s) => {
        markStatus(aiMsg, s);
        if (here()) scrollToBottom();
      },
      onMedia: (url, _name, txt) => {
        for (const m of workingMsgs) {
          if (m.role !== 'user' || !m.files) continue;
          const f = m.files.find((x) => x.mediaUrl === url);
          if (f) {
            f.text = txt;
            f.mediaUrl = undefined;
            break;
          }
        }
        persistConv(convId, workingMsgs);
      },
      onTool: (name, args) => {
        aiMsg.tools = [...(aiMsg.tools || []), { name, args, done: false, dryRun: isDryRunCall(name, args) || undefined }];
        markStatus(aiMsg, toolStatus(name, args));
        if (here()) scrollToBottom();
      },
      onToolResult: (name, summary) => {
        const tools = aiMsg.tools;
        if (!tools) return;
        for (let k = tools.length - 1; k >= 0; k--) {
          if (tools[k].name === name && !tools[k].done) {
            tools[k].done = true;
            tools[k].summary = summary;
            break;
          }
        }
        if (here()) scrollToBottom();
      },
      onImage: (srcs) => {
        aiMsg.images = [...(aiMsg.images || []), ...srcs];
        aiMsg.status = '';
        persistConv(convId, workingMsgs);
        if (here()) scrollToBottom();
      },
      onVideo: (v) => {
        aiMsg.videos = [...(aiMsg.videos || []), v.url];
        aiMsg.status = '';
        persistConv(convId, workingMsgs);
        if (here()) scrollToBottom();
      },
      onFile: (f) => {
        aiMsg.docs = [...(aiMsg.docs || []), f];
        aiMsg.status = '';
        persistConv(convId, workingMsgs);
        if (here()) scrollToBottom();
      },
      onError: (e, retryable, taskNotice) => {
        textBuf.flush(); // 先把攒着的正文刷净，错误提示才排在正文之后、不插队到中间
        speakFeedAbort(aiMsg); // 自动朗读收火（在拼 ⚠️ 之前——错误提示绝不被念出来）
        const { msg, detail } = friendlyError(e, taskNotice);
        aiMsg.content = aiMsg.content + (aiMsg.content ? '\n\n' : '') + '⚠️ ' + msg;
        aiMsg.status = '';
        aiMsg.error = true;
        aiMsg.authExpired = isAuthExpiredError(e); // 会话过期 → 气泡给「请重新登录」而非死路「重试」
        aiMsg.noModel = /还没配置模型/.test(String(e)); // 没配模型 → 给「去配置模型」直达按钮
        if (retryable) { aiMsg.authExpired = false; aiMsg.noModel = false; } // T115：可重试的空回合——界面必须出「重新生成」
        aiMsg.errorDetail = detail;
      },
      onDone: () => {
        textBuf.flush(); // 收尾必刷：把最后不到一帧的 token 立刻写出后再持久化，绝不丢字
        speakFeedDone(aiMsg); // 自动朗读：结尾半句也念上，队列念完自然收尾
        inflight[convId] = false;
        releaseSlot();
        aborters.delete(convId);
        activeSelections.delete(convId);
        activeJobs.delete(convId);
        liveArrays.delete(convId);
        aiMsg.status = '';
        if (stoppedConvs.has(convId)) aiMsg.stoppedByUser = true; // frontend-u-09：被用户截停的回复挂「已停止」标记
        settlePlanTerminal(aiMsg); // 计划终态兜底：停止/断连时后端收口事件可能没到，就地落定（幂等）
        aiMsg.at = Date.now(); // 时间戳＝生成全部结束的时刻（生成中不显示页脚，结束才出现）
        persistConv(convId, workingMsgs);
        if (here()) scrollToBottom();
        // 放行下一条排队任务由上方 generatingIds watch 统一处理（覆盖所有结束路径、不再这里单独调，避免双发）。
      },
    }, textBuf),
    (() => {
      // 重试若是「发我微信」：同样精确指定当前对话上方那些产物 + 真名（支持多份）。
      const tgts = recentWechatTargets(
        workingMsgs,
        [...workingMsgs].reverse().find((m) => m.role === 'user')?.content || '',
      );
      return {
        convId,
        signal: aborter.signal,
        wechatFiles: tgts,
        wechatFileUrl: tgts[0]?.url,
        wechatFileName: tgts[0]?.name,
        ...deviceOptions(convId, grant),
        // 编程识别只看用户真正打的那句话（重试时 history 末条用户内容本就是原话、未含技能前缀）——与首发口径一致。
        expected,
        routingText: [...history].reverse().find((m) => m.role === 'user')?.content || '',
        // 以下三项与首发同口径（2026-09-16 行为测试发送⑬抓到重试漏带）：技能选择在同一条对话里一直保留，重试照样用；
        //   极简模式开着就仍按极简跑（不偷偷换回完整加注）；助手消息时间戳带上，服务端权威落库与本地同一时刻。
        skillIds,
        minimal: app.minimalMode,
        assistantAt: aiMsg.at,
      };
    })(),
  );
}
  return { onSend, onSendClick, onStopClick, sendToConv, retryTurn, reconnectJob, watchAttach, stopGeneration, aborters, activeJobs, stoppedConvs, taskQueues, queuedTasks, cancelQueued, drainQueue, restoreQueues, disposeSendTimers };
}
