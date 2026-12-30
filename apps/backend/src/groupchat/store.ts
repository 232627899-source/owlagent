import path from 'node:path';
import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/**
 * 工作组（05 篇模块 10 / 权限 group_chat）：把**多个 AI 角色 + 多个人类成员**放进同一个"房间"里协作。
 *
 * v1 定位＝**房间 / 成员 / 上下文压缩配置的管理层**：用户可建房、起名、生成易读邀请码，把 personas 里的
 * AI 角色邀请进房（可在房内自定义称呼/职责），邀请人类成员（记名），并配置长对话的上下文压缩参数。
 * 按用户隔离、落盘到应用数据根（与 personas/skills/channels 同思路）。
 *
 * 引擎接入（2026-06）：群聊消息落在 GroupMessagesStore、多 AI 轮流协同回复在 run.ts（每成员按 persona 轮流调引擎、
 * 看到房间历史，含上下文压缩；前端轮询陆续取回复）。本 store 仍只承载房间/成员/压缩配置——职责不变。
 * "手动强制压缩"暂为占位（routes 层返回诚实说明），绝不伪造压缩结果或对话。
 */

/** 进房的 AI 角色成员：引用一个 persona 的 id；name/description 可在本房单独定制（不改原 persona）。 */
export interface AiMember {
  /** 引用的 persona id（前端建房时从 /api/personas 选）。 */
  profileId: string;
  /** 在本房内对该角色的称呼（默认取 persona 名，可改）。 */
  name: string;
  /** 在本房内对该角色的职责说明（可选，便于人看；不作为身份注入，引擎接入时再用）。 */
  description?: string;
}

/** 进房的人类成员：v1 只记名字（不绑账号，避免越权拉人；引擎接入时再扩展）。 */
export interface HumanMember {
  name: string;
}

/**
 * 上下文压缩配置：长对话里 token 涨到阈值后，把较早的历史压成摘要、只留最近若干条原文，控制成本与上下文长度。
 * v1 只存配置（引擎接入后据此执行真实压缩）；字段含义对业务用户友好，前端给默认值与说明。
 */
export interface CompressConfig {
  /** 是否启用压缩。 */
  enabled: boolean;
  /** 触发压缩的 token 阈值：累计上下文超过此值才开始压缩。 */
  triggerTokens: number;
  /** 压缩后最大保留的历史 token 数（摘要 + 保留原文的总预算）。 */
  maxHistoryTokens: number;
  /** 始终保留最近几条原文（不进摘要），保证近期对话不失真。 */
  keepRecent: number;
}

export interface GroupRoom {
  id: string;
  name: string;
  /** 6 位易读邀请码（避开易混字符 0/O/1/I 等）；同一用户下唯一。 */
  inviteCode: string;
  aiMembers: AiMember[];
  humanMembers: HumanMember[];
  compress: CompressConfig;
  createdAt: number;
  updatedAt: number;
}

interface UserRooms {
  list: GroupRoom[];
}
interface GroupChatFile {
  users: Record<string, UserRooms>;
}

const MAX_ROOMS = 100;
const MAX_NAME = 40;
const MAX_MEMBER_NAME = 40;
const MAX_MEMBER_DESC = 200;
const MAX_AI_MEMBERS = 20;
const MAX_HUMAN_MEMBERS = 50;
const MAX_PROFILE_ID = 64;

/** 压缩参数的安全边界：阈值/预算钳在合理区间，避免传入 0 或天文数字拖垮引擎。 */
const COMPRESS_LIMITS = {
  triggerTokens: { min: 500, max: 1_000_000, def: 8000 },
  maxHistoryTokens: { min: 200, max: 1_000_000, def: 4000 },
  keepRecent: { min: 0, max: 100, def: 6 },
} as const;

/** 邀请码字符集：去掉 0/O/1/I/L 等易混字符，易读易念。 */
const INVITE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const INVITE_LEN = 6;

/** 把任意输入钳成 [min,max] 内的整数；非数字回落到默认值。 */
function clampInt(v: unknown, lim: { min: number; max: number; def: number }): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return lim.def;
  return Math.min(lim.max, Math.max(lim.min, Math.round(n)));
}
function defaultCompress(): CompressConfig {
  return {
    enabled: true,
    triggerTokens: COMPRESS_LIMITS.triggerTokens.def,
    maxHistoryTokens: COMPRESS_LIMITS.maxHistoryTokens.def,
    keepRecent: COMPRESS_LIMITS.keepRecent.def,
  };
}
function empty(): UserRooms {
  return { list: [] };
}

export interface CompressInput {
  enabled?: unknown;
  triggerTokens?: unknown;
  maxHistoryTokens?: unknown;
  keepRecent?: unknown;
}
export interface RoomInput {
  name?: unknown;
}
export interface AiMemberInput {
  profileId?: unknown;
  name?: unknown;
  description?: unknown;
}
export interface HumanMemberInput {
  name?: unknown;
}

export class GroupChatStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'groupchat.json');
  }
  private load(): GroupChatFile {
    return readJsonSafe<GroupChatFile>(this.file, { users: {} });
  }
  private save(d: GroupChatFile): void {
    writeJsonAtomic(this.file, d);
  }

  /** 生成一个在该用户房间集合内唯一的邀请码（撞了重试，极小概率）。 */
  private genInviteCode(rooms: GroupRoom[]): string {
    const used = new Set(rooms.map((r) => r.inviteCode));
    for (let attempt = 0; attempt < 50; attempt++) {
      let code = '';
      for (let i = 0; i < INVITE_LEN; i++) {
        code += INVITE_ALPHABET[Math.floor(Math.random() * INVITE_ALPHABET.length)];
      }
      if (!used.has(code)) return code;
    }
    // 兜底：极端撞码时追加时间戳尾巴，仍保证唯一。
    return (INVITE_ALPHABET[Math.floor(Math.random() * INVITE_ALPHABET.length)] +
      Date.now().toString(36).toUpperCase()).slice(0, INVITE_LEN);
  }

  /** 列出该用户的全部房间。 */
  list(username: string): { rooms: GroupRoom[] } {
    const u = this.load().users[username] || empty();
    return { rooms: u.list };
  }

  get(username: string, id: string): GroupRoom | undefined {
    return (this.load().users[username]?.list || []).find((r) => r.id === id);
  }

  create(username: string, input: RoomInput): GroupRoom | null {
    if (!username) return null;
    const name = clampStr(input.name, MAX_NAME);
    if (!name) return null;
    const d = this.load();
    const u = (d.users[username] ||= empty());
    if (u.list.length >= MAX_ROOMS) return null;
    const now = Date.now();
    const room: GroupRoom = {
      id: newId(),
      name,
      inviteCode: this.genInviteCode(u.list),
      aiMembers: [],
      humanMembers: [],
      compress: defaultCompress(),
      createdAt: now,
      updatedAt: now,
    };
    u.list.unshift(room);
    this.save(d);
    return room;
  }

  /** 改房间基础信息（v1：房名）。 */
  update(username: string, id: string, patch: RoomInput): GroupRoom | null {
    const d = this.load();
    const room = d.users[username]?.list.find((r) => r.id === id);
    if (!room) return null;
    if (patch.name !== undefined) {
      const n = clampStr(patch.name, MAX_NAME);
      if (n) room.name = n;
    }
    room.updatedAt = Date.now();
    this.save(d);
    return room;
  }

  remove(username: string, id: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const i = u.list.findIndex((r) => r.id === id);
    if (i < 0) return false;
    u.list.splice(i, 1);
    this.save(d);
    return true;
  }

  /** 邀请一个 AI 角色进房（引用 persona id）；同一 persona 不重复加。 */
  addAiMember(username: string, roomId: string, input: AiMemberInput): GroupRoom | null {
    const d = this.load();
    const room = d.users[username]?.list.find((r) => r.id === roomId);
    if (!room) return null;
    const profileId = clampStr(input.profileId, MAX_PROFILE_ID);
    const name = clampStr(input.name, MAX_MEMBER_NAME);
    if (!profileId || !name) return null;
    if (room.aiMembers.length >= MAX_AI_MEMBERS) return null;
    if (room.aiMembers.some((m) => m.profileId === profileId)) return null; // 同一角色不重复进房
    room.aiMembers.push({
      profileId,
      name,
      description: clampStr(input.description, MAX_MEMBER_DESC) || undefined,
    });
    room.updatedAt = Date.now();
    this.save(d);
    return room;
  }

  removeAiMember(username: string, roomId: string, profileId: string): GroupRoom | null {
    const d = this.load();
    const room = d.users[username]?.list.find((r) => r.id === roomId);
    if (!room) return null;
    const i = room.aiMembers.findIndex((m) => m.profileId === profileId);
    if (i < 0) return null;
    room.aiMembers.splice(i, 1);
    room.updatedAt = Date.now();
    this.save(d);
    return room;
  }

  /** 邀请一个人类成员进房（记名）；同名不重复加。 */
  addHumanMember(username: string, roomId: string, input: HumanMemberInput): GroupRoom | null {
    const d = this.load();
    const room = d.users[username]?.list.find((r) => r.id === roomId);
    if (!room) return null;
    const name = clampStr(input.name, MAX_MEMBER_NAME);
    if (!name) return null;
    if (room.humanMembers.length >= MAX_HUMAN_MEMBERS) return null;
    if (room.humanMembers.some((m) => m.name === name)) return null; // 同名不重复
    room.humanMembers.push({ name });
    room.updatedAt = Date.now();
    this.save(d);
    return room;
  }

  /** 移除人类成员（按名字）。 */
  removeHumanMember(username: string, roomId: string, name: string): GroupRoom | null {
    const d = this.load();
    const room = d.users[username]?.list.find((r) => r.id === roomId);
    if (!room) return null;
    const target = clampStr(name, MAX_MEMBER_NAME);
    const i = room.humanMembers.findIndex((m) => m.name === target);
    if (i < 0) return null;
    room.humanMembers.splice(i, 1);
    room.updatedAt = Date.now();
    this.save(d);
    return room;
  }

  /** 改上下文压缩配置（部分更新；各字段钳在安全区间）。 */
  setCompress(username: string, roomId: string, patch: CompressInput): GroupRoom | null {
    const d = this.load();
    const room = d.users[username]?.list.find((r) => r.id === roomId);
    if (!room) return null;
    const c = room.compress;
    if (patch.enabled !== undefined) c.enabled = !!patch.enabled;
    if (patch.triggerTokens !== undefined)
      c.triggerTokens = clampInt(patch.triggerTokens, COMPRESS_LIMITS.triggerTokens);
    if (patch.maxHistoryTokens !== undefined)
      c.maxHistoryTokens = clampInt(patch.maxHistoryTokens, COMPRESS_LIMITS.maxHistoryTokens);
    if (patch.keepRecent !== undefined)
      c.keepRecent = clampInt(patch.keepRecent, COMPRESS_LIMITS.keepRecent);
    room.updatedAt = Date.now();
    this.save(d);
    return room;
  }

  /** 重新生成邀请码（旧码失效）。 */
  regenInviteCode(username: string, roomId: string): GroupRoom | null {
    const d = this.load();
    const u = d.users[username];
    const room = u?.list.find((r) => r.id === roomId);
    if (!u || !room) return null;
    room.inviteCode = this.genInviteCode(u.list.filter((r) => r.id !== roomId));
    room.updatedAt = Date.now();
    this.save(d);
    return room;
  }
}
