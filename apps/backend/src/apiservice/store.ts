import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { sha256 } from '../core/strbits.js'; // sha256 摘要原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/**
 * 对外 OpenAI 兼容接口（05 篇模块 16 / 设置·接口服务）：把本系统自身对外提供为一个 OpenAI 兼容服务，
 * 外部程序（如接微信的 OpenClaw 网关、其他客户端）可像调用 OpenAI 一样调用本系统，对话经由本用户的
 * 模型/角色/记忆处理。
 *
 * 本 store 管理"接口开关 + 访问密钥"。每个密钥绑定一个本系统用户：外部请求带 `Authorization: Bearer <key>`，
 * 命中后即以该用户身份跑引擎。密钥只在创建时明文返回一次，之后仅存 **sha256 哈希**（绝不可逆/不回显）。
 */

interface ApiKey {
  id: string;
  keyHash: string; // sha256(明文)
  keyPrefix: string; // 展示用前缀，如 sk-owlagent-ab12…（非敏感）
  username: string; // 绑定的本系统用户
  label: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt?: number;
}
interface ApiServiceConfig {
  enabled: boolean;
  keys: ApiKey[];
}

/** 对外脱敏：不含哈希。 */
export interface PublicApiKey {
  id: string;
  keyPrefix: string;
  username: string;
  label: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt?: number;
}

const MAX_KEYS = 50;
/** 密钥「最近使用」时间戳的落盘节流（2026-10-18 审查 P1-7）：攒一分钟写一次，别让每个 API 调用都 fsync */
const TOUCH_FLUSH_MS = 60_000;


export class ApiServiceStore {
  private readonly file: string;
  /** 待落盘的 lastUsedAt（keyHash → 时间）：只用于界面展示，攒批写、丢一批无碍。 */
  private pendingTouch = new Map<string, number>();
  private touchTimer: NodeJS.Timeout | null = null;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'apiservice.json');
  }
  private load(): ApiServiceConfig {
    return readJsonSafe<ApiServiceConfig>(this.file, { enabled: false, keys: [] });
  }
  private save(d: ApiServiceConfig): void {
    writeJsonAtomic(this.file, d, { secret: true });
  }

  private toPublic(k: ApiKey): PublicApiKey {
    return {
      id: k.id,
      keyPrefix: k.keyPrefix,
      username: k.username,
      label: k.label,
      enabled: k.enabled,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt,
    };
  }

  isEnabled(): boolean {
    return this.load().enabled;
  }
  setEnabled(enabled: boolean): { enabled: boolean } {
    const d = this.load();
    d.enabled = !!enabled;
    this.save(d);
    return { enabled: d.enabled };
  }

  /** ★T106：filterUsername 给了就只回该用户名下的密钥（管理员传 undefined＝看全部·管全部·能力不减）。 */
  listKeys(filterUsername?: string): { enabled: boolean; keys: PublicApiKey[] } {
    const d = this.load();
    const keys = filterUsername === undefined ? d.keys : d.keys.filter((k) => k.username === filterUsername);
    return { enabled: d.enabled, keys: keys.map((k) => this.toPublic(k)) };
  }

  /** 新建密钥：明文只在此刻返回一次，落盘只存哈希。 */
  createKey(username: string, label: string): { plainKey: string; key: PublicApiKey } | null {
    const u = clampStr(username, 64);
    if (!u) return null;
    const d = this.load();
    if (d.keys.length >= MAX_KEYS) return null;
    const plainKey = 'sk-owlagent-' + randomBytes(24).toString('hex');
    const k: ApiKey = {
      id: randomUUID(),
      keyHash: sha256(plainKey),
      keyPrefix: plainKey.slice(0, 14) + '…',
      username: u,
      label: clampStr(label, 60) || '未命名密钥',
      enabled: true,
      createdAt: Date.now(),
    };
    d.keys.unshift(k);
    this.save(d);
    return { plainKey, key: this.toPublic(k) };
  }

  /** ★T106：ownerOrNull 给了就必须是该密钥的绑定用户，否则当「不存在」返回 null（不泄漏存在性）。 */
  setKeyEnabled(id: string, enabled: boolean, ownerOrNull?: string): PublicApiKey | null {
    const d = this.load();
    const k = d.keys.find((x) => x.id === id);
    if (!k) return null;
    if (ownerOrNull !== undefined && k.username !== ownerOrNull) return null;
    k.enabled = !!enabled;
    this.save(d);
    return this.toPublic(k);
  }

  /** ★T106：同上——非属主一律当「不存在」返回 false，绝不让别人删掉你的密钥。 */
  removeKey(id: string, ownerOrNull?: string): boolean {
    const d = this.load();
    const i = d.keys.findIndex((x) => x.id === id);
    if (i < 0) return false;
    if (ownerOrNull !== undefined && d.keys[i].username !== ownerOrNull) return false;
    d.keys.splice(i, 1);
    this.save(d);
    return true;
  }

  /**
   * ★T106·级联吊销：把某用户名下**全部**密钥停掉，返回停掉几把（账号停用/过期/删除时调）。
   * 只翻 enabled、不删记录——管理员日后恢复账号可再逐把启用，密钥台账不丢（停用不等于销毁）。
   */
  disableAllOf(username: string): number {
    const u = clampStr(username, 64);
    if (!u) return 0;
    const d = this.load();
    let n = 0;
    for (const k of d.keys) {
      if (k.username === u && k.enabled) {
        k.enabled = false;
        n += 1;
      }
    }
    if (n) this.save(d);
    return n;
  }

  /** 校验外部请求密钥：接口需开启、密钥存在且启用，返回绑定用户名（否则 null）。 */
  verify(plainKey: string): string | null {
    const d = this.load();
    if (!d.enabled) return null;
    const h = sha256(clampStr(plainKey, 200));
    const k = d.keys.find((x) => x.keyHash === h && x.enabled);
    return k ? k.username : null;
  }

  /**
   * 记录密钥最近使用时间（2026-10-18 审查 P1-7）：原先每调一次接口就整份 load＋save＋fsync——对外 OpenAI 兼容接口的
   * 吞吐被单线程刷盘钉死、SSD 写放大也跟着涨。现在只记在内存，攒一分钟统一落一次盘（lastUsedAt 只用于界面展示）。
   */
  touch(plainKey: string): void {
    try {
      this.pendingTouch.set(sha256(clampStr(plainKey, 200)), Date.now());
      if (!this.touchTimer) {
        this.touchTimer = setTimeout(() => {
          this.touchTimer = null;
          this.flushTouch();
        }, TOUCH_FLUSH_MS);
        this.touchTimer.unref?.(); // 绝不因统计落盘吊住进程退出
      }
    } catch {
      /* 触达失败不影响主流程 */
    }
  }

  /** 把攒下的 lastUsedAt 一次性写回（只读一次盘、只写一次盘）。 */
  flushTouch(): void { // 公开：优雅关停时把攒下的时间戳落一次；单测也直接调它
    if (!this.pendingTouch.size) return;
    const pending = this.pendingTouch;
    this.pendingTouch = new Map();
    try {
      const d = this.load();
      let changed = false;
      for (const k of d.keys) {
        const t = pending.get(k.keyHash);
        if (t) { k.lastUsedAt = t; changed = true; }
      }
      if (changed) this.save(d);
    } catch {
      /* 落盘失败 → 丢掉这批时间戳（纯展示数据，绝不影响鉴权） */
    }
  }
}
