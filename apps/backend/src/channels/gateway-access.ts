import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/**
 * 网关访问闸（06 篇 §五「配对/审批」·安全关键）：决定**某个外部发信人是否被允许驱动机器人**，
 * 防止「任何人都能白嫖你的机器人、烧你的模型额度」。
 *
 * 设计要点（用户铁律：安全先行·护栏先建；风险可控·零回归）：
 *  - **默认 `all`（全放行）＝与从前行为一模一样**：不开闸就一个字都不拦，绝不影响现有任何对话。
 *    只有拥有者**主动**把某「角色 + 平台」切到 `allowlist`（仅白名单可聊）时，闸门才开始生效。
 *  - 按 `角色(workspaceKey) + 平台(platform)` 隔离：每个角色、每个平台各自一份名单与配置。
 *  - 发信人身份 `senderId` 由各网关在接线处提供：个人微信＝真实发信人 `from`；
 *    官方网关（钉钉/企微/飞书）＝会话标识 `channelId`（1:1 即对方本人、群即该群）。本 store 只当它是一个字符串 id。
 *  - 被拦下的陌生人登记进「求聊清单」`seen`（含极简预览，供拥有者判断是否放行），有上限、淘汰最旧，
 *    **只在拥有者自己的数据根内**，绝不外发。
 *
 * 本 store 只管「谁能聊」的判定与名单存取，不发消息、不调引擎——接线由各网关在入站处调用。
 */

export type GatewayAccessMode = 'all' | 'allowlist';

export interface GatewayAccessConfig {
  /** `all`＝全放行（默认，零回归）；`allowlist`＝仅名单内可聊。 */
  mode: GatewayAccessMode;
  /** 白名单：被允许驱动机器人的发信人 id 列表。 */
  allowed: string[];
}

/** 被拦下的陌生人登记（供拥有者审阅、一键放行）。 */
export interface SeenStranger {
  /** 发信人 id（原样存，拥有者审批时要用；这是拥有者自己数据根内的私有数据）。 */
  id: string;
  /** 显示名（若网关能提供）。 */
  name?: string;
  /** 首次来消息时刻（毫秒）。 */
  firstAt: number;
  /** 最近来消息时刻（毫秒）。 */
  lastAt: number;
  /** 累计被拦下的消息条数。 */
  count: number;
  /** 最近一条消息的极简预览（截断），供拥有者判断是否是正经咨询、还是骚扰。 */
  lastText?: string;
}

interface AccessFile {
  /** key = `${workspaceKey}::${platform}` → 配置。 */
  configs: Record<string, GatewayAccessConfig>;
  /** key = `${workspaceKey}::${platform}` → (senderId → 登记)。 */
  seen: Record<string, Record<string, SeenStranger>>;
}

const MAX_ALLOWED = 5000; // 单「角色+平台」白名单上限（防无限增长）
const MAX_SEEN = 200; // 单「角色+平台」求聊清单上限（超限淘汰最旧）
const PREVIEW_LEN = 60; // 求聊预览最长字数（够拥有者判断即可，绝不留全文）

export class GatewayAccessStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'gateway-access.json');
  }
  private load(): AccessFile {
    return readJsonSafe<AccessFile>(this.file, { configs: {}, seen: {} });
  }
  private save(d: AccessFile): void {
    writeJsonAtomic(this.file, d);
  }
  private key(workspaceKey: string, platform: string): string {
    return `${workspaceKey}::${platform}`;
  }
  private normId(senderId: string): string {
    return (senderId || '').trim();
  }

  /** 取某「角色+平台」的访问配置（缺省＝全放行、空名单）。 */
  getConfig(workspaceKey: string, platform: string): GatewayAccessConfig {
    const c = this.load().configs[this.key(workspaceKey, platform)];
    if (!c) return { mode: 'all', allowed: [] };
    return { mode: c.mode === 'allowlist' ? 'allowlist' : 'all', allowed: Array.isArray(c.allowed) ? c.allowed : [] };
  }

  /**
   * 判定某发信人是否被允许驱动机器人。
   * - `all`（默认）或未配置 → **一律允许**（零回归）。
   * - `allowlist` → 仅当发信人 id 在白名单内才允许。
   * 任何异常一律**放行**（安全闸绝不因自身故障把正常用户拒之门外——宁可少拦、不可误伤）。
   */
  isAllowed(workspaceKey: string, platform: string, senderId: string): boolean {
    try {
      const c = this.getConfig(workspaceKey, platform);
      if (c.mode !== 'allowlist') return true;
      const id = this.normId(senderId);
      if (!id) return true; // 拿不到发信人身份就不拦（宁可放行、不误伤）
      return c.allowed.includes(id);
    } catch {
      return true;
    }
  }

  /** 设置某「角色+平台」的模式（`all` / `allowlist`）。 */
  setMode(workspaceKey: string, platform: string, mode: GatewayAccessMode): void {
    const d = this.load();
    const k = this.key(workspaceKey, platform);
    const c = (d.configs[k] ||= { mode: 'all', allowed: [] });
    c.mode = mode === 'allowlist' ? 'allowlist' : 'all';
    this.save(d);
  }

  /** 把某发信人加入白名单（放行）；同时从求聊清单移除。返回是否新加（已在名单内→false）。 */
  allow(workspaceKey: string, platform: string, senderId: string): boolean {
    const id = this.normId(senderId);
    if (!id) return false;
    const d = this.load();
    const k = this.key(workspaceKey, platform);
    const c = (d.configs[k] ||= { mode: 'all', allowed: [] });
    let added = false;
    if (!c.allowed.includes(id)) {
      c.allowed.push(id);
      if (c.allowed.length > MAX_ALLOWED) c.allowed.splice(0, c.allowed.length - MAX_ALLOWED);
      added = true;
    }
    const seenForKey = d.seen[k];
    if (seenForKey && seenForKey[id]) {
      delete seenForKey[id];
      if (Object.keys(seenForKey).length === 0) delete d.seen[k];
    }
    this.save(d);
    return added;
  }

  /** 把某发信人移出白名单（不再放行）。返回是否有此人（有→true）。 */
  disallow(workspaceKey: string, platform: string, senderId: string): boolean {
    const id = this.normId(senderId);
    if (!id) return false;
    const d = this.load();
    const k = this.key(workspaceKey, platform);
    const c = d.configs[k];
    if (!c || !Array.isArray(c.allowed)) return false;
    const idx = c.allowed.indexOf(id);
    if (idx < 0) return false;
    c.allowed.splice(idx, 1);
    this.save(d);
    return true;
  }

  /**
   * 登记一次「被拦下的陌生人来消息」。返回 `firstTime`＝这是不是此人**第一次**被拦下
   * （供网关只在第一次给对方回一句「已转达主人、待确认」并提醒拥有者，之后不再重复回复、免被当骚扰工具）。
   */
  noteBlocked(
    workspaceKey: string,
    platform: string,
    senderId: string,
    opts?: { name?: string; textPreview?: string },
  ): { firstTime: boolean } {
    const id = this.normId(senderId);
    if (!id) return { firstTime: false };
    const d = this.load();
    const k = this.key(workspaceKey, platform);
    const bucket = (d.seen[k] ||= {});
    const now = Date.now();
    const existing = bucket[id];
    const firstTime = !existing;
    const preview = (opts?.textPreview || '').replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LEN);
    if (existing) {
      existing.lastAt = now;
      existing.count += 1;
      if (opts?.name) existing.name = opts.name;
      if (preview) existing.lastText = preview;
    } else {
      bucket[id] = {
        id,
        name: opts?.name,
        firstAt: now,
        lastAt: now,
        count: 1,
        lastText: preview || undefined,
      };
      // 超上限：淘汰最旧（按 lastAt 升序去头）
      const ids = Object.keys(bucket);
      if (ids.length > MAX_SEEN) {
        const oldest = ids.sort((a, b) => bucket[a].lastAt - bucket[b].lastAt).slice(0, ids.length - MAX_SEEN);
        for (const oid of oldest) delete bucket[oid];
      }
    }
    this.save(d);
    return { firstTime };
  }

  /** 列出某「角色+平台」的求聊清单（被拦下的陌生人，最近的在前），供拥有者审阅放行。 */
  listSeen(workspaceKey: string, platform: string): SeenStranger[] {
    const bucket = this.load().seen[this.key(workspaceKey, platform)] || {};
    return Object.values(bucket).sort((a, b) => b.lastAt - a.lastAt);
  }

  /** 清空求聊清单（senderId 省略＝清全部；指定＝只清那一个）。 */
  clearSeen(workspaceKey: string, platform: string, senderId?: string): void {
    const d = this.load();
    const k = this.key(workspaceKey, platform);
    const bucket = d.seen[k];
    if (!bucket) return;
    if (senderId) {
      const id = this.normId(senderId);
      if (id && bucket[id]) delete bucket[id];
      if (Object.keys(bucket).length === 0) delete d.seen[k];
    } else {
      delete d.seen[k];
    }
    this.save(d);
  }
}

/** 拦下陌生人时给对方回的**一次性**礼貌提示（各网关用各自的发送方式发；只在此人第一次被拦时发一次）。 */
export const GATE_NOTICE =
  '您好～我目前仅回复已授权的联系人。您的消息我已记录，待确认后会再与您联系。';

/**
 * 入站访问判定（四个网关共用同一套判定，保证行为完全一致·同一逻辑只留一处）：
 *  - 未接访问闸（access 缺省）→ 一律放行（零回归）。
 *  - 闸判定放行 → allowed=true。
 *  - 闸判定拦下 → 登记进求聊清单，返回 allowed=false；`notifyStranger` 仅在**此人第一次被拦**时为 true
 *    （供网关只回一次礼貌提示、之后沉默，免被当骚扰工具）。
 */
export function gateInbound(
  access: GatewayAccessStore | undefined,
  workspaceKey: string,
  platform: string,
  senderId: string,
  opts?: { name?: string; textPreview?: string },
): { allowed: boolean; notifyStranger: boolean } {
  if (!access) return { allowed: true, notifyStranger: false };
  if (access.isAllowed(workspaceKey, platform, senderId)) return { allowed: true, notifyStranger: false };
  const { firstTime } = access.noteBlocked(workspaceKey, platform, senderId, opts);
  return { allowed: false, notifyStranger: firstTime };
}
