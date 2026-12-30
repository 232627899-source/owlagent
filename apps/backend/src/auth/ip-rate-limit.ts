/**
 * 公开登录入口的**按 IP 节流**（T104）。
 *
 * 为什么要有：POST /api/auth/login 每次都会跑 scryptSync（同步、CPU 重），未登录即可无限打——
 * 单机跑满 CPU 就能把整个后端拖住。这一层挡在口令校验**之前**，暴力破解与 CPU 拖垮一并防住。
 *
 * 与 login-lock.ts（按账户锁）的分工，别搞混（血泪第 22 条）：
 *  · login-lock：按**账户**记失败、到阈值**锁账户**——绝不按 IP 锁账户（同公司同出口 IP 不互相牵连）。
 *  · 本模块：按 IP 只做**节流**（429 + Retry-After），窗口内自愈、**永不锁任何账户**、不写盘不留档；
 *    且**登录成功即退还令牌**（refundToken）——正常办公室全是成功登录，桶永远是满的、撞不到限速，
 *    只有连续失败（＝暴力破解形态）才会真消耗预算。整条可用 OWLAGENT_LOGIN_RATE=0 关闭。
 */
import type { Request, Response, NextFunction } from 'express';
import { peerAddress } from '../server/proxy-protocol.js';

const WINDOW_MS = 60_000; // 令牌桶按分钟匀速回填
const DEFAULT_RATE = 60; // 缺省每分钟 60 次（正常人工登录远够用）

interface Bucket {
  tokens: number;
  last: number;
}
const buckets = new Map<string, Bucket>();

/** 每分钟允许的请求数；0（或负数）＝整条关闭。 */
export function loginRateLimit(): number {
  const raw = Number(process.env.OWLAGENT_LOGIN_RATE);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_RATE;
}

/** 客户端 IP：只有显式声明了可信反代（OWLAGENT_TRUST_PROXY·口径同 src/index.ts 的「非空即认」）
 *  才认 X-Forwarded-For 的首段——否则任何人伪造一个头就能换一只新桶、限速形同虚设。
 *  其余情况取这条连接的真实来源（server/proxy-protocol.ts）：云端 HTTPS 域名版的代理会在连接开头递上真实来源，
 *  否则后端看到的全是 127.0.0.1、全员挤一只桶（2026-09-16）；没经代理时它就是 TCP 对端，与原来一致。 */
export function clientIp(req: Pick<Request, 'headers'> & { socket?: { remoteAddress?: string } }): string {
  if (process.env.OWLAGENT_TRUST_PROXY) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xf) return xf;
  }
  return peerAddress(req.socket) || 'unknown';
}

/** 惰性清扫：顺手丢掉两个窗口没动过的桶（不开定时器——定时器会让 node:test 进程挂着不退）。 */
function sweep(now: number): void {
  if (buckets.size < 1024) return;
  for (const [k, b] of buckets) if (now - b.last > WINDOW_MS * 2) buckets.delete(k);
}

/** 取一个令牌。返回 { ok, retryAfter(秒) }。rate<=0 时恒 ok（总开关关闭）。 */
export function takeToken(ip: string, now = Date.now()): { ok: boolean; retryAfter: number } {
  const rate = loginRateLimit();
  if (rate <= 0) return { ok: true, retryAfter: 0 };
  sweep(now);
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: rate, last: now };
    buckets.set(ip, b);
  }
  b.tokens = Math.min(rate, b.tokens + ((now - b.last) / WINDOW_MS) * rate);
  b.last = now;
  if (b.tokens < 1) return { ok: false, retryAfter: Math.max(1, Math.ceil(((1 - b.tokens) * WINDOW_MS) / rate / 1000)) };
  b.tokens -= 1;
  return { ok: true, retryAfter: 0 };
}

/** 退还一个令牌（登录成功时调）——正常使用永远吃不到限速，只有连续失败才消耗预算。 */
export function refundToken(ip: string): void {
  const b = buckets.get(ip);
  if (b) b.tokens = Math.min(loginRateLimit(), b.tokens + 1);
}

/** 测试用：清空所有桶（单测之间互不串味）。 */
export function resetIpRateLimit(): void {
  buckets.clear();
}

/** express 中间件：只挂公开登录入口，已登录路由绝不经过它。 */
export const ipRateLimit = (req: Request, res: Response, next: NextFunction): void => {
  const r = takeToken(clientIp(req));
  if (r.ok) {
    next();
    return;
  }
  res.setHeader('Retry-After', String(r.retryAfter));
  res.status(429).json({ error: `登录请求过于频繁，请 ${r.retryAfter} 秒后再试` });
};
