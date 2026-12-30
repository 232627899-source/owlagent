import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { JsonTaskStore } from '../core/task-store.js'; // 长任务存储基类（CRUD+满员腾位单源·2026-08-30）

/**
 * 「聊天记录整理→Word 原始档案（可下载 / 可一键导入知识库）」长任务存储（聊天记录整理大需求）：
 * 取数（定位→取钥→解密→提取）→ 整理（去重 / 按对象·时间筛 / 分组排序）→ 出 Word 分册 + 总目录。
 * 本文件只管**持久化与增删查改 + 进度/产出清单/统计**；真正的编排（spawn 引擎 chatlog、落盘、入库）在 chatlog/executor。
 *
 * 与 kbtask 不同：聊天整理**不可断点续跑**（续跑要重新解密、需活微信现取钥），故重启后把没跑完的标记为「已中断」、请用户重新开始。
 * 隐私底线极高：解密明文用完即弃、绝不落盘；落盘的只有成品 Word（媒体目录）与纯文本档案（任务目录，供导入知识库）。
 */
export type ChatlogStatus = 'running' | 'done' | 'error' | 'cancelled';

/** 一份产出 Word（下载用）：显示名 + 同源媒体 URL。 */
export interface ChatlogFile {
  name: string;
  url: string;
}

export interface ChatlogTask {
  id: string;
  username: string; // 任务归属（按用户）
  workspaceKey: string; // ⑧ 工作区隔离（导入知识库用它）
  profileDir: string; // 该用户专属媒体目录名（成品 Word 落这里、下载 URL 据此拼）
  platform: string; // wechat / wecom / dingtalk / feishu
  scope: 'all' | 'range'; // 全部聊天记录 or 指定日期范围
  since?: number; // Unix 秒（含），range 时有
  until?: number; // Unix 秒（含）
  chat?: string; // 只整理某会话（1 对 1 联系人名 / 群名）
  sender?: string; // 只保留某发送人
  targetWords?: number; // 成品总目标字数（软目标，已接入精炼：按各会话消息量加权分摊到速览＋各节详略）
  withHandbook?: boolean; // 是否附赠「工作经验手册」（按 8 大主题归类·已脱敏），默认开
  restartClient?: boolean; // 取钥前先「重启一次微信」（一键重启再抓用）——杀微信再原路拉起，让密钥重回内存
  baseTitle: string; // 出档标题（如「微信聊天原始档案」）
  status: ChatlogStatus;
  message?: string; // 人话状态
  error?: string;
  files: ChatlogFile[]; // 产出的各册 Word（下载）
  // —— 统计（chatlog_stats）——
  conversations: number;
  messages: number;
  contacts: number;
  spanFrom?: string;
  spanTo?: string;
  archivedOk?: boolean; // 出档对账是否相符
  refined?: boolean; // True＝出的是「成品」（全局速览+分节+目录）；False/缺＝逐条「原始档案」
  warnings: string[];
  // —— 导入知识库 ——
  kbImported: boolean;
  entriesCreated: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
}

const MAX_TITLE = 120;
const MAX_NAME = 120;
const PLATFORMS = new Set(['wechat', 'wecom', 'dingtalk', 'feishu']);

function optInt(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export interface ChatlogTaskInput {
  platform?: unknown;
  scope?: unknown; // 'all' | 'range'
  since?: unknown; // Unix 秒
  until?: unknown;
  chat?: unknown;
  sender?: unknown;
  targetWords?: unknown;
  withHandbook?: unknown; // 缺省＝开（默认附赠工作经验手册）
  restartClient?: unknown; // true＝取钥前先重启一次微信（一键重启再抓）
  baseTitle?: unknown;
}

const PLATFORM_LABELS: Record<string, string> = {
  wechat: '微信',
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
};

export class ChatlogTaskStore extends JsonTaskStore<ChatlogTask> {
  constructor(appDataRoot: string) {
    super(appDataRoot, 'chatlog-tasks.json');
  }
  /** 未完成＝running（聊天整理没有暂停态；可续跑与否的语义在 executor 的重启文案里）。 */
  protected isTaskUnfinished(t: ChatlogTask): boolean {
    return t.status === 'running';
  }

  /** 新建任务。platform 必须受支持；range 必须给至少一个时间界。返回新任务（失败返回 null）。 */
  create(username: string, workspaceKey: string, profileDir: string, input: ChatlogTaskInput): ChatlogTask | null {
    const platform = clampStr(input.platform, 16) || 'wechat';
    if (!PLATFORMS.has(platform)) return null;
    const scope: 'all' | 'range' = input.scope === 'range' ? 'range' : 'all';
    const since = scope === 'range' ? optInt(input.since) : undefined;
    const until = scope === 'range' ? optInt(input.until) : undefined;
    if (scope === 'range' && since === undefined && until === undefined) return null; // 选了范围却没给时间
    if (since !== undefined && until !== undefined && since > until) return null;
    const label = PLATFORM_LABELS[platform] || platform;
    const baseTitle = clampStr(input.baseTitle, MAX_TITLE) || `${label}聊天原始档案`;

    const slot = this.beginCreate(username); // 读库+腾位（满员淘汰最旧「已结束」；满员全在跑 → null）
    if (!slot) return null;
    const { d, list } = slot;
    const now = Date.now();
    const task: ChatlogTask = {
      id: newId(),
      username,
      workspaceKey: workspaceKey || username,
      profileDir: clampStr(profileDir, MAX_NAME) || username,
      platform,
      scope,
      since,
      until,
      chat: clampStr(input.chat, MAX_NAME) || undefined,
      sender: clampStr(input.sender, MAX_NAME) || undefined,
      targetWords: optInt(input.targetWords),
      withHandbook: input.withHandbook !== false, // 默认开：只有显式传 false 才关
      restartClient: input.restartClient === true, // 默认关：只有显式传 true（一键重启再抓）才重启微信
      baseTitle,
      status: 'running',
      message: '正在准备…',
      files: [],
      conversations: 0,
      messages: 0,
      contacts: 0,
      warnings: [],
      kbImported: false,
      entriesCreated: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    };
    list.unshift(task);
    this.save(d);
    return task;
  }
}

export { PLATFORM_LABELS };
