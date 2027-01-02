<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import MessageMenu from './chat/MessageMenu.vue';
import SourceSelect from './models/ModelSelect.vue';
import MessageText from './chat/MessageText.vue';
import MessageEditor from './chat/MessageEditor.vue';
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue';
import {
  listChannels,
  getChannelMessages,
  clearChannelMessages,
  deleteChannelMessage,
  replyToChannel,
  cancelChannelReply,
  regenerateChannelReply,
  editResendChannelReply,
  setChannelMessageFeedback,
  type Channel,
  type ChannelReplyAttachments,
  type ChannelMessage,
} from '../api/channels';
import { listJobs, listPendingDeliveries, type Job, type JobRun } from '../api/jobs';
import { useMsgStreamBody, fmtTs, relTs } from '../utils/msgstream'; // relTs 2026-08-29 归一进 msgstream（与工作台子组件同源）
import { createMicInput } from '../utils/micinput'; // ★语音输入（与主对话同款·说话转文字填进输入框）
import { useAuthStore } from '../stores/auth';
import { useAppStore } from '../stores/app';
// 消息流本体操作组合式（两面板归一·2026-08-25）
import { renderMarkdownCached, renderThinkCached, renderMarkdownPlain, stripMarkdownToText, stripThink } from '../utils/markdown'; // stripThink 与主对话同一份（流式半截标签也剥净）
import { createSpeakController } from '../utils/speakrun'; // ★消息朗读控制器（与主对话同款·逐句合成边播）
import type { ViewMessage } from '../utils/conversation';
import { addMemory } from '../api/memory'; // ★「记住并改进」：把踩原因沉淀成长期偏好
import ChannelSourcesPanel from './ChannelSourcesPanel.vue'; // ★依据来源折叠面板（第十三轮·UI 自包含）
import ChannelPlansCard from './ChannelPlansCard.vue'; // ★方案选择卡（第十六轮·点选即答）
// ★附件管线（与主对话同款·纯组合式函数可直接复用）：图片缩略/文档提取文字/拖拽/粘贴。
import { useAttachmentPipeline, useComposerFileDrop, type Attachment } from '../utils/attachments';
import { getMediaCapabilities, type MediaCapabilities } from '../api/media';
// ★图片查看器（与主对话同一台）：←→翻页·缩略图墙·批量下载。
import { useImageViewer } from '../utils/imageview';
import ChannelHistory from './ChannelHistory.vue';
import ChannelWorkbench from './ChannelWorkbench.vue';
import { fileTypeIcon, fileTypeLabel, fileTypeClass } from '../utils/toolicons';
import { filterChannelMessages, channelTasks, sameMessages } from '../utils/channelRecords';
import { nextFeedback as nextFeedbackState } from '../utils/feedback';
import { toolIcon, toolLabel, fmtCount, hasMarkdownTableText, cleanToolSummary, isDryRunCall } from '../utils/chatfmt'; // 工具图标和中文名（与主对话同一真源·2026-08-30 用户：运行过程别用英文）；字数千分位与表格判据也与主对话同一份
import { ICONS } from '../utils/icons';
import LineIcon from './studio/LineIcon.vue';
import { onCodeCopyClick, copyText } from '../utils/clipboard';
import { saveBlob } from '../utils/textfile';
import { mdToPlainText, inlineImg, copyImageAsPng, copyMessageRich } from '../utils/msgcopy'; // 复制族（与主对话同一份）
import { onEnter, isImeEvent, onEscape } from '../utils/panelStack'; // 回车提交守卫（输入法选字不提交·与主对话同一份）
import { authHeaders } from '../api/client';
import {
  ChannelRequestGate,
  fetchChannelMessages,
  fetchChannelProgress,
  startChannelSse,
  type ChannelProgressData,
} from '../utils/channelRecordsRuntime';

/**
 * 外部通道 · 对话记录：全屏沉浸视图（与主对话界面 ChatHome 同观感）。
 * 用 <Teleport to="body"> 把根挂到 body 下，彻底避开外层玻璃面板的 backdrop-filter
 * 把 position:fixed 困住的老问题；背景用不透明页面底色盖住底层。
 * in＝对方/用户发来 → 靠右纯文本气泡；out＝助手回复 → 靠左 Markdown 渲染。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const channels = ref<Channel[]>([]);
const loading = ref(true); // 通道列表加载
const error = ref('');

const currentId = ref<string>('');
const channelGate = new ChannelRequestGate();
const messages = ref<ChannelMessage[]>([]);
const thinkOpen = ref<Record<string, boolean>>({});
const toolsOpen = ref<Record<string, boolean>>({}); // ★工具详情折叠态
const searchOpen = ref(false); // ★消息搜索开关
const searchQuery = ref(''); // ★搜索关键词
const searchEl = ref<HTMLInputElement | null>(null);
/** ★搜索结果：匹配消息文本/思考/工具名的消息列表。 */
// 检索口径在 utils/channelRecords（纯函数·单测钉住：正文/思考/工具名与摘要/附件名，缺一处就搜不到）。
// 保留已加载的消息节点，搜索结束后仍能看到原先展开的内容。
const matching = computed(() => searchQuery.value.trim()
  ? new Set(filterChannelMessages(messages.value, searchQuery.value))
  : null);
const msgFeedback = ref<Record<string, { rating: 'up' | 'down'; reason?: string } | undefined>>({}); // ★反馈：👍/👎+踩原因（与主对话 msg-fb 同款·随消息持久化）
/** 把服务端消息里的反馈态同步进本地（加载/轮询替换列表后调·保留正在编辑的原因框不动）。 */
function syncFeedbackFromMessages(): void {
  for (const m of messages.value) {
    if (m.feedback?.rating) msgFeedback.value[m.id] = { rating: m.feedback.rating, reason: m.feedback.reason };
    else if (feedbackReasonId.value !== m.id) delete msgFeedback.value[m.id];
  }
}
// —— ★踩原因 + 「记住并改进」（与主对话同款）：踩→展开原因输入；💡把这点存成长期偏好（每轮注入·AI 下次自动照改·可在「我的记忆」改删） ——
const feedbackReasonId = ref(''); // 正在填「踩」原因的消息 id（空＝没展开）
const feedbackReasonText = ref('');
const savingPref = ref(false);
function closeFeedbackReason(): void {
  feedbackReasonId.value = '';
  feedbackReasonText.value = '';
}
function setFeedback(m: ChannelMessage, rating: 'up' | 'down'): void {
  // 2026-10-19：状态迁移与主对话共用 utils/feedback.nextFeedback（同一逻辑只留一处）。
  const cur = msgFeedback.value[m.id];
  const next = nextFeedbackState(cur ? { ...cur, at: 0 } : undefined, rating, Date.now());
  if (next) msgFeedback.value[m.id] = { rating: next.rating, ...(next.reason ? { reason: next.reason } : {}) };
  else delete msgFeedback.value[m.id];
  if (next?.rating === 'down') {
    feedbackReasonId.value = m.id; // 踩 → 展开「说说原因（可选）」
    feedbackReasonText.value = next.reason || '';
  } else closeFeedbackReason();
  void setChannelMessageFeedback(currentId.value, m.id, next?.rating || '', next?.reason).catch(() => { /* 存不上不影响本地显示 */ });
}
function submitFeedbackReason(m: ChannelMessage): void {
  const cur = msgFeedback.value[m.id];
  if (cur) {
    const r = feedbackReasonText.value.trim();
    msgFeedback.value[m.id] = { ...cur, reason: r || undefined };
    void setChannelMessageFeedback(currentId.value, m.id, 'down', r || undefined).catch(() => {});
  }
  closeFeedbackReason();
}
async function rememberFromFeedback(): Promise<void> {
  const text = feedbackReasonText.value.trim();
  if (!text || savingPref.value) return;
  savingPref.value = true;
  // 与主对话同款：这句原因先记进这条「踩」本身（反馈记录里留得下），再沉淀成长期偏好——此前只记了偏好、这条踩的原因是空的
  const fid = feedbackReasonId.value;
  const cur = fid ? msgFeedback.value[fid] : undefined;
  if (fid && cur) {
    msgFeedback.value[fid] = { ...cur, reason: text };
    void setChannelMessageFeedback(currentId.value, fid, cur.rating, text).catch(() => { /* 存不上不影响本地显示 */ });
  }
  try {
    await addMemory('preference', text);
    showToast(uiText('已记住——我以后会照这点改进。可在「我的记忆」里查看或删除。'));
    closeFeedbackReason();
  } catch (e) {
    showToast(uiText('没能记住：') + ((e as Error).message || uiText('网络错误')) + uiText('——你的反馈已记下，可稍后在「我的记忆」手动添加。'));
  }
  savingPref.value = false;
}

// —— ★回复字数（与主对话同款·≥400 字给参考）：去排版记号后的真实字数，短回复不显示保持清爽 ——
const readableLenCache = new Map<string, number>();
function readableLen(text: string): number {
  if (!text) return 0;
  const hit = readableLenCache.get(text);
  if (hit !== undefined) {
    readableLenCache.delete(text);
    readableLenCache.set(text, hit); // 移到末尾＝最近使用
    return hit;
  }
  const n = stripMarkdownToText(text).replace(/\s+/g, '').length;
  readableLenCache.set(text, n);
  if (readableLenCache.size > 300) {
    const oldest = readableLenCache.keys().next().value;
    if (oldest !== undefined) readableLenCache.delete(oldest);
  }
  return n;
}
 // ★过程可见：深度思考折叠态（按消息 id）
const skillsOpen = ref<Record<string, boolean>>({}); // ★过程可见：技能徽章折叠态
/** ★产物卡增强：一键把生成的图复制进剪贴板（可直接粘贴到微信/文档）。失败如实回报，绝不假装已复制。 */
async function copyImage(url: string): Promise<void> {
  try {
    // 一律转 PNG 再写（剪贴板只收 image/png）：此前原样写 blob.type，JPEG/WebP 图一复制就失败——主对话早修过、这里没跟上（2026-09-17 对齐）
    await copyImageAsPng(url);
    showToast(uiText('图片已复制，可直接粘贴'));
  } catch (e) {
    window.alert(uiText('复制图片没成功：') + (e as Error).message + uiText('——可直接点击图片另存。')); // 复审修复：删掉误植的 liveProgress 清空（会误清等回复字幕）
  }
}



/** ★通道平台徽章：按通道名/平台返回图标（让用户一眼认出当前平台）。 */
/** ★Shell 命令类工具判定（显示为终端卡）。 */
function isShellTool(name: string): boolean {
  const n = (name || '').toLowerCase();
  return n.includes('shell') || n.includes('command') || n.includes('cmd') || n.includes('terminal') || n.includes('exec') || n.includes('run_command') || n.includes('powershell') || n.includes('bash');
}
/** ★文件操作类工具判定（显示为源码引用卡）。 */
function isFileTool(name: string): boolean {
  const n = (name || '').toLowerCase();
  return (n.includes('read_file') || n.includes('write_file') || n.includes('edit_file') || n.includes('list_dir') || n.includes('open_file')) && !n.includes('profile');
}
let toastTimer: number | null = null;
const toast = ref('');
function showToast(msg: string): void {
  toast.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.value = ''; }, 2000);
}

/** 复制这条回复：与主对话同一份（富文本 + 不带排版记号的纯文本）——此前复制出的是带 ** # | 的原始标记。 */
async function copyMsg(m: ChannelMessage): Promise<void> {
  showToast((await copyMessageRich(m.text || '')) ? uiText('已复制') : uiText('复制失败，请手动选择文本复制'));
}

// —— ★单条导出 Word / Excel（2026-08-29·与主对话同款）：复用同一 /api/chat/export 端点——
//    把这条整理好的回复存成可双击打开的 .docx（导出用 Word 不用 md·篇18/铁律5c）；回复里有表格时才出 Excel（真表格可计算）。
const exportingId = ref('');
function hasMarkdownTable(m: ChannelMessage): boolean {
  return hasMarkdownTableText(m.text || ''); // 判据与缓存都在 utils/chatfmt（与主对话同一份）
}
/** 导出文件名：正文首行截前 20 字（与主对话 docFileName 同精神）。 */
function docFileName(content: string): string {
  const first = content.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) || '导出';
  return first.replace(/[\\/:*?"<>|]/g, '').slice(0, 20) || '导出';
}
async function exportChannelDoc(m: ChannelMessage, format: 'docx' | 'xlsx'): Promise<void> {
  if (exportingId.value) return;
  const content = (m.text || '').trim();
  if (!content) return;
  exportingId.value = m.id;
  try {
    const resp = await fetch('/api/chat/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ content, title: '', format }),
    });
    if (!resp.ok) {
      let msg = uiText('导出失败 ({0})', [resp.status]);
      try {
        const d = (await resp.json()) as { error?: string };
        if (d?.error) msg = d.error;
      } catch { /* 非 JSON 响应 */ }
      showToast(msg);
      return;
    }
    saveBlob(await resp.blob(), docFileName(content) + (format === 'xlsx' ? '.xlsx' : '.docx'));
  } catch (e) {
    showToast(uiText('导出失败：') + ((e as Error).message || uiText('网络错误')));
  } finally {
    exportingId.value = '';
  }
}

/** ★导出对话（与主对话同款·下载为 Markdown·含思考/工具/技能过程包）。 */
function exportConversation(): void {
  const ch = currentChannel.value;
  const name = ch?.name || '通道';
  const lines: string[] = [`# ${name} · 对话记录`, `> 导出时间：${new Date().toLocaleString('sv').replace('T', ' ')}`, ''];
  for (const m of messages.value) {
    const who = m.direction === 'in' ? (m.fromName || uiText('对方')) : 'AI';
    const time = new Date(m.ts).toLocaleString('sv').replace('T', ' ');
    lines.push(`## ${who} · ${time}`, '');
    if (m.text) lines.push(m.text);
    if (m.envelope?.think) lines.push('', '<details><summary>💭 深度思考</summary>', '', m.envelope.think, '', '</details>');
    if (m.envelope?.toolCalls?.length) {
      lines.push('', '**🔧 工具调用**');
      for (const t of m.envelope.toolCalls) lines.push(`- ${t.name}${t.summary ? ' — ' + t.summary : ''}`);
    }
    if (m.envelope?.skills?.length) {
      lines.push('', '**⚡ 自动应用技能**');
      for (const sk of m.envelope.skills) lines.push(`- ${sk.name || '未命名'}`);
    }
    if (m.kind === 'image' && m.url) lines.push('', `![图片](${location.origin}${m.url})`);
    if (m.kind === 'file' && m.url) lines.push('', `[📄 ${m.fileName || '文件'}](${location.origin}${m.url})`);
    lines.push('');
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  saveBlob(blob, `${name}-对话记录-${new Date().toISOString().slice(0, 10)}.md`);
}

/** ★导出「可阅读的网页文档」(.html)（与主对话同款）：双击浏览器打开就是一篇排版干净的对话——
 *  AI 回复文字是渲染好的（无 Markdown 记号）、图片内嵌自包含（inlineImg·与主对话同一份）、可一键打印成 PDF。纯前端 Blob 下载。 */
async function exportConversationHtml(): Promise<void> {
  const ch = currentChannel.value;
  const name = ch?.name || '通道';
  const msgs = messages.value;
  if (!msgs.length) return;
  const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] || c);
  const blocks: string[] = [];
  for (const m of msgs) {
    const who = m.direction === 'in' ? (m.fromName || uiText('对方')) : 'AI';
    const cls = m.direction === 'in' ? 'me' : 'ai';
    const time = new Date(m.ts).toLocaleString('sv').replace('T', ' ');
    // 导出用"干净渲染"：静态文档里绝不该出现界面用的"复制"按钮/语言标签。
    let body = m.direction === 'out' && m.text ? renderMarkdownPlain(m.text) : `<p>${esc(m.text)}</p>`;
    if (m.kind === 'image' && m.url) body += `<img src="${esc(await inlineImg(m.url))}" alt="图片"/>`;
    if (m.kind === 'file' && m.url) body += `<div class="files">附件：${esc(m.fileName || '文件')}（${location.origin}${esc(m.url)}）</div>`;
    blocks.push(`<div class="msg ${cls}"><div class="who">${esc(who)} · ${time}</div><div class="body">${body}</div></div>`);
  }
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(name)} · 对话记录</title><style>
body{font-family:system-ui,'Microsoft YaHei','PingFang SC',sans-serif;max-width:760px;margin:30px auto;padding:0 18px;line-height:1.75;color:#1b2333;background:#f6f8ff}
h1{font-size:22px;margin-bottom:18px}
.msg{margin:16px 0;padding:14px 16px;border-radius:14px;background:#fff;box-shadow:0 2px 12px rgba(60,80,160,.08)}
.msg.me{background:#eef2ff}
.who{font-weight:700;color:#5b7cf0;margin-bottom:6px;font-size:13px}
.body img{max-width:100%;border-radius:10px;margin:8px 0;display:block}
.body pre{background:#0d1117;color:#e6edf3;padding:12px;border-radius:8px;overflow:auto}
.body code{background:#eef1ff;padding:1px 5px;border-radius:4px}
.body table{display:block;width:max-content;max-width:100%;overflow-x:auto;border-collapse:collapse;margin:8px 0}
.body th,.body td{border:1px solid #d5dcec;padding:6px 10px}
.body th{background:#eef2ff}
.files{color:#5a6680;font-size:13px;margin-top:6px;word-break:break-all}
.foot{color:#8a94a8;font-size:12px;margin-top:26px;text-align:center}
</style></head><body><h1>${esc(name)} · 对话记录</h1>${blocks.join('')}<div class="foot">由 OwlAgent 导出</div></body></html>`;
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const safe = name.replace(/[\\/:*?"<>|\n\r]/g, '_').slice(0, 40) || '通道';
  saveBlob(blob, `${safe}-对话记录-${new Date().toISOString().slice(0, 10)}.html`);
}

const bodyEl = ref<HTMLElement | null>(null);
const atBottom = ref(true);
// ★回顶部（2026-08-28·与主对话竖排导航钮同款）：scrollTop≤8 视为在顶部；与 atBottom 一起决定导航钮显隐。
const atTop = ref(true);
function onNavScroll(): void {
  const el = bodyEl.value;
  if (el) atTop.value = el.scrollTop <= 8;
}
function scrollToTop(): void {
  bodyEl.value?.scrollTo({ top: 0, behavior: 'smooth' });
}
const wbTasks = computed(() => channelTasks(messages.value));
const workbenchOpen = ref(false);

async function locateTask(id: string) {
  const index = messages.value.findIndex(m => m.id === id);
  if (index < 0) { showToast(uiText('这条消息已不在当前通道。')); return; }
  cancelSettling();
  searchOpen.value = false;
  readingTop = null;
  foldFrom.value = Math.min(index, foldFrom.value);
  await nextTick();
  const row = bodyEl.value?.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(id) + '"]');
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: 'start', behavior: 'instant' });
}
const foldFrom = ref(0); // ★长对话折叠：只渲染最近一段（与主对话 fold-more 同款）
const FOLD_STEP = 20; // 每次展开 20 条
function loadEarlier(): void { foldFrom.value = Math.max(0, foldFrom.value - FOLD_STEP); }

// —— ★图片查看器（2026-08-28·与主对话同款）：复用同一 useImageViewer——←→翻页·真实分辨率·缩略图墙（全选/反选/Shift 连选/批量下载 zip）·坏图重试 ——
const convImages = computed<string[]>(() => messages.value.filter((m) => m.kind === 'image' && m.url).map((m) => m.url as string));
const {
  lightbox, lightboxDim, onLightboxLoad, lightboxNav,
  gallery, galleryList, gallerySel, galleryBusy, galleryDone, galleryTotal, galleryLoaded,
  openGallery, onGalleryCellClick, gallerySelectAll, galleryInvert,
  downloadImage, downloadSelectedImages, zipSelectedImages, zipBusy,
  imgFailed, imgDisplaySrc, onImgError, onImgLoad, retryImg,
} = useImageViewer(convImages, showToast);
const inputEl = ref<HTMLTextAreaElement | null>(null);
/** 输入框自动增高（与主对话 composer 同款·最高 4 行不撑爆）。 */
function autoResize(): void {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 96) + "px";
}

const msgLoading = ref(false);
const msgError = ref('');
const confirmClear = ref(false);
const busy = ref(false);

// —— 定时任务记录（用户 2026-06-13：定时任务能跑出产物，但看不到记录；做成和外部通道并列的一个来源 tab）——
// 数据后端已存（每个任务 history: JobRun[]），这里只做"查看"。把所有任务的运行历史拍平、带任务名、按时间倒序。
const jobs = ref<Job[]>([]);
const viewJobs = ref(false); // 当前是否在看"定时任务记录"这个来源（否则看某个通道）
async function loadJobs() {
  try {
    jobs.value = (await listJobs()).jobs || [];
  } catch {
    /* 取不到定时任务不影响通道记录 */
  }
}
// T141：顶栏标一句「待补发 N 条·最早 X 天」——定时产出因通道推送窗口关着排了队，这里让积压看得见（不是悄悄堆着）。
const pendingTotal = ref(0);
const pendingOldestAt = ref(0);
const pendingOldestDays = computed(() => (pendingOldestAt.value ? Math.floor((Date.now() - pendingOldestAt.value) / 86400_000) : 0));
async function loadPending() {
  try {
    const r = await listPendingDeliveries();
    pendingTotal.value = r.total || 0;
    const ats = (r.queues || []).map((q) => q.oldestAt || 0).filter(Boolean);
    pendingOldestAt.value = ats.length ? Math.min(...ats) : 0;
  } catch {
    /* 取不到待补发队列不影响通道记录 */
  }
}
interface JobRecord {
  taskId: string;
  taskName: string;
  run: JobRun;
}
const jobRecords = computed<JobRecord[]>(() => {
  const out: JobRecord[] = [];
  for (const j of jobs.value) for (const r of j.history || []) out.push({ taskId: j.id, taskName: j.name, run: r });
  out.sort((a, b) => b.run.at - a.run.at); // 最新在上
  return out;
});
/** 有没有定时任务运行记录——决定那个 tab 出不出（用户：没记录就不出 tab）。 */
const hasJobRecords = computed(() => jobRecords.value.length > 0);
function pickJobs() {
  viewJobs.value = true;
  replyPending.value = false;
  channelGate.activate('');
  stopFastPoll();
  disconnectSSE();
  liveData.value = null;
  liveProgress.value = '';
}
function jobStatusText(s: JobRun['status']): string {
  // ★T142 两态诚实收口：incomplete＝只回了一问没出成品（不算失败，也绝不冒充完成）；expired＝迟到太久这一跳没补跑。
  if (s === 'ok') return uiText('已完成');
  if (s === 'error') return uiText('出错');
  if (s === 'incomplete') return uiText('只回了一问');
  if (s === 'expired') return uiText('迟到未跑');
  return uiText('运行中');
}

// —— 通道 tab 也「有记录才出」（用户 2026-06-13）：某通道没产生任何往来记录，就不显示它的 tab；
//    一旦来第一条记录，其 tab 自动冒出。纯前端做法（免后端重启）：拉每个通道的消息看有没有，
//    建 id→有无 映射；当前通道由 3s 轮询保持最新，其余通道按较慢节奏整体刷新。
const channelHasRecords = ref<Record<string, boolean>>({});
/** 有记录的通道（决定出哪些通道 tab）。 */
const inputPlaceholder = computed(() => generating.value ? uiText('输入消息，加入队列…') : uiText('输入消息…'));
const actionsEl = ref<HTMLDetailsElement | null>(null);
function closeActions() {
  if (actionsEl.value) actionsEl.value.open = false;
  confirmClear.value = false;
}
function selectSource(id: string) {
  if (!id && hasJobRecords.value) return pickJobs();
  const source = visibleChannels.value.find(c => c.id === id);
  if (source) pick(source);
}

const currentChannel = computed<Channel | undefined>(() => channels.value.find((c) => c.id === currentId.value)); // 当前通道对象
const visibleChannels = computed(() => channels.value.filter((c) => channelHasRecords.value[c.id]));
const sourceOptions = computed(() => {
  const options = visibleChannels.value.map(c => ({ value: c.id, label: c.name }));
  if (hasJobRecords.value) options.push({ value: '', label: uiText('定时任务记录') });
  return options;
});
/** 顶部「来源」总数：有记录的通道数 +（有运行记录时的）定时任务记录。决定显示 tab 组还是单名。 */
const sourceCount = computed(() => visibleChannels.value.length + (hasJobRecords.value ? 1 : 0));

/** 让「当前选中通道」始终落在一个有记录的通道上（通道 tab 增减后纠偏）。看定时任务记录时不动。 */
function reconcileCurrent() {
  if (viewJobs.value) return;
  const vis = visibleChannels.value;
  if (!vis.length) {
    if (currentId.value) currentId.value = ''; // 没有任何带记录的通道 → 清空选择（显示全局空态）
    return;
  }
  if (!currentId.value || !vis.some((c) => c.id === currentId.value)) currentId.value = vis[0].id;
}

/** 刷新「各通道有无记录」映射（并行拉每条通道的消息，只看条数）。失败的通道保持原值，不误删其 tab。 */
async function refreshChannelPresence() {
  const cs = channels.value;
  if (!cs.length) return;
  const results = await Promise.all(
    cs.map(async (c) => {
      try {
        const msgs = (await getChannelMessages(c.id)).messages;
        return [c.id, msgs.length > 0] as const;
      } catch {
        return [c.id, channelHasRecords.value[c.id] ?? false] as const;
      }
    }),
  );
  const next: Record<string, boolean> = {};
  for (const [id, has] of results) next[id] = has;
  channelHasRecords.value = next;
  reconcileCurrent();
}

/** 首次进入选默认来源：有带记录的通道→选第一个；否则若有定时任务记录→直接看它；都没有→留空态。 */
function pickInitialSource() {
  if (visibleChannels.value.length) {
    if (!currentId.value || !visibleChannels.value.some((c) => c.id === currentId.value)) {
      currentId.value = visibleChannels.value[0].id;
    }
  } else if (hasJobRecords.value) {
    viewJobs.value = true;
  }
}

async function loadChannels() {
  loading.value = true;
  error.value = '';
  try {
    const r = await listChannels();
    channels.value = r.channels;
    await refreshChannelPresence(); // 先算各通道有无记录，再据此出 tab / 选默认通道
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}

async function loadMessages(id: string, generation = channelGate.generation) {
  if (replyPending.value && id && !receivingProgress()) {
    await channelGate.run(id, generation, (signal) => fetchChannelProgress(id, signal), {
      onSuccess: (p) => {
        if (receivingProgress()) return;
        liveData.value = p;
        liveProgress.value = p.active && p.text ? p.text : '';
      },
    });
    if (!channelGate.isCurrent(id, generation)) return;
  } else if (channelGate.isCurrent(id, generation) && !receivingProgress()) {
    liveProgress.value = '';
  }
  if (!id || !channelGate.isCurrent(id, generation)) return;
  msgLoading.value = true;
  msgError.value = '';
  confirmClear.value = false;
  messages.value = [];
  const outcome = await channelGate.run(id, generation, (signal) => fetchChannelMessages(id, signal), {
    onSuccess: (result) => { messages.value = result.messages; },
    onError: (e) => { msgError.value = (e as Error).message || uiText('加载失败'); },
    onFinally: () => { msgLoading.value = false; },
  });
  if (outcome.status === 'stale' || !channelGate.isCurrent(id, generation)) return;
  messages.value.length > 40 ? (foldFrom.value = messages.value.length - 20) : (foldFrom.value = 0);
  syncFeedbackFromMessages(); // ★服务端反馈态带回本地（👍/👎+原因·持久化闭环）
  if (!searchOpen.value) pinToBottom(1200);
}

/** 停到最底，再逐帧核对。屏幕外的消息只按估计的高度排（content-visibility），滚过去才量出真实高度；
 *  图片、思考块也会随后把内容撑高。只滚一次会停在差一截的地方，所以要等高度连着几帧不变才算到底。
 *  ms＝至少盯多久：刚打开窗口时内容还在陆续排出来，给 1.2 秒。用户一上手就立刻停，绝不拽着不放。
 *  behavior:'instant'：.cr-body 若带平滑滚动，每帧重启动画反而到不了底（2026-08-30 真机实测）。 */
let pinFrame = 0;
function pinToBottom(ms = 0): void {
  cancelSettling();
  const start = performance.now();
  let height = -1;
  let steady = 0;
  const hop = () => {
    const el = bodyEl.value;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
    atBottom.value = true;
    steady = el.scrollHeight === height ? steady + 1 : 0;
    height = el.scrollHeight;
    const spent = performance.now() - start;
    if (spent < ms || (steady < 3 && spent < 1000)) pinFrame = requestAnimationFrame(hop);
  };
  hop();
}
/** 滚到底：不是强制时，只在本来就贴着底才跟（用户翻上去看历史时不拽回来）。 */
function scrollToBottom(force = false): void {
  if (force || atBottom.value) void nextTick(() => pinToBottom());
}
/** 用户上手（滚轮、触屏、按下鼠标）→ 立刻停下。 */
function cancelSettling(): void {
  cancelAnimationFrame(pinFrame);
}

/**
 * 实时刷新（用户）：视图打开期间静默轮询当前通道消息，微信端来新消息 / 网页端发出后，
 * 网页对话记录自动更新。仅在「内容确有变化」时替换，避免无谓重渲染；滚动用非强制，
 * 用户在底部才跟随到最新、上滑看历史不被打扰。标签页隐藏时跳过，省资源。
 */
let pollTimer: number | null = null;
/** 只在实时通道没有持续收包时快速轮询。 */
let fastPollTimer: number | null = null;
/** 轮询计数：用于把「各通道有无记录」的整体刷新降频到每 ~5 个周期一次（省请求）。 */
let presenceTick = 0;
/** 本地正在变更（删除）中——此时暂停轮询应用，避免在飞的轮询把刚删的那条又刷回来（闪一下）。 */
const mutating = ref(false);

let fastIdleSince: number | undefined;
let pendingPoll: number | undefined;
let sseAbort: AbortController | null = null;
let lastStreamByte = -Infinity;
function receivingProgress(): boolean {
  // 三个保活周期未收包才用轮询兜底，仍保留原连接，迟到的轮询结果不得覆盖新进度。
  return !!sseAbort && !sseAbort.signal.aborted && performance.now() - lastStreamByte < 18_000;
}
/** ★快速直播轮询：直播会话活跃时每 500ms 拉一次 progress（比消息 3 秒轮询更快·关掉后停） */
function startFastPoll(): void {
  if (receivingProgress() || fastPollTimer !== null || !channelGate.isCurrent(currentId.value, channelGate.generation)) return;
  fastPollTimer = window.setInterval(() => { void runFastPoll(); }, 500);
}
async function runFastPoll(): Promise<void> {
  if (document.hidden) return;
  const id = currentId.value;
  const generation = channelGate.generation;
  if (!id || viewJobs.value || !channelGate.isCurrent(id, generation) || receivingProgress() || pendingPoll === generation) return;
  pendingPoll = generation;
  try { await updateFallback(id, generation); }
  finally { if (pendingPoll === generation) pendingPoll = undefined; }
}
async function updateFallback(id: string, generation: number): Promise<void> {
  const wasLive = !!(liveData.value?.active && liveData.value.generating);
  const progress = await channelGate.run(id, generation, (signal) => fetchChannelProgress(id, signal));
  if (progress.status !== 'ok') {
    if (progress.status === 'error' && channelGate.isCurrent(id, generation)) stopFastPoll();
    return;
  }
  if (receivingProgress()) return;
  const pr = progress.value;
  liveData.value = pr.active ? pr : null;
  liveProgress.value = pr.active && pr.text ? pr.text : '';
  // 只有当前代次检测到活跃会话且 SSE 断了才自愈；旧响应/卸载后绝不重连。
  if (pr.active && pr.generating && !sseAbort) void connectSSE(id, generation);
  if (wasLive && !pr.active) speakFeedDone(liveSpeakMsg);
  if (pr.active || replyPending.value || wasLive) {
    const result = await channelGate.run(id, generation, (signal) => fetchChannelMessages(id, signal));
    if (result.status === 'ok' && !mutating.value && !sameMessages(result.value.messages, messages.value)) {
      messages.value = result.value.messages;
      syncFeedbackFromMessages();
      if (!searchOpen.value) scrollToBottom();
    }
  }
  if (!channelGate.isCurrent(id, generation)) return;
  if (pr.generating || replyPending.value) {
    fastIdleSince = undefined;
  } else {
    fastIdleSince ??= performance.now();
    if (performance.now() - fastIdleSince >= 3000) stopFastPoll();
  }
}

function connectSSE(channelId: string, generation = channelGate.generation): void {
  if (!channelGate.isCurrent(channelId, generation)) return;
  if (sseAbort && !sseAbort.signal.aborted) return;
  lastStreamByte = -Infinity;
  const ctl = startChannelSse({
    gate: channelGate,
    channelId,
    generation,
    onActivity: () => {
      lastStreamByte = performance.now();
      if (fastPollTimer !== null) stopFastPoll();
    },
    onData: (ls) => {
      const wasLive = !!(liveData.value?.active && liveData.value.generating);
      liveData.value = ls.active ? ls : null;
      liveProgress.value = ls.active ? (ls.text || (ls.statuses?.length ? ls.statuses[ls.statuses.length - 1] : '')) : '';
      // ★SSE 推到会话结束（上一刻还在生成）→ 立刻拉一次消息（终稿毫秒级落地·不等轮询）
      if (wasLive && !ls.active) {
        speakFeedDone(liveSpeakMsg);
        void channelGate.run(channelId, generation, (signal) => fetchChannelMessages(channelId, signal), {
          onSuccess: (result) => {
            if (mutating.value || sameMessages(result.messages, messages.value)) return;
            messages.value = result.messages;
            syncFeedbackFromMessages();
            if (!searchOpen.value) scrollToBottom();
          },
        });
      }
    },
    onSettled: (old) => {
      // 只清自己的哨兵；旧连接的 finally 不得顶掉新连接。
      if (sseAbort !== old) return;
      sseAbort = null;
      if (channelGate.isCurrent(channelId, generation) && (replyPending.value || liveData.value?.generating)) startFastPoll();
    },
  });
  if (ctl) sseAbort = ctl;
}
function disconnectSSE(): void {
  if (sseAbort) { sseAbort.abort(); sseAbort = null; }
}

function stopFastPoll(): void {
  if (fastPollTimer !== null) { clearInterval(fastPollTimer); fastPollTimer = null; }
  fastIdleSince = undefined;
}

// ★耗时计时器：直播会话活跃时启动·结束后停止
function updateElapsed(): void {
  if (liveData.value?.active && liveData.value.generating) {
    liveElapsed.value++;
  }
}

async function pollMessages() {
  // 安全兜底：等待回复超时就撤掉「正在生成」指示（引擎异常无产出时不至于一直转）。
  if (replyPending.value && Date.now() - replyPendingSince > REPLY_PENDING_MAX_MS) replyPending.value = false;
  if (document.hidden) return; // 标签页隐藏 → 省资源
  void loadJobs(); // 定时任务记录实时刷新（新跑的运行会自动出现 / tab 自动冒出）
  // 各通道有无记录：每 ~5 个轮询周期（约 15s）整体刷新一次——某通道来第一条记录时，其 tab 自动冒出。
  if (++presenceTick % 5 === 0) void refreshChannelPresence();
  updateElapsed();
  if (viewJobs.value) return; // 当前在看定时任务记录 → 不必拉通道消息
  const id = currentId.value;
  const generation = channelGate.generation;
  // ★实时流式：每次轮询都拉直播数据（不只限 replyPending——企微/微信等外部消息触发生成也要看到流式）
  if (id && channelGate.isCurrent(id, generation) && !receivingProgress() && fastPollTimer === null) {
    const progress = await channelGate.run(id, generation, (signal) => fetchChannelProgress(id, signal));
    if (progress.status === 'stale') return;
    if (progress.status === 'ok' && !receivingProgress()) {
      const pr = progress.value;
      liveData.value = pr.active ? pr : null;
      liveProgress.value = pr.active && pr.text ? pr.text : '';
      if (liveData.value?.active && liveData.value.generating) startFastPoll();
    }
  }
  // 初次加载/清空/删除进行中、无通道、标签页隐藏 → 本次跳过（下次再试）。
  if (!id || !channelGate.isCurrent(id, generation) || msgLoading.value || busy.value || mutating.value || document.hidden) return;
  const result = await channelGate.run(id, generation, (signal) => fetchChannelMessages(id, signal));
  if (result.status !== 'ok' || mutating.value) return;
  const next = result.value.messages;
  if (!sameMessages(next, messages.value)) {
    messages.value = next;
    syncFeedbackFromMessages();
    if (!searchOpen.value) scrollToBottom();
  }
  // AI 回复已到（出现一条发送时刻之后的 out 记录）→ 撤掉「正在生成」指示。
  if (replyPending.value && next.some((m) => m.direction === 'out' && m.ts >= replyPendingSince)) {
    replyPending.value = false;
  }
}
function startPolling() {
  stopPolling(); stopFastPoll(); disconnectSSE();
  pollTimer = window.setInterval(() => void pollMessages(), 3000);
}
function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// 切换通道 → 先作废旧代次、清旧 timer，再重新加载并连接新通道。
watch(currentId, (id) => {
  replyPending.value = false; // 切通道：清掉上个通道残留的「正在生成」指示
  const generation = channelGate.activate(id);
  liveData.value = null;
  liveProgress.value = '';
  cancelSettling();
  if (!channelGate.isCurrent(id, generation)) return;
  startPolling();
  if (id) {
    void loadMessages(id, generation);
    void connectSSE(id, generation); // ★打开/切通道即连 SSE（首次进入选默认通道也走这里·毫秒级接收直播推送）
  } else {
    messages.value = []; // 没有任何带记录的通道被选中 → 清掉残留消息，避免「回到最新」误现于空态
  }
});

function pick(c: Channel) {
  viewJobs.value = false;
  foldFrom.value = 0; // 切通道重置折叠
  // 同通道从定时任务视图切回「看通道」：currentId 不变、watcher 不触发 → 显式升代次再重连。
  if (c.id === currentId.value) {
    if (channelGate.isCurrent(c.id, channelGate.generation)) {
      connectSSE(c.id);
      return;
    }
    const generation = channelGate.activate(c.id);
    startPolling();
    void connectSSE(c.id, generation);
    return;
  }
  currentId.value = c.id;
}

async function clearAll() {
  if (!currentId.value) return;
  busy.value = true;
  try {
    const id = currentId.value;
    await clearChannelMessages(id);
    if (currentId.value !== id) return;
    searchOpen.value = false;
    messages.value = [];
    confirmClear.value = false;
    void refreshChannelPresence(); // 清空后该通道已无记录 → 其 tab 应随之消失（用户：没记录不出 tab）
  } catch (e) {
    msgError.value = (e as Error).message;
  }
  busy.value = false;
}

/**
 * 右键单独删除一条记录（用户）：右键某条 → 浮出菜单 → 删除。乐观先移除、再调后端，
 * 失败把列表刷回（轮询也会纠正）。菜单位置按光标，靠边自动收回防溢出。
 */
const menu = ref<{ x: number; y: number; id: string } | null>(null);
/** 消息流本体操作（滚到底/判在底/草稿回车发送/关菜单）已与另一面板归一到 utils/msgstream（2026-08-25）。 */
const { onBodyScroll, onDraftKeydown, closeMenu, openMenu } = useMsgStreamBody({ bodyEl, atBottom, menu, send });
async function delMsg() {
  const m = menu.value;
  const cid = currentId.value;
  closeMenu();
  if (!m || !cid) return;
  const prev = messages.value;
  mutating.value = true; // 暂停轮询应用，避免在飞轮询把刚删的刷回来
  messages.value = messages.value.filter((x) => x.id !== m.id); // 乐观移除
  try {
    await deleteChannelMessage(cid, m.id);
    if (!messages.value.length) void refreshChannelPresence(); // 删到一条不剩 → 该通道 tab 应消失
  } catch (e) {
    messages.value = prev; // 失败回滚
    msgError.value = (e as Error).message || uiText('删除失败');
  } finally {
    mutating.value = false;
  }
}

/** ★右键菜单：复制当前消息（与主对话 msg-menu 同款）。 */
function copyMenuMsg(): void {
  const m = menu.value;
  closeMenu();
  if (!m) return;
  const msg = messages.value.find((x) => x.id === m.id);
  // 与主对话右键「复制」同一口径：渲染后取纯文字（无 ** # | 记号、无隐藏思考）
  if (msg) void copyText(mdToPlainText(msg.text || '')).then((ok) => showToast(ok ? uiText('已复制') : uiText('复制失败，请手动选择文本复制')));
}

// —— ★重新生成 / 编辑并重发（2026-08-28·与主对话右键同款·用户「外部通道要和对话窗口一样」）——
/** 右键菜单当前指向的消息（决定出哪些菜单项：AI 回复出「重新生成」、用户消息出「编辑并重发」）。 */
const menuMsg = computed(() => (menu.value ? messages.value.find((x) => x.id === menu.value!.id) : undefined));
/** 截断重跑的本地动作：乐观截掉该条起的记录 → 调后端 → 轮询/SSE/快速轮询把新回复带出来；失败回滚。 */
function rerunFrom(truncateId: string, newText?: string): void {
  const cid = currentId.value;
  if (!cid) return;
  if (generating.value) {
    showToast(uiText('正在生成中——先停止或等它完成'));
    return;
  }
  const idx = messages.value.findIndex((x) => x.id === truncateId);
  if (idx < 0) return;
  const prev = messages.value;
  mutating.value = true; // 暂停轮询应用，防在飞轮询把截掉的又刷回来
  messages.value = messages.value.slice(0, idx); // 乐观截断（含该条·后续由轮询带出）
  const call = newText === undefined
    ? regenerateChannelReply(cid, truncateId)
    : editResendChannelReply(cid, truncateId, newText);
  call.then(() => {
    mutating.value = false;
    void pollMessages(); // 立刻拉一次（新 in 马上出现·重跑的流式由快速轮询/SSE 接力）
    startFastPoll();
    void connectSSE(cid);
  }).catch(() => {
    messages.value = prev; // 失败回滚
    mutating.value = false;
    msgError.value = newText === undefined ? uiText('重新生成失败') : uiText('编辑重发失败');
  });
}
/** 右键「↻ 重新生成」：从这条 AI 回复起截断、同一条用户输入重跑。 */
function regenMsg(): void {
  const m = menu.value;
  closeMenu();
  if (!m) return;
  const msg = messages.value.find((x) => x.id === m.id);
  if (!msg || msg.direction !== 'out') return;
  rerunFrom(m.id);
}
/** 右键「✏️ 编辑并重发」：就地编辑框（与主对话同款），保存即截断重发。 */
const editingId = ref('');
const editText = ref('');
function startEditMsg(): void {
  const m = menu.value;
  closeMenu();
  if (!m) return;
  const msg = messages.value.find((x) => x.id === m.id);
  if (!msg || msg.direction !== 'in') return;
  editingId.value = m.id;
  editText.value = msg.text || '';
  cancelSettling();
}
function cancelEditMsg(): void {
  editingId.value = '';
  editText.value = '';
}
function saveEditMsg(): void {
  const id = editingId.value;
  const text = editText.value.trim();
  if (!id) return;
  if (!text) {
    showToast(uiText('内容不能为空'));
    return;
  }
  if (generating.value) { showToast(uiText('请等回复完成后再重新发送。')); return; }
  cancelEditMsg();
  rerunFrom(id, text);
}
/** ★Emoji 快捷插入（与主对话 attach-bar 同款位置）。 */
/** ★空态示例（与主对话同精神·第十四轮）：点一下填进输入框。 */
const EXAMPLE_PROMPTS = ['帮我把这段录音整理成会议纪要', '抓取这个网页的产品信息', '做一张新品上市海报', '总结今天和客户的沟通要点'];

/**
 * 网页端输入框（用户）：在网页上对当前通道输入一条 → 引擎生成回复 → 同步发到微信 + 落记录。
 * 输入与回复都靠实时刷新（轮询）显现；发出后立刻拉一次让网页输入即时出现。Enter 发送、Shift+Enter 换行。
 */
// 每个通道一份草稿，互不串（用户：切到别的通道，不该看到上个通道没发的内容）。
const drafts = ref<Record<string, string>>({});
const draftLen = computed(() => draft.value.length);
const draft = computed<string>({
  get: () => drafts.value[currentId.value] || '',
  set: (v) => {
    drafts.value[currentId.value] = v;
  },
});
const sending = ref(false);
/** 网页发出后、AI 回复尚未回来时的「正在生成」指示（引擎可能跑几分钟，给个反馈、别让人以为卡死）。 */
const replyPending = ref(false);

// —— ★语音输入（2026-08-28·与主对话同款）：说话转文字填进输入框（app.voiceInput 开关控制显隐·分用户记忆）——
const app = useAppStore();
const authStore = useAuthStore();
const { micState, onMicClick, disposeMic } = createMicInput({ auth: authStore, input: draft });

// —— ★消息朗读 TTS（2026-08-28·与主对话同款）：🔊 逐句合成边播（model/local/edge/browser 四档·任一档没就位自动退回浏览器嗓音绝不哑火）——
const { ttsSupported, speakingIdx, speakMsg, autoSpeakOnDelta, speakFeedDone, stopSpeaking } =
  createSpeakController({ app, auth: authStore, currentId, mdToPlainText });
/** 点「朗读」：整条朗读（再点同一条＝停止）；通道消息适配成朗读控制器要的形状（content=text）。 */
function speakChannelMsg(m: ChannelMessage): void {
  const idx = messages.value.findIndex((x) => x.id === m.id);
  if (idx < 0) return;
  speakMsg({ role: 'assistant', content: m.text, at: m.ts } as ViewMessage, idx);
}
/** 自动跟读的稳定消息体（identity 必须稳定：控制器按引用判「正在跟读本条」；content 随直播文本长）。 */
const liveSpeakMsg: ViewMessage = { role: 'assistant', content: '', at: 0 } as ViewMessage;
const liveProgress = ref(''); // ★实时进度：等回复时的最新阶段直播（空＝还在思考）
const liveElapsed = ref(0); // ★生成中已耗时（秒·每秒更新）

const elapsedLabel = computed(() => {
  const s = liveElapsed.value;
  if (s < 60) return s + 's';
  return Math.floor(s / 60) + 'm' + (s % 60) + 's';
});

const liveData = ref<ChannelProgressData | null>(null); // ★实时流式气泡数据
/** ★生成中「已写 N 字」（与主对话同款口径）：只数剥掉思考后真正写给用户看的正文；≥120 字才显示（短回复不扰）。 */
const liveWritingLen = computed(() => {
  const t = liveData.value?.text || '';
  return t ? stripThink(t).length : 0;
});
let replyPendingSince = 0;
const REPLY_PENDING_MAX_MS = 30 * 60_000; // 安全兜底：30 分钟没等到回复就撤掉指示（引擎异常无产出时不至于一直转）

// —— ★生成中综合判据（2026-08-28·与主对话同款）：网页发出在等回 / 直播会话在跑（企微等外部消息触发的也算）——
const generating = computed(() => replyPending.value || !!(liveData.value?.active && liveData.value.generating));

// —— ★发送排队（2026-08-28·与主对话同款）：生成中继续输入不打断——排队，上一个完成后自动接着发 ——
//    每通道一份（与 drafts 同款·切通道互不串）；队列随会话存内存，窗口关了队列清（诚实：只排未发的）。
const taskQueues = ref<Record<string, string[]>>({});
const taskQueue = computed(() => taskQueues.value[currentId.value] || []);
function cancelQueued(i: number): void {
  const q = taskQueues.value[currentId.value];
  if (q) q.splice(i, 1);
}

// —— ★停止生成（2026-08-28·与主对话停止键同款）：杀后端引擎子进程（网页/企微等外部触发的生成都停）——
//    已生成的部分内容照常落记录（诚实保留·绝不白烧算力）；fire-and-forget：失败退化成让它自己跑完，绝不卡用户。
function stopGeneration(): void {
  const id = currentId.value;
  if (!id) return;
  stopSpeaking(); // 停止生成＝朗读也一起停（用户要的是"安静下来"·与主对话同款）
  void cancelChannelReply(id).catch(() => { /* 拿不到不影响 */ });
  // 本地即时反馈：直播气泡先收（终稿「（已停止生成）」由轮询/SSE 毫秒级带出）
  liveData.value = null;
  liveProgress.value = '';
  void pollMessages();
}

// ★排队自动出队：生成一结束（网页等到回 / 直播会话收尾 / 用户点了停止）就把排队的第一条发出去（不打断不丢话）。
watch(generating, (gen) => {
  if (gen || viewJobs.value) return;
  const q = taskQueues.value[currentId.value];
  if (!q || !q.length || !currentId.value) return;
  const next = q.shift()!;
  draft.value = next;
  void send();
});

// —— ★抠图 ✂️（2026-08-29 第十二轮·与主对话同款）：把这张图的引用随消息发出去（引擎优先认本条带的图·右键旧图也抠得准）。 ——
async function imgUrlToDataUrl(url: string): Promise<string> {
  const resp = await fetch(url);
  const blob = await resp.blob();
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(new Error(uiText('读图失败')));
    r.readAsDataURL(blob);
  });
}
async function cutoutImage(url: string): Promise<void> {
  if (!currentId.value || generating.value) return;
  try {
    const dataUrl = await imgUrlToDataUrl(url);
    attachments.value = [{ name: '待抠图.png', mime: 'image/png', kind: 'image', dataUrl }];
    draft.value = '抠图';
    void send();
  } catch (e) {
    showToast(uiText('抠图没成：图没取到（') + ((e as Error).message || uiText('网络错误')) + '）');
  }
}

// —— ★附件（2026-08-28·与主对话同款）：📎 选文件/拖拽/粘贴——图片识别、文档提取文字随消息进引擎 ——
const attachments = ref<Attachment[]>([]);
const fileInput = ref<HTMLInputElement | null>(null);
const mediaCaps = ref<MediaCapabilities>({ pipeline: false, packagePresent: false, asrUp: false, canTranscribe: false });
void getMediaCapabilities().then((c) => { mediaCaps.value = c; }).catch(() => { /* 探不到就默认能力全关·附件基础功能照常 */ });
const { addFiles, removeAttachment } = useAttachmentPipeline(attachments, mediaCaps, (m: string) => showToast(m), 'channel');
const { dragOver, onComposerDragOver, onComposerDragLeave, onDrop, onPaste } = useComposerFileDrop(addFiles);
function pickFiles(): void {
  fileInput.value?.click();
}
function onFileChange(e: Event): void {
  const el = e.target as HTMLInputElement;
  addFiles(el.files);
  el.value = ''; // 允许连选同一个文件
}

async function send() {
  const text = draft.value.trim();
  // ★音视频还在「上传」→ 先别发（还没落到服务端、转写不了）；上传失败的照旧提示先移除（与主对话同款口径）。
  if (attachments.value.some(a => a.phase === 'processing')) {
    showToast(uiText('正在准备附件，请稍后再发送。'));
    return;
  }
  const uploading = attachments.value.filter((a) => a.kind === 'media' && a.phase === 'uploading');
  if (uploading.length) {
    showToast(uiText('还有 {0} 个音视频没传完，等它传完再发送', [uploading.length]));
    return;
  }
  const failedMedia = attachments.value.filter((a) => a.kind === 'media' && a.error && !a.mediaUrl);
  if (failedMedia.length) {
    showToast(uiText('有音视频没上传成功，请移除后重试，或换个文件再发'));
    return;
  }
  if (!text || !currentId.value || sending.value) return;
  // ★生成中：本条不打断当前生成，而是排队——上一个完成后自动接着发（与主对话同款）。带附件的条目不排队（附件时效短·等完再发更稳），如实提示。
  if (generating.value) {
    if (attachments.value.length) {
      showToast(uiText('正在生成中——带附件的消息请等它完成再发（附件不排队，避免过期重发）'));
      return;
    }
    (taskQueues.value[currentId.value] ||= []).push(text); // 显式建键再 push（||= 链式 push 会丢响应式）
    draft.value = '';
    showToast(uiText('已排队，前一个完成后自动开始（待办 {0} 个）', [taskQueues.value[currentId.value].length]));
    return;
  }
  sending.value = true;
  msgError.value = '';
  try {
    // ★附件打包（与主对话同款口径）：图片 dataUrl 列表 + 文档（text 已提取文字 / dataUrl 原始字节）
    //   + 音视频（mediaUrl 引用·后端转写成文字再进引擎——断点续传·转完删源·2026-08-29 放行）。
    const atts = attachments.value.slice();
    const images = atts.filter((a) => a.kind === 'image' && a.dataUrl).map((a) => a.dataUrl!);
    const files: ChannelReplyAttachments['files'] = atts
      .filter((a) => (a.kind === 'text' || a.kind === 'file') && (a.text || a.dataUrl))
      .map((a) => ({ name: a.name, mime: a.mime, ...(a.text ? { text: a.text } : {}), ...(a.dataUrl ? { dataUrl: a.dataUrl } : {}) }));
    for (const a of atts) {
      if (a.kind === 'media' && a.mediaUrl) files.push({ name: a.name, mime: a.mime, mediaUrl: a.mediaUrl });
    }
    const payloadAtt = images.length || files.length ? { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) } : undefined;
    // ★乐观显示：发送瞬间就在本地加一条 in 消息（不等 3 秒轮询确认·与主对话同款即时反馈·附件在记录里如实标注）
    const optimistic: ChannelMessage = {
      id: '_tmp_' + Date.now(),
      direction: 'in',
      text: payloadAtt ? `${text}\n（附件：${[...images.map(() => '图片'), ...files.map((f) => f.name || (f.mediaUrl ? '音视频' : '文档'))].join('、')}）` : text,
      ts: Date.now(),
      fromName: '网页',
    };
    messages.value.push(optimistic);
    draft.value = '';
    attachments.value = []; // 已随消息带走，输入区清空（与主对话同款）
    replyPending.value = true; // 起「正在生成回复…」指示，回复到达或超时即撤
    replyPendingSince = Date.now();
    scrollToBottom(false);
    // 后端成功后下一次轮询会带出真消息，替换临时消息。
    void replyToChannel(currentId.value, text, payloadAtt, app.minimalMode).then(() => {
      // 服务端确认后删乐观条目（真消息由轮询带出）
      messages.value = messages.value.filter((m) => m.id !== optimistic.id);
    }).catch(() => {
      // 发送失败：删乐观条目+报错（附件不自动塞回——内容都在，重新选一次即可·避免半新半旧的混淆）
      messages.value = messages.value.filter((m) => m.id !== optimistic.id);
      msgError.value = uiText('发送失败');
    });
    void pollMessages(); // 立刻拉一次：网页输入即时出现（AI 回复随引擎完成由轮询带出）
    startFastPoll(); // ★快速轮询兜底（SSE 断开时仍 500ms 可见）
    void connectSSE(currentId.value); // ★发送即连 SSE（毫秒级推送·不等轮询检测到直播会话）
  } catch (e) {
    msgError.value = (e as Error).message || uiText('发送失败');
  }
  sending.value = false;
}

/** 时间戳格式化：今天只显示时:分，跨天补月-日。 */

// 代码块「复制」键的点击处理走 utils/clipboard.ts 的共享 onCodeCopyClick（三处渲染面共用·模板里 @click 直接挂它）。

// ESC：分层关闭（与主对话同精神）——本视图的浮层开着先关浮层（捕获阶段拦截·下层全局链不再收到，
// 绝不一刀切把窗口带跑）；没有浮层时不拦，交给全局链按原样关本视图（命令面板等更上层依旧优先）。
function onEsc(e: KeyboardEvent) {
  // 放大查看时 ←/→ 翻看上一张/下一张图（缩略图墙打开时交给它·与主对话同款）。
  if (lightbox.value && !gallery.value && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    lightboxNav(e.key === 'ArrowLeft' ? -1 : 1);
    e.stopPropagation();
    return;
  }
  if (e.key !== 'Escape' || isImeEvent(e)) return;
  if (gallery.value) { gallery.value = false; e.stopPropagation(); return; } // 缩略图墙
  if (lightbox.value) { lightbox.value = null; e.stopPropagation(); return; } // 灯箱
  if (workbenchOpen.value) { workbenchOpen.value = false; e.stopPropagation(); return; } // 任务工作台
  if (editingId.value) { cancelEditMsg(); e.stopPropagation(); return; } // 就地编辑框
  if (menu.value) { closeMenu(); e.stopPropagation(); return; } // 右键菜单
  if (actionsEl.value?.open) { closeActions(); e.stopPropagation(); return; }
  if (searchOpen.value) { searchOpen.value = false; e.stopPropagation(); return; } // 搜索
  // 都没开 → 不拦：全局 Esc 链（ChatHome）会关掉本视图（与改动前行为一致）
}
// ★流式内容变化时自动滚底（用户在底部时才滚·与主对话 SSE 同款体验）
watch(() => liveData.value?.text, () => {
  if (!searchOpen.value) scrollToBottom();
  // ★自动跟读（与主对话同款·app.autoSpeak 开了就边生成边念）：直播文本每变即喂断句器（凑满一句才开口）
  if (app.autoSpeak && liveData.value?.text) {
    liveSpeakMsg.content = liveData.value.text;
    autoSpeakOnDelta(liveSpeakMsg, [liveSpeakMsg], currentId.value);
  }
});

// 搜索栏会占用一行，须在它出现前记下位置。换通道时丢弃旧位置和编辑内容。
let readingTop: number | null = null;
watch([searchOpen, searchQuery], async ([open, query], [wasOpen]) => {
  const el = bodyEl.value;
  if (!el) return;
  if (open && !wasOpen) {
    cancelSettling();
    readingTop = el.scrollHeight - el.scrollTop - el.clientHeight <= 3 ? Infinity : el.scrollTop;
  }
  if (!open && query) { searchQuery.value = ''; return; }
  // v-show 在 DOM 更新的最后阶段才恢复各条消息的高度。
  await nextTick();
  if (readingTop === null || el !== bodyEl.value || query !== searchQuery.value || open !== searchOpen.value) return;
  if (open && !wasOpen) searchEl.value?.focus();
  if (!query.trim() && readingTop === Infinity) pinToBottom();
  else el.scrollTo({ top: query.trim() ? 0 : readingTop, behavior: 'instant' });
  onBodyScroll();
  onNavScroll();
  if (!open) readingTop = null;
});
watch([currentId, viewJobs], () => {
  readingTop = null;
  workbenchOpen.value = false;
  closeActions();
  closeMenu();
  cancelEditMsg();
  searchOpen.value = false;
  searchQuery.value = '';
});

onMounted(() => {
  window.addEventListener('keydown', onEsc, true); // ★捕获阶段：本视图浮层的 Esc 先于全局链处理（浮层开着时拦下·绝不连窗口一起关）
  // ★自动聚焦输入框（与主对话同款·打开即可打字）
  nextTick(() => inputEl.value?.focus());
  // 用户一上手就不再往底下拽。按下鼠标也算：拖滚动条不会触发滚轮事件。passive 纯监听，不影响滚动性能。
  nextTick(() => {
    for (const type of ['wheel', 'touchmove', 'pointerdown']) bodyEl.value?.addEventListener(type, cancelSettling, { passive: true });
  });
  // 先把通道有无记录 + 定时任务记录都取到，再选默认来源（避免先选了个没记录的通道）。
  void (async () => {
    await Promise.all([loadChannels(), loadJobs(), loadPending()]);
    pickInitialSource();
  })();
  startPolling(); // 实时刷新：打开即开始静默轮询
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEsc, true); // 与注册同一捕获标志（不一致会移不掉）
  channelGate.dispose();
  stopPolling();
  stopFastPoll(); // ★快速轮询也在跑·不一起停会泄漏（视图关了还在 500ms 拉接口）
  disconnectSSE(); // ★SSE 连接也在挂·不一起断会泄漏（视图关了还在收流）
  cancelSettling();
  if (toastTimer !== null) { clearTimeout(toastTimer); toastTimer = null; }
  disposeMic(); // ★麦克风也要释放（绝不留着红点常亮·与主对话同款）
  stopSpeaking(); // ★朗读也停（关窗不该还在念）
});
</script>

<template>
  <!-- Teleport→body：根容器脱离任何带 backdrop-filter/transform 的祖先，fixed 才能真正铺满全屏。 -->
  <Teleport to="body">
    <div class="cr-screen chatapp">
      <header class="cr-top">
        <div class="cr-toolbar">
          <button class="cr-icon" type="button" @click="emit('close')" aria-label="返回" title="返回">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12H4m7-7-7 7 7 7"/></svg>
          </button>
          <strong data-drag>外部通道</strong>
          <div class="cr-top-actions">
            <button v-if="!viewJobs && messages.length" class="cr-icon" type="button" title="搜索消息"
              aria-label="搜索消息" :aria-expanded="searchOpen" @click="searchOpen = !searchOpen" v-html="ICONS.search"></button>
            <ChannelWorkbench
              :open="workbenchOpen"
              v-if="!viewJobs" :key="currentId"
              @locate="locateTask"
              :live="liveData"
              :elapsed-label="elapsedLabel"
              :tasks="wbTasks"
              @open="workbenchOpen = true"
              @close="workbenchOpen = false"
            />

            <!-- 网页端输入框（用户）：在网页上继续对话，回复同步发到微信 + 落记录（实时刷新显现）。 -->
            <details v-if="!viewJobs && messages.length" ref="actionsEl" class="cr-more" @toggle="confirmClear = false">
              <summary aria-label="更多操作" title="更多操作" class="cr-icon">
                <svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
              </summary>
              <div class="cr-options">
                <template v-if="confirmClear">
                  <p>清空「{{ currentChannel?.name }}」的全部记录？清空后无法恢复。</p>
                  <button type="button" @click="closeActions">取消</button>
                  <button class="danger" type="button" :disabled="busy" @click="clearAll">确认清空</button>
                </template>
                <template v-else>
                  <button type="button" @click="closeActions(); exportConversation()">导出 Markdown<small>包含思考和工具记录</small></button>
                  <button type="button" @click="closeActions(); exportConversationHtml()">导出网页<small>包含图片，可打印为 PDF</small></button>
                  <button class="danger" type="button" :disabled="busy" @click="confirmClear = true">清空记录</button>
                </template>
              </div>
            </details>
          </div>
        </div>
        <div v-if="sourceCount || pendingTotal" class="cr-sources">
          <template v-if="sourceCount > 1">
            <div v-if="sourceCount <= 4" class="cr-tabs">
              <button v-for="c in visibleChannels" :key="c.id" type="button" :title="c.name"
                :aria-pressed="!viewJobs && c.id === currentId" @click="pick(c)">{{ c.name }}</button>
              <button v-if="hasJobRecords" type="button" :aria-pressed="viewJobs" @click="pickJobs">定时任务记录</button>
            </div>
            <SourceSelect compact label="选择记录来源" class="cr-source-select" :model-value="viewJobs ? '' : currentId"
              :options="sourceOptions" @update:model-value="selectSource" />
          </template>
          <span v-else-if="sourceCount === 1" class="cr-one">{{ visibleChannels[0]?.name || '定时任务记录' }}</span>
          <span v-if="pendingTotal" class="cr-backlog" title="下次收到消息时，将在对应通道补发。可在定时任务中查看明细。">
            待补发 {{ pendingTotal }} 条<span v-if="pendingOldestDays"> · 最早 {{ pendingOldestDays }} 天</span>
          </span>
          <div v-if="!(atTop && atBottom) && messages.length" class="cr-scroll-nav">
            <button class="cr-to-bottom" type="button" title="回到顶部" aria-label="回到顶部" :disabled="atTop" @click="scrollToTop">
              <span class="ic" v-html="ICONS.up"></span>
            </button>
            <button class="cr-to-bottom" type="button" title="回到最新" aria-label="回到最新" :disabled="atBottom" @click="scrollToBottom(true)">
              <span class="ic" v-html="ICONS.down"></span>
            </button>
          </div>
        </div>
        <div v-if="searchOpen" class="cr-search">
          <input ref="searchEl" v-model="searchQuery" class="cr-search-input" type="text" aria-label="搜索消息" placeholder="搜索当前通道的消息">
          <span v-if="matching" role="status">{{ matching.size }} 条</span>
          <button type="button" @click="searchOpen = false">取消</button>
        </div>
      </header>


      <div ref="bodyEl" class="cr-body" @click.capture="cancelSettling" @scroll.passive="onBodyScroll(); onNavScroll()">
        <p v-if="error" class="cr-err">{{ error }}</p>
        <div v-if="loading" class="cr-empty">加载中…</div>

        <template v-else>
          <!-- 定时任务记录：与通道并列的一个来源，优先渲染（用户 2026-06-13）。 -->
          <template v-if="viewJobs">
            <div v-if="!jobRecords.length" class="cr-empty rich">
              <p class="cr-rt">还没有定时任务运行记录</p>
              <p class="cr-rs">定时任务每次运行后，这里会按时间列出它跑了什么、产出是什么。</p>
            </div>
            <div v-else class="cr-thread">
              <div
                v-for="(rec, i) in jobRecords"
                :key="rec.taskId + '-' + rec.run.at + '-' + i"
                class="cr-jobrec selectable"
              >
                <div class="cr-jobrec-head">
                  <span class="cr-jobrec-name">{{ rec.taskName }}</span>
                  <span class="cr-jobrec-badge" :class="rec.run.status">{{ jobStatusText(rec.run.status) }}</span>
                  <span class="cr-time">{{ fmtTs(rec.run.at) }}</span>
                </div>
                <div
                  v-if="rec.run.summary"
                  class="md cr-jobrec-md"
                  v-html="renderMarkdownCached(rec.run.summary)"
                  @click="onCodeCopyClick"
                ></div>
                <div v-else-if="rec.run.error" class="cr-jobrec-err">⚠️ {{ rec.run.error }}</div>
                <div v-else class="cr-jobrec-empty">（这次没有产出文本）</div>
                <div v-if="rec.run.note" class="cr-jobrec-note">备注：{{ rec.run.note }}</div>
              </div>
            </div>
          </template>
          <!-- 通道记录视图 -->
          <template v-else>
          <!-- 没有任何「带记录」的通道被选中：全局空态（区分"没接入任何通道"与"接入了但还没产生记录"）。 -->
          <div v-if="!currentId" class="cr-empty rich">
            <p class="cr-rt">{{ channels.length ? '还没有任何对话记录' : '还没有接入任何外部通道' }}</p>
            <p class="cr-rs">{{
              channels.length
                ? '外部通道一旦在微信等平台收发消息，就会按通道生成对话记录标签显示在这里；定时任务跑出产物后，也会出现「定时任务记录」标签。'
                : '先在「外部通道」里接入微信等平台，往来对话就会显示在这里，和主对话一样宽大、Markdown 渲染。'
            }}</p>
          </div>

          <template v-else>
            <p v-if="msgError" class="cr-err">{{ msgError }}</p>
            <!-- ★加载骨架屏（与主对话同款·模拟消息气泡的动画占位） -->
            <div v-if="msgLoading" class="cr-skeleton">
              <div class="cr-skel-bubble left"></div>
              <div class="cr-skel-bubble right"></div>
              <div class="cr-skel-bubble left wide"></div>
              <div class="cr-skel-bubble right"></div>
            </div>
            <template v-else>
              <div v-if="!messages.length" class="cr-empty rich">
                <p class="cr-rt">这个通道暂时没有新的记录</p>
                <p class="cr-rs">收到新消息后，记录会显示在这里。</p>
                <!-- ★示例 chip（与主对话空态同款·第十四轮）：点一下填进输入框·网页输入或让对端发消息都行 -->
                <div class="cr-examples">
                  <button v-for="ex in EXAMPLE_PROMPTS" :key="ex" class="cr-example" type="button" @click="draft = ex; inputEl?.focus()">{{ ex }}</button>
                </div>
              </div>
              <div v-else class="cr-thread">
                <!-- ★加载更早按钮（与主对话 fold-more 同款·长对话只渲染最近一段） -->
                <p v-if="matching && !matching.size" class="cr-empty">没有找到匹配的消息</p>
                <button v-if="!matching && foldFrom > 0" class="chatapp fold-more" type="button" @click="loadEarlier">
                  ↑ 加载更早的 {{ Math.min(FOLD_STEP, foldFrom) }} 条（还有 {{ foldFrom }} 条未展开）
                </button>
                <template v-for="(m, idx) in messages" :key="m.id">
                <div
                  v-if="idx >= foldFrom || matching?.has(m)"
                  v-show="!matching || matching.has(m)"
                  class="msg" :data-message-id="m.id" tabindex="-1"
                  :class="m.direction === 'in' ? 'user' : 'assistant'"
                  @contextmenu="openMenu($event, m.id)"
                >
                  <!-- 图片产物：气泡内直接显示图，点击新标签打开原图（按 direction 决定左右对齐）。 -->
                  <div v-if="m.kind === 'image' && m.url" class="cr-bubble media">
                    <img
                      v-if="!imgFailed[m.url]"
                      :src="imgDisplaySrc(m.url)"
                      class="cr-img"
                      alt="生成的图片"
                      loading="lazy"
                      @error="onImgError(m.url || '')"
                      @load="onImgLoad(m.url || '')"
                      @click="lightbox = m.url || null"
                    />
                    <!-- ★坏图重试（与主对话同款）：没加载出来如实露出重试钮，点了换缓存参数重拉。 -->
                    <button v-else type="button" class="cr-img-retry" title="重新加载这张图" @click="retryImg(m.url || '')">🖼 图片没加载出来 · 点击重试</button>
                    <template v-if="!imgFailed[m.url]">
                      <button type="button" class="cr-img-copy" title="抠出主体（把这张图的引用随消息发给 AI 抠图）" @click="cutoutImage(m.url || '')"><LineIcon name="scissors" /> 抠图</button>
                      <button type="button" class="cr-img-copy" @click="copyImage(m.url || '')">复制图片</button>
                    </template>
                  </div>
                  <!-- ★产物卡升级（与主对话 artifact 风格对齐）：按 MIME 类型显示图标+渐变底+悬停浮现下载 -->
                  <!-- ★音频：内联播放器（与主对话 audio-card 同款） -->
                  <div v-else-if="m.kind === 'file' && m.url && (m.mime || '').includes('audio')" class="cr-bubble media">
                    <div class="chatapp audio-card">
                      <div class="audio-card-head">
                        <span class="audio-card-ic">🎵</span>
                        <span class="audio-card-name">{{ m.fileName || '音频' }}</span>
                        <a class="audio-card-dl" :href="m.url" :download="m.fileName || ''">⬇ 下载</a>
                      </div>
                      <audio class="audio-card-player" :src="m.url" controls preload="metadata"></audio>
                    </div>
                  </div>
                  <!-- ★视频：内联播放器（与主对话 video-card 同款） -->
                  <div v-else-if="m.kind === 'file' && m.url && (m.mime || '').includes('video')" class="cr-bubble media">
                    <div class="chatapp video-card-wrap">
                      <video class="video-card" :src="m.url" controls preload="none" playsinline></video>
                      <a class="video-card-dl" :href="m.url" :download="m.fileName || '视频.mp4'">⬇ 下载视频</a>
                    </div>
                  </div>
                  <!-- ★其余文档：产物卡 -->
                  <div v-else-if="m.kind === 'file' && m.url" class="cr-bubble media">
                    <div class="cr-artifact" :class="fileTypeClass(m.mime, m.fileName)">
                      <span class="cr-artifact-ico" aria-hidden="true" v-html="fileTypeIcon(m.mime, m.fileName)"></span>
                      <div class="cr-artifact-info">
                        <span class="cr-artifact-name">{{ m.fileName || '文件' }}</span>
                        <span class="cr-artifact-meta">{{ fileTypeLabel(m.mime, m.fileName) }}</span>
                      </div>
                      <a :href="m.url" :download="m.fileName || ''" class="cr-artifact-dl" title="下载">
                        <span aria-hidden="true" v-html="ICONS.download"></span>
                      </a>
                    </div>
                  </div>
                  <div v-else-if="m.direction === 'in'" class="bubble user" :class="{ editing: editingId === m.id }">
                    <MessageEditor v-if="editingId === m.id" v-model="editText" channel
                      :has-following="messages.at(-1)?.id !== m.id" @cancel="cancelEditMsg" @submit="saveEditMsg" />
                    <MessageText v-show="editingId !== m.id" :text="m.text || ''" :searching="!!matching"
                      @reading="cancelSettling" @resize="onBodyScroll(); onNavScroll()" />
                  </div>
                  <!-- out＝助手回复：靠左 Markdown 渲染（像 ChatHome 的 ai 气泡） -->
                  <div v-else class="bubble ai">
                    <div class="run-notes">
                      <span v-if="m.envelope?.minimal" class="reply-mode minimal-badge">极简</span>
                      <!-- ★过程可见：深度思考（与对话窗口同款折叠面板） -->
                      <div v-if="m.envelope?.think" class="think-panel">
                        <button type="button" class="think-head" :aria-expanded="!!thinkOpen[m.id]" @click="thinkOpen[m.id] = !thinkOpen[m.id]">
                          <span class="think-title">思考过程</span>
                        </button>
                        <div v-if="thinkOpen[m.id]" class="think-body" v-html="renderThinkCached(m.envelope.think)"></div>
                      </div>
                      <!-- ★过程可见：本轮自动应用/新建的技能（同款徽章） -->
                      <div v-if="m.envelope?.skills?.length" class="skills-badge">
                        <button type="button" class="skills-head" :aria-expanded="!!skillsOpen[m.id]" @click="skillsOpen[m.id] = !skillsOpen[m.id]">
                          <span class="skills-title">技能 · {{ m.envelope.skills.length }}</span>
                        </button>
                        <div v-if="skillsOpen[m.id]" class="skills-body">
                          <span v-for="(sk, si) in m.envelope.skills" :key="si" class="skills-chip">{{ sk.name || '未命名技能' }}</span>
                        </div>
                      </div>
                      <!-- ★工具执行详情（与主对话同款：展开/折叠+终端卡+源码卡+标准行） -->
                      <div v-if="m.envelope?.toolCalls?.length" class="tool-list">
                        <button class="tool-collapsed" type="button" :aria-expanded="!!toolsOpen[m.id]" @click="toolsOpen[m.id] = !toolsOpen[m.id]">
                          <span class="tool-name">运行过程 · {{ m.envelope.toolCalls.length }} 步</span>
                        </button>
                        <div v-if="toolsOpen[m.id]" class="tool-expanded-body">
                          <template v-for="(t, ti) in m.envelope.toolCalls" :key="ti">
                            <div v-if="isShellTool(t.name)" class="shell-card">
                              <div class="shell-cmd"><span class="shell-dollar">$</span><span class="shell-cmd-text">{{ t.args || t.name }}</span></div>
                              <pre v-if="t.summary" class="shell-out">{{ t.summary }}</pre>
                            </div>
                            <div v-else-if="isFileTool(t.name)" class="src-item">
                              <span class="src-ic" aria-hidden="true" v-html="ICONS.files"></span>
                              <span class="src-link">{{ t.args || t.name }}</span>
                              <span v-if="t.summary" class="src-ref">{{ cleanToolSummary(t.summary) }}</span>
                            </div>
                            <div v-else class="tool-line" :title="cleanToolSummary(t.summary) || t.name">
                              <span class="tool-ic" aria-hidden="true" v-html="toolIcon(t.name)"></span>
                              <span class="tool-name">{{ toolLabel(t.name) }}</span>
                              <span v-if="isDryRunCall(t.name, typeof t.args === 'string' ? t.args : JSON.stringify(t.args ?? ''))" class="tool-dry">试运行·未扣费</span>
                              <span v-if="t.summary" class="tool-sum">— {{ cleanToolSummary(t.summary) }}</span>
                            </div>
                          </template>
                        </div>
                      </div>
                    </div>
                    <div class="md" v-html="renderMarkdownCached(m.text)" @click="onCodeCopyClick"></div>
                    <!-- ★错误差异化指引（第十三轮·与主对话同精神）：可自助修复的错误给一行直达指引 + 一键重试。 -->
                    <div v-if="m.envelope?.errorKind" class="cr-err-action">
                      <span v-if="m.envelope.errorKind === 'no-model'">还没配置可用模型——回到 OwlAgent 主界面 →「模型」配好后再来，然后右键这条 ↻ 重新生成</span>
                      <span v-else-if="m.envelope.errorKind === 'relogin'">通道登录已失效——回到「外部通道」重新扫码连接后再试</span>
                      <span v-else-if="m.envelope.errorKind === 'vision-reject'">这条线路收不了图片——换一个支持识图的模型，或去掉图片再问</span>
                      <button class="cr-err-retry" type="button" title="重新生成这条回复" @click="rerunFrom(m.id)">↻ 重新生成</button>
                    </div>
                    <!-- ★T147：原始错误只在这里给（管理员排障用）；IM 端永远只有人话 + 下一步，绝不外泄内部字段。 -->
                    <details v-if="m.envelope?.rawError" class="cr-err-raw">
                      <summary>详情（原始错误）</summary>
                      <pre>{{ m.envelope.rawError }}</pre>
                    </details>
                    <ChannelHistory :steps="m.envelope?.codingPlan?.steps" :searching="!!matching?.has(m)" />
                    <ChannelSourcesPanel :key="m.id" :sources="m.envelope?.sources || []" />
                    <!-- ★方案选择卡（第十六轮·propose_plans）：点选项即发编号（与 IM 端打数字同语义·无倒计时不替用户做主）。 -->
                    <ChannelPlansCard
                      v-if="m.envelope?.plans?.steps?.length"
                      :question="m.envelope.plans.question"
                      :steps="m.envelope.plans.steps"
                      @pick="(n: string) => { if (!generating) { draft = n; void send(); } }"
                    />

                    <ChannelHistory :records="m.envelope?.statuses" :searching="!!matching?.has(m)" />
                    <div class="msg-foot">
                      <button type="button" class="msg-copy" aria-label="复制" title="复制" @click="copyMsg(m)" v-html="ICONS.copy"></button>
                      <!-- ★单条导出（与主对话同款）：Word 全量；回复里有表格才出 Excel（真表格可计算可编辑）。 -->
                      <button
                        v-if="m.text && m.text.trim()"
                        class="msg-copy"
                        type="button"
                        :disabled="exportingId === m.id"
                        title="把这条整理结果下载成 Word 文档"
                        @click="exportChannelDoc(m, 'docx')"
                      ><span v-html="ICONS.download" aria-hidden="true"></span>{{ exportingId === m.id ? '生成中…' : 'Word' }}</button>
                      <button
                        v-if="m.text && m.text.trim() && hasMarkdownTable(m)"
                        class="msg-copy"
                        type="button"
                        :disabled="exportingId === m.id"
                        title="把这条回复里的表格下载成 Excel 表格"
                        @click="exportChannelDoc(m, 'xlsx')"
                      ><span v-html="ICONS.download" aria-hidden="true"></span>{{ exportingId === m.id ? '生成中…' : 'Excel' }}</button>
                      <button v-if="ttsSupported" type="button" class="msg-copy" :class="{ speaking: speakingIdx === idx }" :title="speakingIdx === idx ? '停止朗读' : '朗读这条回复'" @click="speakChannelMsg(m)"
                        :aria-label="speakingIdx === idx ? '停止朗读' : '朗读'">
                        <span v-html="ICONS.voice" aria-hidden="true"></span><span v-if="speakingIdx === idx">停止</span>
                      </button>
                      <button type="button" class="msg-fb" :class="{ on: msgFeedback[m.id]?.rating === 'up' }" title="有帮助" @click="setFeedback(m, 'up')" aria-label="有帮助" v-html="ICONS.thumbUp"></button>
                      <button type="button" class="msg-fb" :class="{ on: msgFeedback[m.id]?.rating === 'down' }" title="需改进" @click="setFeedback(m, 'down')" aria-label="需改进" v-html="ICONS.thumbDown"></button>
                      <span class="msg-time">{{ relTs(m.ts) }}</span>
                      <!-- ★篇幅参考（与主对话同款）：较长回复给个字数（去排版记号），短回复不显示保持清爽 -->
                      <span
                        v-if="m.text && readableLen(m.text) >= 400"
                        class="msg-len"
                        title="这条回复的大致字数（已去掉 # * | 等排版记号，更接近真实字数）"
                      >· {{ fmtCount(readableLen(m.text)) }} 字</span>
                    </div>
                    <!-- ★踩之后的「说说原因（可选）」（与主对话同款）：一句话即可，回车/完成保存；💡把这点存成长期偏好，下次自动照做 -->
                    <div v-if="feedbackReasonId === m.id" class="msg-fb-reason">
                      <input
                        v-model="feedbackReasonText"
                        class="msg-fb-input"
                        type="text"
                        maxlength="200"
                        placeholder="可选：哪里不满意？一句话帮我改进…"
                        @keydown.enter="onEnter($event, () => submitFeedbackReason(m))"
                        @keydown.esc="onEscape($event, closeFeedbackReason)"
                      />
                      <button class="msg-fb-done" type="button" @click="submitFeedbackReason(m)">完成</button>
                      <button
                        v-if="feedbackReasonText.trim()"
                        class="msg-fb-learn"
                        type="button"
                        :disabled="savingPref"
                        title="把这点存进「我的记忆 · 偏好」，我以后都照着改"
                        @click="rememberFromFeedback"
                      >
                        <template v-if="savingPref">记住中…</template><template v-else><LineIcon name="bulb" /> 记住并改进</template>
                      </button>
                    </div>
                  </div>
                </div>
                </template>
                <!-- ★实时流式气泡：引擎生成过程中实时显示（含企微/微信等外部消息触发的生成·不只限网页输入） -->
                <div v-if="liveData?.active && liveData.generating" class="msg assistant">
                  <div class="bubble ai generating gen-pulse">
                    <!-- 实时思考面板 -->
                    <div v-if="liveData.think" class="think-panel">
                      <button type="button" class="think-head">
                        <span class="think-ic" aria-hidden="true" v-html="ICONS.expert"></span>
                        <span class="think-title">深度思考（实时）</span>
                        <span class="img-spinner think-spin"></span>
                      </button>
                      <div class="think-body" v-html="renderThinkCached(liveData.think)"></div>
                    </div>
                    <!-- ★实时工具详情（终端/源码/标准分类） -->
                    <div v-if="liveData.toolCalls?.length" class="chatapp tool-list">
                      <div class="tool-static-head">
                        <span class="tool-ic" aria-hidden="true" v-html="ICONS.wrench"></span>
                        <span class="tool-name">运行过程 · {{ liveData.toolCalls.length }} 步</span>
                        <span class="img-spinner tool-spin"></span>
                      </div>
                      <div class="tool-expanded-body">
                        <template v-for="(t, ti) in liveData.toolCalls" :key="ti">
                          <div v-if="isShellTool(t.name)" class="shell-card">
                            <div class="shell-cmd"><span class="shell-dollar">$</span><span class="shell-cmd-text">{{ t.args || t.name }}</span></div>
                          </div>
                          <div v-else-if="isFileTool(t.name)" class="src-item">
                            <span class="src-ic" aria-hidden="true" v-html="ICONS.files"></span>
                            <span class="src-link">{{ t.args || t.name }}</span>
                          </div>
                          <div v-else class="tool-line">
                            <span class="tool-ic" aria-hidden="true" v-html="toolIcon(t.name)"></span>
                            <span class="tool-name">{{ toolLabel(t.name) }}</span>
                          </div>
                        </template>
                      </div>
                    </div>
                    <!-- 实时正文流 -->
                    <div v-if="liveData.text && stripThink(liveData.text)" class="md" v-html="renderMarkdownCached(stripThink(liveData.text))"></div>
                    <!-- 实时运行阶段 -->
                    <div v-if="liveData.statuses?.length" class="cr-statuses">
                      {{ liveData.statuses[liveData.statuses.length - 1] }}
                    </div>
                    <!-- ★打字指示器（与主对话同款三点跳动·正文未到时显示） -->
                    <div v-if="!stripThink(liveData.text || '')" class="cr-typing">
                      <span class="cr-typing-dot"></span>
                      <span class="cr-typing-dot"></span>
                      <span class="cr-typing-dot"></span>
                    </div>
                    <!-- 生成中指示+已耗时（与主对话 elapsedText 同款） -->
                    <div v-else class="cr-streaming">
                      <span class="cr-pending-dot" aria-hidden="true"></span>
                      <span>正在生成…</span>
                      <span class="cr-elapsed">{{ elapsedLabel }}</span>
                      <!-- ★生成中若正被朗读（手动/自动跟读）：单独给「停止朗读」钮（生成继续不受影响·与主对话同款） -->
                      <button
                        v-if="ttsSupported && speakingIdx >= 0"
                        class="msg-copy speaking"
                        type="button"
                        title="停止朗读（生成继续）"
                        @click="stopSpeaking()"
                      >■ 停止朗读</button>
                    </div>
                    <!-- ★已写 N 字（与主对话同款）：只数真正写给用户看的正文（剥思考）·≥120 字才显示·带脉冲点表示正在写 -->
                    <div v-if="liveWritingLen >= 120" class="chatapp gen-count">
                      <span class="gen-count-dot"></span>已写 {{ fmtCount(liveWritingLen) }} 字…
                    </div>
                  </div>
                </div>
                <!-- 无直播数据时的简洁等待指示（别让人以为卡死） -->
                <div v-else-if="replyPending" class="cr-pending">
                  <span class="cr-pending-dot" aria-hidden="true"></span>
                  <span v-if="liveProgress" class="cr-live">正在：{{ liveProgress }}</span>
                  <span>AI 正在生成回复，完成后会同步到微信…</span>
                </div>
              </div>
            </template>
          </template>
          </template>
        </template>
      </div>

      <footer
        v-if="!loading && currentId && !viewJobs"
        class="chatapp cr-input"
        :class="{ 'cr-drag': dragOver }"
        @dragover="onComposerDragOver"
        @dragleave="onComposerDragLeave"
        @drop="onDrop"
      >
        <!-- ★附件条（与主对话 attach-strip 同款）：图片缩略图 / 文档名条，✕ 移除。 -->
        <div v-if="attachments.length" class="cr-attach-strip">
          <div v-for="(a, ai) in attachments" :key="ai" class="cr-attach-chip">
            <img v-if="a.kind === 'image' && a.dataUrl" :src="a.dataUrl" class="cr-attach-thumb" alt="" />
            <span v-else class="cr-attach-ic">{{ a.kind === 'media' ? '🎬' : '📄' }}</span>
            <span class="cr-attach-name" :title="a.name">{{ a.name }}</span>
            <span v-if="a.phase === 'processing'" class="cr-attach-status">正在准备…</span>
            <span v-else-if="a.kind === 'media' && a.phase === 'uploading'" class="cr-attach-status">{{ a.pct ?? 0 }}%</span>
            <span v-else-if="a.status" class="cr-attach-status">{{ a.status }}</span>
            <span v-else-if="a.error" class="cr-attach-status err">{{ a.error }}</span>
            <button class="cr-attach-x" type="button" aria-label="移除" title="移除" @click="removeAttachment(ai)">✕</button>
          </div>
        </div>
        <!-- ★排队条（与主对话同款）：生成中发的消息在这里列队，前一个完成后自动开始；✕ 可取消单条。 -->
        <div v-if="taskQueue.length" class="cr-queue-strip">
          <span class="cr-queue-head">⏳ 排队中 · {{ taskQueue.length }} 个，前一个完成后自动开始</span>
          <div v-for="(q, qi) in taskQueue" :key="qi" class="cr-queue-chip">
            <span class="cr-queue-n">{{ qi + 1 }}</span>
            <span class="cr-queue-txt">{{ q }}</span>
            <button class="cr-queue-x" type="button" aria-label="取消这条排队" title="取消这条排队" @click="cancelQueued(qi)">✕</button>
          </div>
        </div>
        <div class="cr-input-inner">
          <input ref="fileInput" type="file" multiple hidden @change="onFileChange" />
          <!-- ★极简模式（与主对话同一开关）：⚡ 开着则本轮极速直答——不自动加技能/记忆/知识库、推理档压底，能力照用。 -->
          <button
            class="cr-minimal-btn"
            :class="{ on: app.minimalMode }"
            type="button"
            :title="app.minimalMode ? '极简模式已开启：极速直答——不自动加技能/记忆/知识库，能力照用。点一下回普通模式' : '点一下开极简模式：极速直答（不自动加技能/记忆/知识库，只带最近几轮上下文，能力照用）'"
            :aria-label="app.minimalMode ? '关闭极简模式' : '开启极简模式'"
            @click="app.setMinimalMode(!app.minimalMode)"
          >
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 2 4 14h7l-.5 8L20 10h-7z" /></svg>
          </button>
          <!-- ★📎 附件（与主对话同款）：选文件/拖拽/粘贴——图片识别、文档提取文字随消息进引擎。 -->
          <button class="cr-attach-btn" type="button" title="添加附件（图片/文档·也可直接拖入或粘贴）" aria-label="添加附件" @click="pickFiles">
            <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path d="M21 11.5l-8.5 8.5a5 5 0 0 1-7-7l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
          </button>
          <textarea
            v-model="draft"
            class="cr-input-box"
            rows="1"
            :placeholder="inputPlaceholder"
            @keydown="onDraftKeydown"
            @input="autoResize"
            @paste="onPaste"
            ref="inputEl"
          ></textarea>
          <span v-if="draftLen > 200" class="cr-draft-len" :class="{ warn: draftLen > 1500 }">{{ draftLen }}</span>
          <!-- ★语音输入（与主对话同款）：说话转文字填进输入框（边说边出字·不限时长·app.voiceInput 控制显隐）。 -->
          <button
            v-if="app.voiceInput"
            class="cr-mic-btn"
            type="button"
            :class="{ recording: micState === 'recording', busy: micState === 'transcribing' }"
            :disabled="micState === 'transcribing'"
            :aria-label="micState === 'recording' ? '停止录音并识别' : micState === 'transcribing' ? '识别中' : '语音输入'"
            :title="micState === 'recording' ? '正在听，边说边出字，点一下结束' : micState === 'transcribing' ? '识别中…' : '语音输入（说话转文字·不限时长）'"
            @click="onMicClick"
          >
            <svg v-if="micState === 'transcribing'" class="mic-spin" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="42 14" />
            </svg>
            <svg v-else viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="1.7" />
              <path d="M6 11a6 6 0 0 0 12 0M12 17v3.5M8.5 20.5h7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <!-- ★停止生成（与主对话同款·生成中变身停止键）：杀后端引擎子进程，已生成部分照常保留。 -->
          <button v-if="generating" class="cr-send stop" type="button" title="停止生成" aria-label="停止生成" @click="stopGeneration">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" /></svg>
          </button>
          <!-- 发送键：生成中输入了内容 → 变「加入排队」（与主对话同款）；平时照常发送。 -->
          <button
            v-if="!generating || draft.trim()"
            class="cr-send"
            :class="{ queue: generating }"
            type="button"
            :disabled="sending || !draft.trim()"
            :title="generating ? '加入排队：前一个任务完成后自动开始' : '发送'"
            :aria-label="generating ? '加入排队' : '发送'"
            @click="send"
          >
            <span v-if="sending" class="cr-send-spin"></span>
            <span v-else class="cr-send-arrow">
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round" /></svg>
            </span>
          </button>
        </div>
        <small class="cr-destination">回复会同步到{{ currentChannel?.platformLabel || '外部通道' }} · {{ currentChannel?.name }}</small>
      </footer>

      <MessageMenu v-if="menu" prefix="cr" :point="menu" @close="closeMenu" :items="[
        { label: '复制这条', icon: 'copy', run: copyMenuMsg },
        { label: '重新生成', icon: 'refresh', run: regenMsg, visible: menuMsg?.direction === 'out' },
        { label: '编辑并重发', icon: 'edit', run: startEditMsg, visible: menuMsg?.direction === 'in' },
        { label: '删除这条', icon: 'trash', run: delMsg },
      ]" />
    </div>

    <!-- ★Toast 通知（与主对话同款·2 秒自动消失） -->
    <div v-if="toast" class="chatapp cr-toast">{{ toast }}</div>

    <!-- ★图片放大灯箱（与主对话同款·全局样式单源 chat-messages.css）：←→翻页·真实分辨率·下载/复制·查看所有图片 -->
    <div v-if="lightbox" class="lightbox" @click="lightbox = null">
      <img :src="lightbox" alt="放大查看" @load="onLightboxLoad" />
      <div v-if="lightboxDim && lightboxDim.src === lightbox" class="lightbox-dim">
        {{ lightboxDim.w }} × {{ lightboxDim.h }}
      </div>
      <button class="lightbox-dl" type="button" @click.stop="downloadImage(lightbox)" title="下载/保存图片">
        ⬇ 下载
      </button>
      <button class="lightbox-copy" type="button" @click.stop="copyImage(lightbox)" title="复制图片到剪贴板">
        ⧉ 复制
      </button>
      <button
        v-if="convImages.length > 1"
        class="lightbox-all"
        type="button"
        @click.stop="openGallery"
        title="查看本通道所有图片，可勾选后批量下载"
      >
        ▦ 查看所有图片
      </button>
      <button class="lightbox-close" type="button" @click="lightbox = null" aria-label="关闭"><LineIcon name="close" /></button>
      <button v-if="convImages.length > 1" class="lightbox-nav prev" type="button" @click.stop="lightboxNav(-1)" aria-label="上一张" title="上一张（←）">‹</button>
      <button v-if="convImages.length > 1" class="lightbox-nav next" type="button" @click.stop="lightboxNav(1)" aria-label="下一张" title="下一张（→）">›</button>
    </div>

    <!-- ★查看所有图片·缩略图墙（与主对话同款）：全选/反选/Shift 连选后一次性批量下载。叠在灯箱之上。 -->
    <div v-if="gallery" class="gallery" @click.self="gallery = false">
      <div class="gallery-panel" @click.stop>
        <div class="gallery-bar">
          <span class="gallery-title">本通道的图片 · 共 {{ galleryList.length }} 张 · 已选 {{ gallerySel.size }}</span>
          <div class="gallery-actions">
            <button type="button" class="gal-btn" @click="gallerySelectAll">全选</button>
            <button type="button" class="gal-btn" @click="galleryInvert">反选</button>
            <button
              type="button"
              class="gal-btn primary"
              :disabled="!gallerySel.size || galleryBusy"
              @click="downloadSelectedImages"
            >
              {{ galleryBusy ? (galleryTotal ? `下载中 ${galleryDone}/${galleryTotal}…` : '下载中…') : `批量下载（${gallerySel.size}）` }}
            </button>
            <button
              type="button"
              class="gal-btn"
              :disabled="!gallerySel.size || galleryBusy || zipBusy"
              title="服务端把勾选图片打成一个 zip 压缩包（收进交付物，随时可再下载）"
              @click="zipSelectedImages(false)"
            >{{ zipBusy ? '打包中…' : '打包 zip' }}</button>
            <button type="button" class="gal-btn" @click="gallery = false">关闭</button>
          </div>
        </div>
        <div class="gallery-grid">
          <div class="gallery-masonry">
            <button
              v-for="(src, i) in galleryList"
              :key="i"
              type="button"
              class="gallery-cell"
              :class="{ sel: gallerySel.has(i), loaded: galleryLoaded.has(i) }"
              @click="onGalleryCellClick(i, $event)"
              :title="(gallerySel.has(i) ? '取消勾选' : '勾选') + '（按住 Shift 点另一张可连选一整段）'"
            >
              <img :src="src" alt="" loading="lazy" decoding="async" @load="galleryLoaded.add(i)" @error="galleryLoaded.add(i)" />
              <span class="gallery-check" aria-hidden="true">{{ gallerySel.has(i) ? '✓' : '' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* 全屏视图，和主对话页同一副长相。气泡、代码块、操作按钮的样式在 styles/chat-messages.css，这里只写本视图自己的。 */
.cr-screen {
  --thread-width: min(800px, calc(100% - 32px));
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  flex-direction: column;
  background: var(--page-bg);
}

/* —— 顶栏 —— */
.cr-top { flex: none; background: var(--page-bg); border-bottom: 1px solid var(--line-soft); }
:where(.cr-top) button, :where(.cr-top) summary { border: 0; color: inherit; background: none; font: inherit; cursor: pointer; }
.cr-toolbar, .cr-sources, .cr-search, .cr-top-actions { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cr-toolbar, .cr-sources, .cr-search { width: min(1056px, 100%); margin: auto; padding: 0 14px 10px; }
.cr-toolbar { padding: 8px; }
/* 标题占满空白处：Mac 窗口里按住这一段能拖动窗口。 */
.cr-toolbar strong { flex: 1; min-width: 0; align-self: stretch; display: flex; align-items: center; font-size: 16px; font-weight: 600; }
/* Mac 窗口左上角三个圆按钮的位置让出来。窗口宽到内容居中后，两边的空白已经够了。 */
:root[data-shell='mac']:not([data-fullscreen]) .cr-toolbar { padding-left: max(8px, var(--traffic) + 4px - max(0px, 50% - 528px)); }
.cr-top-actions { flex: none; margin-left: auto; gap: 4px; }
.cr-icon { display: grid; place-items: center; flex: none; width: 38px; height: 38px; border-radius: 50%; color: var(--fg); list-style: none; }
.cr-icon::-webkit-details-marker { display: none; }
.cr-icon :deep(svg) { width: 19px; height: 19px; }
.cr-icon:hover, .cr-icon[aria-expanded="true"], .cr-more[open] summary { background: var(--chip-bg); }

/* 更多操作 */
.cr-more { position: relative; }
.cr-more[open] summary::before { content: ''; position: fixed; inset: 0; z-index: 9; }
.cr-options {
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  z-index: 10;
  width: min(240px, 88vw);
  max-height: calc(100dvh - 70px);
  padding: 6px;
  overflow-y: auto;
  overflow-wrap: anywhere;
  border-radius: var(--menu-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
  font-size: var(--font-control);
}
.cr-options button { display: block; width: 100%; min-height: 32px; padding: 6px 10px; border-radius: 7px; text-align: left; }
.cr-options small { display: block; margin-top: 1px; color: var(--fg-dim); font-size: 12px; }
.cr-options .danger { color: var(--danger); }
.cr-options button:is(:hover, :focus-visible), .cr-options button:is(:hover, :focus-visible) small { color: #fff; background: var(--primary-fill); }
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.cr-options button:is(:hover, :focus-visible) { outline: 2px solid transparent; outline-offset: -2px; }
.cr-options .danger:is(:hover, :focus-visible) { background: var(--danger-fill); }
/* 清空前的确认：取消在左，真正清空的那一下是红底白字。 */
.cr-options p { margin: 0; padding: 6px 8px 10px; line-height: 1.55; }
.cr-options:has(p) { display: grid; grid-template-columns: 1fr 1fr; gap: 0 6px; }
.cr-options:has(p) p { grid-column: 1 / -1; }
.cr-options p ~ button { border-radius: var(--button-radius); text-align: center; font-weight: 500; color: var(--fg); background: var(--chip-bg); }
.cr-options p ~ button:is(:hover, :focus-visible) { color: var(--fg); background: var(--chip-hover); }
.cr-options p ~ .danger, .cr-options p ~ .danger:is(:hover, :focus-visible) { color: #fff; background: var(--danger-fill); }
.cr-options p ~ button:focus-visible { outline: 3px solid color-mix(in srgb, var(--primary-fill) 62%, transparent); outline-offset: 1px; }
.cr-options button:disabled { opacity: .5; cursor: default; }

/* 来源切换 */
.cr-sources { gap: 12px; font-size: var(--font-control); }
.cr-tabs { display: flex; min-width: 0; gap: 2px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.cr-tabs button {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 30px;
  padding: 5px 14px;
  border-radius: 8px;
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.cr-tabs button:not([aria-pressed="true"]):hover { background: color-mix(in srgb, var(--fg) 5%, transparent); }
.cr-tabs button[aria-pressed="true"] { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
/* 只占名字那么宽，箭头紧跟在名字后面。 */
.cr-source-select { flex: 0 1 auto; max-width: min(540px, 100%); font-weight: 500; }
.cr-tabs + .cr-source-select { display: none; }
.cr-one { min-width: 0; padding: 0 4px; color: var(--fg-dim); overflow-wrap: anywhere; }
.cr-backlog { flex: 0 1 auto; max-width: 38%; font-size: 12px; color: var(--warn); }
.cr-scroll-nav { display: flex; flex: none; margin-left: auto; }
.cr-to-bottom { display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border-radius: 50%; color: var(--fg-dim); }
.cr-to-bottom .ic { display: block; width: 17px; height: 17px; }
.cr-to-bottom:disabled { opacity: .4; cursor: default; }
.cr-to-bottom:not(:disabled):hover { color: var(--fg); background: var(--chip-bg); }

/* 搜索 */
.cr-search { font-size: var(--font-caption); color: var(--fg-dim); }
.cr-search-input {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 14px;
  border: 1px solid transparent;
  border-radius: var(--button-radius);
  outline: none;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-control);
}
.cr-search-input::placeholder { color: var(--fg-dim); }
.cr-search-input:focus {
  background: var(--input-bg);
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.cr-search span { flex: none; }
.cr-search button { flex: none; min-height: 34px; padding: 0 10px; border-radius: var(--button-radius); color: var(--action-ink); font-size: var(--font-control); }
.cr-search button:hover { background: var(--chip-bg); }

/* —— 内容区 —— */
.cr-body {
  flex: 1 1 auto;
  overflow-y: auto;
  overscroll-behavior: contain;
  scroll-padding: 18px;
  scrollbar-gutter: stable both-edges; /* 滚动条两侧各留一样宽，消息列才和输入框对齐 */
  /* 只用 ::-webkit-scrollbar 定制细滑块；不加 scrollbar-width（否则 Edge 忽略 webkit 宽度、滑块变粗）。 */
}
:root:not([data-ui='apple']) .cr-body::-webkit-scrollbar { width: 6px; }
.cr-err {
  width: var(--thread-width);
  margin: 14px auto 0;
  color: var(--danger);
  font-size: var(--font-caption);
  overflow-wrap: anywhere;
}
.cr-empty {
  width: var(--thread-width);
  margin: 0 auto;
  padding: 40px 16px;
  color: var(--fg-dim);
  font-size: var(--font-control);
  text-align: center;
}
.cr-empty.rich { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 60px 16px; }
.cr-rt { margin: 0; color: var(--fg); font-size: 16px; font-weight: 600; }
.cr-rs { margin: 0; max-width: 36em; font-size: var(--font-caption); line-height: 1.7; text-wrap: pretty; }
.cr-examples { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 10px; }
.cr-example {
  min-height: 32px;
  padding: 6px 14px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
}
.cr-example:hover { background: var(--chip-hover); }

.cr-thread {
  width: calc(var(--thread-width) + 16px);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 24px 8px; /* 两侧各多 8px，正好抵掉：内容仍和输入框两边对齐，消息放宽的 8px 也不会撑出横向滚动 */
}
/* 屏外的消息会裁掉伸出自己范围的内容，两侧各放宽 8px，焦点圈和左移的按钮才不会被切掉一边。 */
.cr-thread .msg { min-width: 0; margin-inline: -8px; padding-inline: 8px; animation: cr-msg-in .2s ease-out; }
.cr-thread [data-message-id] { scroll-margin-top: 12px; }
.cr-thread [data-message-id]:focus-visible { outline-offset: 5px; border-radius: 10px; }
@keyframes cr-msg-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: none; }
}

/* 读取中的占位条 */
.cr-skeleton { display: flex; flex-direction: column; gap: 16px; width: var(--thread-width); margin: 0 auto; padding: 24px 0; }
.cr-skel-bubble { height: 48px; border-radius: 16px; background: var(--chip-bg); animation: cr-breathe 1.5s ease-in-out infinite; }
.cr-skel-bubble.left { align-self: flex-start; width: 60%; }
.cr-skel-bubble.right { align-self: flex-end; width: 40%; }
.cr-skel-bubble.wide { width: 80%; height: 72px; }
@keyframes cr-breathe { 50% { opacity: .55; } }

/* —— 图片、音视频、文件 —— */
.cr-bubble.media { min-width: 0; max-width: 86%; }
.cr-img {
  display: block;
  width: auto;
  height: auto;
  max-width: min(320px, 76vw); /* 不用百分比：百分比会让外框按原图宽度撑开，靠右的图就不贴右边了 */
  max-height: 320px;
  object-fit: cover;
  border-radius: 12px;
  box-shadow: 0 0 0 1px var(--line-soft); /* 白底图片在浅色页面上也看得出边 */
  cursor: zoom-in;
}
.cr-img-retry {
  display: grid;
  place-items: center;
  width: min(240px, 76vw);
  min-height: 132px;
  padding: 16px;
  border: 0;
  border-radius: 12px;
  background: var(--chip-bg);
  color: var(--fg-dim);
  font-size: var(--font-caption);
  line-height: 1.5;
  cursor: pointer;
}
.cr-img-retry:hover { color: var(--fg); background: var(--chip-hover); }
.cr-img-copy {
  min-height: 30px;
  margin-top: 4px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--button-radius);
  background: none;
  color: var(--fg-dim);
  font-size: var(--font-caption);
  cursor: pointer;
}
.cr-img-copy:hover { color: var(--fg); background: var(--chip-bg); }
.audio-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, 76vw);
  padding: 12px 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.audio-card-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.audio-card-ic { flex: none; font-size: 20px; }
.audio-card-name { flex: 1; min-width: 0; color: var(--fg); font-size: var(--font-control); font-weight: 500; overflow-wrap: anywhere; }
.audio-card-dl, .video-card-dl { flex: none; padding: 5px 14px; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; line-height: 1.4; text-decoration: none; }
.audio-card-dl:hover, .video-card-dl:hover { background: var(--chip-hover); }
.audio-card-player { width: 100%; height: 36px; }
.video-card-wrap { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; width: min(480px, 76vw); }
.video-card { width: 100%; max-height: min(60vh, 520px); border-radius: 12px; background: #000; } /* 竖屏视频两侧留黑边 */
.cr-artifact {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 490px;
  padding: 12px 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
/* 文件种类靠图标底色区分。 */
.cr-artifact.ppt { --tint: var(--text-amber); }
.cr-artifact.pdf { --tint: var(--danger); }
.cr-artifact.doc { --tint: var(--text-blue); }
.cr-artifact.xls { --tint: var(--text-green); }
.cr-artifact-ico {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 40px;
  border-radius: 8px;
  color: var(--tint, var(--fg-dim));
  background: color-mix(in srgb, var(--tint, var(--fg-dim)) 14%, transparent);
}
.cr-artifact-ico :deep(svg) { display: block; width: 20px; height: 20px; }
.cr-artifact-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cr-artifact-name { color: var(--fg); font-size: var(--font-control); font-weight: 500; line-height: 1.5; overflow-wrap: anywhere; }
.cr-artifact-meta { color: var(--fg-dim); font-size: var(--font-caption); }
.cr-artifact-dl { display: grid; place-items: center; flex: none; width: 34px; height: 34px; margin-left: 4px; border-radius: 50%; color: var(--fg-dim); text-decoration: none; }
.cr-artifact-dl:hover { color: var(--action-ink); background: var(--chip-bg); }
.cr-artifact-dl :deep(svg) { display: block; width: 17px; height: 17px; }

/* —— 定时任务记录 —— */
.cr-jobrec { padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.cr-jobrec-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; margin-bottom: 8px; }
.cr-jobrec-name { min-width: 0; color: var(--fg); font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.cr-jobrec-badge {
  --tint: var(--fg-dim);
  padding: 1px 9px;
  border-radius: 999px;
  color: var(--tint);
  background: color-mix(in srgb, var(--tint) 10%, transparent);
  font-size: 12px;
}
.cr-jobrec-badge.ok { --tint: var(--text-green); }
.cr-jobrec-badge.error { --tint: var(--danger); }
.cr-jobrec-badge.running { --tint: var(--action-ink); animation: cr-breathe 1.5s ease-in-out infinite; }
/* 只回了一问要人去看，用提醒色；迟到未跑下次会补，用灰色。 */
.cr-jobrec-badge.incomplete { --tint: var(--text-amber); }
.cr-jobrec-badge.expired { --tint: var(--fg-dim); }
.cr-time { margin-left: auto; color: var(--fg-dim); font-size: 12px; }
/* 记录卡片和代码块、表头本来是同一种灰，叠在一起分不出边。卡片里的换成页面底色。 */
.cr-jobrec-md { --tile-bg: var(--page-bg); color: var(--fg); font-size: var(--font-reading); line-height: 1.65; overflow-wrap: anywhere; }
.cr-jobrec-err { color: var(--danger); font-size: var(--font-control); overflow-wrap: anywhere; }
.cr-jobrec-empty { color: var(--fg-dim); font-size: var(--font-caption); }
.cr-jobrec-note { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--line-soft); color: var(--fg-dim); font-size: var(--font-caption); overflow-wrap: anywhere; }

/* —— 运行过程 —— */
/* 「极简」排在这一行最前面，左边没有东西要隔开，去掉那道竖线。 */
.cr-thread .run-notes .reply-mode { margin: 0; padding: 0; border: 0; }
.tool-static-head { display: flex; align-items: center; gap: 6px; padding: 4px 0; color: var(--fg-dim); font-size: var(--font-caption); }
.tool-expanded-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 240px;
  margin: 4px 0 8px;
  padding: 8px 12px;
  overflow-y: auto;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.tool-line, .src-item { display: flex; align-items: baseline; gap: 7px; padding: 3px 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.55; }
.tool-line :is(.tool-ic, .tool-name, .tool-dry), .src-ic { flex: none; }
.tool-ic :deep(svg), .src-ic :deep(svg), .think-ic :deep(svg) { display: block; width: 15px; height: 15px; }
.tool-line .tool-ic, .src-ic { align-self: flex-start; margin-top: 3px; } /* 后面的字换行时，图标仍对着第一行 */
.tool-line .tool-name { font-weight: 500; }
.tool-sum { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tool-dry { padding: 0 8px; border-radius: 999px; background: var(--chip-bg); font-size: 12px; line-height: 1.6; }
.src-item { flex-wrap: wrap; overflow-wrap: anywhere; }
.src-link { min-width: 0; color: var(--fg); }
.src-ref { min-width: 0; }
.shell-card { flex: none; margin: 4px 0; overflow: hidden; border-radius: 8px; background: var(--chip-bg); font-family: var(--ui-mono); font-size: var(--font-caption); }
.shell-cmd { display: flex; align-items: baseline; gap: 8px; padding: 6px 10px; }
.shell-dollar { flex: none; color: var(--action-ink); font-weight: 600; }
.shell-cmd-text { flex: 1; min-width: 0; color: var(--fg); white-space: pre-wrap; word-break: break-all; }
.shell-out {
  margin: 0;
  max-height: 180px;
  padding: 8px 10px;
  overflow-y: auto;
  border-top: 1px solid var(--line-soft);
  color: var(--fg-dim);
  font: inherit;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
}
.img-spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  border: 2px solid var(--glass-border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: cr-spin .8s linear infinite;
}
@keyframes cr-spin { to { transform: rotate(360deg); } }

/* —— 正在生成 —— */
/* 实时思考一直是展开的，不带「点开」的箭头。 */
.generating .think-head { cursor: default; }
.generating .think-head:hover { color: var(--fg-dim); }
.generating .think-head::after { display: none; }
.cr-statuses { margin-top: 8px; color: var(--fg-dim); font-size: var(--font-caption); overflow-wrap: anywhere; }
.cr-streaming { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; color: var(--fg-dim); font-size: var(--font-caption); }
.cr-elapsed { margin-left: auto; font-variant-numeric: tabular-nums; }
.cr-pending { align-self: flex-start; display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 9px; max-width: 100%; color: var(--fg-dim); font-size: var(--font-control); }
.cr-live { min-width: 0; overflow-wrap: anywhere; }
.cr-pending-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); animation: cr-pulse 1.2s ease-in-out infinite; }
@keyframes cr-pulse {
  0%, 100% { opacity: .35; transform: scale(.85); }
  50% { opacity: 1; transform: scale(1.1); }
}
.cr-typing { display: flex; align-items: center; gap: 5px; padding: 14px 4px; }
.cr-typing-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--fg-dim); opacity: .5; animation: cr-typing-bounce 1.2s ease-in-out infinite; }
.cr-typing-dot:nth-child(2) { animation-delay: .15s; }
.cr-typing-dot:nth-child(3) { animation-delay: .3s; }
@keyframes cr-typing-bounce {
  0%, 60%, 100% { transform: translateY(0); opacity: .4; }
  30% { transform: translateY(-5px); opacity: .9; }
}

/* —— 出错时的指引和原始错误 —— */
.cr-err-action { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.cr-err-retry { flex: none; min-height: 32px; padding: 5px 14px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; cursor: pointer; }
.cr-err-retry:hover { background: var(--chip-hover); }
.cr-err-raw { margin-top: 6px; color: var(--fg-dim); font-size: var(--font-caption); }
/* 折叠箭头和上面「运行过程」那一行同一种画法。 */
.cr-err-raw > summary { display: flex; align-items: center; gap: 7px; width: fit-content; min-height: 31px; cursor: pointer; user-select: none; list-style: none; }
.cr-err-raw > summary::-webkit-details-marker { display: none; }
.cr-err-raw > summary::after { content: ''; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
.cr-err-raw[open] > summary::after { transform: rotate(45deg) translateY(-2px); }
.cr-err-raw > summary:hover { color: var(--action-ink); }
.cr-err-raw > pre {
  margin: 4px 0 0;
  max-height: 220px;
  padding: 10px 12px;
  overflow: auto;
  border-radius: 8px;
  background: var(--tile-bg);
  color: var(--fg-dim);
  font-family: var(--ui-mono);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-all;
}

/* —— 每条回复下面的操作。往左让出按钮的内边距，图标才和正文左边对齐。 —— */
.cr-thread .bubble.ai .msg-foot { margin-left: -8px; }
.cr-thread .msg-foot button { justify-content: center; min-width: 32px; }
.cr-thread .msg-foot button span { display: flex; }
.cr-thread .msg-foot button :deep(svg) { width: 15px; height: 15px; }
.cr-thread .msg-fb.on { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }

/* —— 输入框 —— */
.cr-input { flex: none; padding: 6px 0 max(10px, env(safe-area-inset-bottom)); }
.cr-input-inner {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  width: var(--thread-width);
  margin: 0 auto;
  padding: 7px;
  border: 1px solid var(--tile-line);
  border-radius: var(--ui-panel-radius);
  background: var(--composer-surface);
  box-shadow: var(--field-shadow);
  transition: border-color .16s, box-shadow .16s;
}
.cr-input-inner:focus-within { border-color: color-mix(in srgb, var(--primary-fill) 60%, transparent); box-shadow: var(--focus-ring); }
.cr-drag .cr-input-inner { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, var(--composer-surface)); }
.cr-input-box {
  flex: 1;
  min-width: 0;
  min-height: 38px;
  max-height: min(140px, 26dvh);
  padding: 7px 6px;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-reading);
  line-height: 1.5;
}
.cr-attach-btn, .cr-minimal-btn, .cr-mic-btn, .cr-send {
  display: grid;
  place-items: center;
  flex: none;
  width: 38px;
  height: 38px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--fg-dim);
  cursor: pointer;
  transition: color .15s, background .15s;
}
:is(.cr-attach-btn, .cr-minimal-btn, .cr-mic-btn):hover { color: var(--fg); background: var(--chip-bg); }
.cr-minimal-btn.on, .cr-mic-btn.busy { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 14%, transparent); }
.cr-minimal-btn.on svg { fill: currentColor; }
.cr-mic-btn.recording { color: #fff; background: var(--danger-fill); animation: cr-mic-pulse 1.2s ease-in-out infinite; }
@keyframes cr-mic-pulse {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--danger-fill) 40%, transparent); }
  50% { box-shadow: 0 0 0 6px transparent; }
}
.mic-spin { animation: cr-spin .9s linear infinite; }
.cr-send { color: #fff; background: var(--primary-fill); }
.cr-send:hover { background: var(--primary-hover); }
.cr-send:disabled { color: var(--fg-dim); background: var(--chip-bg); cursor: default; }
.cr-send.stop, .cr-send.stop:hover { background: var(--danger-fill); }
.cr-send.queue { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 14%, transparent); }
.cr-send.queue:hover { background: color-mix(in srgb, var(--primary-fill) 17%, transparent); }
.cr-send-arrow { display: flex; }
.cr-send-spin {
  width: 16px;
  height: 16px;
  border: 2px solid color-mix(in srgb, currentColor 30%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: cr-spin .8s linear infinite;
}
.cr-draft-len { align-self: center; min-width: 28px; color: var(--fg-dim); font-size: 12px; text-align: right; font-variant-numeric: tabular-nums; }
.cr-draft-len.warn { color: var(--warn); }
.cr-destination { display: block; width: var(--thread-width); margin: 6px auto 0; color: var(--fg-dim); font-size: 12px; text-align: center; overflow-wrap: anywhere; }

/* 附件和排队，和输入框同宽 */
.cr-attach-strip, .cr-queue-strip { display: flex; gap: 6px; width: var(--thread-width); margin: 0 auto 8px; overflow-y: auto; overscroll-behavior: contain; }
.cr-attach-strip { flex-wrap: wrap; max-height: clamp(68px, 18dvh, 140px); }
.cr-queue-strip { flex-direction: column; max-height: 24dvh; }
.cr-queue-head { flex: none; padding-left: 4px; color: var(--fg-dim); font-size: var(--font-caption); }
.cr-attach-chip, .cr-queue-chip { display: flex; align-items: center; flex: none; gap: 8px; max-width: 100%; padding: 5px 6px 5px 10px; border-radius: 10px; background: var(--chip-bg); font-size: var(--font-caption); }
.cr-attach-chip { max-width: min(100%, 420px); }
.cr-attach-thumb { flex: none; width: 34px; height: 34px; margin-left: -4px; border-radius: 6px; object-fit: cover; }
.cr-attach-ic { flex: none; font-size: 16px; }
.cr-attach-name { flex: 1 1 auto; min-width: 0; color: var(--fg); overflow-wrap: anywhere; }
.cr-attach-status { flex: 0 1 auto; min-width: 0; color: var(--fg-dim); font-size: 12px; overflow-wrap: anywhere; }
.cr-attach-status.err { color: var(--danger); }
.cr-queue-n { display: grid; place-items: center; flex: none; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px; color: #fff; background: var(--primary-fill); font-size: 12px; font-variant-numeric: tabular-nums; }
.cr-queue-txt { flex: 1 1 auto; min-width: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; color: var(--fg); line-height: 1.5; overflow-wrap: anywhere; }
.cr-attach-x, .cr-queue-x { display: grid; place-items: center; flex: none; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--fg-dim); font-size: 12px; cursor: pointer; }
:is(.cr-attach-x, .cr-queue-x):hover { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }

.cr-toast {
  position: fixed;
  bottom: 100px;
  left: 50%;
  z-index: 300;
  width: max-content;
  max-width: min(560px, 92vw);
  padding: 9px 18px;
  transform: translateX(-50%);
  border-radius: 14px;
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
  color: var(--fg);
  font-size: var(--font-caption);
  line-height: 1.55;
  text-align: center;
  pointer-events: none;
  animation: cr-toast-in .2s ease-out;
}
@keyframes cr-toast-in { from { opacity: 0; } }

@media (max-width: 760px) {
  .cr-screen { --thread-width: calc(100% - 24px); }
  .cr-tabs { display: none; }
  .cr-tabs + .cr-source-select { display: block; }
  .cr-toolbar { gap: 3px; }
  .cr-source-select, .cr-search-input { min-height: 40px; font-size: 16px; }
  .cr-input-inner { padding: 5px; }
  .cr-input-box { font-size: 16px; } /* 小于 16px 时手机点进输入框会自动放大页面 */
}
@media (max-height: 440px) {
  .cr-toolbar { padding: 1px 6px; }
  .cr-sources, .cr-search { padding-bottom: 4px; }
}
@media (hover: none) {
  .cr-icon, .cr-to-bottom, .cr-artifact-dl { width: 40px; height: 40px; }
  .cr-options button { min-height: 44px; }
  .cr-thread .msg-foot button { min-width: 40px; }
  .cr-thread .msg-foot button, .cr-search button, .cr-err-raw > summary, .cr-example, .cr-img-copy, .cr-err-retry, .cr-tabs button { min-height: 40px; }
  .cr-attach-x, .cr-queue-x { width: 40px; height: 40px; }
  .cr-attach-btn, .cr-minimal-btn, .cr-mic-btn, .cr-send { width: 40px; height: 40px; }
}
</style>
