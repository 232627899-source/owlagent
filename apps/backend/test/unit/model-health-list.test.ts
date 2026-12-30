import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import * as alerts from '../../src/core/alerts.js';
import { readJsonSafe } from '../../src/core/safe-store.js';
import { LogsStore, type ReadResult } from '../../src/logs/store.js';
import { createLogsRouter } from '../../src/logs/routes.js';
import { closeFileLog, initFileLog } from '../../src/core/logger.js';
import { assertSecureTransportTransition, headersForOriginTransition, outboundPolicyFor } from '../../src/core/outbound.js';
import type { smartFetch } from '../../src/core/proxy.js';
import { undici } from '../../src/core/undici.js';
import { forgetProviderHealth, keyHealthStatus, patrolKeys } from '../../src/models/health.js';
import { setKeyHealth, type KeyHealth } from '../../src/models/health-state.js';
import { runCheckup } from '../../src/selfcheck/checkup.js';
import { createModelsRouter } from '../../src/models/routes.js';
import { embeddingRoutingFor } from '../../src/chat/mediaresolve.js';
import { probeModelList } from '../../src/models/model-list.js';
import { ModelStore, type ProviderConfig, type ProviderType } from '../../src/models/store.js';

const { Headers, Response } = undici();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const owner = 'fixture-owner';

function provider(id: string, type: ProviderType = 'openai-compatible'): ProviderConfig {
  return { id, type, name: '测试通道', baseURL: `https://${id}.invalid/gateway/v1`,
    apiKeyEncrypted: 'synthetic-value', models: ['text-embedding-3-small'] };
}

/** 只借用 ModelStore 的纯配置解析。数据源、解密和请求全部用函数桩，台账只在本次临时目录。 */
function fixture(t: TestContext, providers: ProviderConfig[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-list-'));
  const saved = keyHealthStatus();
  const store = Object.create(ModelStore.prototype) as ModelStore;
  Object.assign(store, { vault: { decrypt: (value: string) => value } });
  store.usernames = () => [owner];
  store.getOwnConfig = () => ({ providers });
  store.getConfig = store.getOwnConfig;
  const inbox: string[] = [];
  alerts.initAlerts(dir);
  alerts.setAlertSink({
    channels: [], queue: () => {}, admin: () => undefined,
    inbox: (_user, issue) => { inbox.push(issue.text); },
  });
  t.after(() => {
    closeFileLog();
    alerts._resetAlertsForTest();
    for (const p of providers) forgetProviderHealth(owner, p.id);
    setKeyHealth(saved);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { store, dir, inbox };
}

/** 重新加载真实告警，核对重新启动后的完整台账，不能在文件缺失或解析失败时误报通过。 */
function savedAlerts(dir: string) {
  const disk = readJsonSafe<{ issues: Record<string, alerts.AlertIssue> } | null>(path.join(dir, 'alerts.json'), null);
  assert.ok(disk);
  const before = alerts.issues();
  assert.ok(before.length > 0);
  alerts.initAlerts(dir);
  assert.deepEqual(alerts.issues(), before);
  assert.deepEqual(Object.values(disk.issues), before);
  return JSON.stringify(disk);
}

/** 走管理员查看运行日志的同一路由，连跨天拆开的文件也逐份验证。 */
async function loggedMessages(logs: string) {
  const store = new LogsStore(logs);
  const router = createLogsRouter(store);
  const names = store.list().files.map(file => file.name);
  assert.deepEqual(names.slice().sort(), fs.readdirSync(logs).sort());
  const messages: string[] = [];
  for (const name of names) {
    const page = await new Promise<ReadResult>((resolve, reject) => {
      const res = {
        locals: { auth: { username: owner, workspaceKey: owner, role: 'admin' } },
        status(code: number) { reject(new Error('日志接口 ' + code)); return res; },
        json: resolve,
      };
      router({ url: '/' + name, method: 'GET', headers: {}, query: {} } as never, res as never,
        (error?: unknown) => reject(error ?? new Error('日志路由没有响应')));
    });
    assert.equal(page.name, name);
    assert.equal(page.truncated, false);
    assert.equal(page.lines.length, page.scanned);
    messages.push(...page.lines.map(line => line.text));
  }
  return messages.join('\n');
}

test('零词元读取授权清单只用 GET /v1/models，过滤明确停用的条目并保留实际 ID 和原始顺序', async () => {
  const connection = { protocol: 'openai-compatible' as const, baseURL: 'https://zzq.si/v1', apiKey: 'offline-test-value' };
  const policy = outboundPolicyFor('admin');
  let data: unknown[] = [
    { id: ' qwen-plus ', name: '通义千问' }, { id: 'qwen-plus' }, { id: 'google/gemini-2.5-flash' },
    { id: 'gpt-6.3-astra', available: false }, { id: 'MiniMax-M2' }, { id: 'wand-asr-v1', enabled: false },
    { id: 'obsolete', status: 'shutdown' }, { id: 'gpt-6.2-astra', status: 'offline' },
    { id: '__proto__' }, { id: 'bad\nid' }, { display_name: 'retired' }, null,
  ];
  const request: typeof smartFetch = async (url, init) => {
    assert.equal(String(url), 'https://zzq.si/v1/models');
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer offline-test-value');
    assert.equal(init?.body, undefined);
    return json({ data });
  };
  assert.deepEqual(await probeModelList(connection, policy, request), {
    ok: true, models: ['qwen-plus', 'google/gemini-2.5-flash', 'MiniMax-M2'],
  });
  data = [{ id: 'gpt-6.3-astra', available: false }];
  assert.deepEqual(await probeModelList(connection, policy, request), { ok: true, models: [] });
  data = [{ name: 'display-only' }];
  assert.equal((await probeModelList(connection, policy, request)).ok, false);
});

test('手动列表和巡检按服务商选用同一请求、接入前缀和角色策略，不探测未配置密钥的通道', async t => {
  const local = provider('local', 'ollama');
  delete local.apiKeyEncrypted;
  const providers = [provider('open'), provider('anth', 'anthropic'), provider('oll', 'ollama'), local];
  const { store } = fixture(t, providers);
  const calls: Array<{ url: string; method: string; headers: InstanceType<typeof Headers>; allowPrivate?: boolean }> = [];
  const request: typeof smartFetch = async (url, init, options) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), allowPrivate: options?.allowPrivate });
    return url.endsWith('/api/tags') ? json({ models: [{ name: ' a ' }, { model: 'b' }, { name: 'a' }] })
      : json({ data: [{ id: ' a ' }, { id: 'b' }, { id: 'a' }] });
  };
  const items = await patrolKeys(store, () => 'user', request);
  assert.deepEqual(items.map(i => [i.providerId, i.ok, i.keyInvalid]), [
    ['open', true, false], ['anth', true, false], ['oll', true, false],
  ]);
  assert.deepEqual(calls.map(c => c.url), ['https://open.invalid/gateway/v1/models',
    'https://anth.invalid/gateway/v1/models', 'https://oll.invalid/gateway/api/tags']);
  for (const [i, call] of calls.entries()) {
    const isAnthropic = i === 1;
    assert.equal(call.method, 'GET');
    assert.equal(call.allowPrivate, outboundPolicyFor('user').allowPrivate);
    assert.equal(call.headers.get('x-api-key'), isAnthropic ? 'synthetic-value' : null);
    assert.equal(call.headers.get('anthropic-version'), isAnthropic ? '2023-06-01' : null);
    assert.equal(call.headers.get('authorization'), isAnthropic ? null : 'Bearer synthetic-value');
    const same = headersForOriginTransition(call.headers, call.url, new URL('/list', call.url));
    assert.deepEqual([...same], [...call.headers]);
    const other = headersForOriginTransition(call.headers, call.url, 'https://other.invalid/');
    assert.equal(other.has('x-api-key'), false);
    assert.equal(other.has('authorization'), false);
    assert.throws(() => assertSecureTransportTransition(call.url, 'http://other.invalid/'), /降级/);
  }
  for (const p of providers.slice(0, 3)) {
    const result = await probeModelList({ protocol: p.type, baseURL: p.baseURL, apiKey: p.apiKeyEncrypted }, { allowPrivate: false }, request);
    assert.deepEqual(result, { ok: true, models: ['a', 'b'] });
  }
  assert.deepEqual(calls.slice(3).map(c => c.url), calls.slice(0, 3).map(c => c.url));
  assert.ok(calls.slice(3).every(c => c.allowPrivate === false));
});

test('401/403 只说明列表访问被拒，重复告警去重，200 错页或网络失败不算恢复', async t => {
  const p = provider('denied');
  p.name = 'https://custom-name.invalid/synthetic-value';
  p.baseURL = 'https://someone:private-info@denied.invalid/v1?custom=hidden-query#hidden-part';
  const { store, dir, inbox } = fixture(t, [p]);
  const logs = path.join(dir, 'logs');
  initFileLog(logs);
  const run = (request: typeof smartFetch) => patrolKeys(store, () => 'user', request);
  for (const status of [401, 401, 403]) {
    const response = json({ error: 'reflected-body' }, status);
    const [item] = await run(async () => response);
    assert.equal(response.bodyUsed, true);
    assert.equal(item.ok, false);
    assert.equal(item.keyInvalid, true);
    assert.equal(item.error, `HTTP ${status}`);
    assert.equal(item.baseURL, 'https://denied.invalid/v1');
    assert.doesNotMatch(JSON.stringify(item), /synthetic-value|private-info|hidden-query|hidden-part|custom-name/);
    const [issue] = alerts.issues({ to: owner });
    assert.equal(issue.key, 'key:fixture-owner/denied');
    assert.match(issue.text, /列表访问被拒/);
    assert.match(issue.text, /权限/);
    assert.match(issue.text, /无法判断模型调用/);
    assert.match(issue.text, /确认密钥失效后/);
    assert.doesNotMatch(issue.text, /已失效|通道用不了|即可恢复/);
  }
  assert.equal(inbox.length, 2);
  const failures: Array<typeof smartFetch> = [
    async () => new Response('<html>reflected-body</html>'), async () => json({ data: 'not an array' }),
    async () => json(null), async () => json({}, 500),
    async () => json({ data: [], error: { message: 'reflected-body' } }), async () => json({ data: [{}] }),
    async () => { throw new Error('https://hidden-address.invalid/synthetic-value?memo=hidden-query'); },
    async () => { throw new Error('出于安全，不允许请求内网/本地地址'); },
  ];
  for (const request of failures) {
    const [item] = await run(request);
    assert.equal(item.ok, false);
    assert.equal(item.keyInvalid, false);
    assert.doesNotMatch(item.error ?? '', /hidden-|synthetic-value|reflected-body/);
    assert.equal(alerts.issues({ to: owner }).length, 1);
  }
  assert.match(keyHealthStatus()[0].error ?? '', /内网|本地/);
  assert.equal(inbox.length, 2);
  assert.doesNotMatch(savedAlerts(dir), /hidden-|synthetic-value|private-info|reflected-body|\.invalid/);
  const [restored] = await run(async () => json({ data: [] }));
  assert.equal(restored.ok, true);
  assert.equal(restored.keyInvalid, false);
  assert.equal(alerts.issues({ to: owner }).length, 0);
  closeFileLog();
  const output = await loggedMessages(logs);
  assert.doesNotMatch(output, /。。/);
  if (process.env.OWLAGENT_LOG_LEVEL !== 'error') assert.match(output, /HTTP 401/);
  assert.doesNotMatch(output, /hidden-|synthetic-value|private-info|reflected-body|\.invalid/);
});

test('发前配置已换地址、类型或所有者时跳过，回包时已换密钥不写旧告警，也不重试', async t => {
  const first = provider('first');
  const moved = provider('moved');
  const switched = provider('switched');
  const removed = provider('removed');
  const providers = [first, moved, switched, removed];
  const { store } = fixture(t, providers);
  const requests: string[] = [];
  const items = await patrolKeys(store, undefined, async url => {
    requests.push(url);
    first.apiKeyEncrypted = 'updated-first';
    moved.baseURL = 'https://moved-elsewhere.invalid/v1';
    moved.apiKeyEncrypted = 'updated-second';
    switched.type = 'anthropic';
    providers.pop();
    // 删除后共享列表出现相同 ID，普通读取仍可使用共享服务商，巡检不得取它的密钥。
    store.getConfig = () => ({ providers: [...providers, { ...removed, apiKeyEncrypted: 'shared-only' }] });
    return json({}, 401);
  });
  assert.deepEqual(requests, ['https://first.invalid/gateway/v1/models']);
  assert.equal(store.getApiKey(owner, removed.id), 'shared-only');
  assert.deepEqual(items, []);
  assert.deepEqual(keyHealthStatus(), []);
  assert.deepEqual(alerts.issues({ to: owner }), []);
});

test('已检查的通道被删除时，轮次末尾不能重新写入过时结果，也不影响其他用户', async t => {
  const one = provider('one');
  const two = provider('two');
  const { store } = fixture(t, [one, two]);
  alerts.raise('key:another/one', 'error', '另一用户', { to: 'another' });
  let hits = 0;
  const items = await patrolKeys(store, undefined, async () => {
    if (++hits === 1) return json({}, 403);
    forgetProviderHealth(owner, one.id);
    return json({ data: [] });
  });
  assert.equal(hits, 2);
  assert.deepEqual(items.map(i => i.providerId), [two.id]);
  assert.deepEqual(keyHealthStatus().map(i => i.providerId), [two.id]);
  assert.deepEqual(alerts.issues({ to: owner }), []);
  assert.equal(alerts.issues({ to: 'another' }).length, 1);
  forgetProviderHealth(owner, two.id);
  assert.deepEqual(keyHealthStatus(), []);
});

test('向量角色的地址和密钥来自同份配置，响应正文不落告警，已切换模型的回包作废', async t => {
  const { store, dir } = fixture(t, []);
  const p = provider('vector');
  let reads = 0;
  store.getConfig = () => ({
    providers: [++reads === 1 ? p : { ...p, apiKeyEncrypted: 'updated' }],
    roles: { embedding: { providerId: p.id, model: p.models[0] } },
  });
  assert.equal(store.resolveRole(owner, 'embedding')?.apiKey, 'synthetic-value');
  assert.equal(reads, 1);
  const requests: string[] = [];
  const [item] = await patrolKeys(store, undefined, async url => {
    requests.push(url);
    return json({ error: 'reflected-body' }, 403);
  });
  assert.deepEqual(requests, ['https://vector.invalid/gateway/v1/embeddings']);
  assert.equal(item.keyInvalid, true);
  const [issue] = alerts.issues({ to: owner });
  assert.match(issue.text, /关键词匹配顶班/);
  assert.equal(issue.fp, 'HTTP 403');
  assert.doesNotMatch(savedAlerts(dir), /reflected-body|synthetic-value|updated/);
  const changed = await patrolKeys(store, undefined, async () => {
    store.getConfig = () => ({ providers: [p], roles: { embedding: { providerId: p.id, model: p.models[0] } } });
    return json({ data: [{ embedding: [0.9] }] });
  });
  assert.deepEqual(changed, []);
  assert.equal(alerts.issues({ to: owner }).length, 1);
  const removed = await patrolKeys(store, undefined, async () => {
    store.getConfig = () => ({ providers: [] });
    return json({}, 403);
  });
  assert.deepEqual(removed, []);
  assert.deepEqual(alerts.issues({ to: owner }), []);
});

test('同时手动刷新和后台巡检共用同一轮，下一次刷新仍能读到新结果', async t => {
  const p = provider('overlap');
  const { store } = fixture(t, [p]);
  let calls = 0;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const run = () => patrolKeys(store, undefined, async () => {
    const n = ++calls;
    await wait;
    return n === 1 ? json({}, 403) : json({ data: [] });
  });
  const a = run();
  const b = run();
  release();
  const [first, second] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  assert.equal(first[0]?.error, 'HTTP 403');
  assert.equal(alerts.issues({ to: owner }).length, 1);
  assert.equal((await run())[0]?.ok, true);
  assert.equal(calls, 2);
  assert.equal(alerts.issues({ to: owner }).length, 0);
});

test('修改配置后立即刷新只重查一次，迟到的旧结果不能盖过新结果', async t => {
  const p = provider('previous');
  const { store } = fixture(t, [p]);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const run = () => patrolKeys(store, undefined, async url => {
    calls.push(url);
    if (calls.length === 1) {
      entered();
      await wait;
      return json({}, 401);
    }
    return json({ data: [] });
  });
  const old = run();
  await started;
  p.baseURL = 'https://current.invalid/v1';
  p.apiKeyEncrypted = 'next-value';
  forgetProviderHealth(owner, p.id);
  const a = run();
  const b = run();
  release();
  const [stale, first, second] = await Promise.all([old, a, b]);
  assert.deepEqual(stale, []);
  assert.deepEqual(calls, ['https://previous.invalid/gateway/v1/models', 'https://current.invalid/v1/models']);
  assert.equal(first[0]?.ok, true);
  assert.deepEqual(first, second);
  assert.deepEqual(keyHealthStatus(), first);
  assert.equal(alerts.issues({ to: owner }).length, 0);
});

test('列表原本为空与非空坏列表有区别，混合条目保留有效型号', async () => {
  const run = (body: unknown, type: 'anthropic' | 'openai-compatible' | 'ollama' = 'openai-compatible') =>
    probeModelList({ protocol: type, baseURL: 'https://synthetic.invalid/v1', apiKey: 'fixture' }, { allowPrivate: false },
      async () => new Response(JSON.stringify(body)));
  assert.deepEqual(await run({ data: [] }), { ok: true, models: [] });
  assert.deepEqual(await run({ error: null, data: [{ id: ' a ' }, null, { id: 'a' }] }), { ok: true, models: ['a'] });
  assert.deepEqual(await run({ data: [{ id: 'claude-fixture' }] }, 'anthropic'), { ok: true, models: ['claude-fixture'] });
  assert.deepEqual(await run({ models: [{ name: ' ', model: 'fallback' }, { name: 'local' }] }, 'ollama'),
    { ok: true, models: ['fallback', 'local'] });
  for (const body of [{ error: { message: 'private-marker' }, data: [] }, { data: [null, {}, { id: ' ' }] }]) {
    const result = await run(body);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  }
  assert.equal((await run({ models: [{ name: '' }] }, 'ollama')).ok, false);
});

test('自检只统计实际接口结果，单独保留保险库状态，不把零请求说成已连通', () => {
  const vault: KeyHealth = { username: '-', providerId: '__vault__', name: '保险库可解', baseURL: '',
    ok: true, keyInvalid: false, at: Date.now() };
  const report = (items: KeyHealth[]) => runCheckup({
    appDataRoot: '', distDir: '', publicMode: false, startedAt: 0, version: () => ({ version: 'test' }), seedManifest: () => 0,
    health: () => ({ ready: true, memTier: 'normal', loopHeartbeatAgeMs: 0, busy: 0, engine: { active: 0, waiting: 0, max: 2 } }),
    alerts: () => [], keyHealth: () => items,
  }, 'health');
  assert.match(report([]), /这次开机后还没跑过/);
  const only = report([vault]);
  assert.match(only, /密钥保险库自检：正常/);
  assert.match(only, /没有可报告的接口结果/);
  assert.doesNotMatch(only, /连通|还没跑过/);
  const mixed = report([{ ...vault, ok: false }, { ...vault, username: 'fixture', providerId: 'model' }]);
  assert.match(mixed, /密钥保险库自检：未通过/);
  assert.match(mixed, /连通 1 条/);
  assert.doesNotMatch(mixed, /未能确认连接/);
});

/** 实际挂载路由，内存请求走身份和权限中间件。没有监听端口，也不启动后台巡检。 */
function settings(t: TestContext) {
  const { dir } = fixture(t, []);
  const store = new ModelStore(dir, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const router = createModelsRouter(store);
  t.mock.timers.reset();
  t.after(() => { store.usernames = () => []; });
  async function post(url: string, body: unknown, method = 'POST') {
    await new Promise<void>((resolve, reject) => {
      let code = 200;
      const res = {
        locals: { auth: { username: owner, workspaceKey: owner, role: 'admin' } },
        status(status: number) { code = status; return res; },
        json(item: { ok: boolean }) {
          if (code !== 200 || !item.ok) reject(new Error(`fixture setting failed: ${url} (${code})`));
          else resolve();
        },
      };
      router({ url, method, headers: {}, body } as never, res as never,
        (error?: unknown) => reject(error ?? new Error('route not found')));
    });
  }
  return { store, post };
}

test('旧轮次期间新增带密钥通道，显式刷新会包含它，未配密钥的仍然跳过', async t => {
  const { store, post } = settings(t);
  const create = (id: string, apiKey?: string) => post('/providers', { ...provider(id), id: undefined, apiKey });
  await create('original', 'synthetic-value');
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const run = () => patrolKeys(store, undefined, async url => {
    calls.push(url);
    if (calls.length === 1) { entered(); await wait; }
    return json({ data: [] });
  });
  const original = run();
  await started;
  await create('added', 'synthetic-new');
  await create('without-key');
  const refresh = run();
  release();
  const [before, after] = await Promise.all([original, refresh]);
  assert.equal(before.length, 1);
  assert.equal(after.length, 2);
  assert.deepEqual(calls, ['https://original.invalid/gateway/v1/models', 'https://original.invalid/gateway/v1/models',
    'https://added.invalid/gateway/v1/models']);
});

test('向量用途切换后旧通道失败不能污染新通道，重存同一选择仍保留原警告', async t => {
  const { store, post } = settings(t);
  const model = 'text-embedding-3-small';
  const other = 'text-embedding-3-large';
  const make = (key: string) => store.upsertProvider(owner, {
    type: 'openai-compatible', name: key, baseURL: `https://${key}.invalid/v1`, apiKey: 'synthetic', models: [model, other],
  });
  const a = make('first'), b = make('second');
  const assign = (id: string, m: string) => post('/roles', { role: 'embedding', providerId: id, model: m });
  await assign(a.id, model);
  await patrolKeys(store, undefined, async url => url.endsWith('/embeddings') ? json({}, 403) : json({ data: [] }));
  assert.deepEqual(embeddingRoutingFor(store, owner), { model, failing: 'HTTP 403' });
  await assign(a.id, model);
  assert.equal(alerts.issues({ to: owner }).length, 1);
  // 绕开界面手动导入配置时，读取方也必须核对地址与型号。
  store.setRole(owner, 'embedding', a.id, other);
  assert.deepEqual(embeddingRoutingFor(store, owner), { model: other });
  store.setRole(owner, 'embedding', b.id, model);
  assert.deepEqual(embeddingRoutingFor(store, owner), { model });
  store.setRole(owner, 'embedding', a.id, model);
  await assign(b.id, model);
  assert.deepEqual(embeddingRoutingFor(store, owner), { model });
  assert.equal(keyHealthStatus().filter(x => x.providerId === 'embedding').length, 0);
  assert.equal(keyHealthStatus().filter(x => x.providerId !== 'embedding').length, 2);
  assert.deepEqual(alerts.issues({ to: owner }), []);
});

test('编辑和删除现用向量连接时，清掉该用途的过时告警', async t => {
  const { store, post } = settings(t);
  const model = 'text-embedding-3-small';
  const p = store.upsertProvider(owner, { type: 'openai-compatible', name: '测试', baseURL: 'https://edit.invalid/v1',
    apiKey: 'previous', models: [model], assignments: { embedding: model } });
  const check = () => patrolKeys(store, undefined, async url => url.endsWith('/embeddings') ? json({}, 403) : json({ data: [] }));
  await check();
  assert.equal(alerts.issues({ to: owner }).length, 1);
  await post('/providers', { ...p, apiKey: 'current' });
  assert.deepEqual(alerts.issues({ to: owner }), []);
  assert.deepEqual(embeddingRoutingFor(store, owner), { model });
  await check();
  assert.equal(alerts.issues({ to: owner }).length, 1);
  await post('/providers/' + p.id, {}, 'DELETE');
  assert.deepEqual(alerts.issues({ to: owner }), []);
  assert.equal(embeddingRoutingFor(store, owner), null);
});

test('自定义显示名恰为无协议的接入地址，告警正文和元数据也不能回显它', async t => {
  const p = provider('bare-host');
  p.name = 'bare-host.invalid/gateway/v1';
  const { store } = fixture(t, [p]);
  await patrolKeys(store, undefined, async () => json({}, 403));
  const issues = alerts.issues({ to: owner });
  assert.equal(issues.length, 1);
  assert.doesNotMatch(JSON.stringify(issues), /bare-host[.]invalid/);
});
