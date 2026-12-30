/** 用临时账号、真实登录会话和本机回环测试路由。平台网关和上游 HTTP 使用进程内替身。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import express, { type Router } from 'express';
import { attachAuth } from '../../src/auth/middleware.js';
import { AuthService } from '../../src/auth/service.js';
import { AccountStore, type Account } from '../../src/auth/accounts.js';
import { normalizePermissions } from '../../src/auth/permissions.js';
import { BigDataStore } from '../../src/bigdata/store.js';
import { createBigDataRouter } from '../../src/bigdata/routes.js';
import { ChannelsStore } from '../../src/channels/store.js';
import { readJsonSafe } from '../../src/core/safe-store.js';
import { Vault } from '../../src/core/vault.js';
import { extractZipEntry, readZipEntries } from '../../src/core/zip.js';
import { createCustomersRouter } from '../../src/customers/routes.js';
import { CustomerStore } from '../../src/customers/store.js';
import { createGatewaysRouter, type GatewayRuntime } from '../../src/gateways/routes.js';
import { PersonaStore } from '../../src/personas/store.js';
import { _resetInvalidatorsForTest, registerInvalidator, registerKeyReloader } from '../../src/storage/invalidate.js';

function sandbox(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-route-unit-'));
  const before = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dir;
  const flush: Array<() => void> = [];
  t.after(() => {
    try {
      for (const f of flush) f();
    } finally {
      if (before === undefined) delete process.env.OWLAGENT_APP_DATA;
      else process.env.OWLAGENT_APP_DATA = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, flush };
}

function sessions(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-route-sessions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const auth = new AuthService(root);
  const users = ['operator', 'peer', 'reader', 'admin', 'expired'].map((username): Account => {
    const enabled = username === 'operator' || username === 'peer';
    return {
      username, role: username === 'admin' ? 'admin' : 'user', profileDir: username,
      permissions: normalizePermissions({ gateways: enabled, ai_big_data: enabled }),
      modelAccess: { mode: 'all' }, disabled: false, expiresAt: username === 'expired' ? 1 : undefined,
      passwordHash: '', passwordSalt: '', createdAt: 1, updatedAt: 1,
    };
  });
  writeFileSync(path.join(root, 'users.json'), JSON.stringify({ users }));
  const tokens = new Map<string, string>();
  const issue = (name: string) => {
    if (!tokens.has(name)) tokens.set(name, name === 'acting'
      ? auth.tokens.issueImpersonation('admin', 'operator').token
      : auth.tokens.issueSession(name));
    return tokens.get(name)!;
  };
  return { auth, issue };
}

const localFetch = globalThis.fetch.bind(globalThis);
const workspace = (username: string) => 'private-' + username;

async function listen(t: TestContext, router: Router) {
  const { auth, issue } = sessions(t);
  const app = express();
  app.use(express.json(), attachAuth(auth, { activeWorkspaceKey: workspace }), router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = 'http://127.0.0.1:' + addr.port;
  return async (session: string, method: string, route: string, data?: unknown) => {
    const headers = new Headers();
    if (session) headers.set('Authorization', 'Bearer ' + issue(session));
    const body = data === undefined ? undefined : Buffer.isBuffer(data) ? new Uint8Array(data) : JSON.stringify(data);
    if (body !== undefined) headers.set('Content-Type', Buffer.isBuffer(data) ? 'application/zip' : 'application/json');
    const res = await localFetch(base + route, { method, headers, body, redirect: 'error' });
    const bytes = Buffer.from(await res.arrayBuffer());
    const json = res.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes.toString('utf8')) : undefined;
    return { status: res.status, json, bytes, headers: res.headers };
  };
}

const endpoint = 'https://leads.example.invalid';
const companyId = 'abcdef123456';
const query = { keyword: '样例' };
const paidRoutes = ['/query', '/contacts', '/detail', '/shareholder', '/mainbusiness'];

async function leads(t: TestContext) {
  const { dir, flush } = sandbox(t);
  const store = new BigDataStore(dir, new Vault(dir));
  flush.push(() => store.flushCache());
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const replies: Array<Response | Error> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const next = replies.shift();
    if (!next) throw new Error('没有安排这次上游请求');
    if (next instanceof Error) throw next;
    return next;
  });
  const request = await listen(t, createBigDataRouter(store));
  const configure = (user = 'operator', base = endpoint) =>
    store.save_(user, { endpoint: base, appId: 'demo-app', secret: 'demo-only-secret' });
  return { request, requests, replies, store, configure, dir };
}

test('线索连接测试不把上游的登录页或空响应当作凭据有效', async t => {
  const { request, replies, configure, store } = await leads(t);
  configure();
  const messages = [];
  for (const bad of ['<html>请登录</html>', '', '  ', 'not-json']) {
    replies.push(new Response(bad));
    const res = await request('operator', 'POST', '/test');
    assert.equal(res.status, 200);
    messages.push(res.json);
  }
  assert.deepEqual(messages.map(m => m.ok), [false, false, false, false]);
  for (const m of messages) {
    assert.match(m.reason, /JSON|响应格式/);
    assert.doesNotMatch(m.reason, /<html>|demo-only-secret/);
  }
  replies.push(Response.json({ status: 200, data: { records: [] } }));
  assert.equal((await request('operator', 'POST', '/test')).json.ok, true);
  assert.equal(store.get('operator').queryCount, 0);
});

test('线索上游响应损坏时不记成功、不缓存，恢复后能重新查询', async t => {
  const { request, requests, replies, configure, store } = await leads(t);
  configure();
  const errors = [];
  for (const route of paidRoutes) {
    replies.push(new Response('<html>系统维护</html>'));
    const res = await request('operator', 'POST', route, route === '/query' ? query : { id: companyId });
    errors.push(res);
  }
  assert.deepEqual({
    codes: errors.map(r => r.status), count: store.get('operator').queryCount, cache: store.cacheList('operator').length,
  }, { codes: paidRoutes.map(() => 502), count: 0, cache: 0 });
  for (const res of errors) {
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /JSON|响应格式/);
    assert.doesNotMatch(res.json.error, /系统维护/);
  }
  replies.push(Response.json({ data: { records: [{ companyName: '样例恢复' }] } }));
  const fixed = await request('operator', 'POST', '/query', query);
  assert.equal(fixed.json.data.records[0].companyName, '样例恢复');
  assert.equal(fixed.json.queryCount, 1);
  assert.equal(requests.length, paidRoutes.length + 1);
});

test('库存网关缺少更新时间时只说明时间未知，不展示无穷大的分钟数', async t => {
  const { dir } = sandbox(t);
  const channels = new ChannelsStore(dir, new Vault(dir));
  const ch = channels.create(workspace('operator'), { platform: 'slack' })!;
  const file = path.join(dir, 'channels.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  delete raw.users[workspace('operator')].list[0].updatedAt;
  writeFileSync(file, JSON.stringify(raw));
  const request = await listen(t, createGatewaysRouter(channels));
  const res = await request('operator', 'GET', '/' + ch.id + '/health');
  assert.equal(res.status, 200);
  assert.equal(res.json.probe, 'stored');
  assert.equal(res.json.healthy, false);
  assert.equal(res.json.stale, true);
  assert.equal(res.json.stateAt, undefined);
  assert.doesNotMatch(res.json.note, /Infinity|NaN/);
  assert.match(res.json.note, /时间/);
});

test('线索全部入口要求登录和对应权限，未保存凭据时无上游请求', async t => {
  const { request, requests, store } = await leads(t);
  const endpoints = [['GET', '/config'], ['PUT', '/config'], ['GET', '/fields'], ['GET', '/cache'],
    ['POST', '/cache/clear'], ['POST', '/test'], ...paidRoutes.map(route => ['POST', route])];
  for (const [method, route] of endpoints) {
    assert.equal((await request('', method, route)).status, 401, route);
    assert.equal((await request('reader', method, route)).status, 403, route);
  }
  assert.equal((await request('expired', 'GET', '/config')).status, 401);
  assert.equal((await request('admin', 'GET', '/config')).status, 200);
  assert.equal((await request('operator', 'POST', '/test')).json.ok, false);
  for (const route of paidRoutes) {
    const res = await request('operator', 'POST', route, { id: companyId });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /配置/);
  }
  assert.equal(store.isConfigured('reader'), false);
  assert.equal(requests.length, 0);
});

test('线索配置按账号保存，密钥不回显，空白输入保留原密钥', async t => {
  const { request, store, dir } = await leads(t);
  const fields = (await request('operator', 'GET', '/fields')).json;
  assert.ok(fields.fields.some((f: { key: string }) => f.key === 'companyName'));
  assert.ok(fields.catalog.some((f: { id: string }) => f.id === '1.1'));
  const saved = await request('operator', 'PUT', '/config', {
    endpoint: '  ' + endpoint + '  ', appId: ' sample-app ', secret: 'demo-only-secret',
    fields: { '1.1': false, unused: true }, enabled: true,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.config.endpoint, endpoint);
  assert.equal(saved.json.config.appId, 'sample-app');
  assert.equal(saved.json.config.fields['1.1'], false);
  assert.equal(saved.json.config.fields.unused, undefined);
  assert.equal(saved.json.config.hasSecret, true);
  assert.match(saved.json.config.secretFingerprint, /^[a-f0-9]{12}$/);
  assert.doesNotMatch(saved.bytes.toString(), /demo-only-secret|secretEncrypted/);
  const disk = readJsonSafe<{ users: Record<string, { secretEncrypted: string }> }>(
    path.join(dir, 'bigdata.json'), { users: {} });
  assert.doesNotMatch(JSON.stringify(disk), /demo-only-secret/);
  assert.equal(new Vault(dir).decrypt(disk.users.operator.secretEncrypted), 'demo-only-secret');
  const after = await request('operator', 'PUT', '/config', { secret: '  ', fields: { '1.1': 'true' } });
  assert.equal(after.json.config.secretFingerprint, saved.json.config.secretFingerprint);
  assert.equal(after.json.config.fields['1.1'], false);
  assert.equal(store.getSecret('operator'), 'demo-only-secret');
  assert.equal(store.isConfigured('operator'), true);
  assert.equal(store.isConfigured(workspace('operator')), false);
  assert.equal((await request('peer', 'GET', '/config')).json.config.hasSecret, false);
});

test('线索地址校验、空查询与企业编号校验全部在发请求前完成', async t => {
  const { request, requests, configure, store } = await leads(t);
  configure('operator', 'http://localhost');
  const blocked = await request('operator', 'POST', '/test');
  assert.equal(blocked.json.ok, false);
  assert.ok(blocked.json.reason);
  for (const route of paidRoutes) {
    const res = await request('operator', 'POST', route, { ...query, id: companyId });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, blocked.json.reason);
  }
  configure();
  const empty = await request('operator', 'POST', '/query', { conditions: { keyword: ' ', industry: '', limit: 99 } });
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /关键词/);
  for (const route of paidRoutes.slice(1)) {
    for (const id of ['1234', 'x'.repeat(12), '1'.repeat(33)]) {
      const res = await request('operator', 'POST', route, { id });
      assert.equal(res.status, 400);
      assert.match(res.json.error, /企业 ID/);
    }
  }
  assert.equal(requests.length, 0);
  assert.equal(store.get('operator').queryCount, 0);
});

test('线索搜索兼容两种参数结构，地区去重、去标签、分页上限和缓存均按用户生效', async t => {
  const { request, requests, replies, configure, store } = await leads(t);
  configure('operator', endpoint + '///');
  configure('peer');
  const conditions = { keyword: ' 样例 ', industry: '软件', region: '上海市', limit: 99.9 };
  replies.push(Response.json({ status: 200, data: { records: [{
    id: companyId, companyName: '<em>样例</em>公司', juridicalPerson: '甲', companyStatus: '存续',
    province: '上海市', city: '上海市', registeredCapital: 123, products: null, historyNames: ['<b>曾用名</b>', '', '乙'],
  }] } }));
  const hit = await request('operator', 'POST', '/query', { conditions });
  assert.equal(hit.json.ok, true);
  assert.equal(hit.json.queryCount, 1);
  assert.equal(hit.json.total, 1);
  const record = hit.json.data.records[0];
  assert.equal(record.companyName, '样例公司');
  assert.equal(record.legalPerson, '甲');
  assert.equal(record.businessStatus, '存续');
  assert.equal(record.registeredCapital, '123');
  assert.equal(record.region, '上海市');
  assert.equal(record.historyNames, '曾用名、乙');
  assert.equal(record.products, '');
  const first = requests[0];
  assert.equal(first.url, endpoint + '/DataService/api/v3/company/list/comprehensiveSearch');
  assert.equal(first.init.method, 'POST');
  const outbound = JSON.parse(String(first.init.body));
  assert.equal(outbound.keywords, '样例 软件');
  assert.equal(outbound.pageSize, 50);
  assert.deepEqual(JSON.parse(outbound.condition), { businessLocation: ['上海市'] });
  assert.ok(new Headers(first.init.headers).has('Authorization'));
  assert.ok(new Headers(first.init.headers).has('AuthorizationMD5'));
  assert.doesNotMatch(String(first.init.body), /demo-only-secret/);
  const cached = await request('operator', 'POST', '/query', conditions);
  assert.equal(cached.json.cached, true);
  assert.equal(typeof cached.json.cachedAt, 'number');
  assert.deepEqual(cached.json.data, hit.json.data);
  assert.equal(requests.length, 1);
  replies.push(Response.json({ data: { records: [] } }), Response.json({ status: 200, data: { records: [] } }));
  const peer = await request('peer', 'POST', '/query', conditions);
  assert.deepEqual(peer.json.data.records, []);
  const region = await request('operator', 'POST', '/query', { region: '浙江省', limit: -5 });
  assert.equal(region.json.queryCount, 2);
  assert.match(requests[2].url, /\/list\/multiple$/);
  const multiple = JSON.parse(String(requests[2].init.body));
  assert.equal(multiple.pageSize, 20);
  assert.deepEqual(JSON.parse(multiple.condition), { must: [{ businessLocation: [{ in: ['浙江省'] }] }] });
  store.flushCache();
  assert.equal((await request('operator', 'GET', '/cache')).json.count, 2);
  assert.equal((await request('operator', 'POST', '/cache/clear')).json.cleared, 2);
  assert.equal((await request('operator', 'GET', '/cache')).json.count, 0);
  assert.equal((await request('peer', 'GET', '/cache')).json.count, 1);
  assert.equal(store.get('operator').estimatedCost, 0.04);
});

test('企业联系方式、工商、股东与主营业务正确映射，缓存命中不多记调用', async t => {
  const { request, requests, replies, configure, store } = await leads(t);
  configure();
  const data = { id: companyId, name: '样例公司' };
  const answers = [
    { records: [{ contactType: 7, contactDetail: '<b>示例</b>', contactPerson: '乙', contactPosition: '客户经理',
      numberIdentifications: ['甲', '乙', '丙', '丁', '戊', '己', '庚'], comeFromArr: ['展会', '官网'] },
    { contactType: 99, comeFrom: '其他来源' }] },
    { companyName: '样例', regitAddress: '注册地址', address: '备用地址', province: '浙江省', belongCity: '杭州市',
      historyNames: '<em>曾用</em>', staffNumber: 25, companyIndustry: '软件' },
    { records: [{ name: '<em>甲</em>', type: '自然人', shareholdingRatio: '20%', planPayedNumber: 20, payedNumber: 10, planPayedMode: '现金' }] },
    { '<em>产品</em>': { 类别甲: ['设备', '<b>工具</b>'], 类别乙: [''] }, 服务: ['支持', '安装'] },
  ];
  const responses = [];
  for (const [i, route] of paidRoutes.slice(1).entries()) {
    replies.push(Response.json({ status: 200, data: answers[i] }));
    const fresh = await request('operator', 'POST', route, data);
    assert.equal(fresh.json.ok, true, route);
    const cached = await request('operator', 'POST', route, data);
    assert.equal(cached.json.cached, true, route);
    responses.push(fresh.json);
  }
  assert.deepEqual(responses[0].contacts[0], { typeLabel: '微信', detail: '示例', person: '乙', position: '客户经理',
    marks: ['甲', '乙', '丙', '丁', '戊', '己'], from: '展会、官网' });
  assert.equal(responses[0].contacts[1].typeLabel, '其他');
  assert.equal(responses[0].contacts[1].from, '其他来源');
  assert.equal(responses[1].detail.address, '注册地址');
  assert.equal(responses[1].detail.region, '浙江省 杭州市');
  assert.equal(responses[1].detail.historyNames, '曾用');
  assert.equal(responses[1].detail.staffNumber, '25');
  assert.deepEqual(responses[2].shareholders, [{ name: '甲', type: '自然人', ratio: '20%', subscribed: '20', paid: '10', mode: '现金' }]);
  assert.deepEqual(responses[3].groups, [{ category: '产品', items: ['设备', '工具'] }, { category: '服务', items: ['支持', '安装'] }]);
  assert.deepEqual(requests.map(r => r.init.method), ['POST', 'GET', 'GET', 'GET']);
  assert.ok(requests.every(r => r.url.includes(companyId)));
  assert.ok(requests.slice(1).every(r => r.init.body === undefined));
  replies.push(Response.json({ status: 200, data: {} }));
  const empty = await request('operator', 'POST', '/mainbusiness', { id: '111111111111' });
  assert.deepEqual(empty.json.groups, []);
  assert.equal(store.cacheList('operator').length, 4);
  assert.equal(store.get('operator').queryCount, 4);
  assert.deepEqual(store.get('operator').callStats, { contacts: 1, detail: 1, shareholder: 1, mainBusiness: 1 });
  assert.equal(store.get('operator').estimatedCost, 0.26);
});

test('线索平台 HTTP 错误、业务拒绝和超时分开报告，均不计入用量', async t => {
  const { request, replies, configure, store } = await leads(t);
  configure();
  const timeout = () => Object.assign(new Error('timeout'), { name: 'AbortError' });
  for (const route of ['/test', ...paidRoutes]) {
    const params = route === '/query' ? query : { id: companyId };
    replies.push(new Response('服务维护', { status: 503 }), Response.json({ status: 403 }), timeout());
    const http = await request('operator', 'POST', route, params);
    assert.equal(http.status, route === '/test' ? 200 : 502, route);
    assert.match(http.json.error ?? http.json.reason, /HTTP 503/);
    const denied = await request('operator', 'POST', route, params);
    assert.equal(denied.status, 200);
    assert.equal(denied.json.ok, false);
    assert.match(denied.json.error ?? denied.json.reason, /用量不足/);
    const aborted = await request('operator', 'POST', route, params);
    assert.equal(aborted.status, route === '/test' ? 200 : 502);
    assert.match(aborted.json.error ?? aborted.json.reason, route === '/test' ? /超时（10 秒）/ : /超时（15 秒）/);
  }
  replies.push(Response.json({ status: 410 }), Response.json({ status: 499, message: '请稍候' }));
  assert.match((await request('operator', 'POST', '/detail', { id: companyId })).json.error, /不存在/);
  assert.match((await request('operator', 'POST', '/test')).json.reason, /499.*请稍候/);
  assert.deepEqual(store.cacheList('operator'), []);
  assert.equal(store.get('operator').queryCount, 0);
});

function gateways(t: TestContext) {
  const { dir } = sandbox(t);
  const channels = new ChannelsStore(dir, new Vault(dir));
  const key = workspace('operator');
  const ch = channels.create(key, { platform: 'wechat' })!;
  const calls: string[][] = [];
  const live = new Set<string>();
  const attempting = new Set<string>();
  const rt: GatewayRuntime = {
    startLoop: (owner, id) => { calls.push(['start', owner, id]); },
    stopLoop: (owner, id) => { calls.push(['stop', owner, id]); },
    isLive: (owner, id) => owner === key && live.has(id),
    isAttempting: (owner, id) => owner === key && attempting.has(id),
  };
  return { channels, key, ch, calls, live, attempting, rt, dir };
}

test('网关入口校验权限，只能查看和重启本工作区通道', async t => {
  const { channels, ch, calls, rt, live } = gateways(t);
  live.add(ch.id);
  const request = await listen(t, createGatewaysRouter(channels, { wechat: rt }));
  for (const [method, route] of [
    ['GET', '/'], ['GET', '/' + ch.id + '/health'],
    ['POST', '/' + ch.id + '/restart'], ['POST', '/restart-all'],
  ]) {
    assert.equal((await request('', method, route)).status, 401, route);
    assert.equal((await request('reader', method, route)).status, 403, route);
    if (route.includes(ch.id)) assert.equal((await request('peer', method, route)).status, 404, route);
  }
  assert.deepEqual((await request('peer', 'GET', '/')).json.gateways, []);
  assert.equal((await request('admin', 'GET', '/')).status, 200);
  const empty = (await request('peer', 'POST', '/restart-all')).json;
  assert.equal(empty.ok, false);
  assert.equal(empty.restarted, 0);
  assert.match(empty.reason, /没有/);
  assert.deepEqual(calls, []);
});

test('网关探针区分库存、重连、实时在线和心跳异常，探针异常时不沿用旧的在线标记', async t => {
  const { channels, ch, rt, key, live, attempting } = gateways(t);
  const request = await listen(t, createGatewaysRouter(channels, { wechat: rt }));
  const health = async () => (await request('operator', 'GET', '/' + ch.id + '/health')).json;
  const row = async () => (await request('operator', 'GET', '/')).json.gateways[0];
  assert.equal((await row()).displayStatus, 'unconfigured');
  channels.setStatus(key, ch.id, 'configured');
  attempting.add(ch.id);
  assert.equal((await row()).displayStatus, 'connecting');
  channels.setStatus(key, ch.id, 'connecting');
  assert.equal((await health()).displayStatus, 'connecting');
  channels.setStatus(key, ch.id, 'connected');
  attempting.clear();
  const idle = await health();
  assert.equal(idle.status, 'connected');
  assert.equal(idle.probe, 'live');
  assert.equal(idle.healthy, false);
  assert.equal(idle.displayStatus, 'configured');
  live.add(ch.id);
  const now = Date.now();
  rt.lastHeartbeat = () => now;
  rt.connectedAt = () => now - 15 * 60_000;
  const active = await health();
  assert.equal(active.healthy, true);
  assert.equal(active.displayStatus, 'connected');
  assert.equal(active.lastHeartbeat, now);
  assert.equal(active.connectedAt, now - 15 * 60_000);
  assert.equal(active.stale, undefined);
  rt.lastHeartbeat = () => now - 11 * 60_000;
  assert.equal((await row()).displayStatus, 'degraded');
  assert.equal((await health()).displayStatus, 'degraded');
  const unavailable = () => { throw new Error('探针暂不可用'); };
  rt.connectedAt = rt.lastHeartbeat = unavailable;
  const partial = await health();
  assert.equal(partial.live, true);
  assert.equal(partial.lastHeartbeat, undefined);
  assert.equal(partial.connectedAt, undefined);
  rt.isLive = rt.isAttempting = unavailable;
  assert.equal((await health()).healthy, false);
  channels.setStatus(key, ch.id, 'error', '连接超时');
  const lost = await row();
  assert.equal(lost.displayStatus, 'disconnected');
  assert.equal(lost.lastError, '连接超时');
});

test('单个和批量重启先停后启，跳过停用、没有常驻网关和未接入的通道', async t => {
  const { channels, key, ch, calls, live, rt } = gateways(t);
  const disabled = channels.create(key, { platform: 'wechat' })!;
  const pending = channels.create(key, { platform: 'wechat' })!;
  const unlinked = channels.create(key, { platform: 'feishu' })!;
  const stored = channels.create(key, { platform: 'slack' })!;
  channels.setEnabled(key, disabled.id, false);
  channels.setStatus(key, ch.id, 'connected');
  channels.setStatus(key, stored.id, 'connected');
  live.add(ch.id);
  live.add(disabled.id);
  const request = await listen(t, createGatewaysRouter(channels, { wechat: rt, feishu: rt }));
  const restart = async (id: string) => (await request('operator', 'POST', '/' + id + '/restart')).json;
  for (const [item, reason] of [
    [disabled, /停用/], [pending, /扫码/], [unlinked, /凭据/], [stored, /引擎/],
  ] as const) {
    const blocked = await restart(item.id);
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, reason);
  }
  assert.deepEqual(calls, []);
  const pair = [['stop', key, ch.id], ['start', key, ch.id]];
  assert.deepEqual(await restart(ch.id), { ok: true, restarted: 1 });
  assert.deepEqual(calls, pair);
  assert.deepEqual((await request('operator', 'POST', '/restart-all')).json, { ok: true, restarted: 1 });
  assert.deepEqual(calls, pair.concat(pair));
});

test('仅库存通道的近期和过期记录都不能证明在线，过期提示给出记录年龄', async t => {
  const { channels, ch, dir, key } = gateways(t);
  const request = await listen(t, createGatewaysRouter(channels));
  channels.setStatus(key, ch.id, 'connected');
  const health = async () => (await request('operator', 'GET', '/' + ch.id + '/health')).json;
  const fresh = await health();
  assert.equal(fresh.stale, false);
  assert.equal(fresh.healthy, false);
  assert.equal(fresh.stateAt, channels.get(key, ch.id)!.updatedAt);
  const file = path.join(dir, 'channels.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const stamp = Date.now() - 31 * 60_000;
  raw.users[key].list[0].updatedAt = stamp;
  writeFileSync(file, JSON.stringify(raw));
  const stale = await health();
  assert.equal(stale.stateAt, stamp);
  assert.equal(stale.stale, true);
  assert.equal(stale.healthy, false);
  assert.match(stale.note, /31 分钟/);
});

async function customersAt(t: TestContext, dir: string, handoff = false) {
  const store = new CustomerStore(dir);
  const accounts = new AccountStore(dir);
  const deps = handoff ? { appDataRoot: dir, personas: new PersonaStore(dir) } : undefined;
  const request = await listen(t, createCustomersRouter(store, accounts, deps));
  const create = (username: string, role: 'admin' | 'user' = 'user') =>
    accounts.createUser({ username, role, password: 'demo-password-only' });
  return { request, store, accounts, create };
}

test('客户管理所有入口都拒绝匿名、普通用户和代登，缺少交接配置时说明原因', async t => {
  const { dir } = sandbox(t);
  const { request, store, accounts } = await customersAt(t, dir);
  for (const [method, route] of [
    ['GET', '/'], ['POST', '/'], ['PUT', '/missing'], ['DELETE', '/missing'],
    ['GET', '/accounts'], ['PUT', '/link/owner'], ['POST', '/link-auto'],
    ['GET', '/handoff/owner/precheck'], ['GET', '/handoff/owner'], ['POST', '/handoff-import'],
  ]) {
    assert.equal((await request('', method, route)).status, 401, route);
    assert.equal((await request('operator', method, route)).status, 403, route);
    const acting = await request('acting', method, route);
    assert.equal(acting.status, 403, route);
    assert.match(acting.json.error, /代登/);
    if (route.startsWith('/handoff')) {
      const disabled = await request('admin', method, route);
      assert.equal(disabled.status, 501);
      assert.match(disabled.json.error, /未配置/);
    }
  }
  assert.deepEqual(store.list(), []);
  assert.deepEqual(accounts.list(), []);
});

test('客户创建、修改和关联校验不写坏原记录，删除仅解除对应账号的关联', async t => {
  const { dir } = sandbox(t);
  const { request, store, accounts, create } = await customersAt(t, dir);
  create('owner');
  create('second');
  const save = (name: string) => request('admin', 'POST', '/', { name, contact: ' 甲 ', note: ' 旧备注 ' });
  assert.equal((await save('  ')).status, 400);
  const added = await save(' 示例一 ');
  assert.equal(added.status, 200);
  const first = added.json.customer;
  assert.equal(first.name, '示例一');
  assert.equal(first.contact, '甲');
  assert.equal((await save('示例一')).status, 400);
  const other = (await save('示例二')).json.customer;
  assert.equal((await request('admin', 'PUT', '/missing', { name: '不存在' })).status, 404);
  const url = '/' + first.id;
  for (const name of [' ', other.name]) {
    const invalid = await request('admin', 'PUT', url, { name });
    assert.match(invalid.json.error, /为空|同名/);
    assert.deepEqual(store.byId(first.id), first);
  }
  const updated = await request('admin', 'PUT', url, {
    name: ' 新名称 ', industry: ' 软件 ', contact: ' 乙 ', note: ' ',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.customer.name, '新名称');
  assert.equal(updated.json.customer.industry, '软件');
  assert.equal(updated.json.customer.contact, '乙');
  assert.equal(updated.json.customer.note, undefined);
  assert.deepEqual((await request('admin', 'GET', '/')).json.customers, [updated.json.customer, other]);
  const link = (name: string, customerId: string) => request('admin', 'PUT', '/link/' + name, { customerId });
  assert.equal((await link('missing', first.id)).status, 404);
  assert.equal((await link('owner', 'missing')).status, 404);
  assert.equal((await link('owner', ' ' + first.id + ' ')).status, 200);
  assert.equal((await link('second', other.id)).status, 200);
  assert.deepEqual((await request('admin', 'GET', '/accounts')).json.accounts, [
    { username: 'owner', role: 'user', customerId: first.id, customerName: '新名称' },
    { username: 'second', role: 'user', customerId: other.id, customerName: other.name },
  ]);
  assert.equal((await request('admin', 'DELETE', url)).json.customer.id, first.id);
  assert.equal((await request('admin', 'DELETE', url)).status, 404);
  assert.equal(accounts.findByUsername('owner')!.customerId, undefined);
  assert.equal(accounts.findByUsername('second')!.customerId, other.id);
  assert.equal((await link('second', ' ')).status, 200);
  assert.equal(accounts.findByUsername('second')!.customerId, undefined);
});

test('自动关联预览不写盘，应用时只接受确定匹配或新建，重试不重复创建', async t => {
  const { dir } = sandbox(t);
  const { request, store, accounts, create } = await customersAt(t, dir);
  create('manager', 'admin');
  for (const name of ['owner', 'alpha', 'beta', 'omega', 'fresh']) create(name);
  const exact = store.create({ name: 'alpha' });
  const unique = store.create({ name: 'beta 商店' });
  store.create({ name: 'omega 甲' });
  store.create({ name: 'omega 乙' });
  accounts.setCustomer('owner', exact.id);
  const savedAccounts = accounts.list();
  const savedCustomers = store.list();
  const auto = async (dryRun: boolean) => (await request('admin', 'POST', '/link-auto', { dryRun })).json;
  const preview = await auto(true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.applied, 0);
  assert.deepEqual(preview.plan.map((entry: { action: string }) => entry.action),
    ['skip-admin', 'skip-already', 'exact', 'fuzzy-unique', 'ambiguous', 'none']);
  assert.deepEqual(accounts.list(), savedAccounts);
  assert.deepEqual(store.list(), savedCustomers);
  const applied = await auto(false);
  assert.equal(applied.applied, 3);
  assert.equal(applied.created, 1);
  assert.deepEqual(applied.plan, preview.plan);
  const linked = (name: string) => accounts.findByUsername(name)!.customerId;
  assert.equal(linked('owner'), exact.id);
  assert.equal(linked('alpha'), exact.id);
  assert.equal(linked('beta'), unique.id);
  assert.equal(linked('omega'), undefined);
  assert.equal(linked('manager'), undefined);
  assert.equal(linked('fresh'), store.byName('fresh')!.id);
  const repeated = await auto(false);
  assert.equal(repeated.applied, 0);
  assert.equal(repeated.created, 0);
  assert.equal(store.list().length, 5);
});

test('交接找不到账号、空包、损坏包和超出本机上限的包均被拒绝，且不创建账号', async t => {
  const { dir } = sandbox(t);
  const { request, accounts } = await customersAt(t, dir, true);
  assert.equal((await request('admin', 'GET', '/handoff/owner/precheck')).status, 404);
  assert.equal((await request('admin', 'GET', '/handoff/owner')).status, 404);
  const send = (bytes: Buffer) => request('admin', 'POST', '/handoff-import', bytes);
  const empty = await send(Buffer.alloc(0));
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /没收到包内容/);
  const malformed = await send(Buffer.alloc(42));
  assert.equal(malformed.status, 400);
  assert.ok(malformed.json.error);
  const previous = process.env.OWLAGENT_MAX_ARCHIVE;
  try {
    process.env.OWLAGENT_MAX_ARCHIVE = '32';
    const limited = await send(Buffer.alloc(42));
    assert.equal(limited.status, 400);
    assert.match(limited.json.error, /OWLAGENT_MAX_ARCHIVE/);
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_MAX_ARCHIVE;
    else process.env.OWLAGENT_MAX_ARCHIVE = previous;
  }
  assert.deepEqual(accounts.list(), []);
});

test('真实交接包跨两个临时目录导入，重试保留新文件并如实报告热加载失败', async t => {
  const { dir } = sandbox(t);
  const origin = await customersAt(t, dir, true);
  const account = origin.create('owner');
  origin.create('other');
  const customer = origin.store.create({ name: '示例客户', industry: '示例行业' });
  origin.accounts.setCustomer('owner', customer.id);
  const mediaDir = path.join(dir, 'files', account.profileDir);
  mkdirSync(mediaDir, { recursive: true });
  const original = Buffer.from('交接示例');
  writeFileSync(path.join(mediaDir, 'example.txt'), original);
  const preview = await origin.request('admin', 'GET', '/handoff/owner/precheck');
  assert.equal(preview.status, 200);
  assert.equal(preview.json.files, 1);
  assert.equal(preview.json.bytes, original.length);
  assert.equal(preview.json.breakdown.media, 1);
  const zip = await origin.request('admin', 'GET', '/handoff/owner');
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-type')!, /^application\/zip/);
  assert.match(zip.headers.get('content-disposition')!, /handoff-owner-\d{8}-\d{4}\.zip/);
  assert.equal(zip.bytes.subarray(0, 2).toString(), 'PK');

  const target = mkdtempSync(path.join(dir, 'target-'));
  process.env.OWLAGENT_APP_DATA = target;
  const recipient = await customersAt(t, target, true);
  _resetInvalidatorsForTest();
  t.after(_resetInvalidatorsForTest);
  const refreshed: string[] = [];
  registerKeyReloader({ name: '示例角色', run: key => refreshed.push(key) });
  const receive = () => recipient.request('admin', 'POST', '/handoff-import', zip.bytes);
  const imported = await receive();
  assert.equal(imported.status, 200, imported.json?.error);
  assert.equal(imported.json.ok, true);
  assert.equal(imported.json.username, 'owner');
  assert.equal(imported.json.accountCreated, true);
  assert.equal(imported.json.mediaFiles, 1);
  assert.equal(imported.json.hotLoaded, true);
  assert.match(imported.json.note, /无需重启/);
  assert.deepEqual(imported.json.workspaceKeys, ['owner']);
  assert.deepEqual(refreshed, ['owner']);
  assert.equal(recipient.accounts.findByUsername('other'), undefined);
  assert.equal(recipient.store.byName(customer.name)?.industry, customer.industry);
  const current = recipient.accounts.findByUsername('owner')!;
  assert.notEqual(current.passwordHash, account.passwordHash);
  const output = path.join(target, 'files', current.profileDir, 'example.txt');
  const exportedMedia = async () => {
    const next = await recipient.request('admin', 'GET', '/handoff/owner');
    assert.equal(next.status, 200);
    const entries = readZipEntries(next.bytes);
    const media = entries.find(e => e.name === 'handoff-owner/files/' + current.profileDir + '/example.txt');
    assert.ok(media);
    return extractZipEntry(next.bytes, media);
  };
  assert.deepEqual(await exportedMedia(), original);
  writeFileSync(output, '本地更新');
  registerInvalidator({ name: '示例缓存', run() { throw new Error('示例未刷新'); } });
  const repeated = await receive();
  assert.equal(repeated.status, 200);
  assert.equal(repeated.json.ok, true);
  assert.equal(repeated.json.accountCreated, false);
  assert.equal(repeated.json.initialPassword, undefined);
  assert.equal(repeated.json.hotLoaded, false);
  assert.match(repeated.json.note, /示例未刷新/);
  assert.equal(repeated.json.mediaFiles, 0);
  assert.equal(repeated.json.skippedExisting.files, 1);
  assert.deepEqual(await exportedMedia(), Buffer.from('本地更新'));
  assert.equal(recipient.accounts.findByUsername('owner')!.passwordHash, current.passwordHash);
});
