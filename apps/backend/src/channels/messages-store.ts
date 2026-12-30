import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { resolveAppDataRoot } from '../config/paths.js';
import { readReferenceJson, referenceArray, referenceObject, referenceUrl } from '../cleanup/reference-store.js';

/**
 * 外部通道「对话记录」存储（任务A）：把每个通道的收发文本落盘，供前端「对话记录」按钮查看。
 *
 * 边界铁律：
 *  - **只存对话文本**（direction/text/ts/fromName），绝不存 token / context_token / 任何凭据。
 *  - 按用户隔离（username→channelId→消息数组），防串号。
 *  - 每通道滚动上限 300 条，超出删最旧——避免无界增长。
 *  - 原子写盘（临时文件 + rename），半写崩溃不破坏原文件，与 channels.json 同款写法。
 *  - 落盘 ~/.owlagent/app/channel-messages.json（非机密：不加密、普通权限）。
 */

export type ChannelMessageDirection = 'in' | 'out';

export interface ChannelMessage {
  id: string;
  direction: ChannelMessageDirection;
  text: string;
  ts: number;
  /** 仅收到的消息带：发送者脱敏 id（safeId），便于在列表里区分来源。 */
  fromName?: string;
  /** 产物类型：缺省/'text'＝纯文本气泡；'image'＝展示图片；'file'＝文档卡片（可查看下载）。 */
  kind?: 'text' | 'image' | 'file';
  /** 产物的同源相对 URL（/api/media/...），前端 <img>/<a> 直接引用；仅 image/file 带。 */
  url?: string;
  /** 文件原始名（file 类型用，作下载文件名与卡片标题）。 */
  fileName?: string;
  /** 产物 MIME，便于前端按类型处理（可选）。 */
  mime?: string;
  /** ★T144·自家产物正文（out+kind=file 才有）：引擎出文件时随事件带回的成品正文（去 Markdown 记号）。
   *  用途＝下一轮「把刚才那份文档做成 PPT」时直接拼进历史文本块，让通道里的模型看得见自己刚做的东西
   *  （外部通道 allow_fs_read 恒 false，没有 read_file 可用）。老记录无此字段＝零影响，自动走读盘兜底。
   *  只给模型当上下文用，前端不展示（不是给人读的）。 */
  extractedText?: string;
  /** 正文被截断（引擎侧按环境上限截、或本库按 MAX_EXTRACTED_TEXT 截）：回挂改走读盘抽全文（拿到的更多）。 */
  extractedTruncated?: boolean;
  /** ★过程可见（2026-08-27·用户「外部通道要有对话窗口的全部能力」）：本条回复的运行过程包——
   *  深度思考全文 think / 工具调用轨迹 toolCalls / 运行阶段 statuses / 本轮自动应用与新建的技能 skills / MCP 状态 mcpStatus。
   *  仅 out 方向新消息带（老记录无此字段＝零影响）；外部 IM 里仍只发纯文本，富过程只在 OwlAgent 窗口展示。 */
  envelope?: {
    think?: string;
    toolCalls?: Array<{ name: string; args?: unknown; summary?: string }>;
    statuses?: string[];
    skills?: Array<{ name?: string; prompt?: string; category?: string; description?: string }>;
    mcpStatus?: Array<{ id?: string; ok?: boolean; toolCount?: number; error?: string }>;
    /** ★依据来源（2026-08-29 第十三轮·模块H）：本轮真注入的本地检索来源（mem/kb-own|kb-shared/skill）。 */
    sources?: Array<{ source: string; ref: string; score?: number; title?: string; note?: string }>;
    /** ★极简角标（2026-08-29）：极简态发出的回复标识。 */
    minimal?: boolean;
    /** ★错误差异化（第十三轮 → T147 扩容）：错误类别单源＝gateway-common.ChannelErrorKind（前端指引行按它选句）。 */
    errorKind?: 'no-model' | 'relogin' | 'vision-reject' | 'network' | 'engine-crash' | 'other';
    /** ★T147：原始错误全文（截 2000 字）——只在网页端「详情」里给管理员看，绝不发去 IM。 */
    rawError?: string;
    /** ★方案选择卡（2026-08-29 第十六轮·propose_plans）：编号方案点选即答（网页端点选/IM 端打数字同语义）。 */
    plans?: { question?: string; steps: Array<{ question?: string; items: Array<{ title: string; detail?: string }>; recommended?: number }> };
    /** ★任务计划卡（2026-08-29 第二十一轮·coding_plan）：步骤打勾卡快照（与主对话任务工作台同款观感）。 */
    codingPlan?: { kind?: string; steps: Array<{ text: string; status: string; note?: string }> };
  };
  /** ★回复反馈（2026-08-28·与主对话同款·13 篇五）：👍/👎 + 踩的可选原因；随消息持久化、按用户隔离。 */
  feedback?: { rating: 'up' | 'down'; reason?: string; at: number };
}

/** 每通道保留的最大条数（超出从头删最旧）。 */
const MAX_PER_CHANNEL = 300;
/** 单条文本落盘上限：极长正文截断，防单条撑爆文件。 */
const MAX_TEXT = 8000;
/** ★T144·随产物落库的成品正文上限：本库是热点（每条 append 全库读改写、前端轮询整库解析），
 *  6 万字正文 ×300 条会把它撑成十几 MB＝把 2026-08-30 刚做好的 mtime+size 读缓存优化吃掉。
 *  超出这个数只是**不进这份 JSON**，全文一个字没丢：文件本体还在媒体库（垃圾清理的引用护栏保着），
 *  回挂时读盘交引擎 attachops 抽全文（内联上限 20 万字、再超落盘指路）——降级方向是「拿到更多」。 */
export const MAX_EXTRACTED_TEXT = 20000;

interface UserMessages {
  /** channelId → 该通道的消息数组（按时间追加）。 */
  channels: Record<string, ChannelMessage[]>;
}
interface MessagesFile {
  users: Record<string, UserMessages>;
}

function emptyUser(): UserMessages {
  return { channels: {} };
}

export class ChannelMessagesStore {
  private readonly file: string;
  /** mtime+size 读缓存（2026-08-30·与 ConversationStore 同款已验优化）：外部通道窗口开着时前端轮询
   *  list() 每秒级全量读+解析整库（真机 836KB 起步、随历史缓涨）——文件真变（mtime/size）才重读解析，
   *  轮询读归零。跨实例安全：缓存键是真 stat 值，别人写了盘、本实例下次 stat 对不上必重读。 */
  private cache: { mtimeMs: number; size: number; data: MessagesFile } | null = null;

  constructor(appDataRoot?: string) {
    this.file = path.join(appDataRoot ?? resolveAppDataRoot(), 'channel-messages.json');
  }

  private load(): MessagesFile {
    try {
      const st = fs.statSync(this.file);
      if (this.cache && st.mtimeMs === this.cache.mtimeMs && st.size === this.cache.size) return this.cache.data;
    } catch {
      /* 文件不存在：走 readJsonSafe 回空库 */
    }
    const data = readJsonSafe<MessagesFile>(this.file, { users: {} });
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data };
    } catch {
      this.cache = null;
    }
    return data;
  }
  private save(d: MessagesFile): void {
    writeJsonAtomic(this.file, d);
    // 写后用真实 stat 刷新缓存（写后读零重读；stat 失败则弃缓存下次重读，绝不给旧值）
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data: d };
    } catch {
      this.cache = null;
    }
  }

  /** 追加一条消息（自动滚动裁剪到上限）。text 为空则忽略，避免落空记录。 */
  append(username: string, channelId: string, msg: ChannelMessage): void {
    if (!username || !channelId) return;
    const text = typeof msg.text === 'string' ? msg.text.slice(0, MAX_TEXT) : '';
    if (!text.trim()) return;
    const d = this.load();
    const u = (d.users[username] ||= emptyUser());
    const arr = (u.channels[channelId] ||= []);
    arr.push({
      id: msg.id,
      direction: msg.direction === 'out' ? 'out' : 'in',
      text,
      ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
      ...(msg.fromName ? { fromName: msg.fromName } : {}),
      // 产物字段：图片/文档消息一并落盘，供网页端「对话记录」看图/查看下载（绝不含凭据）。
      ...(msg.kind && msg.kind !== 'text' ? { kind: msg.kind } : {}),
      ...(msg.url ? { url: msg.url } : {}),
      ...(msg.fileName ? { fileName: msg.fileName } : {}),
      ...(msg.mime ? { mime: msg.mime } : {}),
      // ★T144：自家产物正文随记录落盘（超上限只存前段并标真，回挂时改走读盘抽全文——绝不让用户少看一个字）。
      ...(msg.extractedText
        ? {
            extractedText: msg.extractedText.slice(0, MAX_EXTRACTED_TEXT),
            ...(msg.extractedTruncated || msg.extractedText.length > MAX_EXTRACTED_TEXT ? { extractedTruncated: true } : {}),
          }
        : {}),
      // ★过程可见（2026-08-27 复审 P0 修复）：白名单此前漏了 envelope——五路传了也在这里被丢掉，前端永远看不到。
      ...(msg.envelope ? { envelope: msg.envelope } : {}),
      // ★回复反馈（2026-08-28）：随消息落盘（update() 原地改·append 兜底带上）。
      ...(msg.feedback ? { feedback: msg.feedback } : {}),
    });
    if (arr.length > MAX_PER_CHANNEL) arr.splice(0, arr.length - MAX_PER_CHANNEL);
    this.save(d);
  }

  /** 取某通道最近 limit 条消息（按时间升序，最新在末尾）。 */
  /** ★实时流式（2026-08-28）：按 id 原地更新一条消息（占位气泡逐步填充用）。找不到返回 false。 */
  update(username: string, channelId: string, id: string, patch: Partial<ChannelMessage>): boolean {
    const d = this.load();
    const arr = d.users[username]?.channels[channelId];
    if (!arr) return false;
    const idx = arr.findIndex((m: ChannelMessage) => m.id === id);
    if (idx < 0) return false;
    arr[idx] = { ...arr[idx], ...patch, ts: arr[idx].ts }; // ts 保留原始时间戳
    this.save(d);
    return true;
  }

  list(username: string, channelId: string, limit = MAX_PER_CHANNEL): ChannelMessage[] {
    const arr = this.load().users[username]?.channels[channelId] || [];
    const n = Math.max(0, Math.min(limit, MAX_PER_CHANNEL));
    return arr.slice(-n);
  }

  /**
   * 全部用户、全部通道消息里引用的媒体 URL（垃圾清理的**引用护栏**用·只读）。
   * 外部通道的对话记录在面板里照样能翻能点，删了它引用的图/文件当场变死链。读不出 → 空数组。
   */
  allMediaUrls(): string[] {
    try {
      const out: string[] = [];
      for (const u of Object.values(this.load().users || {})) {
        for (const arr of Object.values(u?.channels || {})) {
          for (const m of arr || []) if (m?.url) out.push(m.url);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  allMediaUrlsForCleanup(): string[] {
    const data = referenceObject(readReferenceJson(this.file, { users: {} }), '通道记录');
    const out: string[] = [];
    for (const [username, rawUser] of Object.entries(referenceObject(data.users, '通道 users'))) {
      const channels = referenceObject(referenceObject(rawUser, `通道 ${username}`).channels, `通道 ${username}.channels`);
      for (const [channelId, rawMessages] of Object.entries(channels)) {
        for (const rawMessage of referenceArray(rawMessages, `通道 ${channelId}`)) {
          const url = referenceObject(rawMessage, `通道 ${channelId}`).url;
          if (url !== undefined) out.push(referenceUrl(url, `通道 ${channelId}`));
        }
      }
    }
    return out;
  }

  /** 删除某通道里的一条消息（按 id，用户：每条记录可右键单独删除）。返回是否删到。 */
  deleteOne(username: string, channelId: string, id: string): boolean {
    if (!username || !channelId || !id) return false;
    const d = this.load();
    const arr = d.users[username]?.channels[channelId];
    if (!arr) return false;
    const i = arr.findIndex((m) => m.id === id);
    if (i < 0) return false;
    arr.splice(i, 1);
    this.save(d);
    return true;
  }

  /** ★编辑重发/重新生成（2026-08-28·与主对话右键「编辑并重发/重新生成」同款）：从某条消息起（含它）整段截掉。
   *  返回截掉条数（0＝没找到，没动）。截断后引擎取多轮历史自然只看截断点之前——与主对话「截断重跑」同一口径。 */
  truncateFrom(username: string, channelId: string, id: string): number {
    if (!username || !channelId || !id) return 0;
    const d = this.load();
    const arr = d.users[username]?.channels[channelId];
    if (!arr) return 0;
    const i = arr.findIndex((m) => m.id === id);
    if (i < 0) return 0;
    const removed = arr.length - i;
    arr.splice(i);
    this.save(d);
    return removed;
  }

  /** 取某通道最后一条「用户输入」（编辑重发/重新生成时拿它当重跑文本）。没有返回 undefined。 */
  lastIn(username: string, channelId: string): ChannelMessage | undefined {
    const arr = this.load().users[username]?.channels[channelId] || [];
    for (let i = arr.length - 1; i >= 0; i -= 1) if (arr[i].direction === 'in') return arr[i];
    return undefined;
  }

  /** 清空某通道的全部对话记录。 */
  clear(username: string, channelId: string): void {
    const d = this.load();
    const u = d.users[username];
    if (!u || !u.channels[channelId]) return;
    delete u.channels[channelId];
    this.save(d);
  }
}
