import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type Express } from 'express';
import type { AddressInfo } from 'node:net';
import { attachAuth, getAuth, requireAuth } from '../../src/auth/middleware.js';
import { AuthService } from '../../src/auth/service.js';
import { ApiServiceStore } from '../../src/apiservice/store.js';
import {
  authenticateApiKeyRequest,
  createPrebodyAuth,
  getPrebodyAuth,
  type PrebodyAuthDeps,
} from '../../src/server/prebody-auth.js';
import { createOpenAICompatRouter, normalizeOpenAIContent } from '../../src/apiservice/routes.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { MediaStore } from '../../src/media/store.js';
import { Vault } from '../../src/core/vault.js';
import { createKnowledgeInternalRouter } from '../../src/knowledge/internal-routes.js';
import { issueKnowledgeGrant, _resetKnowledgeGrantsForTest } from '../../src/knowledge/search-grants.js';
import { createBrowserRouter } from '../../src/browser/routes.js';
import { BrowserManager } from '../../src/browser/manager.js';
import type { HarvestStore } from '../../src/browser/harvest.js';
import { createSystemRouter } from '../../src/chat/system-routes.js';
import { ProcessGuard } from '../../src/runtime/process-guard.js';
import { isReady, markReady } from '../../src/server/bootstrap.js';
import { registerShutdownHandler } from '../../src/core/runtime-scope.js';
import { bodyPolicy, PUBLIC_BODY_ROUTES } from '../../src/server/body-policy.js';

const anonymousAuth = Object.assign(Object.create(AuthService.prototype) as AuthService, {
  publicMode: false,
  tokens: {
    verifyStaticToken: () => false,
    verifyImpersonation: () => null,
    verifySession: () => null,
  },
  accounts: { findByUsername: () => null },
  isUsable: () => false,
});

const unusedApiServiceStore = Object.assign(Object.create(ApiServiceStore.prototype) as ApiServiceStore, {
  verify: () => null,
  touch: () => undefined,
});

function accountAuth(usable = true): AuthService {
  const account = { username: 'alice', role: 'admin', profileDir: 'alice', permissions: {} };
  return Object.assign(Object.create(AuthService.prototype) as AuthService, {
    publicMode: false,
    tokens: {
      verifyStaticToken: () => false,
      verifyImpersonation: () => null,
      verifySession: (token: string) => token === 'session-alice' ? 'alice' : null,
    },
    accounts: {
      findByUsername: (username: string) => username === 'alice' ? account : null,
    },
    isUsable: () => usable,
  });
}

function parserApp(
  mount: (app: Express) => void,
  deps: Partial<PrebodyAuthDeps> = {},
): { app: Express; parserCalls: () => number } {
  const app = express();
  let calls = 0;
  app.use(PUBLIC_BODY_ROUTES, express.json({ limit: '64kb' }));
  app.use(PUBLIC_BODY_ROUTES, ((err: Error & { type?: string; status?: number }, _req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      res.status(413).json({ error: 'public body too large' });
      return;
    }
    next(err);
  }) as express.ErrorRequestHandler);
  app.use(attachAuth(deps.auth ?? anonymousAuth));
  app.use(createPrebodyAuth({
    apiServiceStore: deps.apiServiceStore ?? unusedApiServiceStore,
    auth: deps.auth,
    verifyGuardToken: deps.verifyGuardToken ?? (() => false),
  }));
  const bigJson = express.json({ limit: '100mb' });
  app.use((req, res, next) => {
    if (bodyPolicy(req.path, !!getAuth(res), !!getPrebodyAuth(res)) === 'skip') {
      next();
      return;
    }
    calls += 1;
    bigJson(req, res, next);
  });
  mount(app);
  return { app, parserCalls: () => calls };
}

interface TestResponse {
  status: number;
  json: Record<string, any>;
}

async function request(
  app: Express,
  pathname: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<TestResponse> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const method = options.method ?? 'POST';
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: {
        ...(hasBody ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
      body: hasBody ? JSON.stringify(options.body ?? { payload: 'x'.repeat(128 * 1024) }) : undefined,
    });
    const text = await response.text();
    let json: Record<string, any> = {};
    try { json = JSON.parse(text) as Record<string, any>; } catch { json = { raw: text }; }
    return { status: response.status, json };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function post(
  app: Express,
  pathname: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<TestResponse> {
  return request(app, pathname, { headers, body });
}

function enabledKey(dir: string): { store: ApiServiceStore; key: string } {
  const store = new ApiServiceStore(dir);
  store.setEnabled(true);
  const created = store.createKey('alice', 'test');
  assert.ok(created);
  return { store, key: created.plainKey };
}

function writeGuard(dir: string, token: string): void {
  fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify({
    pid: process.pid,
    token,
    image: process.execPath,
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
  }));
}

function browserStub(calls: string[]): BrowserManager {
  return Object.assign(Object.create(BrowserManager.prototype) as BrowserManager, {
    goBack: async () => { calls.push('back'); },
    goForward: async () => { calls.push('forward'); },
    reload: async () => { calls.push('reload'); },
  });
}

test('/api/v1 错误 API Key 在 big parser 前 401', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-prebody-api-'));
  try {
    const { store } = enabledKey(dir);
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/v1', createOpenAICompatRouter(store, {} as ModelStore));
    }, { apiServiceStore: store });
    const result = await post(app, '/api/v1/chat/completions', { authorization: 'Bearer wrong-key' });
    assert.deepEqual({ status: result.status, parserCalls: parserCalls() }, { status: 401, parserCalls: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API Key 有效但账号不可用在 big parser 前 401，且不 touch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-prebody-disabled-'));
  try {
    const { store, key } = enabledKey(dir);
    const auth = accountAuth(false);
    let touches = 0;
    const touch = store.touch.bind(store);
    store.touch = (plainKey: string) => { touches += 1; touch(plainKey); };
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/v1', createOpenAICompatRouter(store, {} as ModelStore, undefined, undefined, undefined, undefined, undefined, auth));
    }, { apiServiceStore: store, auth });
    const result = await post(app, '/api/v1/chat/completions', { authorization: `Bearer ${key}` });
    assert.equal(result.status, 401);
    assert.equal(result.json.error.code, 'account_disabled');
    assert.equal(parserCalls(), 0);
    assert.equal(touches, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('有效 API Key 的大图片完整解析，verify/touch 各一次且复用同一结果', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-prebody-image-'));
  try {
    const { store, key } = enabledKey(dir);
    const auth = accountAuth();
    let verifies = 0;
    let touches = 0;
    const verify = store.verify.bind(store);
    const touch = store.touch.bind(store);
    store.verify = (plainKey: string) => { verifies += 1; return verify(plainKey); };
    store.touch = (plainKey: string) => { touches += 1; touch(plainKey); };
    const { app, parserCalls } = parserApp((app) => {
      app.post('/api/v1/chat/completions', (req, res) => {
        const username = authenticateApiKeyRequest(req, res, store, auth);
        const messages = (req.body as { messages: Array<{ content: unknown }> }).messages;
        const normalized = normalizeOpenAIContent(messages[0].content);
        res.json({ username, text: normalized.text, imageChars: normalized.images[0]?.length });
      });
    }, { apiServiceStore: store, auth });
    const image = 'data:image/png;base64,' + Buffer.alloc(1024 * 1024, 7).toString('base64');
    const result = await post(app, '/api/v1/chat/completions', { authorization: `Bearer ${key}` }, {
      messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: image } }] }],
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { username: 'alice', text: '看图', imageChars: image.length });
    assert.equal(parserCalls(), 1);
    assert.equal(verifies, 1);
    assert.equal(touches, 1);
    store.flushTouch();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真实 /api/v1/models 下游复用前置结果，不重复 verify/touch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-prebody-models-'));
  try {
    const { store, key } = enabledKey(dir);
    const auth = accountAuth();
    let verifies = 0;
    let touches = 0;
    const verify = store.verify.bind(store);
    const touch = store.touch.bind(store);
    store.verify = (plainKey: string) => { verifies += 1; return verify(plainKey); };
    store.touch = (plainKey: string) => { touches += 1; touch(plainKey); };
    const modelStore = Object.assign(Object.create(ModelStore.prototype) as ModelStore, {
      getConfig: (username: string) => ({ providers: [{ models: [`${username}-model`, 'shared', 'shared'] }] }),
    });
    const { app } = parserApp((app) => {
      app.use('/api/v1', createOpenAICompatRouter(store, modelStore, undefined, undefined, undefined, undefined, undefined, auth));
    }, { apiServiceStore: store, auth });
    const result = await request(app, '/api/v1/models', { method: 'GET', headers: { authorization: `Bearer ${key}` } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.data.map((item: { id: string }) => item.id), ['alice-model', 'shared']);
    assert.equal(verifies, 1);
    assert.equal(touches, 1);
    store.flushTouch();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('知识库错误内部票在 big parser 前 401', async () => {
  const previous = process.env.OWLAGENT_INTERNAL_TOKEN;
  process.env.OWLAGENT_INTERNAL_TOKEN = 'right-internal-token';
  try {
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/knowledge-internal', createKnowledgeInternalRouter({}));
    });
    const result = await post(app, '/api/knowledge-internal/search', { 'x-owlagent-internal': 'wrong-internal-token' });
    assert.deepEqual({ status: result.status, parserCalls: parserCalls() }, { status: 401, parserCalls: 0 });
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = previous;
  }
});

test('知识库纯内部票保留大包里的有效 grant', async () => {
  const previous = process.env.OWLAGENT_INTERNAL_TOKEN;
  process.env.OWLAGENT_INTERNAL_TOKEN = 'right-internal-token';
  _resetKnowledgeGrantsForTest();
  try {
    const grant = issueKnowledgeGrant({ account: 'alice', workspaceKey: 'alice', channel: 'api', ctxWindow: 32_000 });
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/knowledge-internal', createKnowledgeInternalRouter({}));
    });
    const result = await post(app, '/api/knowledge-internal/search', { 'x-owlagent-internal': 'right-internal-token' }, {
      grant,
      query: '公司地址',
      payload: 'x'.repeat(128 * 1024),
    });
    assert.equal(result.status, 200);
    assert.equal(result.json.note, '本部署没开知识库');
    assert.equal(parserCalls(), 1);
  } finally {
    _resetKnowledgeGrantsForTest();
    if (previous === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = previous;
  }
});

test('浏览器内部票与登录态都无效时在 big parser 前 401', async () => {
  const previous = process.env.OWLAGENT_INTERNAL_TOKEN;
  process.env.OWLAGENT_INTERNAL_TOKEN = 'right-internal-token';
  const calls: string[] = [];
  try {
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/browser', createBrowserRouter(browserStub(calls), {} as HarvestStore));
    });
    const result = await post(app, '/api/browser/nav', { 'x-owlagent-internal': 'wrong-internal-token' }, { action: 'back' });
    assert.deepEqual({ status: result.status, parserCalls: parserCalls(), calls }, { status: 401, parserCalls: 0, calls: [] });
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = previous;
  }
});

test('浏览器纯内部票保留 action', async () => {
  const previousToken = process.env.OWLAGENT_INTERNAL_TOKEN;
  const previousPublic = process.env.OWLAGENT_PUBLIC_MODE;
  process.env.OWLAGENT_INTERNAL_TOKEN = 'right-internal-token';
  delete process.env.OWLAGENT_PUBLIC_MODE;
  const calls: string[] = [];
  try {
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/browser', createBrowserRouter(browserStub(calls), {} as HarvestStore));
    });
    const result = await post(app, '/api/browser/nav', { 'x-owlagent-internal': 'right-internal-token' }, {
      action: 'back',
      payload: 'x'.repeat(128 * 1024),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { ok: true });
    assert.deepEqual(calls, ['back']);
    assert.equal(parserCalls(), 1);
  } finally {
    if (previousToken === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = previousToken;
    if (previousPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = previousPublic;
  }
});

test('浏览器有效登录态不受错误内部票影响', async () => {
  const previousToken = process.env.OWLAGENT_INTERNAL_TOKEN;
  const previousPublic = process.env.OWLAGENT_PUBLIC_MODE;
  process.env.OWLAGENT_INTERNAL_TOKEN = 'right-internal-token';
  delete process.env.OWLAGENT_PUBLIC_MODE;
  const calls: string[] = [];
  try {
    const auth = accountAuth();
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/browser', createBrowserRouter(browserStub(calls), {} as HarvestStore));
    }, { auth });
    const result = await post(app, '/api/browser/nav', {
      authorization: 'Bearer session-alice',
      'x-owlagent-internal': 'wrong-internal-token',
    }, { action: 'forward', payload: 'x'.repeat(128 * 1024) });
    assert.equal(result.status, 200);
    assert.deepEqual(calls, ['forward']);
    assert.equal(parserCalls(), 1);
  } finally {
    if (previousToken === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = previousToken;
    if (previousPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = previousPublic;
  }
});

test('shutdown 错误 Guard Token 在 big parser 前 403', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-prebody-guard-'));
  const previous = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dir;
  writeGuard(dir, 'right-guard-token');
  try {
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/chat', createSystemRouter());
    }, { verifyGuardToken: (token) => new ProcessGuard(dir).verifyToken(token) });
    const wrong = await post(app, '/api/chat/system/shutdown', { 'x-guard-token': 'wrong-guard-token' });
    const differentLength = await post(app, '/api/chat/system/shutdown', { 'x-guard-token': 'x' });
    assert.deepEqual([wrong.status, differentLength.status, parserCalls()], [403, 403, 0]);
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('合法 shutdown 保留 mode=now 与大包', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-prebody-shutdown-'));
  const previous = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dir;
  writeGuard(dir, 'right-guard-token');
  registerShutdownHandler(null);
  try {
    const { app, parserCalls } = parserApp((app) => {
      app.use('/api/chat', createSystemRouter());
    }, { verifyGuardToken: (token) => new ProcessGuard(dir).verifyToken(token) });
    const result = await post(app, '/api/chat/system/shutdown', { 'x-guard-token': 'right-guard-token' }, {
      mode: 'now',
      waitMs: 123_000,
      payload: 'x'.repeat(128 * 1024),
    });
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.mode, 'now');
    assert.equal(result.json.waitMs, 0);
    assert.equal(parserCalls(), 1);
  } finally {
    registerShutdownHandler(null);
    if (previous === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('管理员 restart 不查 Guard Token，登录大包与 mode 保持', async () => {
  const auth = accountAuth();
  let guardChecks = 0;
  const { app, parserCalls } = parserApp((app) => {
    app.post('/api/chat/system/restart-backend', requireAuth, (req, res) => {
      res.json({ role: getAuth(res)?.role, mode: (req.body as { mode?: unknown }).mode });
    });
  }, { auth, verifyGuardToken: () => { guardChecks += 1; return false; } });
  const result = await post(app, '/api/chat/system/restart-backend', {
    authorization: 'Bearer session-alice',
    'x-guard-token': 'wrong-guard-token',
  }, { mode: 'now', payload: 'x'.repeat(128 * 1024) });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { role: 'admin', mode: 'now' });
  assert.equal(parserCalls(), 1);
  assert.equal(guardChecks, 0);
});

test('根级挂载与 /api/channels 匿名请求不再进入 big parser', async () => {
  const { app, parserCalls } = parserApp((app) => {
    app.post('/gateway/v1/messages', requireAuth, (_req, res) => res.json({ ok: true }));
    app.post('/api/channels/channel-1/callback', requireAuth, (_req, res) => res.json({ ok: true }));
  });
  const rootMount = await post(app, '/gateway/v1/messages', {});
  const channels = await post(app, '/api/channels/channel-1/callback', {});
  assert.equal(rootMount.status, 401);
  assert.equal(channels.status, 401);
  assert.equal(parserCalls(), 0);
});

test('根级挂载与 /api/channels 有效会话仍走大包', async () => {
  const auth = accountAuth();
  const { app, parserCalls } = parserApp((app) => {
    const echo = (req: express.Request, res: express.Response) => res.json({ chars: (req.body as { payload: string }).payload.length });
    app.post('/gateway/v1/messages', requireAuth, echo);
    app.post('/api/channels/channel-1/callback', requireAuth, echo);
  }, { auth });
  const headers = { authorization: 'Bearer session-alice' };
  const rootMount = await post(app, '/gateway/v1/messages', headers);
  const channels = await post(app, '/api/channels/channel-1/callback', headers);
  assert.deepEqual(rootMount.json, { chars: 128 * 1024 });
  assert.deepEqual(channels.json, { chars: 128 * 1024 });
  assert.equal(parserCalls(), 2);
});

test('公开小路由保持 64KB，小包不经过 big parser', async () => {
  const { app, parserCalls } = parserApp((app) => {
    app.post('/api/auth/login', (req, res) => res.json({ username: (req.body as { username?: unknown }).username }));
  });
  const result = await post(app, '/api/auth/login', {}, { username: 'alice', password: 'secret' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { username: 'alice' });
  assert.equal(parserCalls(), 0);
});

test('公开小路由超过 64KB 仍 413，big parser 不兜底放大', async () => {
  let routeCalls = 0;
  const { app, parserCalls } = parserApp((app) => {
    app.post('/api/auth/login', (_req, res) => { routeCalls += 1; res.json({ ok: true }); });
  });
  const result = await post(app, '/api/auth/login', {});
  assert.equal(result.status, 413);
  assert.equal(routeCalls, 0);
  assert.equal(parserCalls(), 0);
});

test('OpenAI 兼容接口实际负载：品牌、Word/PPT 格式和写作风格同对话，关闭后不读取图像字节', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-api-docfmt-'));
  try {
    const { store, key } = enabledKey(dir);
    const auth = new AuthService(dir, { publicMode: false });
    auth.accounts.createUser({ username: 'alice', password: 'pw123456', role: 'user' } as never);
    const models = new ModelStore(dir, new Vault(dir));
    models.upsertProvider('alice', { type: 'openai-compatible', name: '测试模型', baseURL: 'http://127.0.0.1:1/v1', models: ['test-chat'], apiKey: 'TEST-KEY' });
    const memory = new MemoryStore(dir);
    const media = new MediaStore(dir);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const logoUrl = media.saveFileB64('alice', png.toString('base64'), 'png', 'image/png', '公司 LOGO');
    memory.setBrandStyle('alice', { enabled: true, logos: [{ url: logoUrl, name: '公司 LOGO' }] });
    memory.setDocFormat('alice', { enabled: true, sizeBody: 13, writing: { style: '用短句，先结论。' } });
    memory.setPptFormat('alice', { enabled: true, theme: 'dark', primary: '123456', dark: { logo: { url: logoUrl } } });
    const sent: Array<Record<string, unknown>> = [];
    const router = createOpenAICompatRouter(store, models, undefined, undefined, undefined, memory, media, auth, undefined, undefined, undefined, async (payload) => {
      sent.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);
      return { text: '已完成' };
    });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api/v1', router);
    const response = await post(app, '/api/v1/chat/completions', { authorization: `Bearer ${key}` }, { messages: [{ role: 'user', content: '生成一份 Word 和 PPT 培训材料' }] });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(sent.length, 1);
    const on = sent[0]!;
    const doc = on.docFormat as Record<string, unknown>;
    const ppt = on.pptFormat as Record<string, unknown>;
    assert.equal(doc.sizeBody, 13);
    assert.ok(String(doc.backgroundB64).length > 500);
    assert.ok(String(doc.coverB64).length > 100);
    assert.equal(doc.logoB64, png.toString('base64'));
    assert.equal(ppt.darkLogoB64, png.toString('base64'));
    assert.match(String(on.system), /【写作风格】[\s\S]*用短句，先结论。/);
    assert.deepEqual(Object.keys(on).filter((k) => k.startsWith('allow_')), [], '接口安全边界不扩大');

    memory.setDocFormat('alice', { enabled: false, background: { image: null }, cover: { image: null } });
    memory.setPptFormat('alice', { enabled: false });
    const second = await post(app, '/api/v1/chat/completions', { authorization: `Bearer ${key}` }, { messages: [{ role: 'user', content: '继续生成培训材料' }] });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    const off = sent[1]!;
    const offDoc = off.docFormat as Record<string, unknown>;
    assert.equal(offDoc.enabled, false);
    assert.equal(offDoc.backgroundB64, undefined);
    assert.equal(offDoc.coverB64, undefined);
    assert.equal(offDoc.logoB64, undefined);
    assert.equal((off.pptFormat as Record<string, unknown>).enabled, false);
    assert.equal((off.pptFormat as Record<string, unknown>).darkLogoB64, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动状态回读：markReady 后 isReady 为真，重复标记保持幂等', () => {
  markReady();
  markReady();
  assert.equal(isReady(), true);
});

test('对外接口保留半段正文并报告中断，流式和整包响应都不写正常结束标记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-api-partial-'));
  try {
    const { store, key } = enabledKey(dir);
    const auth = new AuthService(dir, { publicMode: false });
    auth.accounts.createUser({ username: 'alice', password: 'pw123456', role: 'user' } as never);
    const models = new ModelStore(dir, new Vault(dir));
    models.upsertProvider('alice', { type: 'openai-compatible', name: '测试', baseURL: 'http://127.0.0.1:1/v1', models: ['test-chat'], apiKey: 'TEST-KEY' });
    let calls = 0;
    const app = express();
    app.use(express.json());
    app.use('/api/v1', createOpenAICompatRouter(store, models, undefined, undefined,
      undefined, undefined, undefined, auth, undefined, undefined, undefined, async (_payload, _user, delta) => {
        calls++;
        delta?.('未完');
        return { text: '未完', error: '处理进程提前退出' };
      }));
    const call = (stream: boolean) => post(app, '/api/v1/chat/completions', { authorization: 'Bearer ' + key },
      { stream, messages: [{ role: 'user', content: '核对装配方案' }] });
    const normal = await call(false);
    assert.equal(normal.json.choices[0].message.content, '未完');
    assert.equal(normal.json.choices[0].finish_reason, null);
    assert.equal(normal.json.owlagent_error.type, 'engine_error');
    const sse = await call(true);
    assert.match(sse.json.raw, /未完/);
    assert.match(sse.json.raw, /"type":"engine_error"/);
    assert.doesNotMatch(sse.json.raw, /"finish_reason":"stop"/);
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
