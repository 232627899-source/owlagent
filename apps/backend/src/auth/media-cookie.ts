import type { CookieOptions, Request } from 'express';

/**
 * 云端（公开模式）看图凭证：页面上的 <img>/<a>/<video> 带不了 Authorization 头，媒体下载闸（media/guard.ts）
 * 靠这枚 httpOnly cookie 认人、按账号目录放行。下发、续期、清除都认这一份名字与选项（同一逻辑只留一处）。
 *
 * 2026-09-17 修（用户真机：云端普通用户有时看不到自己发的 / 生成的图，管理员代登却看得见）：
 *   此前只在「输入用户名密码登录」那一刻发一次、固定 7 天过期；而登录会话是「边用边续期」（auth/tokens.ts renewIfActive）——
 *   一直在用的普通用户满 7 天后，页面照常能用，图片却全部 401 加载不出来（浏览器设了「关闭时清除 Cookie」的，关掉再开就这样）。
 *   管理员代登看得见，是因为那台浏览器带的是管理员自己的 cookie、而管理员放行一切。
 *   现在：每个凭会话 / 代登令牌认出身份的请求都顺手对一下这枚 cookie（缺了 / 失效了 / 属于另一个普通账号就换成当前会话），
 *   打开网页那一下（/api/auth/me）再续一次期——图片不再无声失效，也不用再手动重新登录。
 */
export const MEDIA_SESSION_COOKIE = 'oa_media_sess';
/** 与登录会话寿命一致（auth/tokens.ts SESSION_TTL_MS）；会话还在用就会被上面的同步续上。 */
export const MEDIA_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** httpOnly 防 XSS 窃取；lax＝仅同站发送；path='/' 与 logout 清除口径一致。 */
export const MEDIA_COOKIE_OPTIONS: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  path: '/',
  maxAge: MEDIA_COOKIE_MAX_AGE_MS,
};

/** HTTPS 才禁止媒体 Cookie 走明文；本机或既有 HTTP 部署仍可使用，转发头只会提高而不会降低安全级。 */
export function mediaCookieOptions(req: Pick<Request, 'secure' | 'headers'>): CookieOptions {
  const forwarded = req.headers['x-forwarded-proto'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const https = process.env.OWLAGENT_SECURE_COOKIES === '1'
    || req.secure === true
    || String(first || '').split(',')[0].trim().toLowerCase() === 'https';
  return { ...MEDIA_COOKIE_OPTIONS, secure: https };
}

/** 从请求头 Cookie 里取一个 cookie 值（不引 cookie-parser，手解一行，零依赖）。取不到→null。 */
export function readCookie(req: Pick<Request, 'headers'>, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return null;
}

/** 判定要用到的账号最小形状。 */
export interface MediaCookieAccount {
  username: string;
  role: 'admin' | 'user';
  profileDir: string;
}
/** 判定要用到的鉴权面（结构化：真 AuthService 直接满足；测试也不必造整套服务）。 */
export interface MediaCookieAuth {
  tokens: {
    verifySession(token: string): string | null;
    verifyImpersonation(token: string): { admin: string; target: string } | null;
  };
  accounts: { findByUsername(username: string): MediaCookieAccount | null | undefined };
  isUsable(acc: MediaCookieAccount): boolean;
}

/**
 * 某枚令牌此刻代表谁（只认身份、不给权限）——与 attachAuth 同一套校验：代登令牌须「发起者仍是可用的管理员、目标仍可用」，
 * 普通会话须账号仍可用；静态令牌在公开模式本就禁用，这里也不认。认不出（过期 / 已退出 / 已吊销 / 已停用）→ null。
 */
export function identityOfToken(auth: MediaCookieAuth, token: string | null): MediaCookieAccount | null {
  if (!token) return null;
  const imp = auth.tokens.verifyImpersonation(token);
  if (imp) {
    const admin = auth.accounts.findByUsername(imp.admin);
    const target = auth.accounts.findByUsername(imp.target);
    if (admin && admin.role === 'admin' && auth.isUsable(admin) && target && auth.isUsable(target)) {
      return { username: target.username, role: target.role, profileDir: target.profileDir };
    }
    return null;
  }
  const username = auth.tokens.verifySession(token);
  if (!username) return null;
  const acc = auth.accounts.findByUsername(username);
  if (!acc || !auth.isUsable(acc)) return null;
  return { username: acc.username, role: acc.role, profileDir: acc.profileDir };
}

/**
 * 浏览器里那枚看图 cookie 该不该换成本请求的令牌（纯判定：返回要写入的令牌，null＝保持不动）。current＝本请求凭 token 认出的身份。
 *   · cookie 就是当前令牌 → 平时不动；refresh（打开网页那一下）时续期；
 *   · cookie 缺了 / 失效了（过期、已退出、已吊销、账号停用）→ 换成当前令牌；
 *   · cookie 是管理员的、当前是普通身份（管理员在同一浏览器里一边自己用、一边代登别人）→ 保留：管理员 cookie 看得见全部，两个身份绝不来回抢；
 *   · cookie 是同一账号（或同为管理员）的另一枚有效会话 → 平时不动、refresh 时换成当前这枚；
 *   · 其余（cookie 属于另一个普通账号，或当前是管理员而 cookie 是普通账号）→ 换成当前令牌。
 */
export function decideMediaCookie(
  auth: MediaCookieAuth,
  cookieValue: string | null,
  token: string,
  current: MediaCookieAccount,
  refresh: boolean,
): string | null {
  if (!token) return null;
  if (cookieValue === token) return refresh ? token : null;
  const held = identityOfToken(auth, cookieValue);
  if (!held) return token;
  if (held.role === 'admin' && current.role !== 'admin') return null;
  const sameIdentity = held.role === current.role && (held.role === 'admin' || held.profileDir === current.profileDir);
  if (sameIdentity) return refresh ? token : null;
  return token;
}
