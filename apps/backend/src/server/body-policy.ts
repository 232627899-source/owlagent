/** 公开小体路由（由 64kb 那道解析器处理；这里跳过，避免同一请求解析两次）。 */
export const PUBLIC_BODY_ROUTES = ['/api/auth/login', '/api/auth/bootstrap-token', '/api/health', '/api/version'];

/** API Key 通道；别的路径（含 /api/channels 与不在 /api 之下的根级挂载）走 attachAuth + requireAuth，不属于匿名自鉴权通道。 */
export const SELF_AUTH_PREFIXES = ['/api/v1'];

/** Guard Token 只保护精确 shutdown 路由，不覆盖管理员 restart / autostart。 */
export const MACHINE_TOKEN_ROUTES = ['/api/chat/system/shutdown'];

export const INTERNAL_ONLY_PREFIXES = ['/api/knowledge-internal', '/api/selfcheck-internal', '/api/engine-internal'];
export const SESSION_OR_INTERNAL_PREFIXES = ['/api/browser'];
export const INTERNAL_TOKEN_PREFIXES = [...INTERNAL_ONLY_PREFIXES, ...SESSION_OR_INTERNAL_PREFIXES];

export function matchesPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

export type BodyPolicy = 'big' | 'skip';

/** 只有通过 prebody-auth 校验的请求才以第三个参数获得匿名大包资格。 */
export function bodyPolicy(pathname: string, hasAuth: boolean, hasValidatedHeaderAuth = false): BodyPolicy {
  if (hasAuth) return 'big';
  if (PUBLIC_BODY_ROUTES.includes(pathname)) return 'skip';
  if (!hasValidatedHeaderAuth) return 'skip';
  if (matchesPrefix(pathname, SELF_AUTH_PREFIXES)) return 'big';
  if (MACHINE_TOKEN_ROUTES.includes(pathname)) return 'big';
  if (matchesPrefix(pathname, INTERNAL_TOKEN_PREFIXES)) return 'big';
  return 'skip';
}
