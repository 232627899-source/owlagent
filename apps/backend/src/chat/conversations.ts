import fs from 'node:fs';
import { jobSourcePatch, type JobSourceFields } from './retrieval-provenance.js';
import { RECENT_ROWS, needsDirectory, mayContain, searchText, checkpointDirectory, directoryCount, expandConversation, foldOldRows } from './conv-directory.js';
import path from 'node:path';
import { readJsonSafe, renameWithRetry, retryBusySync, writeJsonAtomic } from '../core/safe-store.js';
import { conversationScope, journalName, newId, sha256, shardSeg } from '../core/strbits.js';
import { recordConvBytes } from '../core/persist-timing.js';
import { copyDirSync } from '../core/copy-dir.js';
import { readJsonStrict } from '../storage/revision-store.js';
import { formatSignature, hasShards, mergeLegacyInto, migrateToShards, readConversationShard, readShards, conversationReferences, SHARD_FORMAT, shardOrderWrite, shardRoot, writeUserShards } from './conv-shards.js';
import { conversationMediaUrls } from '../cleanup/reference-store.js';
import type { ShardConversationTombstone, ShardConversationTombstones } from './conv-shards.js';
import { createLogger } from '../core/logger.js';
import { mediaReferenceKey, type MediaStore } from '../media/store.js';

const log = createLogger('chat-conversations');

/**
 * 会话历史的服务端权威存储（用户拍板：服务器为准、浏览器只缓存）。
 *
 * 背景：对话记录原本只存在浏览器本地库（IndexedDB），换电脑/换浏览器/清缓存/上云就丢，
 * 且偶发写入失败会整批丢。把它落到**服务端硬盘、按用户隔离**（与图片/产出文件同一套思路），
 * 浏览器只当显示与缓存——这样到哪都在、不丢、单机多人各自隔离、可按用户算配额。
 *
 * 存的是纯文本结构（消息文字 + 图片的同源小链接 + 运行轨迹），不含图片二进制（图在 MediaStore）。
 * 路径以数据根锚定、可移植；原子写、损坏降级不连累主流程。
 */
export interface StoredMessage extends JobSourceFields {
  /** 会话内稳定主键；老数据首次读取时确定性补齐，首次写该会话时持久化。 */
  id?: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  images?: string[];
  /** AI 生成的视频（make_video）同源小 URL：前端本就随会话上送（serializeConv），服务端跟着持久化，
   *  对话被删时才好连同视频文件一并清掉（否则大视频只在浏览器有记录、服务端删对话时清不到→长期占盘）。 */
  videos?: string[];
  /** AI 生成的可下载文档（Word/PPT/Excel/PDF…）下载卡片：小 URL + 文件名（与对话窗口交互产出同款·如定时任务做的文件，刷新后卡片仍在）。 */
  docs?: Array<{ url: string; name: string; mime?: string; ext?: string; savedPath?: string }>;
  at?: number;
  /** T115：产出这条助手消息的作业 id。服务端权威落库与前端 PUT 靠它认同一条——重复重放绝不产生第二条。
   *  只有网页对话作业写它；定时任务/通道投递的消息没有（照旧按「末条同角色同时刻」去重）。 */
  jobId?: string;
  /** T116：中途补充（生成中发给正在跑的作业的那句话）。前端随会话上送（serializeConv），服务端原样持久化——
   *  刷新/换设备后这几条仍显示成「补充」气泡，不会被当成新任务。 */
  steer?: boolean;
  tools?: Array<{ name: string; summary?: string; done?: boolean }>;
  /** ⭐ 方案选择向导卡（用户 2026-08-15 首发·08-17 多步形态）：propose_plans 产出的方案卡——前端随会话上送（serializeConv）、
   *  服务端原样持久化（全量透传·绝不裁字段），刷新/换设备后卡片仍在、可继续点选；
   *  多步形态 steps（每步 question/items/recommended/answer）+ current + done；done 有值＝已选完、只读展示不再倒计时；
   *  deadline/timeoutMs 让倒计时刷新后续算（不重新放水）。question/items/recommended/chosen 为兼容老前端的legacy字段。 */
  /** 编程计划快照（引擎 coding_plan 事件）：前端随会话上送、服务端原样持久化——刷新后计划卡还在。
   *  2026-10-19 补上类型（此前是 JSON 透传的隐形字段），并据此加「终态绝不回退」的合并规则。 */
  codingPlan?: Array<{ text: string; status: string; note?: string; doing_since?: number }>;
  /** 计划收口时刻（秒）。有值＝已收口，绝不被本地旧快照改回 doing/pending。 */
  codingPlanEndedAt?: number;
  /** T146：首字到达耗时（毫秒），前端随会话上送后原样保留。 */
  firstDeltaMs?: number;
  replyModel?: import('../models/selection.js').ReplyModel;
  /** 本轮改动的文件记录（含改动时刻 at，供跨刷新按时间线查看与一键还原）。 */
  filesChanged?: Array<{ path: string; op: string; backup?: string; backup2?: string; at?: number }>;
  plans?: {
    question?: string;
    items?: Array<{ title: string; detail: string }>;
    recommended?: number;
    /** 用户已选的方案（标题或自定义文字）；有值＝已选完、卡片只读展示。 */
    chosen?: string;
    /** true＝超时未选完、系统按推荐补齐执行。 */
    auto?: boolean;
    at?: number;
    steps?: Array<{ question: string; items: Array<{ title: string; detail: string }>; recommended: number; answer?: string }>;
    current?: number;
    done?: string;
    timeoutMs?: number;
    deadline?: number;
  };
}
export interface MessageTombstone {
  id: string;
  jobId?: string;
  role?: StoredMessage['role'];
  at?: number;
  deletedAt: number;
}
export type ConversationTombstone = ShardConversationTombstone;
export interface StoredConversation {
  id: string;
  title: string;
  pinned?: boolean;
  renamed?: boolean;
  updatedAt: number;
  messages: StoredMessage[];
  /** 老数据缺省按 0；任何 API 输出与成功写入都会给出确定数值。 */
  revision?: number;
  /** 只存身份别名与删除时刻，不保留已删消息正文或产物。 */
  messageTombstones?: MessageTombstone[];
}
interface ConvFile {
  // username -> 该用户的会话列表（最近在前）
  users: Record<string, StoredConversation[]>;
  conversationTombstones?: ShardConversationTombstones;
}
export interface ConversationWriteOptions {
  expectedRevision?: number;
  requirePrecondition?: boolean;
}
export interface ConversationReplaceAllOptions {
  expectedRevisions?: Record<string, number | undefined>;
  requirePrecondition?: boolean;
}
export interface ConversationWriteResult {
  id: string;
  revision: number;
}
export interface ConversationAppendResult extends ConversationWriteResult {
  skipped?: 'conversation-deleted' | 'message-deleted';
}
export class ConversationRevisionError extends Error {
  constructor(
    readonly status: 428 | 409,
    readonly code: 'CONVERSATION_PRECONDITION_REQUIRED' | 'CONVERSATION_REVISION_CONFLICT',
    readonly convId: string,
    readonly currentRevision: number,
    readonly deleted = false,
    readonly conversation?: StoredConversation,
  ) {
    super(status === 428 ? '整量保存必须带 revision 前置条件' : '会话 revision 已变化');
    this.name = 'ConversationRevisionError';
  }
}

/** 会话检索命中项：定位到某条历史会话 + 说明「为什么它会出现在结果里」。 */
export interface ConvSearchHit {
  id: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
  /** 命中位置：标题命中 or 正文命中。 */
  where: 'title' | 'content';
  /** 正文命中时的一小段上下文（标题命中则留空）——让「凭什么翻出这条」一眼可辨。 */
  snippet?: string;
}

type HistoryEntry = Pick<StoredConversation, 'id' | 'title' | 'updatedAt' | 'pinned' | 'renamed'> & {
  revision: number;
  messagesCount: number;
  where?: ConvSearchHit['where'];
  snippet?: string;
};

type HistoryPoint = Pick<StoredConversation, 'updatedAt' | 'id'>;

function compareHistory(a: HistoryPoint, b: HistoryPoint): number {
  return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** 同毫秒内用 id 区分。翻页时即使上一页末项刚被删除，也能从原来的位置继续。 */
function historyCursor(value: string | undefined): HistoryPoint | undefined {
  if (!value) return;
  try {
    const [updatedAt, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (Number.isFinite(updatedAt) && typeof id === 'string' && id) return { updatedAt, id };
  } catch { /* 非法游标回到第一页，始终只从当前工作区取数据 */ }
}

export function conversationMeta(c: StoredConversation): HistoryEntry {
  return {
    id: c.id, title: c.title, updatedAt: c.updatedAt, pinned: c.pinned, renamed: c.renamed,
    revision: conversationRevision(c), messagesCount: directoryCount(c),
  };
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function conversationRevision(conv: Pick<StoredConversation, 'revision'> | undefined): number {
  return isRevision(conv?.revision) ? conv.revision : 0;
}

function validMessageId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 256;
}

function normalizeMessageTombstones(value: unknown): MessageTombstone[] {
  if (!Array.isArray(value)) return [];
  const out: MessageTombstone[] = [];
  for (const raw of value) {
    const t = raw as Partial<MessageTombstone> | null;
    if (!t || !validMessageId(t.id)) continue;
    const deletedAt = Number(t.deletedAt);
    if (!Number.isFinite(deletedAt) || deletedAt < 0) continue;
    const role = t.role === 'user' || t.role === 'assistant' || t.role === 'system' ? t.role : undefined;
    const at = typeof t.at === 'number' && Number.isFinite(t.at) ? t.at : undefined;
    const jobId = typeof t.jobId === 'string' && t.jobId ? t.jobId : undefined;
    const hit = out.find((x) => x.id === t.id || (!!jobId && x.jobId === jobId));
    if (hit) {
      if (deletedAt >= hit.deletedAt) {
        hit.deletedAt = deletedAt;
        hit.jobId = jobId || hit.jobId;
        hit.role = role || hit.role;
        hit.at = at ?? hit.at;
      }
    } else {
      out.push({ id: t.id, ...(jobId ? { jobId } : {}), ...(role ? { role } : {}), ...(at !== undefined ? { at } : {}), deletedAt });
    }
  }
  return out;
}

function messageFingerprint(msg: StoredMessage): string {
  return JSON.stringify([msg.role, msg.at ?? null, msg.jobId || '', msg.content || '']);
}

function ensureMessageIds(conv: StoredConversation, deterministic: boolean): void {
  const used = new Set<string>();
  const occurrences = new Map<string, number>();
  for (const msg of conv.messages || []) {
    if (validMessageId(msg.id) && !used.has(msg.id)) {
      used.add(msg.id);
      continue;
    }
    let id = '';
    if (deterministic) {
      const fp = messageFingerprint(msg);
      const occurrence = occurrences.get(fp) || 0;
      occurrences.set(fp, occurrence + 1);
      const base = `m-${sha256(`${conv.id}\0${fp}\0${occurrence}`).slice(0, 24)}`;
      id = base;
      for (let n = 1; used.has(id); n++) id = `${base}-${n}`;
    } else {
      do id = `m-${newId()}`; while (used.has(id));
    }
    msg.id = id;
    used.add(id);
  }
}

function ensureConversationShape(conv: StoredConversation, deterministicIds: boolean): void {
  expandConversation(conv);
  conv.revision = conversationRevision(conv);
  if (!Array.isArray(conv.messages)) conv.messages = [];
  ensureMessageIds(conv, deterministicIds);
  if (conv.messageTombstones !== undefined) {
    const tombstones = normalizeMessageTombstones(conv.messageTombstones);
    if (tombstones.length) conv.messageTombstones = tombstones;
    else delete conv.messageTombstones;
  }
}

function alignIncomingMessageIds(prev: StoredMessage[], next: StoredMessage[]): void {
  const byId = new Map(prev.filter((m) => validMessageId(m.id)).map((m) => [m.id as string, m]));
  const byJob = new Map(prev.filter((m) => !!m.jobId).map((m) => [m.jobId as string, m]));
  const used = new Set<StoredMessage>();
  for (const msg of next) {
    let hit: StoredMessage | undefined;
    if (validMessageId(msg.id)) hit = byId.get(msg.id);
    if (!hit && msg.jobId) hit = byJob.get(msg.jobId);
    if (!hit && !validMessageId(msg.id)) {
      if (typeof msg.at === 'number') {
        hit = prev.find((m) => !used.has(m) && m.role === msg.role && m.at === msg.at && (m.jobId || '') === (msg.jobId || ''));
      }
      if (!hit) {
        hit = prev.find((m) => !used.has(m) && m.role === msg.role && (m.at || 0) === (msg.at || 0) &&
          (m.jobId || '') === (msg.jobId || '') && (m.content || '') === (msg.content || ''));
      }
    }
    if (hit && !used.has(hit)) {
      msg.id = hit.id;
      used.add(hit);
    }
  }
}

/** 与同一作业的追加规则一致。已有更长正文时不回退，新到的附件、来源仍须补齐。 */
function jobMessageRecorded(saved: StoredMessage, incoming: StoredMessage): boolean {
  if (!incoming.jobId || saved.jobId !== incoming.jobId || saved.role !== incoming.role) return false;
  if (saved.content !== incoming.content && (saved.content || '').length <= (incoming.content || '').length) return false;
  if (incoming.at && !saved.at) return false;
  if (jobSourcePatch(saved, incoming)) return false;
  const reply = incoming.replyModel;
  if (reply && (saved.replyModel?.model !== reply.model || saved.replyModel.provider !== reply.provider ||
    !!saved.replyModel.fallback !== !!reply.fallback)) return false;
  return !incoming.images?.some((url) => !saved.images?.includes(url)) &&
    !incoming.videos?.some((url) => !saved.videos?.includes(url)) &&
    !incoming.docs?.some((doc) => doc.url && !saved.docs?.some((item) => item.url === doc.url));
}

function isMessageTombstoned(msg: StoredMessage, tombstones: MessageTombstone[]): boolean {
  return tombstones.some((t) => {
    if (validMessageId(msg.id) && t.id === msg.id) return true;
    if (msg.jobId && t.jobId === msg.jobId) return true;
    return !msg.jobId && !t.jobId && typeof msg.at === 'number' && t.at === msg.at && !!t.role && t.role === msg.role;
  });
}

function recordMessageDeletions(conv: StoredConversation, prev: StoredMessage[], deletedAt: number): void {
  const nextIds = new Set(conv.messages.map((m) => m.id).filter(validMessageId));
  const nextJobs = new Set(conv.messages.map((m) => m.jobId).filter((x): x is string => !!x));
  const tombstones = normalizeMessageTombstones(conv.messageTombstones);
  for (const msg of prev) {
    if ((validMessageId(msg.id) && nextIds.has(msg.id)) || (msg.jobId && nextJobs.has(msg.jobId))) continue;
    if (!validMessageId(msg.id)) continue;
    const jobId = msg.jobId || undefined;
    const hit = tombstones.find((t) => t.id === msg.id || (!!jobId && t.jobId === jobId));
    if (hit) {
      hit.deletedAt = Math.max(hit.deletedAt, deletedAt);
      hit.jobId = jobId || hit.jobId;
      hit.role = msg.role;
      hit.at = msg.at;
    } else {
      tombstones.push({
        id: msg.id,
        ...(jobId ? { jobId } : {}),
        role: msg.role,
        ...(msg.at !== undefined ? { at: msg.at } : {}),
        deletedAt,
      });
    }
  }
  if (tombstones.length) conv.messageTombstones = tombstones;
  else delete conv.messageTombstones;
}

/**
 * 「在回忆过去」的信号词：只有用户这句话带这类词，才认为他在**指名回想以前聊过的事**，
 * 才触发历史会话的自动召回（高精度闸——普通提问一律不召回，绝不在日常对话里乱翻、护体验）。
 */
const RECALL_CUE =
  /(上次|上回|上一次|上个|之前|以前|先前|早先|早些时候|前面|前边|刚才|刚刚|方才|那次|那天|那回|那会儿|还记得|记得|印象[中里]|聊过|说过|讲过|谈过|提过|提到过|讨论过|问过|发过|昨天|前天|大前天|前几天|上周|上星期|上个月|历史(对话|会话|记录)|last time|earlier|previously|we (talked|discussed)|you (said|mentioned)|remember)/i;

/**
 * 抽检索片段时要丢掉的通用虚词/填充词。**刻意不含「报价/客户/方案/合同/折扣」等业务实词**——
 * 那些常常正是真正的召回信号；只滤纯粹的口水词，避免把真信号也滤没了。
 */
const RECALL_STOP = new Set([
  '什么', '怎么', '我们', '你们', '他们', '这个', '那个', '这些', '那些', '一下', '一个', '一些', '可以', '帮我', '帮忙',
  '现在', '今天', '如果', '因为', '所以', '但是', '还有', '就是', '这样', '那样', '知道', '告诉', '需要', '想要', '应该',
  '或者', '然后', '已经', '还是', '不是', '没有', '这里', '那里', '时候', '东西', '事情', '问题', '情况', '以及', '关于',
  '对于', '那么', '这么', '多少', '是否', '怎样', '如何', '为什么', '的话',
]);

/**
 * 从用户这句话里抽出「有辨识度的检索片段」：中文 2~6 连字滑窗 + 字母数字词（型号/编号/英文名，如 q3、p30、2024）。
 * 去虚词、去重、按长度降序（越长越具体、最有辨识度的先用）、有上限（防超长消息爆量）。
 */
function extractRecallGrams(message: string): string[] {
  const msg = (message || '').toLowerCase();
  const grams = new Map<string, number>(); // 片段 -> 长度
  const runs = msg.match(/[一-鿿]{2,}/g) || [];
  outer: for (const run of runs) {
    const L = run.length;
    for (let len = Math.min(6, L); len >= 2; len--) {
      for (let i = 0; i + len <= L; i++) {
        const g = run.slice(i, i + len);
        if (!RECALL_STOP.has(g)) grams.set(g, len);
        if (grams.size >= 400) break outer; // 原始收集上限，防超长消息把内存/耗时撑爆
      }
    }
  }
  for (const w of msg.match(/[a-z0-9]{2,}/g) || []) grams.set(w, w.length);
  return [...grams.entries()].sort((a, b) => b[1] - a[1]).slice(0, 64).map((e) => e[0]);
}

function historyMatch(c: StoredConversation, q: string): ConvSearchHit | undefined {
  const title = c.title || '';
  if (title.toLowerCase().includes(q)) return { id: c.id, title, updatedAt: c.updatedAt, pinned: c.pinned, where: 'title' };
  if (!mayContain(c, q)) return;
  for (const text of searchText(c)) {
    const idx = text.toLowerCase().indexOf(q);
    if (idx < 0) continue;
    const start = Math.max(0, idx - 24);
    const end = Math.min(text.length, idx + q.length + 40);
    const snippet = (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '');
    if (snippet) return { id: c.id, title, updatedAt: c.updatedAt, pinned: c.pinned, where: 'content', snippet };
  }
  return undefined;
}

/**
 * 把召回到的既往会话渲染成一小段**轮前注入块**：清楚标注「系统据回忆线索自动翻出·仅供参考·不相关请忽略」，
 * 绝不冒充成当前事实、绝不编造。空命中 → 空串（零注入、零影响）。
 */
export function buildConvRecallBlock(hits: ConvSearchHit[]): string {
  if (!hits || !hits.length) return '';
  const fmt = (t: number) => {
    const d = new Date(t || 0);
    if (isNaN(d.getTime()) || !t) return '';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const lines = hits.map((h) => {
    const date = fmt(h.updatedAt);
    const snip = h.where === 'content' && h.snippet ? `：${h.snippet}` : '';
    return `· 「${h.title || '（无标题）'}」${date ? `（${date}）` : ''}${snip}`;
  });
  return (
    '〖可能相关的既往对话（系统据你这句话里的"回忆"线索自动翻出，仅供参考；若与当前问题无关请忽略，' +
    '需要细节可让用户打开对应对话查看）〗\n' +
    lines.join('\n')
  );
}

/**
 * T94 · 关停前先落盘：所有 ConversationStore 实例的冲刷回调登记在这里（模块级一份）。
 * 为什么要模块级：① `process.on('exit')` 只允许**同步**收尾，必须一处注册，绝不每建一个库就挂一个监听器
 * （会撞 MaxListeners 告警）；② index.ts 的关停/致命路径要能一句话冲刷全部会话库，不必持有 store 引用。
 * 铁律：冲刷失败绝不抛、绝不影响退出；重入安全（flushNow 自身幂等）。
 */
const convFlushers = new Set<() => void>();
let convExitHookInstalled = false;

/** 立刻把所有会话库的合并态同步落盘（关停 / SIGTERM / 致命异常 / process exit 四条路径共用）。 */
export function flushAllConversations(): void {
  for (const f of convFlushers) {
    try {
      f();
    } catch {
      /* 单个库冲刷失败不连累其余，更不挡退出 */
    }
  }
}

/**
 * 按数据根读全部会话（客户工作区交接导出 / 导入判重用·不经在跑的对话库实例）。分片与老单文件两种格式都认；
 * 分片之后若还留着一份旧版程序写的单文件（在跑的实例还没来得及并），这里只读地并一遍再交出去——导出一条不少。
 * 还是老单文件的数据根：与改造前交接的读法逐字一致（readJsonSafe：空文件留证按空、坏文件留证抛——交接包绝不悄悄少一截）；
 * 分片里单个会话读不出来，照对话库一贯口径留证跳过（在跑的对话库读到也是这样）。
 */
export function readConversationUsersFromDataRoot(appDataRoot: string): Record<string, StoredConversation[]> {
  const legacyFile = path.join(appDataRoot, 'conversations.json');
  if (hasShards(appDataRoot)) {
    const users = readShards<StoredConversation>(shardRoot(appDataRoot), (m) => log.warn(m)).users;
    if (fs.existsSync(legacyFile)) {
      try {
        mergeLegacyInto<StoredConversation>(users, readJsonSafe<ConvFile>(legacyFile, { users: {} }).users || {});
      } catch {
        /* 那份单文件读不出来：只交分片里的（在跑的对话库遇到它也是留证、不并） */
      }
    }
    return users;
  }
  if (fs.existsSync(legacyFile)) return readJsonSafe<ConvFile>(legacyFile, { users: {} }).users || {};
  return {};
}

/**
 * 按数据根并入若干个**本机还没有**的工作区（客户工作区交接导入用）。已有的工作区键一律跳过、绝不覆盖。
 * 分片格式（含全新数据根）逐工作区写分片；老单文件格式（迁移没成的数据根）按原来的写法整份读改写。
 * 返回真正写入的工作区键。写完由调用方触发热加载（invalidateAllStores），在跑的对话库据此重读。
 */
export function addConversationUsersToDataRoot(appDataRoot: string, add: Record<string, StoredConversation[]>): string[] {
  const keys = Object.keys(add || {});
  if (!keys.length) return [];
  const legacyFile = path.join(appDataRoot, 'conversations.json');
  const existing = readConversationUsersFromDataRoot(appDataRoot);
  const fresh = keys.filter((k) => existing[k] === undefined);
  if (!fresh.length) return [];
  if (!hasShards(appDataRoot) && fs.existsSync(legacyFile)) {
    const all = readJsonSafe<ConvFile>(legacyFile, { users: {} }); // 与改造前交接导入的读改写逐字一致
    all.users = all.users || {};
    for (const k of fresh) all.users[k] = Array.isArray(add[k]) ? add[k] : [];
    writeJsonAtomic(legacyFile, all);
    return fresh;
  }
  const root = shardRoot(appDataRoot);
  if (!hasShards(appDataRoot)) writeJsonAtomic(path.join(root, '_format.json'), { format: SHARD_FORMAT, createdAt: new Date().toISOString(), from: 'handoff' });
  for (const k of fresh) writeUserShards(root, k, Array.isArray(add[k]) ? add[k] : [], 'all', []);
  return fresh;
}

const PREWRITE_LIMIT = 32;

function isImport(ids: 'all' | Set<string>): boolean {
  return ids === 'all' || ids.size > PREWRITE_LIMIT;
}

/** 仅准备新文件。失败由提交时的同步写入兜底，不动同名的已有文件。 */
async function prewrite(file: string, json: string): Promise<string | undefined> {
  const tmp = file + '.tmp-' + process.pid + '-' + process.hrtime.bigint();
  try {
    await fs.promises.writeFile(tmp, json, { flag: 'wx', flush: true });
    return tmp;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') await fs.promises.unlink(tmp).catch(() => {});
    return undefined;
  }
}

export class ConversationStore {
  private readonly file: string;
  private readonly media: MediaStore | undefined;
  /** mtime+size 缓存：会话库可能几十 MB（内联图迁移前），每请求全量读解析纯属浪费——只在文件真变时重读。 */
  private cache: { mtimeMs: number; size: number; data: ConvFile } | null = null;
  constructor(appDataRoot: string, mediaStore?: MediaStore) {
    this.file = path.join(appDataRoot, 'conversations.json');
    this.media = mediaStore;
    // 优雅退出前把合并态落盘（防抖窗口内的持久化绝不丢）——beforeExit 在事件循环排空时触发；
    //   flushTimer 已 unref 不拖退出，真正的退出路径（SIGINT/SIGTERM → server.close → 循环排空）必经此钩。
    process.once('beforeExit', () => {
      try {
        this.flushNow();
      } catch {
        /* 退出兜底失败不影响退出 */
      }
    });
    // T94：beforeExit 只在「事件循环自然排空」时触发；`process.exit()`（一键重启 / 致命异常 / 关停接口）
    //   **不会**触发 beforeExit——那正是「save 完几毫秒就退出 → 丢最后一次持久化」的窗口。
    //   补一条 'exit' 同步钩（writeJsonAtomic 是同步 writeFileSync+rename、毫秒级），把窗口关死。
    convFlushers.add(() => this.checkpoint());
    if (!convExitHookInstalled) {
      convExitHookInstalled = true;
      process.on('exit', () => flushAllConversations()); // exit 处理器内只许同步动作
    }
  }

  /**
   * 落盘形态（X-04·2026-09-16）：'shards'＝按会话分片（chat/conv-shards.ts）；'legacy'＝老单文件——只在「原文件读不出来」
   * 或「迁成分片没成」时退回，行为与改造前逐字一致；null＝还没判定（首次读 / 被 invalidate 之后）。
   */
  private mode: 'shards' | 'legacy' | null = null;
  /** 分片形态：盘上的顺序表（按工作区）——落盘时据此算「要删哪些、顺序变没变」。 */
  private shardOrder = new Map<string, string[]>();
  /** 分片形态：待落盘的改动（工作区 → 变了的会话 id；'all'＝整个工作区重写）。 */
  private dirty = new Map<string, Set<string> | 'all'>();
  /** 分片形态：读进内存时格式标记的签名——整个分片目录被恢复 / 换掉时它会变。 */
  private formatSig = '';

  private load(): ConvFile {
    if (this.mode === null) this.decideMode();
    if (this.mode === 'shards') return this.loadShards();
    return this.loadLegacy();
  }

  /** 判定落盘形态；首次遇到老单文件就一次性迁成分片（读回逐会话比对过才切换，原文件改名留底）。 */
  private decideMode(): void {
    const appRoot = path.dirname(this.file);
    if (hasShards(appRoot)) {
      this.mode = 'shards';
      this.readShardsIntoCache();
      return;
    }
    if (!fs.existsSync(this.file)) {
      // 全新数据根（或只剩一个没有格式标记的半截分片目录）：直接按分片来；半截目录里有什么先读进来，一条不丢
      this.mode = 'shards';
      this.readShardsIntoCache();
      return;
    }
    let data: ConvFile;
    try {
      data = readJsonStrict<ConvFile>(this.file, { users: {} });
    } catch {
      this.mode = 'legacy'; // 原文件读不出来：走老路（先留证再降级，绝不把损坏库当空库写掉——BUG-20）
      return;
    }
    const users = (data && data.users) || {};
    const conversationTombstones = data.conversationTombstones || {};
    const r = migrateToShards<StoredConversation>(appRoot, this.file, users, (m) => log.warn(m), conversationTombstones);
    if (!r.ok) {
      this.mode = 'legacy';
      log.warn('对话库迁成按会话分片没成，继续用原来的单文件（下次启动再试，数据一条没动）：' + r.reason);
      return;
    }
    this.mode = 'shards';
    this.cache = { mtimeMs: 0, size: 0, data: { users, conversationTombstones: r.conversationTombstones } };
    this.shardOrder = r.order;
    this.formatSig = formatSignature(appRoot);
    log.info(`对话库已迁成按会话分片：${Object.keys(users).length} 个工作区、${r.conversations} 个会话（读回逐会话比对一致；原文件改名留底）`);
    recordConvBytes(r.bytes);
  }

  private readShardsIntoCache(): void {
    const appRoot = path.dirname(this.file);
    const r = readShards<StoredConversation>(shardRoot(appRoot), (m) => log.warn(m), false, 'directory');
    this.changedDirectories.clear();
    for (const [user, rows] of Object.entries(r.users)) {
      if (needsDirectory(rows)) this.changedDirectories.add(user);
    }
    this.cache = { mtimeMs: 0, size: 0, data: { users: r.users, conversationTombstones: r.conversationTombstones } };
    this.shardOrder = r.order;
    this.formatSig = formatSignature(appRoot);
    this.preparing = null;
    this.dirty.clear();
    this.pending = null;
    this.pendingSince = 0;
    this.scheduleDirectory();
    recordConvBytes(r.bytes);
  }

  private loadShards(): ConvFile {
    const appRoot = path.dirname(this.file);
    // 整个分片目录被换掉（一键恢复等）：格式标记签名会变 → 以盘上为准重读（恢复流程落位前已先冲干净待落盘的改动）
    const sig = formatSignature(appRoot);
    if (!this.cache || (sig && sig !== this.formatSig && !this.pending)) this.readShardsIntoCache();
    // 分片之后又冒出一份单文件：只可能是旧版程序写的（回退过旧版又升回来）——并进来，一条不丢
    if (fs.existsSync(this.file)) this.mergeStrayLegacyFile();
    return this.cache!.data;
  }

  private mergeStrayLegacyFile(): void {
    let legacy: ConvFile;
    try {
      legacy = readJsonStrict<ConvFile>(this.file, { users: {} });
    } catch (e) {
      const dest = `${this.file}.corrupt-${Date.now()}`;
      try {
        retryBusySync(() => fs.renameSync(this.file, dest));
      } catch {
        /* 挪不动：下次再试 */
      }
      log.warn(`分片之后发现一份读不出来的 conversations.json，原样留证到 ${dest}、不合并：${(e as Error).message}`);
      return;
    }
    const data = this.cache!.data;
    const m = mergeLegacyInto<StoredConversation>(data.users, (legacy && legacy.users) || {});
    for (const u of m.touched) this.dirty.set(u, 'all');
    if (m.touched.length) {
      this.pending = data;
      try {
        this.flushShardsNow();
      } catch (e) {
        log.warn('并入旧版程序写的对话没落上盘（原文件先留着，下次再并）：' + (e as Error).message);
        return;
      }
    }
    try {
      retryBusySync(() => fs.renameSync(this.file, `${this.file}.merged-${Date.now()}`));
    } catch {
      /* 改名失败：下次还会再并一次，按 updatedAt 取新，结果不变 */
    }
    log.info(`发现旧版程序写过 conversations.json（多半回退过旧版），已并进分片：新增 ${m.added} 个会话、更新 ${m.replaced} 个`);
  }

  /**
   * 数据根被一键恢复 / 交接包导入换掉之后调（注册在热加载里）：以盘上为准重读。
   * 盘上分片目录没被换（交接导入只是加了新工作区）→ 先把内存里别的工作区还没落盘的改动冲下去，一条不丢；
   * 被换了（一键恢复）→ 恢复流程落位前已冲过一次，此刻内存里的旧态绝不能写回去盖掉恢复结果，直接丢弃重读。
   */
  invalidate(): void {
    try {
      if (this.mode === 'shards' && this.pending && formatSignature(path.dirname(this.file)) === this.formatSig) this.flushNow();
    } catch (e) {
      log.warn('重读对话库前冲刷没成功：' + (e as Error).message);
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pending = null;
    this.pendingSince = 0;
    this.preparing = null;
    this.dirty.clear();
    this.cache = null;
    this.cancelDirectory();
    this.changedDirectories.clear();
    this.mode = null;
    this.shardOrder = new Map();
    this.formatSig = '';
  }

  private loadLegacy(): ConvFile {
    // 用户 2026-08-23「刷新页面对话记录等十秒」：其一——每请求全量读 95MB JSON 纯属浪费，按 mtime+size 缓存。
    try {
      const st = fs.statSync(this.file);
      if (this.cache && st.mtimeMs === this.cache.mtimeMs && st.size === this.cache.size) return this.cache.data;
    } catch {
      // 文件不存在：若有合并待落盘数据（新建库首写还没落盘）→ 照样返回内存真值（绝不因盘上没有就丢读）；
      //   真没数据才回空库（缓存同步置空）。
      if (this.pending && this.cache) return this.cache.data;
      this.cache = null;
      return { users: {} };
    }
    try {
      const data = readJsonStrict<ConvFile>(this.file, { users: {} }); // RWR-D05：空文件也当损坏（绝不静默清空对话）
      try {
        const st = fs.statSync(this.file);
        this.cache = { mtimeMs: st.mtimeMs, size: st.size, data };
      } catch { this.cache = null; }
      return data;
    } catch (e) {
      // ★ 黑盒报告 BUG-20：读失败就返回空库、随后任何保存都会把损坏库**覆盖成空**——对话全丢。
      //   先把损坏件原样挪到 .corrupt-<时间戳> 留证（恢复有据），再开新账；新保存绝不再压掉证据。
      try {
        if (fs.existsSync(this.file) && fs.statSync(this.file).size > 0) {
          const dest = `${this.file}.corrupt-${Date.now()}`;
          if (!fs.existsSync(dest)) fs.copyFileSync(this.file, dest);
          log.warn('会话库已损坏，原样留证到 ' + dest + '（可人工恢复）');
        }
      } catch { /* 留证失败也不挡主流程 */ }
      log.warn('读取会话库失败，降级为空：' + (e as Error).message);
      return { users: {} };
    }
  }
  private save(d: ConvFile, touch?: { user?: string; ids?: string[]; all?: boolean; allUsers?: boolean }): void {
    if (this.mode === 'shards') {
      if (touch?.allUsers) {
        for (const u of Object.keys(d.users)) this.dirty.set(u, 'all');
      } else if (touch?.user) {
        const cur = this.dirty.get(touch.user);
        if (touch.all || cur === 'all') this.dirty.set(touch.user, 'all');
        else {
          const set = cur || new Set<string>();
          for (const id of touch.ids || []) set.add(id);
          this.dirty.set(touch.user, set);
        }
      } else {
        // 没说改了谁（不该发生）：整库标脏——宁可多写，绝不漏写
        for (const u of new Set([...Object.keys(d.users), ...this.shardOrder.keys()])) this.dirty.set(u, 'all');
      }
    }
    // 首响加速②（《智能体系统首响加速升级优化方案》主张③⑨属实·用户评审）：原先**每次** upsert/追加都同步
    //   JSON.stringify+整库落盘（真机 22.5MB·一次数十至上百毫秒占死事件循环——发送与流式期间每轮数次）。
    //   现改「内存先行、落盘合并防抖」：缓存即刻更新（读路径立刻见新值、写后读行为不变），整库序列化+写盘
    //   合并到防抖窗口一次完成（连写场景 IO 降一个量级）；防抖 400ms、连写 2s 强制落一次防饿死；
    //   崩溃窗口仅最近 ≤2s 的持久化未落盘——作业事件日志（journal 逐条同步追加）兜底、可恢复展示。
    this.cache = { mtimeMs: this.cache?.mtimeMs ?? 0, size: this.cache?.size ?? 0, data: d };
    this.pending = d;
    if (!this.pendingSince) this.pendingSince = Date.now();
    if (this.preparing) return; // 在途批次会在提交前重新读取最新内容
    if (Date.now() - this.pendingSince >= 2000) {
      void this.flushScheduled();
      return;
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flushScheduled(), 400);
    this.flushTimer.unref?.(); // 绝不拖住进程退出
  }
  /** 待落盘态（防抖合并）：pending＝最新全量库；窗口内多次写只落最新一次。 */
  private pending: ConvFile | null = null;
  private pendingSince = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private preparing: Promise<void> | null = null;
  private readonly waitingForImport = new Map<string, Set<() => void>>();

  private changedDirectories = new Set<string>();
  private directoryTimer?: NodeJS.Timeout;

  private hasImports(): boolean {
    for (const ids of this.dirty.values()) if (isImport(ids)) return true;
    return false;
  }

  private cancelDirectory(): void {
    clearTimeout(this.directoryTimer);
    this.directoryTimer = undefined;
  }

  // 每次只写一个已落盘的工作区。进程被强制结束后，其余记录仍能直接从原件补齐。
  private scheduleDirectory(): void {
    if (this.directoryTimer || !this.changedDirectories.size) return;
    this.directoryTimer = setTimeout(() => {
      this.directoryTimer = undefined;
      if (this.mode !== 'shards' || formatSignature(path.dirname(this.file)) !== this.formatSig) return;
      for (const user of this.changedDirectories) {
        if (this.dirty.has(user)) continue;
        this.changedDirectories.delete(user);
        this.publishDirectory(user);
        break;
      }
      this.scheduleDirectory();
    }, 10_000);
    this.directoryTimer.unref();
  }

  private publishDirectory(user: string): void {
    const rows = this.cache?.data.users[user];
    if (!rows || this.dirty.has(user)) return;
    try {
      checkpointDirectory(shardRoot(path.dirname(this.file)), user, rows);
      this.changedDirectories.delete(user);
    } catch (e) {
      log.warn('会话目录缓存将于下次从原件重建：' + (e as Error).message);
    }
  }

  private checkpoint(): void {
    this.flushNow();
    this.cancelDirectory();
    for (const user of this.changedDirectories) this.publishDirectory(user);
  }

  /** 显式保存、分叉和删除须等本工作区写入成功再确认。后台流式更新仍可合并。
   * 同批请求共用一次写入。其他工作区失败不应让本次请求误报失败。
   */
  async commitWorkspace(username: string): Promise<boolean> {
    if (!this.pending) return true;
    const snapshot = this.pending;
    // 其他工作区正在批量导入时，单次保存、删除无需等整个导入结束。
    const ids = this.dirty.get(username);
    if (this.mode === 'shards' && !ids) return true;
    if (ids && ids !== 'all' && ids.size <= 4 && this.preparing && this.hasImports()) {
      this.flushShardsNow(undefined, username);
    } else if (ids && isImport(ids)) {
      // 每个工作区提交完就可确认。若中途撤销或写入失败，仍在整批结束后核对待写状态。
      const waiting = this.waitingForImport.get(username) || new Set<() => void>();
      this.waitingForImport.set(username, waiting);
      let done!: () => void;
      const committed = new Promise<void>(resolve => { done = resolve; });
      waiting.add(done);
      await Promise.race([committed, this.flushScheduled()]);
      waiting.delete(done);
      if (!waiting.size) this.waitingForImport.delete(username);
    } else {
      await this.flushScheduled();
    }
    return this.cache?.data === snapshot &&
      (!this.pending || (this.mode === 'shards' && !this.dirty.has(username)));
  }

  private flushScheduled(): Promise<void> {
    if (this.preparing) return this.preparing;
    if (!this.pending) return Promise.resolve();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    // 让同一轮到达的请求先完成版本检查和内存更新，再统一提交。
    const ticket: Promise<void> = new Promise<void>(resolve => setImmediate(resolve))
      .then(() => this.writePending(ticket))
      .catch(e => { log.warn('会话后台落盘失败，保留待写数据：' + (e as Error).message); });
    this.preparing = ticket;
    return ticket;
  }

  /** 首次导入也走异步写入。分批准备文件，每次只提交一个工作区。
   * 直到提交前都不动原件。等待期间若又被修改，仍按当前内容写；关停冲刷可随时接管。 */
  private async prepareImports(ticket: Promise<void>, root: string, data: ConvFile): Promise<void> {
    const visited = new Set<string>();
    for (const [user, ids] of this.dirty) {
      if (this.preparing !== ticket) return;
      if (visited.has(user) || !isImport(ids)) continue;
      visited.add(user);
      const dir = path.join(root, shardSeg(user));
      const ready = new Map<string, { tmp: string; digest: string }>();
      try {
        // 新工作区先写空顺序表。即使预写时退出，也不留下无法确定归属的目录。
        if (!fs.existsSync(dir)) {
          const order = shardOrderWrite(dir, user, this.shardOrder.get(user) || [], data.conversationTombstones?.[user]);
          writeJsonAtomic(order.file, order.value);
        }
        const rows = data.users[user] || [];
        let next = 0;
        while (next < rows.length && this.preparing === ticket) {
          const batch: { file: string; json: string }[] = [];
          let bytes = 0;
          while (next < rows.length && batch.length < 8 && bytes < 4 * 1024 * 1024) {
            const row = rows[next++];
            if (ids !== 'all' && !ids.has(row.id)) continue;
            const file = path.join(dir, shardSeg(row.id) + '.json');
            const json = JSON.stringify(row, null, 2);
            bytes += Buffer.byteLength(json);
            batch.push({ file, json });
          }
          await Promise.all(batch.map(async ({ file, json }) => {
            const tmp = await prewrite(file, json);
            if (tmp) ready.set(file, { tmp, digest: sha256(json) });
          }));
        }
        if (this.preparing !== ticket) return;
        this.flushShardsNow((file, value) => {
          const entry = ready.get(file);
          if (!entry || entry.digest !== sha256(JSON.stringify(value, null, 2))) return writeJsonAtomic(file, value);
          renameWithRetry(entry.tmp, file);
          ready.delete(file);
        }, user);
      } catch (e) {
        log.warn('无法准备导入文件，保留待保存内容：' + (e as Error).message);
      } finally {
        await Promise.all(Array.from(ready.values(), ({ tmp }) => fs.promises.unlink(tmp).catch(() => {})));
      }
    }
  }

  /** 普通更新异步预写已有分片。关停、备份等同步冲刷可随时撤销本批。 */
  private async writePending(ticket: Promise<void>): Promise<void> {
    if (this.preparing !== ticket || !this.pending) return;
    if (this.mode !== 'shards') return this.flushNow();
    const staged = new Map<string, { tmp: string; json: string }>();
    const root = shardRoot(path.dirname(this.file));
    const data = this.pending;
    let remaining = 4 * 1024 * 1024;
    const queue: { file: string; json: string }[] = [];
    const stage = (file: string, value: unknown): boolean => {
      if (queue.length >= PREWRITE_LIMIT || remaining <= 0) return false;
      const json = JSON.stringify(value, null, 2);
      remaining -= Buffer.byteLength(json);
      if (remaining < 0) return false;
      queue.push({ file, json });
      return true;
    };
    const covered = new Set<string>();
    // 准备文件期间其他账号也可能刚发来保存请求。只补新加入的工作区，复用同一批的数量和字节上限。
    const collect = () => {
      users: for (const [user, ids] of this.dirty) {
        if (covered.has(user)) continue;
        covered.add(user);
        const prev = this.shardOrder.get(user);
        if (ids === 'all' || !prev) continue;
        const dir = path.join(root, shardSeg(user));
        const list = data.users[user] || [];
        if (prev.length !== list.length || prev[0] !== list[0]?.id) {
          const order = shardOrderWrite(dir, user, list.map(c => c.id), data.conversationTombstones?.[user]);
          if (!stage(order.file, order.value)) break;
        }
        let left = ids.size;
        for (const c of list) {
          if (!left) break;
          if (!ids.has(c.id)) continue;
          if (!stage(path.join(dir, shardSeg(c.id) + '.json'), c)) break users;
          left--;
        }
      }
    };
    try {
      if (this.hasImports()) {
        await this.prepareImports(ticket, root, data);
        if (this.preparing !== ticket || !this.pending) return;
      }
      collect();
      // 多人写入时并行准备临时文件，提交仍按原顺序，删除账始终在搬走旧记录之前写入。
      for (let i = 0; i < queue.length;) {
        const batch = queue.slice(i, i + 4);
        i += batch.length;
        await Promise.all(batch.map(async ({ file, json }) => {
          const tmp = await prewrite(file, json);
          if (tmp) staged.set(file, { tmp, json });
        }));
        if (this.preparing !== ticket) return;
        if (covered.size < this.dirty.size && queue.length < PREWRITE_LIMIT && remaining > 0) collect();
      }
      if (this.hasImports()) {
        await this.prepareImports(ticket, root, data);
        if (this.preparing !== ticket || !this.pending) return;
      }
      this.flushShardsNow((file, value) => {
        const ready = staged.get(file);
        // 加载期间可能又有编辑甚至删除。只允许逐字一致的预写文件替换目标。
        if (!ready || ready.json !== JSON.stringify(value, null, 2)) return writeJsonAtomic(file, value);
        renameWithRetry(ready.tmp, file);
        staged.delete(file);
      });
    } finally {
      if (this.preparing === ticket) this.preparing = null;
      for (const { tmp } of staged.values()) void fs.promises.unlink(tmp).catch(() => {});
    }
  }

  /** 立即把合并态落盘（关停/关键路径前调用；重入安全）。 */
  flushNow(): void {
    this.preparing = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const d = this.pending;
    if (!d) return;
    if (this.mode === 'shards') {
      this.flushShardsNow();
      return;
    }
    writeJsonAtomic(this.file, d);
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data: d };
      // ★T98 落盘计时埋点（升级方案 2026-09-04）：会话库按天记盘上真实体量——分片立项阈值（>40MB）的判据源。
      //   只记数字、绝不碰内容；record 内部自带 try/catch，永不影响落盘与缓存刷新（故排在缓存赋值之后）。
      recordConvBytes(st.size);
    } catch {
      /* 缓存留现值（比盘新·仍是正确数据） */
    }
    this.pending = null;
    this.pendingSince = 0;
  }

  /** 分片形态落盘：只写变了的会话与顺序表（X-04）。单个工作区写失败只记下、留着下次再写，绝不连累其余、绝不抛。 */
  private flushShardsNow(writePrepared?: (file: string, data: unknown) => void, onlyUser?: string): void {
    const data = this.cache?.data;
    if (!data) return;
    const appRoot = path.dirname(this.file);
    const root = shardRoot(appRoot);
    if (!hasShards(appRoot)) {
      // 全新数据根第一次落盘：格式标记先上盘（没有它，下次启动认不出这是分片库）
      writeJsonAtomic(path.join(root, '_format.json'), { format: SHARD_FORMAT, createdAt: new Date().toISOString(), from: 'fresh' });
    }
    let failed = 0;
    for (const [user, what] of [...this.dirty.entries()]) {
      if (onlyUser !== undefined && user !== onlyUser) continue;
      try {
        const r = writeUserShards(
          root, user, data.users[user] || [], what, this.shardOrder.get(user) || [],
          data.conversationTombstones?.[user] || [], writePrepared,
        );
        this.shardOrder.set(user, r.order);
        this.dirty.delete(user);
        this.waitingForImport.get(user)?.forEach(done => done());
        const rows = data.users[user] || [];
        foldOldRows(rows);
        if (r.removed > 0) this.publishDirectory(user);
        else if (rows.length > RECENT_ROWS) this.changedDirectories.add(user);
      } catch (e) {
        failed += 1;
        log.warn(`对话分片落盘失败（工作区 ${user}，留着下次再写）：${(e as Error).message}`);
      }
    }
    this.formatSig = formatSignature(appRoot);
    this.scheduleDirectory();
    if (failed || this.dirty.size) {
      this.pending = data; // 还有没写成的：保持待落盘，下一次保存 / 关停冲刷会再试
      return;
    }
    this.pending = null;
    this.pendingSince = 0;
  }

  /**
   * T94：把本库的冲刷登记进运行作用域——关停排空（drainAllScopes）时自动先冲刷再释放其余资源。
   * 与 index.ts 关停路径里的显式 flushAllConversations() 双保险（flushNow 幂等，重复调用零成本）。
   * 形参用结构类型而非 import Scope：不给 chat → core 再添一条编译期耦合（runtime-scope 的 Scope 天然满足）。
   */
  registerFlush(scope: { track(release: () => void): void }): void {
    scope.track(() => this.checkpoint());
  }

  /**
   * 内联 base64 图片 → 媒体库文件 + 同源 URL（用户 2026-08-23「刷新等十秒」根因修复）：
   * 对话消息里的生成图长期以 data:base64 内联存进会话库——真机库 95MB 中 57MB 是它；刷新一次就把整包
   * 读出来+序列化+传+前端解析。这里在**落库前**把内联图转存成媒体库文件、库里只留 URL；
   * 存量在首次 list() 时一次性迁移（先备份原库·迁移失败绝不动库）。同一次调用内按 b64 去重（同一图多处引用只存一份）。
   * 只动 data:image/ 开头的字符串，其余字段一字不碰；任一图转存失败 → 保留原内联串（绝不为瘦身丢图）。
   */
  private stripInlineImages(mediaDir: string, convs: StoredConversation[]): number {
    if (!this.media || !Array.isArray(convs)) return 0;
    const byB64 = new Map<string, string>();
    let converted = 0;
    const conv = (s: unknown): unknown => {
      if (typeof s !== 'string' || !s.startsWith('data:image/')) return s;
      const m = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/i.exec(s);
      if (!m) return s;
      const b64 = m[2];
      const hit = byB64.get(b64);
      if (hit) return hit;
      try {
        const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
        const url = this.media!.saveFileB64(mediaDir, b64, ext, 'image/' + m[1].toLowerCase());
        byB64.set(b64, url);
        converted++;
        return url;
      } catch {
        return s; // 转存失败 → 保留原内联（绝不为瘦身丢图）
      }
    };
    for (const c of convs) {
      const msgs = (c as { messages?: Array<{ images?: string[] }> }).messages;
      if (!Array.isArray(msgs)) continue;
      for (const msg of msgs) {
        if (!Array.isArray(msg.images) || !msg.images.length) continue;
        msg.images = msg.images.map((i) => conv(i) as string);
      }
    }
    return converted;
  }

  /** 落库前把会话里的内联图转存成媒体库文件（写路收口·绝不把内联图再写进库）。
   *  mediaDir＝账号媒体目录（profileDir·云端属主闸按它比 URL 段）；缺省回退 workspaceKey（桌面版无闸·两段等价）。 */
  private normalizeBeforeSave(username: string, convs: StoredConversation[], mediaDir?: string): void {
    try {
      const n = this.stripInlineImages(mediaDir || username, convs);
      if (n > 0) log.info(`会话落库：${n} 张内联图已转存媒体库（库只留同源 URL）`);
    } catch { /* 转存失败不挡保存（原样落库） */ }
  }

  /** 存量迁移：仅迁移当前请求工作区桶里的内联图（绝不用当前用户的 mediaDir 去搬其他账号的数据桶）。 */
  private migrateInlineImages(username: string, convs: StoredConversation[], mediaDir?: string): void {
    const has = convs.some((c) =>
      ((c as { messages?: Array<{ images?: string[] }> }).messages || []).some((m) =>
        Array.isArray(m.images) && m.images.some((i) => typeof i === 'string' && i.startsWith('data:image/'))));
    if (!has || !this.media) return;
    const sizeMb = (() => { try { return fs.statSync(this.file).size / 1048576; } catch { return 0; } })();
    log.info(`会话库含内联图，开始一次性迁移（用户 ${username}·当前 ${sizeMb.toFixed(0)}MB·先备份）…`);
    try {
      if (this.mode === 'shards') {
        const root = shardRoot(path.dirname(this.file));
        if (fs.existsSync(root)) copyDirSync(root, `${root}.bak-inline-images-${Date.now()}`);
      } else if (fs.existsSync(this.file) && fs.statSync(this.file).size > 0)
        fs.copyFileSync(this.file, `${this.file}.bak-inline-images-${Date.now()}`);
    } catch { /* 备份失败也不拦迁移（转存本身幂等） */ }
    try {
      const all = this.load();
      const bucket = all.users[username] || [];
      for (const c of bucket) expandConversation(c);
      const total = this.stripInlineImages(mediaDir || username, bucket);
      if (total > 0) {
        this.save(all, { user: username, all: true });
        log.info(`内联图迁移完成（用户 ${username}）：${total} 张转存媒体库`);
      }
    } catch (e) {
      log.warn('内联图迁移失败，保留原库不动：' + (e as Error).message);
    }
  }

  /** 有会话记录的全部用户名（客户项目总览用·只读）：会话库 users 键全集，最近活动在前。 */
  usernames(): string[] {
    try {
      const byUser = (this.cache?.data || this.load()).users || {};
      const last = (u: string): number => {
        const list = byUser[u] || [];
        return list.reduce((mx, c) => Math.max(mx, c?.updatedAt || 0), 0);
      };
      return Object.keys(byUser).sort((a, b) => last(b) - last(a));
    } catch {
      return [];
    }
  }

  /** 只取可见记录。首页目录、单条打开和检索不逐条修正整个工作区的消息数组。 */
  private visible(username: string): StoredConversation[] {
    const data = this.load();
    const raw = data.users[username] || [];
    const hidden = data.conversationTombstones?.[username];
    if (!hidden?.length) return raw;
    const deleted = new Set(hidden.map(t => t.id));
    const rows = raw.filter(c => !deleted.has(c.id));
    if (rows.length !== raw.length) data.users[username] = rows;
    return rows;
  }

  list(username: string, mediaDir?: string): StoredConversation[] {
    const rows = this.visible(username);
    for (const conv of rows) ensureConversationShape(conv, true);
    this.migrateInlineImages(username, rows, mediaDir);
    return rows;
  }

  /** 目录首屏保留全部置顶，普通记录按时间分页。搜索按相同游标翻页，不扫描上一页的正文。 */
  async historyPage(username: string, opts: { limit: number; cursor?: string; query?: string; include?: string; cancelled?: () => boolean }): Promise<{
    items: HistoryEntry[]; nextCursor?: string; total: number;
  }> {
    const limit = Math.max(1, Math.min(Math.floor(opts.limit) || 60, 100));
    const cursor = historyCursor(opts.cursor);
    const q = opts.query?.trim().toLowerCase();
    const items: HistoryEntry[] = [];
    if (!username || q === '') return { items, total: 0 };
    let rows = this.visible(username);
    const ordered = rows.slice().sort(compareHistory);
    let live: Map<string, StoredConversation> | undefined;
    let nextCursor: string | undefined;
    const page: HistoryEntry[] = [];
    let included: HistoryEntry | undefined;
    let deadline = performance.now() + 4;
    for (const snapshot of ordered) {
      // 单字、常见词和未建索引的记录仍要核对原文，分段让其他连接先处理。
      if (q && performance.now() >= deadline) {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (opts.cancelled?.()) return { items: [], total: 0 };
        // 同一账号的另一台设备可能刚删掉记录。继续遍历之前移除旧命中，也不再打开已删文件。
        if (this.cache?.data.users[username] !== rows) {
          rows = this.visible(username);
          live = new Map(rows.map(row => [row.id, row]));
          for (let i = page.length - 1; i >= 0; i--) {
            const current = live.get(page[i].id);
            if (!current || conversationRevision(current) !== page[i].revision) page.splice(i, 1);
          }
        }
        deadline = performance.now() + 4;
      }
      const row = live ? live.get(snapshot.id) : snapshot;
      if (!row?.id) continue;
      if (!q && row.pinned) {
        if (!cursor) items.push(conversationMeta(row));
        continue;
      }
      if (cursor && compareHistory(row, cursor) <= 0) continue;
      if (page.length < limit) {
        const hit = q ? historyMatch(row, q) : undefined;
        if (!q || hit) page.push({ ...conversationMeta(row), ...hit });
        continue;
      }
      if (!nextCursor) {
        if (q && !historyMatch(row, q)) continue;
        const last = page[page.length - 1];
        nextCursor = Buffer.from(JSON.stringify([Number(last.updatedAt) || 0, last.id])).toString('base64url');
        if (q || (cursor && !opts.include)) break;
      }
      if (row.id === opts.include) included = conversationMeta(row);
    }
    // 置顶和普通记录各自已按时间排序。直达的旧记录排在页尾，不打乱分页游标。
    items.push(...page);
    if (included) items.push(included);
    return { items, nextCursor, total: rows.length };
  }

  /**
   * 在该用户的历史会话里按关键词搜索（标题 + 消息正文）——服务端权威搜索。
   *
   * 这是**智能体「会话检索」工具**（06 篇 §四「会话检索：在历史会话里搜索」）的服务端底座：
   * 用户在对话里直接叫 AI「找找我之前跟某客户聊报价那次对话」时，由 AI 走这条查历史。
   * （用户自己在左侧栏搜索框里搜是前端本地那条；两条**口径一致**：都搜标题+正文、正文命中给一段上下文片段。）
   *
   * 只读、按用户隔离、结果有上限、绝不抛（与本存储其余方法同款防御——搜索出岔一律降级为空、不连累主流程）。
   * 顺序沿用存储的「最近在前」；标题命中与正文命中按新旧交错，最相关的近期对话自然靠前。
   */
  search(username: string, query: string, opts?: { limit?: number }): ConvSearchHit[] {
    try {
      const q = (query || '').trim().toLowerCase();
      if (!username || !q) return [];
      const limit = Math.max(1, Math.min(Math.floor(opts?.limit ?? 20), 50));
      const hits: ConvSearchHit[] = [];
      for (const c of this.visible(username)) {
        if (!c?.id) continue;
        const hit = historyMatch(c, q);
        if (hit) hits.push(hit);
        if (hits.length >= limit) break;
      }
      return hits;
    } catch (e) {
      log.warn('会话检索失败，降级为空：' + (e as Error).message);
      return [];
    }
  }

  /**
   * 会话记忆·自动召回（06 篇 §四「会话检索」的"让 AI 也会翻历史"那一面）：
   * 当用户这句话在**指名回忆过去**（带"上次/之前/记得…"等信号）时，据其中有辨识度的片段，
   * 从他自己的历史会话里捞出最可能相关的一两条，供轮前注入——像已有的**自动用记忆/知识库**那样。
   *
   * 「最稳的方式」＝**高精度优先**：没有回忆信号一律不召回（普通提问零召回、零体验回归）；
   * 复用与 search 同一套标题/正文匹配（同一逻辑只留一处）；**排除当前这条会话**（别把自己翻出来）；
   * 命中按「片段越长越具体」→「越近」排序取前若干；只读、按用户隔离、有上限、绝不抛。
   *
   * 注：本版按关键词片段召回（离线、可测、无新增风险通道）；「换个说法也召回」的向量级相关度是后续可选增强。
   */
  recall(username: string, message: string, opts?: { excludeId?: string; limit?: number }): ConvSearchHit[] {
    try {
      const msg = (message || '').trim();
      if (!username || !msg) return [];
      if (!RECALL_CUE.test(msg)) return []; // 高精度闸：只有"在回忆过去"才召回
      const grams = extractRecallGrams(msg);
      if (!grams.length) return [];
      const excludeId = opts?.excludeId;
      const limit = Math.max(1, Math.min(Math.floor(opts?.limit ?? 2), 5));
      const scored: Array<{ hit: ConvSearchHit; len: number; updatedAt: number }> = [];
      // 按最新时间先查。已够条数后，旧记录须匹配更长的词才可能进入结果。
      const rows = this.visible(username).slice().sort((a, b) => b.updatedAt - a.updatedAt);
      for (const c of rows) {
        if (!c?.id || c.id === excludeId) continue;
        const floor = scored.length === limit ? scored[limit - 1].len : 1;
        if (floor >= grams[0].length) break;
        const title = c.title || '';
        const titleLc = title.toLowerCase();
        let bestLen = 0;
        let where: 'title' | 'content' = 'title';
        let snippet = '';
        // 标题＝主题摘要，命中最可信，优先看标题（取命中的最长片段）。
        for (const g of grams) if (g.length > bestLen && titleLc.includes(g)) { bestLen = g.length; where = 'title'; }
        // 标题没命中才扫正文；命中就截一小段上下文（"凭什么翻出这条"一眼可辨）。
        if (!bestLen && grams.some(g => g.length > floor && mayContain(c, g))) {
          for (const text of searchText(c)) {
            if (bestLen === grams[0].length) break;
            const lc = text.toLowerCase();
            for (const g of grams) {
              if (g.length > bestLen) {
                const idx = lc.indexOf(g);
                if (idx >= 0) {
                  bestLen = g.length;
                  where = 'content';
                  const start = Math.max(0, idx - 24);
                  const end = Math.min(text.length, idx + g.length + 40);
                  snippet =
                    (start > 0 ? '…' : '') +
                    text.slice(start, end).replace(/\s+/g, ' ').trim() +
                    (end < text.length ? '…' : '');
                }
              }
            }
          }
        }
        if (bestLen > floor) {
          scored.push({
            hit: { id: c.id, title, updatedAt: c.updatedAt, pinned: c.pinned, where, snippet: where === 'content' ? snippet : undefined },
            len: bestLen,
            updatedAt: c.updatedAt,
          });
          scored.sort((a, b) => b.len - a.len || b.updatedAt - a.updatedAt);
          if (scored.length > limit) scored.pop();
        }
      }
      return scored.slice(0, limit).map((s) => s.hit);
    } catch (e) {
      log.warn('会话召回失败，降级为空：' + (e as Error).message);
      return [];
    }
  }

  private assertUpsertPrecondition(
    d: ConvFile,
    username: string,
    convId: string,
    options?: ConversationWriteOptions,
  ): { prev: StoredConversation | undefined; currentRevision: number } {
    const prev = (d.users[username] || []).find((c) => c?.id === convId);
    const tombstone = (d.conversationTombstones?.[username] || []).find((t) => t.id === convId);
    if (tombstone) {
      const currentRevision = isRevision(tombstone.revision) ? tombstone.revision : 0;
      if (options?.requirePrecondition && options.expectedRevision === undefined) {
        throw new ConversationRevisionError(428, 'CONVERSATION_PRECONDITION_REQUIRED', convId, currentRevision, true);
      }
      throw new ConversationRevisionError(409, 'CONVERSATION_REVISION_CONFLICT', convId, currentRevision, true);
    }
    const currentRevision = conversationRevision(prev);
    if (prev && options?.requirePrecondition && options.expectedRevision === undefined) {
      throw new ConversationRevisionError(428, 'CONVERSATION_PRECONDITION_REQUIRED', convId, currentRevision);
    }
    if (options?.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
      if (prev) ensureConversationShape(prev, true);
      throw new ConversationRevisionError(409, 'CONVERSATION_REVISION_CONFLICT', convId, currentRevision, false, prev);
    }
    return { prev, currentRevision };
  }

  /** 整批仍逐条合并；带前置条件时先在同一个同步存储临界区校验完整批，任何冲突都不写半批。 */
  replaceAll(
    username: string,
    convs: StoredConversation[],
    mediaDir?: string,
    options?: ConversationReplaceAllOptions,
  ): ConversationWriteResult[] {
    if (!username) return [];
    const list = Array.isArray(convs) ? convs : [];
    if (options) {
      const d = this.load();
      const seen = new Set<string>();
      for (const conv of list) {
        if (!conv?.id) continue;
        const { prev, currentRevision } = this.assertUpsertPrecondition(d, username, conv.id, {
          expectedRevision: options.expectedRevisions?.[conv.id],
          requirePrecondition: options.requirePrecondition,
        });
        if (seen.has(conv.id)) {
          throw new ConversationRevisionError(409, 'CONVERSATION_REVISION_CONFLICT', conv.id, currentRevision, false, prev);
        }
        seen.add(conv.id);
      }
    }
    const written: ConversationWriteResult[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      let result: ConversationWriteResult | undefined;
      if (options) {
        result = this.upsert(username, list[i], mediaDir, {
          expectedRevision: options.expectedRevisions?.[list[i].id],
          requirePrecondition: options.requirePrecondition,
        });
      } else {
        result = this.upsert(username, list[i], mediaDir);
      }
      if (result) written.unshift(result);
    }
    return written;
  }

  /** 新增/更新一条会话（按 id）；revision 校验与实际替换在此同步完成，路由先读后写不能替代它。 */
  upsert(
    username: string,
    conv: StoredConversation,
    mediaDir?: string,
    options?: ConversationWriteOptions,
  ): ConversationWriteResult | undefined {
    if (!username || !conv?.id) return undefined;
    const d = this.load();
    const { prev, currentRevision } = this.assertUpsertPrecondition(d, username, conv.id, options);
    if (prev) ensureConversationShape(prev, true);
    const hasMessages = Array.isArray(conv.messages);
    const next: StoredConversation = {
      ...conv,
      messages: hasMessages ? conv.messages.map((m) => ({ ...m })) : (prev?.messages || []),
      messageTombstones: normalizeMessageTombstones([...(prev?.messageTombstones || []), ...(conv.messageTombstones || [])]),
    };
    if (hasMessages) {
      alignIncomingMessageIds(prev?.messages || [], next.messages);
      ensureMessageIds(next, false);
      const tombstones = normalizeMessageTombstones(prev?.messageTombstones);
      next.messages = next.messages.filter((m) => !isMessageTombstoned(m, tombstones));
      const dropped = serverOnlyMessages(prev?.messages, next.messages);
      if (dropped.length) {
        log.warn(`会话写入：${dropped.length} 条服务端消息按本次整量保存记为显式删除并留下 tombstone（conv=${conv.id.slice(0, 8)}…）`);
      }
      this.keepServerAssistantContent(d.users[username] || [], next); // ★T115：PUT 绝不把服务端已落库的正文/产物冲成空
      recordMessageDeletions(next, prev?.messages || [], Date.now());
    }
    ensureConversationShape(next, false);
    next.revision = prev ? currentRevision + 1 : 1;
    this.normalizeBeforeSave(username, [next], mediaDir); // 写路收口：内联图转存媒体库
    const list = d.users[username] || [];
    const rest = prev ? list.filter((c) => c.id !== conv.id) : list;
    d.users[username] = [next, ...rest];
    this.save(d, { user: username, ids: [conv.id] });
    return { id: conv.id, revision: next.revision };
  }

  /**
   * ★T115（2026-09-05）：前端 PUT 上来的助手消息，若服务端已经权威落库过更全的一份（作业收尾写的），
   * 就地把正文与产物**补齐**——用户关页前那条可能只落了个空壳，直接覆盖等于把已生成的结果丢掉。
   * 只补「本地这一版里存在」的那几条（按 jobId 优先、退回同 at）：**绝不把本地已删掉的消息复活**
   * （用户点「重新生成」删掉失败那条就该消失）；带空数组＝有意清空，照旧生效。绝不抛。
   */

  private keepServerAssistantContent(list: StoredConversation[], conv: StoredConversation): void {
    const prev = list.find((c) => c?.id === conv.id);
    if (!prev?.messages?.length) return;
    const byJob = new Map<string, StoredMessage>();
    for (const m of prev.messages) if (m?.jobId) byJob.set(m.jobId, m);
    for (const m of conv.messages) {
      if (m?.role !== 'assistant') continue;
      const srv = (m.jobId && byJob.get(m.jobId))
        || prev.messages.find((x) => x.role === 'assistant' && !!x.at && x.at === m.at && !(x.jobId && m.jobId));
      if (!srv) continue;
      if (srv.replyModel) m.replyModel = { ...srv.replyModel };
      if ((srv.content || '').length > (m.content || '').length) m.content = srv.content;
      if (!m.images?.length && srv.images?.length) m.images = [...srv.images];
      if (!m.videos?.length && srv.videos?.length) m.videos = [...srv.videos];
      if (!m.docs?.length && srv.docs?.length) m.docs = srv.docs.map((x) => ({ ...x }));
      if (!m.jobId && srv.jobId) m.jobId = srv.jobId;

      // 2026-10-19（P1-4 兜底③）：**计划终态绝不回退**——服务端已收口（有 endedAt）的那份，
      //   绝不被前端手里仍是 doing/pending 的旧快照覆盖回去（真机见过落库里停在 doing 的计划卡）。
      //   只认「服务端有 endedAt」这一种确定已收口的情形；服务端没 endedAt 就照旧以本地为准（不猜）。
      try {
        if (srv.codingPlanEndedAt && Array.isArray(srv.codingPlan) && srv.codingPlan.length) {
          const OPEN = new Set(['doing', 'pending']);
          const merged = Array.isArray(m.codingPlan) ? [...m.codingPlan] : [];
          for (let i = 0; i < srv.codingPlan.length; i++) {
            const sv = srv.codingPlan[i];
            const lc = merged[i];
            if (!sv) continue;
            if (!lc) { merged[i] = { ...sv }; continue; }
            if (OPEN.has(String(lc.status)) && !OPEN.has(String(sv.status))) {
              merged[i] = { ...lc, status: sv.status, ...(sv.note ? { note: sv.note } : {}) };
            }
          }
          m.codingPlan = merged;
          if (!m.codingPlanEndedAt) m.codingPlanEndedAt = srv.codingPlanEndedAt;
        }
      } catch { /* 计划合并不是关键路径：失败就按本地那份走，绝不连累保存 */ }
    }
  }

  /** 取单条会话全量（含消息体；不存在→undefined）。T55 懒加载：前端打开会话时按需取这一条。 */
  getOne(username: string, convId: string, mediaDir?: string): StoredConversation | undefined {
    if (!username || !convId) return undefined;
    const conv = this.visible(username).find((c) => c?.id === convId);
    if (conv) {
      ensureConversationShape(conv, true);
      this.migrateInlineImages(username, [conv], mediaDir);
    }
    return conv;
  }

  /** 取某会话的标题（不存在→undefined）；供定时任务回投时给「送到了哪条对话」的提示用。 */
  titleOf(username: string, convId: string): string | undefined {
    if (!username || !convId) return undefined;
    return (this.load().users[username] || []).find((c) => c.id === convId)?.title;
  }

  /** 后台追加始终基于存储里的当前版本同步完成；已删会话或消息只跳过，不被迟到的写入复活。 */
  appendMessage(
    username: string,
    convId: string,
    msg: StoredMessage,
    opts?: { createTitle?: string; leadUser?: StoredMessage },
  ): ConversationAppendResult | undefined {
    try {
      if (!username || !convId || !msg) return undefined;
      const d = this.load();
      const conversationTombstone = (d.conversationTombstones?.[username] || []).find((t) => t.id === convId);
      if (conversationTombstone) {
        return { id: convId, revision: conversationRevision(conversationTombstone), skipped: 'conversation-deleted' };
      }
      const list = d.users[username] || [];
      const existing = list.find((c) => c.id === convId);
      if (existing) {
        ensureConversationShape(existing, true);
        const currentRevision = conversationRevision(existing);
        const tombstones = normalizeMessageTombstones(existing.messageTombstones);
        const incoming = { ...msg };
        if (isMessageTombstoned(incoming, tombstones)) {
          return { id: convId, revision: currentRevision, skipped: 'message-deleted' };
        }
        const msgs = existing.messages;
        // 同 jobId 就地升级；只有不带 jobId 的老后台写入才退回「末条同角色同时刻」去重。
        const sameJob = incoming.jobId ? msgs.find((m) => m.role === incoming.role && m.jobId === incoming.jobId) : undefined;
        const last = msgs[msgs.length - 1];
        const sameSlot = !sameJob && !incoming.jobId && last && last.role === incoming.role && (last.at || 0) === (incoming.at || 0) ? last : undefined;
        const hit = sameJob || sameSlot;
        const lead = opts?.leadUser;
        const leadExists = !lead || (lead.id
          ? msgs.some((m) => m.id === lead.id)
          : msgs.some((m) => m.role === lead.role && (m.at || 0) === (lead.at || 0) && (m.content || '') === (lead.content || '')));
        if (lead && !leadExists && !isMessageTombstoned(lead, tombstones)) {
          msgs.splice(hit ? msgs.indexOf(hit) : msgs.length, 0, { ...lead });
          ensureMessageIds(existing, false);
        } else if (sameJob && jobMessageRecorded(sameJob, incoming)) {
          // 淘汰已送达作业时会再次确认。不能把旧对话提到列表头，也不能制造无意义的版本冲突。
          return { id: convId, revision: currentRevision };
        }
        if (hit) {
          if ((incoming.content || '').length >= (hit.content || '').length) hit.content = incoming.content;
          const union = (a?: string[], b?: string[]): string[] | undefined => {
            const merged = [...new Set([...(a || []), ...(b || [])])];
            return merged.length ? merged : undefined;
          };
          hit.images = union(hit.images, incoming.images);
          hit.videos = union(hit.videos, incoming.videos);
          if (incoming.docs?.length) {
            const seen = new Set((hit.docs || []).map((doc) => doc.url));
            hit.docs = [...(hit.docs || []), ...incoming.docs.filter((doc) => doc.url && !seen.has(doc.url))];
          }
          const sources = jobSourcePatch(hit, incoming);
          if (sources) Object.assign(hit, sources);
          if (incoming.replyModel) hit.replyModel = { ...incoming.replyModel };
          if (!hit.jobId && incoming.jobId) hit.jobId = incoming.jobId;
          if (!hit.at && incoming.at) hit.at = incoming.at;
        } else {
          msgs.push(incoming);
          ensureMessageIds(existing, false);
        }
        existing.revision = currentRevision + 1;
        existing.updatedAt = Date.now();
        d.users[username] = [existing, ...list.filter((c) => c.id !== convId)];
        this.save(d, { user: username, ids: [convId] });
        return { id: convId, revision: existing.revision };
      }
      const conv: StoredConversation = {
        id: convId,
        title: (opts?.createTitle || '定时任务').slice(0, 60),
        updatedAt: Date.now(),
        revision: 1,
        messages: opts?.leadUser ? [{ ...opts.leadUser }, { ...msg }] : [{ ...msg }],
      };
      ensureConversationShape(conv, false);
      d.users[username] = [conv, ...list];
      this.save(d, { user: username, ids: [convId] });
      return { id: convId, revision: 1 };
    } catch (e) {
      log.warn('会话追加消息失败（不影响任务归档）：' + (e as Error).message);
      return undefined;
    }
  }

  /** 关键交付专用：冲刷后从磁盘回读，确认消息真实存在；显式删除同样视为已解决。 */
  appendMessageDurable(
    username: string,
    convId: string,
    msg: StoredMessage,
    opts?: { createTitle?: string; leadUser?: StoredMessage },
  ): boolean {
    try {
      const result = this.appendMessage(username, convId, msg, opts);
      if (!result) return false;
      if (result.skipped) return true;
      if (this.mode === 'shards') {
        // 任务完成时只需确认所属工作区，避免把别人的大批量导入改成同步写入。
        if (this.dirty.has(username)) this.flushShardsNow(undefined, username);
        if (this.dirty.has(username)) return false;
      } else {
        this.flushNow();
        if (this.pending) return false;
      }
      let persisted: StoredConversation | undefined;
      if (this.mode === 'legacy') {
        const data = readJsonStrict<ConvFile>(this.file, { users: {} });
        persisted = (data.users[username] || []).find((c) => c.id === convId);
      } else {
        const appRoot = path.dirname(this.file);
        if (!hasShards(appRoot)) return false;
        persisted = readConversationShard<StoredConversation>(shardRoot(appRoot), username, convId);
      }
      return !!persisted?.messages.some((m) => (msg.jobId ? jobMessageRecorded(m, msg) : m.role === msg.role && (m.at || 0) === (msg.at || 0) && m.content === msg.content));
    } catch (e) {
      log.warn('关键会话交付落盘确认失败：' + (e as Error).message);
      return false;
    }
  }

  /** 删除若干会话（按 id），并把下一 revision 与删除时刻留在工作区删除账里。 */
  remove(username: string, ids: string[]): ConversationWriteResult[] {
    if (!username || !ids?.length) return [];
    const set = new Set(ids);
    const d = this.load();
    const list = d.users[username];
    if (!list) return [];
    const removed = list.filter((c) => set.has(c.id));
    if (!removed.length) return [];
    const deletedAt = Date.now();
    const tombstones = [...(d.conversationTombstones?.[username] || [])];
    const written: ConversationWriteResult[] = [];
    for (const conv of removed) {
      const revision = conversationRevision(conv) + 1;
      const hit = tombstones.find((t) => t.id === conv.id);
      if (hit) {
        hit.revision = Math.max(isRevision(hit.revision) ? hit.revision : 0, revision);
        hit.deletedAt = Math.max(hit.deletedAt || 0, deletedAt);
      } else {
        tombstones.push({ id: conv.id, revision, deletedAt });
      }
      written.push({ id: conv.id, revision });
    }
    d.conversationTombstones = { ...(d.conversationTombstones || {}), [username]: tombstones };
    d.users[username] = list.filter((c) => !set.has(c.id));
    this.save(d, { user: username, ids: [] });
    return written;
  }

  /** 收集将要删除的对话中的媒体。单独预览时排除同一工作区的留存引用。
   * 删除请求只在记账成功后做一次全库核对，以免阻塞其他账号或错过刚写入的引用。 */
  mediaUrlsToPurge(username: string, ids: string[], mode: 'preview' | 'candidates' = 'preview'): string[] {
    try {
      if (!username || !ids?.length) return [];
      const list = this.load().users[username];
      if (!list) return [];
      const selected = new Set(ids);
      const urls = new Map<string, string>();
      for (const url of conversationMediaUrls({ [username]: list.filter(c => selected.has(c.id)) })) {
        const key = mediaReferenceKey(url);
        if (key) urls.set(key, url);
      }
      if (urls.size && mode === 'preview') {
        for (const url of conversationMediaUrls({ [username]: list.filter(c => !selected.has(c.id)) })) urls.delete(mediaReferenceKey(url) ?? '');
      }
      return [...urls.values()];
    } catch (e) {
      log.warn('无法核对待删会话，本次保留媒体：' + (e as Error).message);
      return [];
    }
  }

  /** 删会话后复核每个工作区。分段让出事件循环，期间有新写入或数据恢复就保留文件。
   * 删除回调与最后一次校验之间不得插入异步等待。读取失败也不能把未知当成未引用。 */
  async purgeUnusedMedia(urls: string[], remove: (url: string) => boolean): Promise<number> {
    if (!urls.length) return 0;
    let purged = 0;
    try {
      const users = this.load().users;
      const snapshot = this.cache;
      const unused = new Map(urls.map(url => [mediaReferenceKey(url), url]));
      unused.delete(undefined);
      let deadline = performance.now() + 4;
      for (const [key, rows] of Object.entries(users)) {
        for (const row of rows) {
          for (const url of conversationMediaUrls({ [key]: [row] })) unused.delete(mediaReferenceKey(url));
          if (!unused.size) return 0;
          if (performance.now() >= deadline) {
            await new Promise<void>(resolve => setImmediate(resolve));
            if (this.cache !== snapshot) return 0;
            deadline = performance.now() + 4;
          }
        }
      }
      if (!snapshot || this.cache !== snapshot || this.pending) return 0;
      for (const url of unused.values()) {
        try {
          if (remove(url)) purged++;
        } catch { /* 单个文件失败不影响其他文件和会话删除 */ }
      }
    } catch (e) {
      log.warn('无法核对留存对话，本次保留媒体：' + (e as Error).message);
    }
    return purged;
  }

  /**
   * 全部用户、全部会话的 id（只读·垃圾清理用）：用来判定「已删对话残留的引擎工作区」。
   * 读不出 → 空数组（调用方据此一律不判，宁可不报也不误报）。
   */
  allIds(includeJournals = false): string[] {
    try {
      const users = this.load().users || {};
      const out: string[] = [];
      for (const [key, list] of Object.entries(users)) {
        for (const c of list || []) {
          if (!c?.id) continue;
          out.push(String(c.id));
          if (includeJournals) out.push(journalName(key, String(c.id)), journalName(undefined, String(c.id)));
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** 预览时只传数据目录给扫描线程，实际删除前仍在当前线程严格复查。 */
  allMediaUrlsForCleanup(defer?: (root: string) => void): string[] {
    if (defer && this.hasImports()) throw new Error('正在批量保存对话，稍后再核对媒体引用');
    this.flushNow();
    if (this.pending) throw new Error('尚有对话未能写入，无法核对全部媒体引用');
    const root = path.dirname(this.file);
    if (defer) {
      defer(root);
      return [];
    }
    return conversationReferences(root);
  }

  // —— ★工作区（workspace/conv-*）孤儿清理（2026-08-30 真机体检：1949 个对话工作区目录只增不减——
  //    删除会话此前已连带清媒体引用与事件日志，唯独漏了工作区）——
  /** 与 engine-run.conversationWorkspaceRoot 同一口径的会话号安全化（目录名 conv-<safe(id)>·同一逻辑只留一处：
   *  这里必须本地复刻是因为清理要「按库里的 id 正向算 safe 名」做集合比对（原 id 含特殊字符时反推不回来）。 */
  static workspaceSeg(convId: string, workspaceKey?: string): string {
    return conversationScope(workspaceKey, convId) || String(convId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  }

  workspacePath(convId: string, workspaceKey?: string): string | null {
    const safe = ConversationStore.workspaceSeg(convId, workspaceKey);
    return safe ? path.join(path.dirname(this.file), 'workspace', 'conv-' + safe) : null;
  }

  /** 删除会话时连带清它的工作区（尽力而为：清不掉绝不拦删除——与 journals/媒体引用同一道理）。 */
  purgeWorkspaceOf(convId: string, workspaceKey?: string): void {
    const folder = this.workspacePath(convId, workspaceKey);
    if (!folder) return;
    try {
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      /* 工作区清理绝不连累删除会话本身 */
    }
  }

  /** 启动期清「会话库确认已不存在」的孤儿工作区（异步·不拖慢启动）。
   *  安全三重闸：①目录名必须在「库里全部会话 id 的 safe 名」集合之外（对话还在的绝不动）；
   *  ②mtime 早于 7 天前（防任何「先建目录后落库」的竞态窗口）；③只动 workspace/conv-* 形态的目录。
   *  与删媒体/删日志同口径：对话已删＝其工作区（引擎 FS 根的中间产物/断点）即垃圾。 */
  async purgeOrphanWorkspaces(maxAgeDays = 7): Promise<number> {
    try {
      const wsRoot = path.join(path.dirname(this.file), 'workspace');
      let names: string[];
      try {
        names = fs.readdirSync(wsRoot);
      } catch {
        return 0; // 工作区还不存在＝没有孤儿
      }
      const alive = new Set<string>();
      for (const [key, list] of Object.entries(this.load().users)) {
        for (const c of list || []) {
          if (!c?.id) continue;
          // 旧工作区可能属于多个同号对话，只保留，不自动合并或复制。
          alive.add(ConversationStore.workspaceSeg(String(c.id)));
          alive.add(ConversationStore.workspaceSeg(String(c.id), key));
        }
      }
      const cutoff = Date.now() - maxAgeDays * 86400000;
      let removed = 0;
      for (const name of names) {
        if (!name.startsWith('conv-')) continue;
        const seg = name.slice(5);
        if (alive.has(seg)) continue;
        const fp = path.join(wsRoot, name);
        try {
          const st = fs.statSync(fp);
          if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
          fs.rmSync(fp, { recursive: true, force: true });
          removed += 1;
        } catch {
          /* 单个失败不连累整轮 */
        }
      }
      if (removed > 0) log.info(`已清理 ${removed} 个已删会话的残留工作区（孤儿目录·7 天缓冲）`);
      return removed;
    } catch (e) {
      log.warn('孤儿工作区清理失败（不影响启动）：' + (e as Error).message);
      return 0;
    }
  }

  /** ★上传附件落盘残留清理（2026-08-30 真机体检：workspace/_pending_uploads 积了 7153 个文件、81MB、只增不减）。
   * 引擎把上传附件按内容指纹幂等落盘到这里，供「按名兜回」（用户说"读我刚传的文档"时按名找到磁盘真身）与
   * 历史轮次上传清单（convmirror/fileread/doctools 三处消费）——是**副本**（原件始终在用户电脑/微信里），
   * 但副本永不过期＝无界增长。清超 30 天的：30 天内"读我之前传的 X"照常兜回，更早的副本兜回场景已消散、
   * 对话里仍有 dataUrl/已抽取文字兜底。与孤儿工作区/转写分段同一启动期尽力清理模式，失败绝不影响启动。 */
  async purgeStalePendingUploads(maxAgeDays = 30): Promise<number> {
    try {
      const dir = path.join(path.dirname(this.file), 'workspace', '_pending_uploads');
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return 0; // 目录不存在＝没残留
      }
      const cutoff = Date.now() - maxAgeDays * 86400000;
      let removed = 0;
      let bytes = 0;
      for (const name of names) {
        const fp = path.join(dir, name);
        try {
          const st = fs.statSync(fp);
          if (!st.isFile() || st.mtimeMs > cutoff) continue;
          bytes += st.size;
          fs.unlinkSync(fp);
          removed += 1;
        } catch {
          /* 单个失败不连累整轮 */
        }
      }
      if (removed > 0) log.info(`已清理 ${removed} 个超过 ${maxAgeDays} 天的上传附件副本（约 ${(bytes / 1048576).toFixed(1)} MB·原件仍在用户处，30 天内照常按名兜回）`);
      return removed;
    } catch (e) {
      log.warn('上传残留清理失败（不影响启动）：' + (e as Error).message);
      return 0;
    }
  }
}

/** 2026-10-20（可观测性·不改行为）：PUT 会整表替换——若服务端有一条带 jobId 的助手消息、本地这版没有，
 *  它就会在这一刻消失（典型场景：另一个标签页/定时任务刚写进服务端，这个标签页还拿着旧列表）。
 *  按既有决定**不自动复活**（用户点「重新生成」删掉的那条就该消失，二者从数据上分不开），
 *  但也不能悄悄丢：交给调用方记一行 warn，让这类丢失**可被数出来**。 */
export function serverOnlyMessages(prev: StoredMessage[] | undefined, next: StoredMessage[] | undefined): StoredMessage[] {
  // 没有「新列表」＝这是元数据级更新（改名/置顶），什么都没被替换掉，不算丢失。
  if (!Array.isArray(next)) return [];
  const have = new Set<string>();
  for (const m of next || []) if (m?.jobId) have.add(String(m.jobId));
  const out: StoredMessage[] = [];
  for (const m of prev || []) if (m?.role === 'assistant' && m?.jobId && !have.has(String(m.jobId))) out.push(m);
  return out;
}
