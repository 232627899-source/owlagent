import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createModelsRouter } from '../../src/models/routes.js';
import { patrolKeys } from '../../src/models/health.js';
import { ModelStore } from '../../src/models/store.js';
import type { UpsertInput } from '../../src/models/types.js';
import { embedRemote } from '../../src/knowledge/embedder.js';
import { DEFAULT_USER_PERMISSIONS, adminPermissions } from '../../src/auth/permissions.js';

async function inPublicMode(run: () => void | Promise<void>): Promise<void> {
  const previousPublic = process.env.OWLAGENT_PUBLIC_MODE;
  const previousAllow = process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  try {
    await run();
  } finally {
    if (previousPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = previousPublic;
    if (previousAllow === undefined) delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
    else process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = previousAllow;
  }
}

interface FakeModels {
  store: ModelStore;
  upserts: UpsertInput[];
}

function fakeModelStore(): FakeModels {
  const upserts: UpsertInput[] = [];
  const store = Object.assign(Object.create(ModelStore.prototype) as ModelStore, {
    usernames: () => [],
    upsertProvider: (_username: string, input: UpsertInput) => {
      upserts.push(input);
      return {
        id: input.id ?? 'provider-1',
        type: input.type,
        name: input.name,
        baseURL: input.baseURL,
        hasKey: Boolean(input.apiKey),
        models: input.models,
      };
    },
    getOwnConfig: () => ({ providers: [], roles: {} }),
    setDefault: () => undefined,
    setRole: () => undefined,
  });
  return { store, upserts };
}

async function mountModels(store: ModelStore, role: 'admin' | 'user') {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = {
      username: role === 'admin' ? 'admin' : 'alice',
      role,
      profileDir: role,
      permissions: role === 'admin' ? adminPermissions() : DEFAULT_USER_PERMISSIONS,
      via: 'session',
      workspaceKey: role === 'admin' ? 'admin' : 'alice',
    };
    next();
  });
  app.use('/api/models', createModelsRouter(store));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    post: async (path: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/models${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as { ok?: boolean; error?: string } };
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

test('旧页面不能改到另一个角色，也不能把旧模型推理档保存到新模型', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-model-context-'));
  const store = new ModelStore(dir, new Vault(dir));
  const server = await mountModels(store, 'admin');
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const p = store.upsertProvider('admin', { type: 'openai-compatible', name: '测试', baseURL: 'https://models.invalid/v1',
    models: ['tt-6.2-astra', 'tt-6.1-terra'], apiKey: 'test' });
  const original = { providerId: p.id, model: p.models[0] };
  const next = { providerId: p.id, model: p.models[1] };
  assert.equal((await server.post('/default', original)).status, 200, '旧版模型配置页仍可正常设置');
  const expected = { workspace: 'admin', ...original };
  const stale = { ...expected, workspace: 'r:other' };
  const before = store.getChatReasoning('admin');
  assert.equal((await server.post('/default', { ...next, expected: stale })).status, 409);
  assert.equal((await server.post('/reasoning', { level: 'high', expected: stale })).status, 409);
  assert.equal(store.getConfig('admin').defaultModel, original.model);
  assert.equal((await server.post('/default', { ...next, expected })).status, 200);
  assert.equal((await server.post('/reasoning', { level: 'high', expected })).status, 409, '同一角色换了模型');
  assert.equal((await server.post('/default', { ...original, expected })).status, 409);
  assert.equal(store.getConfig('admin').defaultModel, next.model);
  assert.equal(store.getChatReasoning('admin'), before);
  assert.equal((await server.post('/reasoning', { level: 'high', expected: { ...expected, ...next } })).status, 200);
  assert.equal((await server.post('/default', { providerId: p.id, model: [original.model] })).status, 400);
});

async function serveModelsApi(onRequest?: () => void) {
  const server = http.createServer((req, res) => {
    onRequest?.();
    if (req.url?.endsWith('/embeddings')) {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        void body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }] }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'doubao-pro', status: 'Serving' }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

test('P1-03 公开普通用户保存私网 provider 在写库前拒绝', async () => {
  await inPublicMode(async () => {
    const models = fakeModelStore();
    const app = await mountModels(models.store, 'user');
    try {
      const response = await app.post('/providers', {
        type: 'openai-compatible', name: '恶意内网', baseURL: 'http://127.0.0.1:11434/v1', models: ['x'],
      });
      assert.equal(response.status, 400);
      assert.match(response.body.error ?? '', /内网|本地/);
      assert.equal(models.upserts.length, 0);
    } finally {
      await app.close();
    }
  });
});

test('P1-03 管理员在公开部署仍可保存明确的内网模型网关', async () => {
  await inPublicMode(async () => {
    const models = fakeModelStore();
    const app = await mountModels(models.store, 'admin');
    try {
      const response = await app.post('/providers', {
        type: 'openai-compatible', name: '内网网关', baseURL: 'http://10.0.0.8:8000/v1', models: ['x'],
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(models.upserts.length, 1);
    } finally {
      await app.close();
    }
  });
});

test('P1-03 ark-test 与 ark-autosetup 都在任何对端请求前拒绝普通用户私网地址', async () => {
  await inPublicMode(async () => {
    let hits = 0;
    const upstream = await serveModelsApi(() => { hits++; });
    const models = fakeModelStore();
    const app = await mountModels(models.store, 'user');
    try {
      for (const path of ['/providers/ark-test', '/providers/ark-autosetup']) {
        const response = await app.post(path, { apiKey: 'ark-test', baseURL: `${upstream.base}/api/v3` });
        assert.equal(response.status, 400, `${path}: ${JSON.stringify(response.body)}`);
        assert.match(response.body.error ?? '', /内网|本地/);
      }
      assert.equal(hits, 0);
      assert.equal(models.upserts.length, 0);
    } finally {
      await app.close();
      await upstream.close();
    }
  });
});

test('P1-03 管理员 ark-test 保留内网真实握手', async () => {
  await inPublicMode(async () => {
    let hits = 0;
    const upstream = await serveModelsApi(() => { hits++; });
    const models = fakeModelStore();
    const app = await mountModels(models.store, 'admin');
    try {
      const response = await app.post('/providers/ark-test', { apiKey: 'ark-test', baseURL: `${upstream.base}/api/v3` });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.ok, true);
      assert.equal(hits, 1);
    } finally {
      await app.close();
      await upstream.close();
    }
  });
});

test('P1-03 已落库的恶意 provider 巡检不能裸连普通用户私网', async () => {
  await inPublicMode(async () => {
    let hits = 0;
    const upstream = await serveModelsApi(() => { hits++; });
    const store = Object.assign(Object.create(ModelStore.prototype) as ModelStore, {
      usernames: () => ['alice'],
      listProviders: () => [{ id: 'saved', type: 'openai-compatible', name: '已落库配置', baseURL: `${upstream.base}/v1`, hasKey: true }],
      getApiKey: () => 'secret',
      resolveRole: () => undefined,
    });
    try {
      const results = await patrolKeys(store, () => 'user');
      const item = results.find((entry) => entry.providerId === 'saved');
      assert.equal(item?.ok, false);
      assert.match(item?.error ?? '', /内网|本地/);
      assert.equal(hits, 0);
    } finally {
      await upstream.close();
    }
  });
});

test('P1-03 管理员已存内网 provider 巡检保留真实探活', async () => {
  await inPublicMode(async () => {
    let hits = 0;
    const upstream = await serveModelsApi(() => { hits++; });
    const store = Object.assign(Object.create(ModelStore.prototype) as ModelStore, {
      usernames: () => ['admin'],
      listProviders: () => [{ id: 'saved', type: 'openai-compatible', name: '内网网关', baseURL: `${upstream.base}/v1`, hasKey: true }],
      getApiKey: () => 'secret',
      resolveRole: () => undefined,
    });
    try {
      const results = await patrolKeys(store, () => 'admin');
      assert.equal(results.find((entry) => entry.providerId === 'saved')?.ok, true);
      assert.equal(hits, 1);
    } finally {
      await upstream.close();
    }
  });
});

test('P1-03 已存恶意远程嵌入配置不能裸连，获批私网嵌入仍可取向量', async () => {
  await inPublicMode(async () => {
    let hits = 0;
    const upstream = await serveModelsApi(() => { hits++; });
    const remote = { baseURL: `${upstream.base}/v1`, apiKey: 'secret', model: 'embed' };
    try {
      await assert.rejects(embedRemote(remote, ['x'], 2000, 0, { allowPrivate: false }), /内网|本地/);
      assert.equal(hits, 0);
      const vectors = await embedRemote(remote, ['x'], 2000, 0, { allowPrivate: true });
      assert.deepEqual(Array.from(vectors[0] ?? []), [0.6000000238418579, 0.800000011920929]);
      assert.equal(hits, 1);
    } finally {
      await upstream.close();
    }
  });
});
