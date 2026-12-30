import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import type { AuthService } from '../auth/service.js';
import type { MediaStore } from './store.js';
import { NAME_SIDECAR_SUFFIX, sidecarOwnerOf } from './store.js';
import { MediaStorageError, type MediaStorage } from './storage.js';
import { getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import { resolveAppDataRoot } from '../config/paths.js';
import { foldNameKey } from '../core/platform/fs-case.js';
import { MEDIA_SESSION_COOKIE, identityOfToken, readCookie } from '../auth/media-cookie.js';

const log = createLogger('media');

/** 媒体会话 cookie 名与读取（httpOnly，仅公开模式用；让 <img>/<a> 也能鉴权）——真源在 auth/media-cookie.ts（下发 / 续期 / 清除同一份），这里原样转出，老引用不动。 */
export { MEDIA_SESSION_COOKIE, readCookie };

/**
 * 可对外托管下载的媒体类型白名单（08#28 第一道闸·正向白名单）：
 * 这几类是给前端 `<img>`/`<a>`/`<video>` 引用的产物（含 recordings＝录屏创作「我的录像」库，要能在浏览器里播放/下载）；
 * scratch(临时WAV)/transcripts(转写缓存·可能含聊天逐字稿)/.name(旁车真实文件名) 等**服务端内部文件**一律不对外托管（哪怕在受管区内）。
 * 注：须与 store.ts 的 MEDIA_CATEGORIES（按 URL 反解/删除口径）保持一致。
 */
const SERVABLE_CATEGORIES = new Set(['images', 'audio', 'video', 'files', 'recordings']);

/**
 * 会话/代登令牌 → 属主判定所需的最小身份 `{ role, userSeg }`。
 * 身份校验与看图 cookie 的同步共用 auth/media-cookie.ts identityOfToken 一份（verifyImpersonation/verifySession + findByUsername + isUsable），
 * 不重造校验逻辑；静态令牌在公开模式本就禁用，这里也不认（与 attachAuth 一致）。取不到/停用/过期→null。
 * 导出供 studio 预览代理同款鉴权复用（<video> 也只能带 cookie·与 /api/media 同一信任口径）。
 */
export function ownerFromToken(
  auth: AuthService,
  media: MediaStore,
  token: string | null,
): { role: 'admin' | 'user'; userSeg: string; username: string } | null {
  const id = identityOfToken(auth, token);
  return id ? { role: id.role, userSeg: media.userSeg(id.profileDir), username: id.username } : null;
}

/** 属主闸认「本人别名目录」要用到的账号名录（bootstrap 用真账号库 + 角色库接上；缺省＝不认别名，与改前逐字节一致）。 */
export interface MediaOwnerDirectory {
  /** 全部账号（用户名 + 专属目录名；角色供后台通道恢复同一属主口径）。 */
  accounts(): Array<{ username: string; profileDir: string; role?: 'admin' | 'user' }>;
  /** 某账号的全部工作区键（默认角色＝用户名本身 + 各自建角色 r:<id>）。 */
  workspaceKeysOf(username: string): string[];
}

/**
 * 这个目录名是不是请求者本人的「别名目录」（2026-09-17·用户真机追查时一并查出）：
 *   外部通道（个人微信 / 企业微信 / 钉钉 / 飞书）收发的图与文件按「工作区键」落盘（默认角色＝用户名、自建角色＝r:<id>），
 *   而属主闸只认账号专属目录（u-<名>-<摘要>）——普通用户在「外部通道记录」里看自己的图一律 403（管理员放行一切，所以代登看得见）。
 *   这里把本人工作区键净化后的目录也认作本人的，但只在**不和任何其他账号撞名**时才认：
 *   与别人的专属目录名、或别人任一工作区键净化后撞上一律不认（例如叫 default 的普通用户，绝对拿不到管理员 default 目录里的东西）。
 *   只加这一条「本人」判据，越权规则一个字没放松；纯函数，segOf 注入（＝MediaStore.userSeg 同一把净化尺）。
 */
export function mediaSegKey(seg: string, root = process.env.OWLAGENT_FILES_ROOT || resolveAppDataRoot()): string {
  return foldNameKey(seg, root); // 大小写算不算两个目录，按媒体所在磁盘的真实行为判（Windows、多数 macOS 磁盘不分）
}

export function isOwnAliasSeg(seg: string, username: string, dir: MediaOwnerDirectory, segOf: (k: string) => string, root?: string): boolean {
  const key = (s: string): string => mediaSegKey(s, root);
  const wanted = key(seg);
  if (!wanted || !username) return false;
  if (!dir.workspaceKeysOf(username).some((k) => key(segOf(k)) === wanted)) return false;
  for (const a of dir.accounts()) {
    if (a.username === username) continue;
    if (key(segOf(a.profileDir)) === wanted) return false;
    if (dir.workspaceKeysOf(a.username).some((k) => key(segOf(k)) === wanted)) return false;
  }
  return true;
}

/** 本人专属目录与他人的专属目录或工作区别名撞名时，归属不可判定；缺名录时保留旧直配口径。 */
export function hasOwnProfileCollision(
  media: MediaStore,
  username: string,
  profileDir: string,
  owners?: MediaOwnerDirectory,
): boolean | null {
  if (!owners || !username || !profileDir) return null;
  const keyOf = (dir: string): string => mediaSegKey(media.userSeg(dir), media.directory);
  const seg = keyOf(profileDir);
  try {
    for (const account of owners.accounts()) {
      if (account.username === username) continue;
      if (keyOf(account.profileDir) === seg) return true;
      if (owners.workspaceKeysOf(account.username).some((key) => keyOf(key) === seg)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * 媒体下载安全闸（08#28 铁律·下载三道闸）——挂在媒体路由与 express.static 之间：
 *   ① 白名单：只放行 `/<user>/<images|audio|video|files>/<basename>` 形态；其余（scratch/transcripts/
 *      .name 旁车 / 点文件 / 目录穿越 / 非媒体子目录）一律 404。
 *   ② 属主：**公开/云端模式**下请求者只能取自己角色目录下的产物（管理员放行），越权 403、未登录 401；
 *      `<img>`/`<a>` 带不了 Authorization 头 → 认 httpOnly 媒体 cookie（login 时按公开模式下发）。
 *   ③ 机密黑名单：由①正向白名单天然覆盖（只放媒体四类），再显式拒 `.` 开头与 `.name` 旁车兜底。
 *
 * 本地/桌面模式（单机可信、仅 localhost、唯一静态令牌主体）只做 ①③（对合法媒体零回归），不做②——
 * 那里 `<img>` 无从带令牌、也没有第二个用户可越权，加属主闸只会平白打断本机看图。
 */
/**
 * ★X-05（2026-09-12）死链体面降级：挂在 express.static **之后**——URL 合法（过了三道闸）但文件已被
 * 清理/过期时，回一页人话（老对话里的图片/文档点开不再是 Express 那句冷冰冰的 Cannot GET）。
 * 状态仍是 404（语义不变：前端 <img> onerror 重试占位、下载计数、缓存行为全都照旧），只换「直接点开」那页。
 */
export function mediaGoneFallback(req: Request, res: Response): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(404).end();
    return;
  }
  res.removeHeader('Content-Disposition');
  const storage = res.locals?.mediaStorage as MediaStorage | undefined;
  const offline = !!storage && !storage.readable();
  if (offline) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '5');
    if (!req.headers.accept?.includes('text/html')) {
      res.status(503).json(new MediaStorageError().body());
      return;
    }
  }
  const title = offline ? '附件目录暂时不可用' : '这份文件已不在';
  const detail = offline
    ? '暂时无法读取附件，请检查存储盘和目录，或联系管理员。<br>目录恢复后刷新本页即可重试。'
    : '它可能已被清理或过了保存期。对话记录还在，但这份内容打不开了。<br>若是刚生成的文件，回到对话里让 AI 重新做一份即可。';
  res.status(offline ? 503 : 404).type('html').send(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + title + '</title>'
    + '<style>body{font-family:system-ui,"PingFang SC","Microsoft YaHei",sans-serif;background:#f7f7f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}'
    + '.card{background:#fff;border:1px solid #e5e5ea;border-radius:14px;padding:28px 32px;max-width:420px;text-align:center;color:#333;box-shadow:0 4px 18px rgba(0,0,0,.05)}'
    + '.t{font-size:17px;font-weight:600;margin-bottom:10px}.d{font-size:13px;color:#777;line-height:1.7}</style></head>'
    + '<body><div class="card"><div class="t">' + title + '</div>'
    + '<div class="d">' + detail + '</div>'
    + '</div></body></html>',
  );
}

export function createMediaGuard(auth: AuthService, media: MediaStore, owners?: MediaOwnerDirectory) {  return (req: Request, res: Response, next: NextFunction): void => {
    // 以 originalUrl 为准剥掉挂载前缀再解码，避免不同 Express 版本对 req.path 处理差异；顺带避开编码穿越。
    const raw = (req.originalUrl || req.url || '').split('?')[0].split('#')[0];
    const rawRel = raw.startsWith('/api/media') ? raw.slice('/api/media'.length) : raw;
    let rel: string;
    try {
      rel = decodeURIComponent(rawRel);
    } catch {
      res.status(400).end();
      return;
    }
    if (rel.includes('\0') || rel.includes('..')) {
      res.status(403).end();
      return;
    }
    const m = /^\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(rel);
    if (!m) {
      res.status(404).end();
      return;
    }
    const urlUser = m[1];
    const cat = m[2];
    const file = m[3];
    if (!SERVABLE_CATEGORIES.has(cat)) {
      res.status(404).end();
      return;
    }
    // 机密黑名单兜底：点文件（.token/.env 等）与 .name 旁车绝不外发。
    if (file.startsWith('.') || file.endsWith(NAME_SIDECAR_SUFFIX)) {
      res.status(404).end();
      return;
    }
    // ★T132 补上另外两种旁车：`.source`（PPT 真源大纲）与 `.t`（出生戳·0 字节）都是服务端内部文件，
    //   不该被当媒体发出去。判据带「同目录真有同名主文件」——真名就叫 `<uuid>.t` / `<uuid>.source`
    //   的产物照常下载得到（铁律 0：只堵真旁车，绝不顺手砍掉用户本来能下的文件）。
    if (sidecarOwnerOf(file, (base) => fs.existsSync(path.join(media.directory, urlUser, cat, base)))) {
      res.status(404).end();
      return;
    }

    // ② 属主闸——仅公开/云端模式。
    if (auth.publicMode) {
      const hdr = getAuth(res); // attachAuth 已按 Authorization 头解析（fetch 请求走这条）
      let role: 'admin' | 'user' | null = hdr?.role ?? null;
      let userSeg: string | null = hdr ? media.userSeg(hdr.profileDir) : null;
      let username: string | null = hdr?.username ?? null;
      if (!hdr) {
        // 无鉴权头 → <img>/<a> 场景，认 httpOnly 媒体 cookie。
        const o = ownerFromToken(auth, media, readCookie(req, MEDIA_SESSION_COOKIE));
        if (o) {
          role = o.role;
          userSeg = o.userSeg;
          username = o.username;
        }
      }
      if (!role || !userSeg) {
        res.status(401).end();
        return;
      }
      let profileDir = hdr?.profileDir || '';
      if (!profileDir && owners && username) {
        try {
          const current = owners.accounts().find((a) => a.username === username);
          if (!current) { res.status(403).end(); return; }
          profileDir = current.profileDir;
        } catch {
          res.status(403).end();
          return;
        }
      }
      if (role !== 'admin' && hasOwnProfileCollision(media, username || '', profileDir, owners)) {
        log.info(`媒体目录归属冲突已拦下（公开模式）：请求目录 ${urlUser} / 实际属主 ${userSeg}`);
        res.status(403).end();
        return;
      }
      // 本人别名目录（外部通道按工作区键落盘的图 / 文件）：不和任何其他账号撞名才认，见 isOwnAliasSeg
      const ownAlias = role !== 'admin' && userSeg !== urlUser && !!owners && !!username && isOwnAliasSeg(urlUser, username, owners, (k) => media.userSeg(k), media.directory);
      if (role !== 'admin' && userSeg !== urlUser && !ownAlias) {
        log.info(`媒体越权已拦下（公开模式）：请求目录 ${urlUser} / 实际属主 ${userSeg}`);
        res.status(403).end();
        return;
      }
    }

    if (cat === 'files' && /\.(?:docx?|xlsx?|pptx?)$/i.test(file)) {
      // 普通导航可能被浏览器/Office 扩展转去在线预览，而预览服务没有用户的媒体 Cookie；已授权的原文件应直接下载。
      res.setHeader('Content-Disposition', 'attachment');
    }
    // 鉴权后才传给下载兜底，正常命中静态文件不额外探测目录。
    if (res.locals) res.locals.mediaStorage = media.storage;
    next(); // 通过 → 交 express.static 真正发文件
  };
}
