import type { Request, Response, NextFunction } from 'express';
import { type PermissionKey, effectivePermissions } from './permissions.js';
import { type AuthService, type AuthInfo, staticAdminAuth } from './service.js';
import { createLogger } from '../core/logger.js';
import { MEDIA_SESSION_COOKIE, mediaCookieOptions, decideMediaCookie, readCookie } from './media-cookie.js';

const auditLog = createLogger('impersonate');

export function extractToken(req: Request): string | null {
  const h = req.header('authorization');
  if (h && h.startsWith('Bearer ')) return h.slice(7).trim();
  // Anthropic 习惯：Anthropic 协议的开发者工具/切换工具也可能把本机令牌放在 x-api-key 头里（与 Bearer 同权，
  //   走的仍是同一条静态令牌/会话令牌校验链，公开模式下静态令牌依旧被禁——只是多认一个头，不扩权限）。
  const k = req.header('x-api-key');
  if (k) return k.trim();
  return null;
}

/** 取当前请求的鉴权主体（贯穿处理链；09 篇请求上下文）。 */
export function getAuth(res: Response): AuthInfo | null {
  return (res.locals.auth as AuthInfo | undefined) ?? null;
}

/** ⑧ 工作区键解析器（由 personas 存储提供）：把用户名按"当前选中角色"解析成工作区键。 */
export interface WorkspaceResolver {
  activeWorkspaceKey(username: string): string;
}

/**
 * 鉴权链（04 篇）：静态令牌(本地模式) → 会话令牌 → 无。
 * 此中间件只解析并注入 res.locals.auth，**不在此拒绝**——是否放行交给 requireAuth / requirePermission。
 * ⑧：注入 workspaceResolver 后，每请求按当前角色实时算出 workspaceKey（缺省/无则回退用户名，既有数据永不丢）。
 */
export function attachAuth(auth: AuthService, workspaceResolver?: WorkspaceResolver) {
  const wsKey = (u: string): string => {
    if (!workspaceResolver) return u;
    try {
      return workspaceResolver.activeWorkspaceKey(u) || u;
    } catch {
      return u; // 解析失败兜底回退用户名，绝不因角色解析异常影响主流程/丢数据
    }
  };
  // 云端看图 cookie 跟上当前会话（判定真源在 auth/media-cookie.ts decideMediaCookie）：凭会话 / 代登令牌认出身份的请求才对；
  //   cookie 就是当前令牌时零额外开销；打开网页那一下（/api/auth/me）顺带续期。本地 / 桌面模式不下发这枚 cookie，这里也不碰。
  const syncMediaCookie = (req: Request, res: Response, token: string, info: AuthInfo): void => {
    if (!auth.publicMode) return;
    const refresh = (req.originalUrl || req.url || '').split('?')[0] === '/api/auth/me';
    const nextToken = decideMediaCookie(auth, readCookie(req, MEDIA_SESSION_COOKIE), token, { username: info.username, role: info.role, profileDir: info.profileDir }, refresh);
    if (nextToken) res.cookie(MEDIA_SESSION_COOKIE, nextToken, mediaCookieOptions(req));
  };
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = extractToken(req);
    if (!token) {
      next();
      return;
    }
    if (!auth.publicMode && auth.tokens.verifyStaticToken(token)) {
      const info = staticAdminAuth();
      info.workspaceKey = wsKey(info.username);
      res.locals.auth = info;
      next();
      return;
    }
    // 模块F·代登（§8.1 只改身份解析这一处）：识别代登令牌 → 必须「发起管理员仍是管理员且可用」且「目标仍可用」
    //   才以**目标身份**运行（username/workspaceKey/role/permissions 全切到目标），并打 impersonatedBy 留痕。
    //   下游记忆/知识/技能/对话等全部从 username/workspaceKey 派生，故只在此切一次、其余自动跟随。
    //   发起者被降权/停用或目标被停用/过期 → 代登立即失效（不注入任何身份，交 requireAuth 兜底 401），绝不静默回退成管理员。
    const imp = auth.tokens.verifyImpersonation(token);
    if (imp) {
      const adminAcc = auth.accounts.findByUsername(imp.admin);
      const targetAcc = auth.accounts.findByUsername(imp.target);
      if (adminAcc && adminAcc.role === 'admin' && auth.isUsable(adminAcc) && targetAcc && auth.isUsable(targetAcc)) {
        const info: AuthInfo = {
          username: targetAcc.username,
          role: targetAcc.role,
          profileDir: targetAcc.profileDir,
          permissions: effectivePermissions(targetAcc.role, targetAcc.permissions),
          via: 'session',
          workspaceKey: wsKey(targetAcc.username),
          impersonatedBy: imp.admin,
        };
        res.locals.auth = info;
        syncMediaCookie(req, res, token, info);
      }
      next();
      return;
    }
    const username = auth.tokens.verifySession(token);
    if (username) {
      const acc = auth.accounts.findByUsername(username);
      if (acc && auth.isUsable(acc)) {
        const info: AuthInfo = {
          username: acc.username,
          role: acc.role,
          profileDir: acc.profileDir,
          // 鉴权放行读到的权限与 UI / 登录响应共用读时计算唯一口径 effectivePermissions——
          //   绝不回放可能过期的 acc.permissions（管理员恒全开、普通用户补默认滤废弃键）。
          //   现存账号记录都是完整 18 键、normalize 即原样，故对当下零行为改；这只是把「界面显示」与「实际放行」永久焊成同一份，
          //   日后若新增「默认开」权限键，老账号在 UI 与放行两侧会一致地拿到它（高危键默认关、缺键即关，始终朝安全侧）。
          permissions: effectivePermissions(acc.role, acc.permissions),
          via: 'session',
          workspaceKey: wsKey(acc.username),
        };
        res.locals.auth = info;
        syncMediaCookie(req, res, token, info);
      }
    }
    next();
  };
}

// 中间件的 req 一律按路由泛型 `Request<P>` 声明（2026-09-22 升 Express 5 类型）：@types/express 5 的 ParamsDictionary 是
//   { [k]: string | string[] }（只有通配参数才真会是数组），中间件若写死 `req: Request` 会把整条链的 P 推断成它，
//   后面 `req.params.id` 全变成 string | string[]；泛型化后 P 由路由字面量（'/:id'）推断，路由代码一处不用改。
/** 要求已登录，否则 401。 */
export function requireAuth<P>(_req: Request<P>, res: Response, next: NextFunction): void {
  if (!getAuth(res)) {
    res.status(401).json({ error: '未登录或登录已过期' });
    return;
  }
  next();
}

/** 要求具备某项权限（管理员恒放行），否则 403。 */
export function requirePermission(key: PermissionKey) {
  return <P>(_req: Request<P>, res: Response, next: NextFunction): void => {
    const a = getAuth(res);
    if (!a) {
      res.status(401).json({ error: '未登录' });
      return;
    }
    if (a.role === 'admin' || a.permissions[key]) {
      next();
      return;
    }
    res.status(403).json({ error: '无此操作权限' });
  };
}

/** 仅管理员可用（04 篇：用户管理/系统管理实质只对管理员开放，普通用户即使勾上也不可用）。
 *  原 admin/routes 与 users/routes 各持一份逐字节相同的副本（2026-08-25 归一于此·消费方面不变）。 */
export function requireAdmin<P>(_req: Request<P>, res: Response, next: NextFunction): void {
  const a = getAuth(res);
  if (a?.role === 'admin') {
    next();
    return;
  }
  res.status(403).json({ error: '仅管理员可用' });
}

/**
 * 模块F·代登红线（§8.3）：处于代登态（impersonatedBy 有值）时，拒绝该端点。
 * 用于「改密码 / 账户安全设置」类端点——代登者绝不能借目标身份改密码或动账户安全（防锁人/提权）。
 */
export function denyWhenImpersonating<P>(_req: Request<P>, res: Response, next: NextFunction): void {
  const a = getAuth(res);
  if (a?.impersonatedBy) {
    res.status(403).json({ error: '代登态下禁止账户管理 / 改密码等操作，请先退出代登' });
    return;
  }
  next();
}

/**
 * 模块F·强制留痕（§8.3，全局唯一审计闸）：代登态下的所有写操作（非 GET/HEAD/OPTIONS）都写审计日志，
 * 含 真实管理员 / 目标 / 方法 / 路径（时间戳由 logger 自动加）；不可关闭。挂在 attachAuth 之后、各业务路由之前。
 * 「进入/退出代登」另由 admin 路由各记一条更明确的审计；本闸兜底覆盖代登态下其余一切写操作。
 */
export function auditImpersonation(req: Request, res: Response, next: NextFunction): void {
  const a = getAuth(res);
  if (a?.impersonatedBy && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    if (req.method === 'PUT' && AUTOSAVE_PATH.test(req.path)) noteImpersonatedAutosave(a.impersonatedBy, a.username, req.path);
    else auditLog.info('代登·写操作', { admin: a.impersonatedBy, target: a.username, method: req.method, path: req.path });
  }
  next();
}

/**
 * 代登期间对话自动保存（PUT /api/chat/conversations/<id>）合并记（2026-09-27 第三份本机自检 F-21：自动保存每次一条、刷满日志）：
 * 同一管理员、同一账号、同一会话 5 分钟内——第一次照常逐条记（时刻准），后面的只计数，到点记一条「又自动保存 N 次、最后一次几点」。
 * 一次不漏（次数、时间段都在），只是不逐条刷；别的写操作一律照旧逐条记。
 */
const AUTOSAVE_PATH = /^\/api\/chat\/conversations\/[^/]+$/;
export const IMPERSONATE_AUTOSAVE_WINDOW_MS = 5 * 60_000;
const autosaveAgg = new Map<string, { n: number; last: number }>();

function noteImpersonatedAutosave(admin: string, target: string, p: string, windowMs = IMPERSONATE_AUTOSAVE_WINDOW_MS): void {
  const key = `${admin}\n${target}\n${p}`;
  const cur = autosaveAgg.get(key);
  if (cur) {
    cur.n += 1;
    cur.last = Date.now();
    return;
  }
  auditLog.info('代登·写操作', { admin, target, method: 'PUT', path: p });
  const st = { n: 0, last: 0 };
  autosaveAgg.set(key, st);
  const t = setTimeout(() => {
    autosaveAgg.delete(key);
    if (st.n) auditLog.info('代登·写操作（自动保存合并）', { admin, target, method: 'PUT', path: p, times: st.n, lastAt: new Date(st.last).toISOString() });
  }, windowMs);
  t.unref?.();
}

/** 仅供测试：用短窗口记一次（生产代码走上面的中间件）。 */
export function _noteImpersonatedAutosaveForTest(admin: string, target: string, p: string, windowMs: number): void {
  noteImpersonatedAutosave(admin, target, p, windowMs);
}
