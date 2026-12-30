import type { Request } from 'express';
import { timingSafeEqual } from 'node:crypto';

let held = '';

/**
 * 启动时登记令牌：只留在本进程内存里，不放进 process.env。放进去的话，后端拉起的每一个子进程（内置浏览器、重启时的监督器、
 * 转码程序…）都会带着它启动，而 macOS / Linux 上同一用户的任何程序都能看到别的进程启动时的环境变量（ps eww、/proc/<进程号>/environ）。
 * 真正要用的只有引擎：由 engineSpawnConfig 单独下发，引擎启动后再从自己的进程环境里抹掉（见引擎 procutil.seal_internal_secrets）。
 */
export function setInternalToken(token: string): void {
  held = token;
  delete process.env.OWLAGENT_INTERNAL_TOKEN;
}

/** 本进程登记的内部令牌；环境变量里显式给了的优先（自动化测试这样给）。 */
export function internalToken(): string {
  return process.env.OWLAGENT_INTERNAL_TOKEN || held;
}

/**
 * 同机内部可信调用的令牌校验（2026-09-21 从 browser/routes.ts 抽出成唯一真源）：引擎是后端拉起的同机子进程，经 env 继承
 * OWLAGENT_INTERNAL_TOKEN，回调 /api/browser/*（驱动内置浏览器）与 /api/knowledge-internal/*（干活中途查知识库）时带在
 * 请求头 X-OwlAgent-Internal 里——只走请求头、绝不进 URL（隐私铁律）；常量时间比较防时序侧信道；没配令牌一律不放行。
 */
export function internalTokenOk(req: Request): boolean {
  const tok = internalToken();
  const got = String(req.header('x-owlagent-internal') || '');
  if (!tok || !got || tok.length !== got.length) return false;
  try {
    return timingSafeEqual(Buffer.from(tok), Buffer.from(got));
  } catch {
    return false;
  }
}
