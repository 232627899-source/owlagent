import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { sha256 } from '../core/strbits.js'; // sha256 摘要原语（全后端归一·2026-08-25）
import { writeJsonAtomic, writeTextAtomic } from '../core/safe-store.js';
import { readJsonStrict } from '../storage/revision-store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('auth-tokens');

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
// 代登会话与普通登录同寿命（用户 2026-07-05：代登要能与被代登用户「长期并行、同时操作同一账号」，别动不动就登录过期）。
// 配合下面 verify 时的「边用边自动续期」：只要还在用就绝不过期，仅在整整 7 天毫无活动后才自然失效（管理员也可随时一键退出代登）。
const IMPERSONATION_TTL_MS = SESSION_TTL_MS;
// 滑动续期的写盘节流：会话每次被使用都会把到期时间往后顺延，但至多每小时改写一次 sessions.json（避免每个请求都写盘）。
// 由此「只要活动间隔 < 会话寿命就永不过期」，而写盘至多每小时一次。
const RENEW_THROTTLE_MS = 60 * 60 * 1000;

interface SessionEntry {
  tokenHash: string;
  username: string;
  createdAt: number;
  expiresAt: number;
  /**
   * 模块F·代登：本条是「代登会话」时记录发起的真实管理员（impersonatedBy）。
   * 普通登录会话不带此字段；带此字段的令牌**绝不**当普通会话放行（必须走 verifyImpersonation
   * 这条会在 attachAuth 里二次校验「管理员仍是管理员」的路径），防代登令牌被当普通会话绕过校验。
   */
  impersonatedBy?: string;
}
interface SessionsFile {
  sessions: SessionEntry[];
}


/**
 * 令牌存储：
 * - 静态令牌：本地 `.token`，供便携启动器直连 API（公开模式由鉴权链禁用）。
 * - 会话令牌：登录颁发，服务端只存哈希、设 7 天过期、过期清理（04/09 篇）。
 */
export class TokenStore {
  private readonly staticTokenFile: string;
  private readonly sessionsFile: string;
  private staticToken: string | null = null;
  /**
   * 会话文件的内存缓存（2026-10-18 审查 P1-4）：attachAuth 每个请求都要 verifySession → 原先每请求一次
   * 同步 open＋read＋JSON.parse（会话越多越慢，全压在事件循环上）。与 memory/skills 两处同款：按 mtime＋size 认，
   * 文件没变就零解析；本进程写盘后立刻刷新，外部改动（测试/手工编辑）也逃不掉。
   */
  private cache: { mtimeMs: number; size: number; data: SessionsFile } | null = null;

  constructor(appDataRoot: string) {
    this.staticTokenFile = path.join(appDataRoot, '.token');
    this.sessionsFile = path.join(appDataRoot, 'sessions.json');
  }

  getStaticToken(): string {
    if (this.staticToken) return this.staticToken;
    try {
      const existing = fs.readFileSync(this.staticTokenFile, 'utf-8').trim();
      if (existing) {
        this.staticToken = existing;
        return existing;
      }
    } catch {
      /* 不存在则生成 */
    }
    const token = randomBytes(32).toString('hex');
    writeTextAtomic(this.staticTokenFile, token, { secret: true });
    this.staticToken = token;
    return token;
  }

  verifyStaticToken(token: string): boolean {
    const known = Buffer.from(this.getStaticToken());
    const cand = Buffer.from(token);
    if (known.length !== cand.length) return false;
    return timingSafeEqual(known, cand);
  }

  issueSession(username: string): string {
    const token = randomBytes(32).toString('hex');
    const data = this.loadSessions();
    const now = Date.now();
    data.sessions = data.sessions.filter((s) => s.expiresAt > now);
    data.sessions.push({
      tokenHash: sha256(token),
      username,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    });
    this.saveSessions(data);
    return token;
  }

  verifySession(token: string): string | null {
    const now = Date.now();
    const data = this.loadSessions();
    const hash = sha256(token);
    // 关键：代登会话（impersonatedBy 有值）绝不当普通会话放行——代登必须走 verifyImpersonation，
    //   那条路径会在 attachAuth 里二次校验「发起者仍是管理员」。否则一枚代登令牌可绕过校验直接拿到目标身份。
    const s = data.sessions.find((x) => x.tokenHash === hash && x.expiresAt > now && !x.impersonatedBy);
    if (!s) return null;
    if (this.renewIfActive(s, now)) this.saveSessions(data); // 边用边续期：还在用就绝不过期（节流写盘）
    return s.username;
  }

  /**
   * 模块F·代登：签发一枚「代登会话令牌」——绑定 发起管理员 → 目标用户 的映射。
   * 寿命与普通登录一致、且「边用边自动续期」（见 verifyImpersonation）：只要管理员还在用这枚代登身份就绝不过期，
   * 好让管理员能与被代登用户长期并行、同时操作同一账号（用户 2026-07-05）。服务端只存令牌哈希；返回明文令牌与到期时间。
   */
  issueImpersonation(adminUsername: string, targetUsername: string): { token: string; expiresAt: number } {
    const token = randomBytes(32).toString('hex');
    const data = this.loadSessions();
    const now = Date.now();
    data.sessions = data.sessions.filter((s) => s.expiresAt > now);
    const expiresAt = now + IMPERSONATION_TTL_MS;
    data.sessions.push({
      tokenHash: sha256(token),
      username: targetUsername,
      impersonatedBy: adminUsername,
      createdAt: now,
      expiresAt,
    });
    this.saveSessions(data);
    return { token, expiresAt };
  }

  /**
   * 模块F·代登：校验一枚代登令牌，返回 {发起管理员, 目标用户, 到期}。非代登令牌/过期/不存在 → null。
   * 调用方（attachAuth）还须再校验「发起管理员仍是管理员且可用」「目标仍可用」才真正切身份（防降权/停用后令牌仍生效）。
   */
  verifyImpersonation(token: string): { admin: string; target: string; expiresAt: number } | null {
    const now = Date.now();
    const data = this.loadSessions();
    const hash = sha256(token);
    const s = data.sessions.find((x) => x.tokenHash === hash && x.expiresAt > now && !!x.impersonatedBy);
    if (!s || !s.impersonatedBy) return null;
    if (this.renewIfActive(s, now)) this.saveSessions(data); // 边用边续期：代登还在用就绝不过期（节流写盘），好让管理员与被代登用户长期并行、同时操作
    return { admin: s.impersonatedBy, target: s.username, expiresAt: s.expiresAt };
  }

  revokeSession(token: string): void {
    const data = this.loadSessions();
    const hash = sha256(token);
    data.sessions = data.sessions.filter((s) => s.tokenHash !== hash);
    this.saveSessions(data);
  }

  /**
   * ★T106·级联吊销：把某用户名下**全部**会话删掉——含「别人代登他」的那些（impersonatedBy 有值时
   * username 就是被代登目标）。账号停用/设为已过期/删除时调，返回删掉几条。
   * 如实说明定位：attachAuth 每请求都过 isUsable（auth/middleware.ts），停用后旧令牌本就当场失效——
   * 本方法是**清账**（不让作废会话烂在 sessions.json 里长期占位）+ 二道保险，不是唯一防线。
   * 绝不误伤同名前缀/其他用户：严格按 username 全等过滤。
   */
  revokeAllOf(username: string): number {
    const u = String(username || '');
    if (!u) return 0;
    const data = this.loadSessions();
    const before = data.sessions.length;
    data.sessions = data.sessions.filter((s) => s.username !== u);
    const removed = before - data.sessions.length;
    if (removed) this.saveSessions(data);
    return removed;
  }

  /**
   * 滑动续期：把「还在被使用」的会话到期时间往后顺延一个完整寿命，好让活动中的会话永不过期
   * （用户 2026-07-05：代登要能与被代登用户长期并行、同时操作，别动不动登录过期）。
   * 为免每个请求都写盘，只有「距上次续期已超过 RENEW_THROTTLE_MS」才真正顺延——返回是否发生了顺延（供调用方决定是否 save）。
   * 普通会话与代登会话各按自己的寿命续期；由此「只要活动间隔 < 会话寿命就永不过期」，而写盘至多每 RENEW_THROTTLE_MS 一次。
   */
  private renewIfActive(s: SessionEntry, now: number): boolean {
    const ttl = s.impersonatedBy ? IMPERSONATION_TTL_MS : SESSION_TTL_MS;
    if (s.expiresAt - now >= ttl - RENEW_THROTTLE_MS) return false; // 上次续期距今不足节流门槛：本次不改写、不写盘
    s.expiresAt = now + ttl;
    return true;
  }

  private loadSessions(): SessionsFile {
    // mtime＋size 命中 → 直接复用内存里那份（每请求都走这里，峰值时省掉成百上千次同步读盘＋解析）。
    try {
      const st = fs.statSync(this.sessionsFile);
      if (this.cache && st.mtimeMs === this.cache.mtimeMs && st.size === this.cache.size) return this.cache.data;
    } catch {
      this.cache = null; // 文件不在 → 空库（与 readJsonStrict 的缺省同口径），下一次签发会重建
      return { sessions: [] };
    }
    try {
      // RWR-D05（2026-08-22 升级方案 4.3 收口）：空文件/损坏先留证（readJsonStrict 自动备份）再抛，
      // 这里降级为无会话（用户重新登录即可）——绝不把半写事故当「全新状态」随后覆盖。
      const data = readJsonStrict<SessionsFile>(this.sessionsFile, { sessions: [] });
      try {
        const st = fs.statSync(this.sessionsFile);
        this.cache = { mtimeMs: st.mtimeMs, size: st.size, data };
      } catch {
        this.cache = null;
      }
      return data;
    } catch (e) {
      log.warn('会话库读取失败（疑似空文件/损坏，事故件已留证），降级为无会话：' + (e as Error).message);
      return { sessions: [] };
    }
  }
  private saveSessions(data: SessionsFile): void {
    writeJsonAtomic(this.sessionsFile, data, { secret: true });
    try {
      const st = fs.statSync(this.sessionsFile);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data }; // 写后即刻刷新（下一次读免重解析）
    } catch {
      this.cache = null;
    }
  }
}
