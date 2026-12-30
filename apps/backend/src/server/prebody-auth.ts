import type { NextFunction, Request, Response } from 'express';
import { getAuth } from '../auth/middleware.js';
import type { AuthService } from '../auth/service.js';
import type { ApiServiceStore } from '../apiservice/store.js';
import { internalTokenOk } from '../core/internal-token.js';
import {
  INTERNAL_ONLY_PREFIXES,
  MACHINE_TOKEN_ROUTES,
  SELF_AUTH_PREFIXES,
  SESSION_OR_INTERNAL_PREFIXES,
  matchesPrefix,
} from './body-policy.js';

export type PrebodyAuthResult =
  | { kind: 'api-key'; username: string }
  | { kind: 'internal-token' }
  | { kind: 'guard-token' };

export function getPrebodyAuth(res: Response): PrebodyAuthResult | null {
  return (res.locals.owlagentPrebodyAuth as PrebodyAuthResult | undefined) ?? null;
}

function accept(res: Response, result: PrebodyAuthResult): void {
  res.locals.owlagentPrebodyAuth = result;
}

export function authenticateApiKeyRequest(
  req: Request,
  res: Response,
  store: ApiServiceStore,
  auth?: AuthService,
): string | null {
  const previous = getPrebodyAuth(res);
  if (previous?.kind === 'api-key') return previous.username;

  const header = String(req.headers.authorization || '');
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const key = match ? match[1].trim() : '';
  const username = key ? store.verify(key) : null;
  if (!username) {
    res.status(401).json({ error: { message: '无效的 API 密钥', type: 'invalid_request_error', code: 'invalid_api_key' } });
    return null;
  }
  if (auth) {
    const account = auth.accounts.findByUsername(username);
    if (!account || !auth.isUsable(account)) {
      res.status(401).json({ error: { message: '该账号已停用或已过期', type: 'invalid_request_error', code: 'account_disabled' } });
      return null;
    }
  }
  store.touch(key);
  accept(res, { kind: 'api-key', username });
  return username;
}

export interface PrebodyAuthDeps {
  apiServiceStore: ApiServiceStore;
  auth?: AuthService;
  verifyGuardToken: (token: unknown) => boolean;
}

export function createPrebodyAuth(deps: PrebodyAuthDeps) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (matchesPrefix(req.path, SELF_AUTH_PREFIXES)) {
      if (authenticateApiKeyRequest(req, res, deps.apiServiceStore, deps.auth)) next();
      return;
    }
    if (matchesPrefix(req.path, INTERNAL_ONLY_PREFIXES)) {
      if (!internalTokenOk(req)) {
        res.status(401).json({ error: 'internal token required' });
        return;
      }
      accept(res, { kind: 'internal-token' });
      next();
      return;
    }
    if (matchesPrefix(req.path, SESSION_OR_INTERNAL_PREFIXES)) {
      if (internalTokenOk(req)) accept(res, { kind: 'internal-token' });
      else if (!getAuth(res)) {
        res.status(401).json({ error: '未登录或登录已过期' });
        return;
      }
      next();
      return;
    }
    if (MACHINE_TOKEN_ROUTES.includes(req.path)) {
      if (!deps.verifyGuardToken(req.header('X-Guard-Token'))) {
        res.status(403).json({ error: '守卫令牌不对——关停请求已拒绝' });
        return;
      }
      accept(res, { kind: 'guard-token' });
    }
    next();
  };
}
