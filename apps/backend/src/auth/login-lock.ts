import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

const WINDOW_MS = 15 * 60 * 1000; // 统计窗口 15 分钟
const MAX_FAILS = 8; // 阈值
const LOCK_MS = 15 * 60 * 1000; // 锁定时长 15 分钟

interface LockEntry {
  fails: number;
  firstFailAt: number;
  lockedUntil?: number;
}
interface LockFile {
  enabled: boolean;
  locks: Record<string, LockEntry>;
}

/**
 * 登录限速：**按账户**记失败、按账户锁（绝不按 IP/全局，血泪第 22 条）。
 * 同公司同出口 IP 不会互相牵连；到时自动解，管理员可手动解锁；有总开关。
 *
 * T104 补充口径（别和血泪第 22 条搞混）：auth/ip-rate-limit.ts 另有一层**按 IP 的节流**，
 * 它只在公开登录入口挡住 CPU 拖垮/暴力破解，**只回 429、窗口内自愈、永不锁任何账户、不写盘**，
 * 且登录成功即退还预算——正常同出口 IP 的登录永远撞不到它。「绝不按 IP 锁账户」这条依然成立。
 */
export class LoginLock {
  private readonly file: string;

  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'login-locks.json');
  }

  private load(): LockFile {
    return readJsonSafe<LockFile>(this.file, { enabled: true, locks: {} });
  }
  private save(d: LockFile): void {
    writeJsonAtomic(this.file, d, { secret: true });
  }

  isLocked(username: string): boolean {
    const d = this.load();
    if (!d.enabled) return false;
    const e = d.locks[username];
    return !!e?.lockedUntil && e.lockedUntil > Date.now();
  }

  recordFailure(username: string): void {
    const d = this.load();
    if (!d.enabled) return;
    const now = Date.now();
    let e = d.locks[username];
    if (!e || now - e.firstFailAt > WINDOW_MS) {
      e = { fails: 0, firstFailAt: now };
    }
    e.fails += 1;
    if (e.fails >= MAX_FAILS) e.lockedUntil = now + LOCK_MS;
    d.locks[username] = e;
    this.save(d);
  }

  recordSuccess(username: string): void {
    const d = this.load();
    if (d.locks[username]) {
      delete d.locks[username];
      this.save(d);
    }
  }

  unlock(username: string): void {
    const d = this.load();
    if (d.locks[username]) {
      delete d.locks[username];
      this.save(d);
    }
  }

  listLocked(): string[] {
    const now = Date.now();
    const d = this.load();
    return Object.entries(d.locks)
      .filter(([, e]) => e.lockedUntil && e.lockedUntil > now)
      .map(([u]) => u);
  }

  /** ★security-14（2026-09-12）：当前在锁账户的明细 username→lockedUntil（epoch ms）——管理员面板按它
   *  显示「已锁定·约剩 N 分钟」并提供解锁入口；原先 unlock/listLocked 没有任何调用方，锁了只能干等 15 分钟。 */
  lockedMap(): Record<string, number> {
    const now = Date.now();
    const d = this.load();
    const out: Record<string, number> = {};
    for (const [u, e] of Object.entries(d.locks)) {
      if (e.lockedUntil && e.lockedUntil > now) out[u] = e.lockedUntil;
    }
    return out;
  }

  /** 某账户还剩多久解锁（毫秒）；没在锁 → 0。登录 423 话术据此报「约 N 分钟后自动解锁」。 */
  lockRemainingMs(username: string): number {
    const d = this.load();
    const until = d.locks[username]?.lockedUntil ?? 0;
    return Math.max(0, until - Date.now());
  }

  setEnabled(enabled: boolean): void {
    const d = this.load();
    d.enabled = enabled;
    this.save(d);
  }
}
