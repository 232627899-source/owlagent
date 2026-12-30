import { Router } from 'express';
import { type AuthService, toPublicUser } from './service.js';
import { verifyPasswordAsync } from './password.js';
import { requireAuth, getAuth, extractToken } from './middleware.js';
import { createLogger } from '../core/logger.js';
import { MEDIA_SESSION_COOKIE, mediaCookieOptions } from './media-cookie.js';
import { ipRateLimit, refundToken, clientIp } from './ip-rate-limit.js';

const log = createLogger('auth');

/**
 * 鉴权相关路由：登录/登出（公开），当前用户（需登录）。
 * onLoginSuccess：登录成功后的回调（模块 A·云端每个普通用户首登时出厂播种；幂等、fire-and-forget、绝不阻塞/连累登录）。
 */
export function createAuthRouter(
  auth: AuthService,
  onLoginSuccess?: (username: string) => void,
  localModelReady?: (username: string) => boolean,
): Router {
  const r = Router();
  // 界面据此写对启动器名称和路径示例。只给已登录的人，匿名的 /api/bootstrap/state 不带。
  const hostOs = process.platform;

  // ipRateLimit：按 IP 的**节流**（只回 429、窗口内自愈、永不锁账户、登录成功即退还预算），
  //   挡在口令计算之前防 CPU 拖垮/暴力破解；按账户锁仍由 auth.lock 负责，两层叠加互不替代。
  r.post('/login', ipRateLimit, async (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');
    if (!username || !password) {
      res.status(400).json({ error: '请输入用户名和密码' });
      return;
    }
    // 按账户限速：先看是否被锁（血泪第 22 条）
    if (auth.lock.isLocked(username)) {
      // ★security-14：把「要等多久、还能找谁」说清——原先一句「请稍后再试」，管理员自己被锁时连还要等几分钟都不知道。
      const mins = Math.max(1, Math.ceil(auth.lock.lockRemainingMs(username) / 60000));
      res.status(423).json({ error: `账户暂时被锁定，约 ${mins} 分钟后自动解锁；着急请联系管理员在「用户管理」里解锁` });
      return;
    }
    const before = auth.accounts.findByUsername(username);
    const hash = before?.passwordHash;
    const salt = before?.passwordSalt;
    const ok = !!before && !!hash && !!salt && auth.isUsable(before) &&
      await verifyPasswordAsync(password, hash, salt);
    // 等待期间管理员可能已停用账号、重置口令，或有其他登录触发锁定。
    const acc = auth.accounts.findByUsername(username);
    if (auth.lock.isLocked(username)) {
      res.status(423).json({ error: '账户暂时被锁定，请稍后再试' });
      return;
    }
    if (!acc || !ok || !auth.isUsable(acc) || acc.passwordHash !== hash || acc.passwordSalt !== salt) {
      auth.lock.recordFailure(username);
      res.status(401).json({ error: '用户名或密码错误' });
      return;
    }
    if (res.destroyed) return;
    auth.lock.recordSuccess(username);
    refundToken(clientIp(req)); // 登录成功不消耗 IP 预算（同公司同出口 IP 的正常登录永不被牵连·血泪第 22 条口径）
    const token = auth.tokens.issueSession(username);
    auth.accounts.updateLastLogin(username);
    // 公开/云端模式：把会话令牌同时写入 httpOnly 媒体 cookie——<img>/<a> 带不了 Authorization 头，
    //   媒体下载安全闸（08#28 属主）靠它识别请求者、按角色目录隔离。httpOnly 防 XSS 窃取；仅同源发送。
    //   本地模式不下发（不做属主闸、无第二用户、<img> 本就直读），保持零改动。
    //   名字 / httpOnly 等选项与之后每次请求的同步续期共用 auth/media-cookie.ts 一份（登录后会话还在用，cookie 就跟着续）。
    if (auth.publicMode) {
      res.cookie(MEDIA_SESSION_COOKIE, token, mediaCookieOptions(req));
    }
    log.info(`用户登录成功：${username}`);
    // 模块 A：登录成功 → 出厂播种（幂等；首登才真写、之后秒级跳过）。绝不阻塞响应，异常绝不连累登录。
    if (onLoginSuccess) {
      try {
        onLoginSuccess(username);
      } catch {
        /* 播种钩子异常绝不影响登录 */
      }
    }
    res.json({ token, user: toPublicUser(acc), hostOs });
  });

  r.post('/logout', (req, res) => {
    const token = extractToken(req);
    if (token) auth.tokens.revokeSession(token);
    // 一并清除媒体 cookie（httpOnly 前端 JS 清不掉，须服务端清）。path 与下发时一致才清得掉。
    res.clearCookie(MEDIA_SESSION_COOKIE, mediaCookieOptions(req));
    res.json({ ok: true });
  });

  // 本地模式引导令牌：便携双击即用——前端无需登录即可拿到内置管理员会话令牌。
  // 公开/云端模式禁用，强制走用户名密码登录（04 篇静态令牌主体语义）。
  r.get('/bootstrap-token', ipRateLimit, (req, res) => {
    if (auth.publicMode) {
      res.status(404).json({ error: '公开模式下不可用，请登录' });
      return;
    }
    // 直接读取原始 Host，拒绝 DNS 重绑定；X-Forwarded-Host 不能冒充回环来源。
    const host = String(req.headers.host || '').trim();
    const loopback = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host)
      || host === '::1'
      || /^\[::1\](?::\d+)?$/.test(host);
    if (!loopback) {
      res.status(403).json({ error: '本机引导令牌只允许通过 localhost / 127.0.0.1 获取' });
      return;
    }
    // 本机浏览器直接打开时不会带这些头，带了就说明前面有反向代理或内网穿透，访问的人可能在外网。
    // 他只要把 Host 填成 localhost 就能过上面那道核对，所以这里一律不发管理员会话，让他用账号登录。
    if (['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'forwarded'].some((name) => req.headers[name] !== undefined)) {
      res.status(403).json({ error: '经过反向代理访问时不能自动登录，请用账号和密码登录' });
      return;
    }
    const admin = auth.accounts.findByUsername('admin');
    const token = auth.tokens.issueSession('admin');
    // 仅在本机引导成功后带回当前角色的模型状态。查询异常时由客户端按原流程补查。
    let hasModel: boolean | undefined;
    if (admin && localModelReady) {
      try { hasModel = localModelReady(admin.username); } catch { /* keep session usable */ }
    }
    res.json({ token, user: admin ? toPublicUser(admin) : null, hasModel, hostOs });
  });

  // 新手引导完成/跳过落账（15 篇续·用户 2026-07-20「新建用户配置引导不见了」）：向导点「完成/跳过」时调用，
  //   标记后登录/代登/首启三处入口（都读 /api/models/state 的 needsOnboarding）不再自动进向导。幂等；代登态记在目标头上。
  r.post('/onboarded', requireAuth, (_req, res) => {
    const a = getAuth(res)!;
    auth.accounts.markOnboarded(a.username);
    res.json({ ok: true });
  });

  r.get('/me', requireAuth, (_req, res) => {
    const a = getAuth(res)!;
    const acc = auth.accounts.findByUsername(a.username);
    res.json({
      user: acc
        ? toPublicUser(acc)
        : {
            username: a.username,
            role: a.role,
            profileDir: a.profileDir,
            permissions: a.permissions,
          },
      hostOs,
      // 模块F·代登：处于代登态时回带真实管理员名，供前端渲染「你正在以 X 身份操作（管理员 Y）·退出代登」横幅，
      //   并在刷新/重进后据此恢复代登提示（user 已是目标本身）。非代登态不带此字段（零回归）。
      ...(a.impersonatedBy ? { impersonatedBy: a.impersonatedBy } : {}),
    });
  });

  return r;
}
