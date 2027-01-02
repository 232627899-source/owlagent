import { ui as uiText } from '../i18n/ui.js';
// T52 定时收件箱轮询 + 后端失联守望（2026-09-03 自 ChatHome.vue 下沉·函数体逐字节未动）。
import type { Ref } from 'vue';
import { pullScheduledDeliveries, type ScheduledDelivery } from '../api/chat.js';
import { cloneMessages, type ViewMessage, type Conversation } from './conversation.js';

/**
 * ★T11 上次异常退出：监督器在后端非正常退出时落一份记录，后端启动读进内存、由 /api/health 带出来。
 * 用户在界面上点过「知道了」（后端落 seenAt 到盘）之后这个字段就不再出现——换台设备、刷新一次都不会重复弹。
 */
export interface LastExitInfo {
  /** 退出码。是排障用的编号，不上界面（只随 title 给技术支持看）。 */
  code: number;
  /** 退出时刻（毫秒）。与 code 一起当「是哪一次」的身份。 */
  at: number;
  /** 档位：fatal / restart / fatal-config / loop-stall / fail-fast / abnormal-exit。 */
  kind?: string;
  /** 人话档位（「致命异常」这类），后端与监督器共用同一把尺，前端不再自己译一遍（免得两处漂移）。 */
  label?: string;
  /** 取证目录绝对路径。只有本机/管理员探得到；探不到就只说「在诊断文件夹里」，绝不因为没路径就不提醒。 */
  dir?: string;
  /** 上次存活秒数（排障线索，同样只进 title）。 */
  ranSec?: number;
}

/** 这条提醒的身份：同一次退出只该被关掉一次，**再崩一次就换了身份、照样要提醒**（绝不因为关过就从此闭嘴）。 */
export function lastExitKey(x: LastExitInfo): string {
  return `${x.code}:${x.at}`;
}

/**
 * 「上次是意外退出的」这条横幅该不该出现。抽成纯函数是为了能离线逐条钉死（真造入参、真看结论）。
 * 三条不出的理由，每条都是为了**不撒谎**，不是为了少说话：
 *  ① 没有记录：上次是干净退出，或者已经有人点过「知道了」（后端确认后就不再带这个字段）；
 *  ② kind==='restart'：那是用户自己按的一键重启——监督器照样留了取证目录（证据一份不少），
 *     但把它说成「意外退出」是撒谎。与监督器 notify 位同一把尺：留证照留、打扰不增；
 *  ③ 同一次崩溃的系统告警（key='crash'）已经在页面上了：监督器的崩溃告警走告警总线也会渲染成一条横幅，
 *     一次崩溃弹两条比不弹更糟。告警那条一到，这条自动让位；告警那条没来（同码 24 小时内被去重、
 *     队列没写成、当前用户不是收件人），这条就顶上——两条路互相兜底，用户总归看得见一次。
 */
export function shouldShowLastExitBanner(
  x: LastExitInfo | null,
  dismissedKey: string,
  alerts: Array<{ key: string }>,
): boolean {
  if (!x) return false;
  if (x.kind === 'restart' || x.kind === 'system-shutdown' || x.kind === 'env-unavailable') return false; // 用户自己按的重启 / 系统关机：不是异常
  if (lastExitKey(x) === dismissedKey) return false;
  return !alerts.some((a) => a.key === 'crash');
}

/**
 * 横幅上给人看的话：说清「上次不是正常关的」「现在已经好了」「现场记录在哪个文件夹」。
 * 退出码这类编号刻意不进正文（那是黑话），放 lastExitDetail() 里随 title 给技术支持——一个字不少、界面不吵。
 */
export function lastExitBannerText(x: LastExitInfo): string {
  const why = x.label ? uiText('（记录下来的原因：{0}）', [x.label]) : '';
  const where = x.dir
    ? uiText('当时的现场记录留在这个文件夹：{0}', [x.dir])
    : uiText('当时的现场记录已经留在数据目录的 diagnostics（诊断）文件夹里');
  return uiText('上次程序不是正常关闭的{0}，现已重新启动。{1}。如需技术支持，请先检查记录并隐藏个人信息和密钥，只分享必要的片段。', [why, where]);
}

/** 鼠标悬停才看得到的排障细节：退出码与上次存活时长（技术支持要的编号在这儿，正文里不出现）。 */
export function lastExitDetail(x: LastExitInfo): string {
  const ran = typeof x.ranSec === 'number' && x.ranSec >= 0 ? uiText('，上次运行了 {0} 秒', [x.ranSec]) : '';
  return uiText('退出码 {0}{1}', [x.code, ran]);
}

export function createDeliveries(deps: {
  messages: Ref<ViewMessage[]>;
  conversations: Ref<Conversation[]>;
  currentId: Ref<string>;
  showToast: (msg: string, ms?: number) => void;
  scrollToBottom: (force?: boolean) => void;
  saveConversations: () => Promise<void>;
  MAX_CONVERSATIONS: number;
  historyHeaders?: () => Record<string, string>;
  backendDown: Ref<boolean>;
  supervisorMissing: Ref<boolean>;
  mediaUnavailable: Ref<boolean>;
  persistConv: (convId: string, msgs: ViewMessage[]) => void;
  scheduledPreviews: Record<string, { jobId: string }>;
  ensureConvLoaded: (convId: string) => Promise<Conversation | null>;
  /** T143 系统健康告警（kind:'alert'）：渲染成页面顶部横幅而非对话消息——它不是这轮对话的产出。 */
  systemAlerts: Ref<Array<{ key: string; text: string; at: number }>>;
  /** T133 磁盘低水位：/api/health.disk 的读数（null＝不紧张或读不到）；横幅在 ChatHome，按档位去重。 */
  diskLow: Ref<{ tier: string; freeBytes?: number; totalBytes?: number } | null>;
  /** ★T11 上次异常退出：/api/health.lastAbnormalExit 的读数（null＝上次是干净退出，或已有人点过「知道了」）。 */
  lastExit: Ref<LastExitInfo | null>;
  /** 未读系统提醒条数（/api/health.issueUnread·只有条数不含内容）：顶栏那颗铃铛的权威读数——
   *  在「运行日志」里点过「知道了」，下一次探活就自动少一条，绝不靠前端自己记「我看过了」。 */
  issueUnread: Ref<number>;
}) {
  const { messages, conversations, currentId, showToast, scrollToBottom, saveConversations, backendDown, supervisorMissing, persistConv, scheduledPreviews, ensureConvLoaded, systemAlerts, diskLow, lastExit, issueUnread } = deps;

let backendWatchTimer = 0;
let backendMisses = 0;
/** 轻探一次健康：连续 2 次失败才亮横幅（单次抖动不惊扰）；探通即恢复。 */
async function backendWatchTick(): Promise<void> {
  if (typeof document !== 'undefined' && document.hidden) return; // 后台标签页不探（省电省请求）
  let okAlive = false;
  try {
    const ac = new AbortController();
    const to = window.setTimeout(() => ac.abort(), 4000);
    const r = await fetch('/api/health', { cache: 'no-store', signal: ac.signal });
    window.clearTimeout(to);
    okAlive = r.ok;
    if (r.ok) {
      try {
        const j = (await r.json()) as {
          supervisorMissing?: boolean;
          mediaAvailable?: boolean;
          disk?: { known?: boolean; low?: boolean; tier?: string; freeBytes?: number; totalBytes?: number };
          lastAbnormalExit?: LastExitInfo;
          issueUnread?: number;
        };
        deps.mediaUnavailable.value = j?.mediaAvailable === false;
        supervisorMissing.value = !!j?.supervisorMissing; // T91：后端还活着、但外层看护没了 → 单独一条横幅变体
        // T133：磁盘低水位。只在 known && low 时才亮（探不到绝不误报）；数字（freeBytes/totalBytes）只有
        //   本机回环/管理员才拿得到，拿不到就退化成不带数字的横幅——绝不因为「没数字」就不提醒。
        if (j?.disk && j.disk.known && j.disk.low) {
          diskLow.value = { tier: String(j.disk.tier || 'low'), freeBytes: j.disk.freeBytes, totalBytes: j.disk.totalBytes };
        } else if (j?.disk) {
          diskLow.value = null; // 恢复了（或后端明说不紧张）→ 收起横幅，ChatHome 会连带清掉「已关闭」记忆
        }
        // ★T11：上次异常退出。后端只在「有一条还没人点过知道了的记录」时才带这个字段——
        //   字段在＝该提醒；字段不在＝上次干净退出、或刚刚已被确认，横幅当场收起（ChatHome 连带清掉关闭记忆）。
        //   这里不做任何过滤：谁该看见、说什么话，全交给 shouldShowLastExitBanner / lastExitBannerText 一处判。
        lastExit.value = j?.lastAbnormalExit ?? null;
        // 未读提醒条数：顶栏铃铛只认这个权威读数（后端台账里没人点过「知道了」的那些）。
        //   老后端不带这个字段 → 维持原值，绝不把「没告诉我」当成「一条都没有」。
        if (typeof j?.issueUnread === 'number') issueUnread.value = Math.max(0, Math.trunc(j.issueUnread));
      } catch { /* 老后端不带该字段 / 解析失败：维持原值，绝不误报 */ }
    }
  } catch {
    okAlive = false;
  }
  if (okAlive) {
    if (backendDown.value) showToast(uiText('后端已恢复连接。'));
    backendDown.value = false;
    backendMisses = 0;
  } else {
    backendMisses += 1;
    if (backendMisses >= 2) {
      backendDown.value = true;
      supervisorMissing.value = false; // 后端都不应答了，看护状态无从得知；失联横幅优先，避免两条横幅叠加
    }
  }
}

async function injectScheduledDelivery(d: ScheduledDelivery): Promise<boolean> {
  // T143 系统告警：不进对话（它不是这轮对话的产出），渲染成页面顶部横幅；同 key 只留最新一条、最多留 5 条。
  if (d?.kind === 'alert') {
    if (!d.content) return false;
    systemAlerts.value = [...systemAlerts.value.filter((x) => x.key !== d.jobId), { key: d.jobId, text: d.content, at: d.at }].slice(-5);
    return false; // 返回 false＝不计进「N 个定时任务已完成」的提示计数（别把告警说成任务完成）
  }
  if (!d?.convId || !d.content) return false;
  // 同一对话可能先收到其他定时任务或 3D 的结果。收件箱通常给的是任务 ID，
  // 预览则用本次镜像 ID。只有明确对应时才提前撤下，无法关联时由各自的订阅收尾。
  if ((d.kind == null || d.kind === 'scheduled') && d.jobId && scheduledPreviews[d.convId]?.jobId === d.jobId) {
    delete scheduledPreviews[d.convId];
  }
  const isCurrent = d.convId === currentId.value;
  const msg: ViewMessage = {
    role: 'assistant',
    content: d.content,
    images: d.images && d.images.length ? d.images : undefined,
    // 定时任务生成的视频——和真人在对话窗口出片一样，当场用 <video> 内联播放（刷新后仍在·权威副本在会话库）。
    videos: d.videos && d.videos.length ? d.videos : undefined,
    // 定时任务做的 Word/PPT/Excel/PDF 等下载卡片——和真人在对话窗口出稿一样，当场就能点开下载。
    docs: d.docs && d.docs.length ? d.docs.map((x) => ({ ...x })) : undefined,
    at: d.at,
  };
  const conv = conversations.value.find((c) => c.id === d.convId);
  // 眼前这条对话正文还没取到（打开时服务端连不上）：屏幕上那份不是全文，绝不往里塞了当全文存——走下面「先取全文」那条路（2026-09-25）
  if (isCurrent && (!conv || Array.isArray(conv.messages))) {
    if (messages.value.some((m) => m.at === d.at)) return false; // 刷新已拉过 → 不重复
    messages.value.push(msg);
    persistConv(d.convId, messages.value);
    scrollToBottom(true);
    return true;
  }
  if (conv) {
    if (!Array.isArray(conv.messages)) {
      await ensureConvLoaded(d.convId); // T55：往未加载的会话投递结果，先拉体（防丢：绝不往桩上盲推）
      // 等待全文期间可能删除或替换了目录项，不能把旧对象重新写回。
      if (!conversations.value.includes(conv)) return false;
    }
    if (!Array.isArray(conv.messages)) {
      // 还是没取到（服务端这会儿连不上）：结果服务端已权威落库，这里只把它顶到最前、更新时间，点开时整段从服务端取——
      //   绝不拿这一条造出一份不全的正文（2026-09-25：那份会被当全文存下，接着聊就把服务端原有历史冲掉）
      conv.updatedAt = Math.max(conv.updatedAt || 0, d.at);
      conversations.value = [conv, ...conversations.value.filter((c) => c.id !== conv.id)];
      void saveConversations();
      return true;
    }
    if (isCurrent && d.convId === currentId.value) {
      // 眼前这条刚取到全文（服务端那份已带着这条结果）：换上屏幕、停到底部
      messages.value = cloneMessages(conv.messages);
      if (!messages.value.some((m) => m.at === d.at)) {
        messages.value.push(msg);
        persistConv(d.convId, messages.value);
      }
      scrollToBottom(true);
      return true;
    }
    if (conv.messages.some((m) => m.at === d.at)) return false;
    conv.messages = [...conv.messages, msg];
    conv.updatedAt = Math.max(conv.updatedAt || 0, d.at);
    conversations.value = [conv, ...conversations.value.filter((c) => c.id !== conv.id)];
    void saveConversations();
    return true;
  }
  // 本地列表里没有这条对话（新建对话窗口，或原对话未加载或在别的设备建的）：只建目录条目把它亮到最前——
  //   服务端有权威全量副本（这条结果已落进去），点开时整段取回。绝不拿这一条当它的全文（2026-09-25：别的设备上建的对话，
  //   本端点开只看到这一条、接着聊就把那边的历史冲掉）。
  const stub: Conversation = {
    id: d.convId,
    title: (d.title || '定时任务').slice(0, 60),
    updatedAt: d.at,
  };
  conversations.value = [stub, ...conversations.value];
  void saveConversations();
  return true;
}

/** 轮询取走「到点结果」并弹进对话。失败静默（权威副本在会话库，绝不丢产出、绝不打扰）。 */
async function pollScheduledDeliveries(): Promise<void> {
  let list: ScheduledDelivery[] = [];
  try {
    list = await pullScheduledDeliveries(deps.historyHeaders?.());
  } catch {
    return;
  }
  if (!list.length) return;
  let injected = 0;
  let lastName = '';
  let lastKind = '';
  let anyNew = false;
  let threedCount = 0; // 后台 3D 好了自动送回的份数（用户 2026-07-10）——据此把提示换成「3D 模型已生成」，别误报成「定时任务已完成」
  for (const d of list) {
    if (await injectScheduledDelivery(d)) {
      injected++;
      lastName = d.jobName || lastName;
      lastKind = d.kind || '';
      if (d.kind === 'threed') threedCount++;
      if (d.isNew) anyNew = true;
    }
  }
  if (injected === 1) {
    // 单条：3D 后台好了 → 专属文案（3D 恒回投原对话、不新开）；其余照旧走定时任务文案。
    if (lastKind === 'threed') {
      showToast(uiText('🧊 3D 模型「{0}」已生成，已送到对话', [lastName || '']));
    } else {
      showToast(uiText('⏰ 定时任务「{0}」已完成{1}', [lastName || '', anyNew ? '，结果在新对话（见左侧列表）' : '']));
    }
  } else if (injected > 1) {
    // 多条：全是 3D → 3D 复数文案；全是定时任务 → 原文案；混合 → 中性「N 项已送达」（避免张冠李戴）。
    if (threedCount === injected) {
      showToast(uiText('🧊 {0} 个 3D 模型已生成，已送达对话', [injected]));
    } else if (threedCount === 0) {
      showToast(uiText('⏰ {0} 个定时任务已完成，结果已送达对话{1}', [injected, anyNew ? '（含新建对话，见左侧列表）' : '']));
    } else {
      showToast(uiText('✅ {0} 项已完成，结果已送达对话{1}', [injected, anyNew ? '（含新建对话，见左侧列表）' : '']));
    }
  }
}
  return { backendWatchTick, injectScheduledDelivery, pollScheduledDeliveries, backendWatchTimer: { get: () => backendWatchTimer, set: (v: number) => { backendWatchTimer = v; } } };
}
