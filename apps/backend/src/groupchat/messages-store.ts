import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { resolveAppDataRoot } from '../config/paths.js';
import { readReferenceJson, referenceArray, referenceObject, referenceUrl } from '../cleanup/reference-store.js';

/**
 * 工作组对话记录（05 篇模块 10）：把每个房间的群聊消息落盘，供群聊视图查看 + 作多 AI 回复的上下文。
 *
 * 与外部通道记录同思路（messages-store）：
 *  - 只存文本 + 发送者标识（人类成员名 / AI 角色在房内称呼 + 其 persona id），**绝不存凭据**；
 *    AI 成员交出来的文档 / 图片只存房主媒体库里的同源地址（2026-09-18 群聊真交付产物·见 groupchat/deliver.ts）。
 *  - 按用户隔离（username→roomId→消息数组），每房滚动上限，超出删最旧。
 *  - 原子写盘；落 ~/.owlagent/app/group-chat-messages.json（非机密）。
 */

/** 一条群聊消息的发送者：人类成员，或某个 AI 角色（引用 persona）。 */
export interface GroupSender {
  kind: 'human' | 'ai';
  /** 显示名：人类成员名 / AI 角色在本房的称呼。 */
  name: string;
  /** AI 成员专有：其引用的 persona id（人类成员无）。 */
  profileId?: string;
}

/** AI 成员回复里交出来的产物（2026-09-18）：房主媒体库里的同源地址；图片直接显示、其余出下载卡。 */
export interface GroupAttachment {
  kind: 'file' | 'image';
  url: string;
  /** 下载卡上的文件名（已带扩展名）。 */
  name?: string;
  mime?: string;
}

export interface GroupMessage {
  id: string;
  sender: GroupSender;
  text: string;
  ts: number;
  /** 这条回复交出来的产物（没有＝不带这个字段·老记录零变化）。 */
  attachments?: GroupAttachment[];
}

/** 每房保留的最大条数（超出从头删最旧）。 */
const MAX_PER_ROOM = 500;
/** 单条文本落盘上限（防单条撑爆文件）。 */
const MAX_TEXT = 16000;
/** 单条消息最多挂几份产物（防一轮刷出成百上千张卡）。 */
const MAX_ATTACHMENTS = 12;

/** 附件清洗：只认本服务的媒体地址（/api/media/…·绝不让外链混进群聊记录），名字 / 类型截长，超量截断。 */
function cleanAttachments(v: unknown): GroupAttachment[] {
  if (!Array.isArray(v)) return [];
  const out: GroupAttachment[] = [];
  for (const a of v) {
    if (!a || typeof a !== 'object') continue;
    const x = a as { kind?: unknown; url?: unknown; name?: unknown; mime?: unknown };
    if (typeof x.url !== 'string' || !x.url.startsWith('/api/media/') || x.url.length > 500) continue;
    out.push({
      kind: x.kind === 'image' ? 'image' : 'file',
      url: x.url,
      ...(typeof x.name === 'string' && x.name ? { name: x.name.slice(0, 200) } : {}),
      ...(typeof x.mime === 'string' && x.mime ? { mime: x.mime.slice(0, 120) } : {}),
    });
    if (out.length >= MAX_ATTACHMENTS) break;
  }
  return out;
}

interface UserGroupMessages {
  /** roomId → 该房消息数组（按时间追加）。 */
  rooms: Record<string, GroupMessage[]>;
  /** 房间代次（黑盒报告 BUG-23）：清空即 +1，在飞生成轮的迟到写入按代次拒收、绝不复活。 */
  epochs?: Record<string, number>;
}
interface GroupMessagesFile {
  users: Record<string, UserGroupMessages>;
}

function emptyUser(): UserGroupMessages {
  return { rooms: {}, epochs: {} };
}

export class GroupMessagesStore {
  private readonly file: string;

  constructor(appDataRoot?: string) {
    this.file = path.join(appDataRoot ?? resolveAppDataRoot(), 'group-chat-messages.json');
  }

  private load(): GroupMessagesFile {
    return readJsonSafe<GroupMessagesFile>(this.file, { users: {} });
  }
  private save(d: GroupMessagesFile): void {
    writeJsonAtomic(this.file, d);
  }

  /** 当前房间代次（清空一次 +1；缺省 0）。 */
  epochOf(username: string, roomId: string): number {
    return this.load().users[username]?.epochs?.[roomId] || 0;
  }

  /** 追加一条消息（自动滚动裁剪到上限）。text 为空则忽略。
   *  带 epoch 时校验代次（BUG-23）：生成轮次中途房间被清空 → 迟到回复是孤儿消息，拒收不复活。 */
  append(username: string, roomId: string, msg: GroupMessage, epoch?: number): GroupMessage | null {
    if (!username || !roomId) return null;
    const text = typeof msg.text === 'string' ? msg.text.slice(0, MAX_TEXT) : '';
    const attachments = cleanAttachments(msg.attachments);
    if (!text.trim() && !attachments.length) return null; // 只交了文件、没说话的回复照收（附件本身就是内容）
    const d = this.load();
    if (epoch !== undefined && (d.users[username]?.epochs?.[roomId] || 0) !== epoch) return null; // 代次不符＝房间已清空过·拒收
    const u = (d.users[username] ||= emptyUser());
    const arr = (u.rooms[roomId] ||= []);
    const stored: GroupMessage = {
      id: msg.id,
      sender: {
        kind: msg.sender?.kind === 'ai' ? 'ai' : 'human',
        name: String(msg.sender?.name || '').slice(0, 60) || (msg.sender?.kind === 'ai' ? 'AI' : '成员'),
        ...(msg.sender?.profileId ? { profileId: msg.sender.profileId } : {}),
      },
      text,
      ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
      ...(attachments.length ? { attachments } : {}),
    };
    arr.push(stored);
    if (arr.length > MAX_PER_ROOM) arr.splice(0, arr.length - MAX_PER_ROOM);
    this.save(d);
    return stored;
  }

  /** 取某房最近 limit 条消息（按时间升序，最新在末尾）。 */
  list(username: string, roomId: string, limit = MAX_PER_ROOM): GroupMessage[] {
    const arr = this.load().users[username]?.rooms[roomId] || [];
    const n = Math.max(0, Math.min(limit, MAX_PER_ROOM));
    return arr.slice(-n);
  }

  /** 删除某房里的一条消息（按 id）。返回是否删到。 */
  deleteOne(username: string, roomId: string, id: string): boolean {
    if (!username || !roomId || !id) return false;
    const d = this.load();
    const arr = d.users[username]?.rooms[roomId];
    if (!arr) return false;
    const i = arr.findIndex((m) => m.id === id);
    if (i < 0) return false;
    arr.splice(i, 1);
    this.save(d);
    return true;
  }

  /** 群聊记录里挂着的全部媒体地址（垃圾清理的引用护栏用：还挂在群聊回复上的文件默认不删）。 */
  allMediaUrls(): string[] {
    const out: string[] = [];
    for (const u of Object.values(this.load().users)) {
      for (const arr of Object.values(u.rooms || {})) {
        for (const m of arr) for (const a of m.attachments || []) out.push(a.url);
      }
    }
    return out;
  }

  allMediaUrlsForCleanup(): string[] {
    const data = referenceObject(readReferenceJson(this.file, { users: {} }), '群聊记录');
    const out: string[] = [];
    for (const [username, rawUser] of Object.entries(referenceObject(data.users, '群聊 users'))) {
      const rooms = referenceObject(referenceObject(rawUser, `群聊 ${username}`).rooms, `群聊 ${username}.rooms`);
      for (const [roomId, rawMessages] of Object.entries(rooms)) {
        for (const rawMessage of referenceArray(rawMessages, `群聊 ${roomId}`)) {
          const message = referenceObject(rawMessage, `群聊 ${roomId}`);
          for (const rawAttachment of referenceArray(message.attachments ?? [], `群聊 ${roomId} 附件`)) {
            const url = referenceObject(rawAttachment, `群聊 ${roomId} 附件`).url;
            if (url !== undefined) out.push(referenceUrl(url, `群聊 ${roomId} 附件`));
          }
        }
      }
    }
    return out;
  }

  /** 清空某房的全部对话记录（同时抬房间代次——在飞的生成轮次迟到回复将被拒收，绝不复活）。 */
  clear(username: string, roomId: string): void {
    const d = this.load();
    const u = d.users[username];
    if (!u) return;
    u.epochs = u.epochs || {};
    u.epochs[roomId] = (u.epochs[roomId] || 0) + 1;
    delete u.rooms[roomId];
    this.save(d);
  }
}
