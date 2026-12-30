import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import type { Request } from 'express';
import express from 'express';
import { AuthService } from '../../src/auth/service.js';
import { attachAuth } from '../../src/auth/middleware.js';
import { createAuthRouter } from '../../src/auth/routes.js';
import { createAdminRouter } from '../../src/admin/routes.js';
import { MEDIA_SESSION_COOKIE } from '../../src/auth/media-cookie.js';

type Headers = Record<string, string>;
type HeaderStrategy = (token: string) => Headers;

const bearer: HeaderStrategy = (token) => ({ authorization: `Bearer ${token}` });
const apiKey: HeaderStrategy = (token) => ({ 'x-api-key': token });

async function startApp(publicMode = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-auth-token-headers-'));
  const auth = new AuthService(root, { publicMode });
  auth.init();
  for (const username of ['alice', 'bob']) {
    auth.accounts.createUser({ username, password: 'pw123456', role: 'user' });
  }
  const app = express();
  app.use(express.json());
  app.use(attachAuth(auth));
  app.use('/api/auth', createAuthRouter(auth));
  app.use('/api/admin', createAdminRouter(auth));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    auth,
    base,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function request(base: string, route: string, headers: Headers = {}, method = 'GET') {
  return fetch(base + route, { method, headers });
}

function assertMediaCookieCleared(res: Response): void {
  const cookie = res.headers.getSetCookie().find((value) => value.startsWith(`${MEDIA_SESSION_COOKIE}=;`));
  assert.ok(cookie, 'logout 必须返回媒体 Cookie 清除头');
  assert.match(cookie, /Path=\//i);
  assert.match(cookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/i);
}

async function checkLogout(strategy: HeaderStrategy): Promise<void> {
  const app = await startApp();
  try {
    const token = app.auth.tokens.issueSession('admin');
    const ordinary = app.auth.tokens.issueSession('bob');
    for (const headers of [bearer(token), apiKey(token)]) {
      const before = await request(app.base, '/api/auth/me', headers);
      assert.equal(before.status, 200, '登出前同一令牌经两种头都必须实际通过');
    }

    const logout = await request(app.base, '/api/auth/logout', strategy(token), 'POST');
    assert.equal(logout.status, 200);
    assertMediaCookieCleared(logout);
    assert.equal(app.auth.tokens.verifySession(token), null);

    for (const headers of [bearer(token), apiKey(token)]) {
      const after = await request(app.base, '/api/auth/me', headers);
      assert.equal(after.status, 401, '登出后同一令牌经两种头都必须失效');
    }
    assert.equal(app.auth.tokens.verifySession(ordinary), 'bob', '另一个普通会话不得被误吊销');
    const ordinaryMe = await request(app.base, '/api/auth/me', apiKey(ordinary));
    assert.equal(ordinaryMe.status, 200);
  } finally {
    await app.stop();
  }
}

test('extractToken 导出共享解析器，Bearer 优先于 x-api-key', async () => {
  const { extractToken } = await import('../../src/auth/middleware.js');
  assert.equal(typeof extractToken, 'function');
  const req = (headers: Headers): Request => ({
    header: (name: string) => headers[name.toLowerCase()],
  }) as Request;
  assert.equal(extractToken(req(bearer(' bearer-token '))), 'bearer-token');
  assert.equal(extractToken(req(apiKey(' api-key-token '))), 'api-key-token');
  assert.equal(extractToken(req({ ...bearer('bearer-wins'), ...apiKey('api-key-loses') })), 'bearer-wins');
  assert.equal(extractToken(req({ authorization: 'Basic no', ...apiKey('api-key-fallback') })), 'api-key-fallback');
  assert.equal(extractToken(req({})), null);
});

test('logout：Bearer 吊销实际令牌，两种头随后都 401，普通会话与媒体 Cookie 清理不受影响', async () => {
  await checkLogout(bearer);
});

test('logout：x-api-key 吊销实际令牌，两种头随后都 401，普通会话与媒体 Cookie 清理不受影响', async () => {
  await checkLogout(apiKey);
});

test('x-api-key 退出代登会吊销代登令牌，原管理员普通会话不受影响', async () => {
  const app = await startApp();
  try {
    const adminToken = app.auth.tokens.issueSession('admin');
    const entered = await fetch(`${app.base}/api/admin/impersonate`, {
      method: 'POST',
      headers: { ...apiKey(adminToken), 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'bob' }),
    });
    assert.equal(entered.status, 200);
    const { token } = await entered.json() as { token: string };
    assert.ok(app.auth.tokens.verifyImpersonation(token));
    const before = await request(app.base, '/api/auth/me', apiKey(token));
    assert.equal(before.status, 200);
    assert.equal((await before.json() as { impersonatedBy?: string }).impersonatedBy, 'admin');

    const exited = await request(app.base, '/api/admin/impersonate/exit', apiKey(token), 'POST');
    assert.equal(exited.status, 200);
    assert.equal(app.auth.tokens.verifyImpersonation(token), null);
    for (const headers of [bearer(token), apiKey(token)]) {
      const after = await request(app.base, '/api/auth/me', headers);
      assert.equal(after.status, 401);
    }
    assert.equal(app.auth.tokens.verifySession(adminToken), 'admin');
    const adminMe = await request(app.base, '/api/auth/me', bearer(adminToken));
    assert.equal(adminMe.status, 200);
  } finally {
    await app.stop();
  }
});

test('logout 双头优先级与 attachAuth 一致，无效 Bearer 不回退也不吊销 x-api-key', async () => {
  const app = await startApp();
  try {
    const adminToken = app.auth.tokens.issueSession('admin');
    const bobToken = app.auth.tokens.issueSession('bob');
    const both = { ...bearer(adminToken), ...apiKey(bobToken) };
    const me = await request(app.base, '/api/auth/me', both);
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { user: { username: string } }).user.username, 'admin');

    const logout = await request(app.base, '/api/auth/logout', both, 'POST');
    assert.equal(logout.status, 200);
    assert.equal(app.auth.tokens.verifySession(adminToken), null, '只吊销优先的 Bearer 令牌');
    assert.equal(app.auth.tokens.verifySession(bobToken), 'bob', '不得改吊销另一个头里的令牌');
    assert.equal((await request(app.base, '/api/auth/me', apiKey(bobToken))).status, 200);

    const invalidFirst = { ...bearer('invalid-bearer'), ...apiKey(bobToken) };
    assert.equal((await request(app.base, '/api/auth/me', invalidFirst)).status, 401, '无效 Bearer 不得回退到 x-api-key 鉴权');
    assert.equal((await request(app.base, '/api/auth/logout', invalidFirst, 'POST')).status, 200);
    assert.equal(app.auth.tokens.verifySession(bobToken), 'bob', '无效 Bearer 不得改吊销 x-api-key 令牌');
    assert.equal((await request(app.base, '/api/auth/me', apiKey(bobToken))).status, 200);
  } finally {
    await app.stop();
  }
});

test('退出代登双头优先级与 attachAuth 一致，只吊销 Bearer 选中的代登令牌', async () => {
  const app = await startApp();
  try {
    const bearerImp = app.auth.tokens.issueImpersonation('admin', 'bob').token;
    const apiKeyImp = app.auth.tokens.issueImpersonation('admin', 'alice').token;
    const both = { ...bearer(bearerImp), ...apiKey(apiKeyImp) };
    const me = await request(app.base, '/api/auth/me', both);
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { user: { username: string } }).user.username, 'bob');

    const exited = await request(app.base, '/api/admin/impersonate/exit', both, 'POST');
    assert.equal(exited.status, 200);
    assert.equal(app.auth.tokens.verifyImpersonation(bearerImp), null);
    assert.ok(app.auth.tokens.verifyImpersonation(apiKeyImp));
    assert.equal((await request(app.base, '/api/auth/me', bearer(bearerImp))).status, 401);
    const other = await request(app.base, '/api/auth/me', apiKey(apiKeyImp));
    assert.equal(other.status, 200);
    assert.equal((await other.json() as { user: { username: string } }).user.username, 'alice');
  } finally {
    await app.stop();
  }
});

test('本地静态令牌 logout 无会话匹配仍无害，两种头之后都继续可用', async () => {
  const app = await startApp(false);
  try {
    const token = app.auth.tokens.getStaticToken();
    assert.equal(app.auth.tokens.verifySession(token), null);
    for (const strategy of [bearer, apiKey]) {
      assert.equal((await request(app.base, '/api/auth/me', strategy(token))).status, 200);
      const logout = await request(app.base, '/api/auth/logout', strategy(token), 'POST');
      assert.equal(logout.status, 200);
      assertMediaCookieCleared(logout);
      assert.equal(app.auth.tokens.verifyStaticToken(token), true);
      assert.equal(app.auth.tokens.verifySession(token), null);
      assert.equal((await request(app.base, '/api/auth/me', strategy(token))).status, 200);
    }
  } finally {
    await app.stop();
  }
});

test('本机引导令牌只认回环 Host，伪造 Host 或转发头不得领取管理员会话', async () => {
  const app = await startApp(false);
  const get = (host: string, forwardedHost?: string) => new Promise<{ status: number; body: { token?: string } }>((resolve, reject) => {
    const url = new URL(app.base);
    const req = http.get({
      hostname: url.hostname,
      port: url.port,
      path: '/api/auth/bootstrap-token',
      headers: { Host: host, ...(forwardedHost ? { 'X-Forwarded-Host': forwardedHost } : {}) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode || 0, body: JSON.parse(text || '{}') }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
  });
  try {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      const result = await get(host);
      assert.equal(result.status, 200, `回环 Host 应保留：${host}`);
      assert.equal(app.auth.tokens.verifySession(result.body.token || ''), 'admin');
    }
    for (const forwarded of [undefined, 'localhost']) {
      const result = await get('evil.example', forwarded);
      assert.equal(result.status, 403, '恶意 Host 不能借转发头变成回环');
      assert.equal(result.body.token, undefined, '拒绝时不得签发管理员令牌');
    }
  } finally {
    await app.stop();
  }
});

test('公开登录媒体 Cookie 按传输安全级设置 Secure，HTTP 登录仍可使用', async () => {
  const app = await startApp(true);
  const login = async (https: boolean) => {
    const response = await fetch(`${app.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(https ? { 'x-forwarded-proto': 'https' } : {}) },
      body: JSON.stringify({ username: 'alice', password: 'pw123456' }),
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${MEDIA_SESSION_COOKIE}=`));
    assert.ok(cookie, '公开登录应下发热媒体 Cookie');
    assert.match(cookie, /HttpOnly/i);
    return cookie;
  };
  try {
    assert.match(await login(true), /;\s*Secure\b/i, 'HTTPS 必须设置 Secure');
    assert.doesNotMatch(await login(false), /;\s*Secure\b/i, '既有 HTTP 部署不应被 Secure 属性断掉');
  } finally {
    await app.stop();
  }
});

test('运行 OwlAgent 的系统只告诉已登录的人：/me、登录和本机引导带 hostOs，未登录拿不到', async () => {
  const cloud = await startApp(true);
  try {
    const login = await fetch(cloud.base + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'pw123456' }),
    });
    const session = await login.json() as { token: string; hostOs?: string };
    assert.equal(session.hostOs, process.platform);
    const me = await (await request(cloud.base, '/api/auth/me', bearer(session.token))).json() as { hostOs?: string };
    assert.equal(me.hostOs, process.platform);
    for (const route of ['/api/auth/me', '/api/auth/bootstrap-token']) {
      const denied = await request(cloud.base, route);
      assert.ok(denied.status >= 400, route + ' 未登录应被拒绝');
      assert.equal((await denied.json() as { hostOs?: string }).hostOs, undefined);
    }
  } finally {
    await cloud.stop();
  }
  const local = await startApp(false);
  try {
    const boot = await (await request(local.base, '/api/auth/bootstrap-token')).json() as { token?: string; hostOs?: string };
    assert.ok(boot.token);
    assert.equal(boot.hostOs, process.platform);
  } finally {
    await local.stop();
  }
});

test('本机引导令牌不发给经反向代理来的请求：外网把 Host 填成 localhost 也拿不到', async () => {
  const app = await startApp(false);
  const { port } = new URL(app.base);
  // fetch 不许改 Host，这里用 http 发，才能做出「Host 是 localhost、实际来自反代」的请求。
  const get = (headers: Headers) => new Promise<{ status: number; token?: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/auth/bootstrap-token', headers: { host: 'localhost', ...headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part: string) => { body += part; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, token: (JSON.parse(body) as { token?: string }).token }));
    }).on('error', reject);
  });
  const proxied: Headers[] = [{ 'x-forwarded-for': '203.0.113.9' }, { 'x-forwarded-proto': 'https' }, { 'x-real-ip': '203.0.113.9' }, { forwarded: 'for=203.0.113.9' }];
  try {
    for (const headers of proxied) {
      const denied = await get(headers);
      assert.deepEqual([denied.status, denied.token], [403, undefined], JSON.stringify(headers));
    }
    const direct = await get({});
    assert.equal(direct.status, 200);
    assert.ok(direct.token, '本机直接打开照旧免登录');
  } finally {
    await app.stop();
  }
});
