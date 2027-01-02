import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import express, { type Express } from 'express';
import { createBackendHttpServer, createRouteLoader, mountSplashProbe, yieldForHealthChecks } from '../../src/server/route-start.js';

async function serve(t: TestContext, app: Express) {
  const server = createBackendHttpServer(app).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

test('空闲连接对外声明 5 秒，服务端保留复用缓冲，停机仍可即时回收', { timeout: 10_000 }, async (t) => {
  const app = express();
  app.get('/ok', (_req, res) => res.end('ok'));
  const server = createBackendHttpServer(app);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  assert.equal(server.keepAliveTimeout, 5_000);
  assert.equal(server.keepAliveTimeoutBuffer, 20_000);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const accepted = once(server, 'connection');
  const response = await fetch('http://127.0.0.1:' + address.port + '/ok');
  const [socket] = await accepted as [Socket];
  assert.match(response.headers.get('keep-alive') ?? '', /timeout=5(?:,|$)/);
  assert.equal(await response.text(), 'ok');
  assert.equal(socket.timeout, 25_000);
  const closed = once(socket, 'close');
  server.closeIdleConnections();
  await closed;
});

function latch() {
  let open!: () => void;
  const pending = new Promise<void>((resolve) => { open = resolve; });
  return { pending, open };
}

test('启动页探测在网页挂载后独立响应，普通图标请求仍走静态资源', async (t) => {
  const app = express();
  const base = await serve(t, app);
  const probe = base + '/favicon.svg?owlagent=start&_=123';
  assert.equal((await fetch(probe)).status, 404);
  mountSplashProbe(app);
  const response = await fetch(probe);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type') ?? '', /^image\/svg\+xml/);
  assert.match(await response.text(), /<svg .*width="64" height="64"/);
  assert.equal((await fetch(base + '/favicon.svg')).status, 404);
  app.get('/favicon.svg', (_req, res) => { res.send('original'); });
  for (const query of ['', '?v=2', '?owlagent=another']) {
    assert.equal(await (await fetch(base + '/favicon.svg' + query)).text(), 'original');
  }
});

test('大量模块开始加载前，已排队的连接和读请求各有一次处理机会', async () => {
  const order: string[] = [];
  const load = createRouteLoader(express(), async () => { order.push('加载'); return 123; });
  setImmediate(() => {
    order.push('接入');
    setImmediate(() => order.push('读请求'));
  });
  const pending = load();
  assert.strictEqual(load(), pending);
  assert.equal(await pending, 123);
  assert.deepEqual(order, ['接入', '读请求', '加载']);
  assert.strictEqual(load(), pending);
});

test('每批依赖加载后都能接入和读取请求，装配完成前不能放行业务', async () => {
  const order: string[] = [];
  let mounted = false;
  const load = createRouteLoader(express(), async () => {
    for (let stage = 1; stage <= 4; stage++) {
      order.push('导入' + stage);
      setImmediate(() => {
        order.push('接入' + stage);
        setImmediate(() => order.push('读取' + stage));
      });
      await yieldForHealthChecks();
      assert.equal(mounted, false);
      assert.strictEqual(load(), pending);
    }
    return 'complete';
  });
  const pending = load();
  const first = pending.then(() => { mounted = true; });
  assert.equal(await pending, 'complete');
  await first;
  assert.equal(mounted, true);
  assert.deepEqual(order, [1, 2, 3, 4].flatMap((n) => ['导入' + n, '接入' + n, '读取' + n]));
});

test('启动装配期间只响应前置路由，首批请求共用一次装配，鉴权和请求体规则仍然生效', { timeout: 15_000 }, async (t) => {
  const app = express();
  const entered = latch();
  const loading = latch();
  const resume = latch();
  let loads = 0;
  let seen = 0;
  let handled = 0;
  app.get('/api/health', (_req, res) => { res.json({ alive: true, ready: false }); });
  app.use(express.json({ limit: '128b' }));
  app.use(((error, _req, res, next) => {
    if (error?.type === 'entity.too.large') res.sendStatus(413);
    else next(error);
  }) as express.ErrorRequestHandler);
  app.use((_req, _res, next) => {
    if (++seen === 3) entered.open();
    next();
  });
  const load = createRouteLoader(app, async () => {
    loads++;
    loading.open();
    await resume.pending;
    app.post('/api/items/:id', (req, res) => {
      if (req.headers.authorization !== 'test') return res.sendStatus(401);
      ++handled;
      res.json({ id: req.params.id, value: req.body.value });
    });
    return 123;
  });
  const base = await serve(t, app);
  const post = (id: number, authorization: string) => fetch(base + '/api/items/' + id, {
    method: 'POST', headers: { authorization, 'Content-Type': 'application/json' }, body: JSON.stringify({ value: id * 2 }),
  });
  const health = () => fetch(base + '/api/health').then((r) => r.json());
  assert.deepEqual(await health(), { alive: true, ready: false });
  assert.equal((await fetch(base + '/api/items/0', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: '0'.repeat(512) }),
  })).status, 413);
  assert.equal(loads, 0);
  const pending = Promise.all([post(1, ''), post(2, 'test'), post(3, 'test')]);
  await entered.pending;
  const registration = load();
  assert.strictEqual(registration, load());
  await loading.pending;
  assert.equal(loads, 1);
  assert.deepEqual(await health(), { alive: true, ready: false });
  assert.equal(handled, 0);
  resume.open();
  assert.equal(await registration, 123);
  const [denied, two, three] = await pending;
  assert.equal(denied.status, 401);
  assert.deepEqual(await two.json(), { id: '2', value: 4 });
  assert.deepEqual(await three.json(), { id: '3', value: 6 });
  assert.equal(handled, 2);
  assert.equal((await post(4, '')).status, 401);
  assert.equal((await fetch(base + '/missing')).status, 404);
  assert.equal(loads, 1);
});

test('业务装配失败时不执行部分挂载的路由，不把内部错误泄漏给请求方', { timeout: 15_000 }, async (t) => {
  const app = express();
  let loads = 0;
  let handled = 0;
  const load = createRouteLoader(app, async () => {
    ++loads;
    app.get('/partial', (_req, res) => { ++handled; res.sendStatus(200); });
    throw new Error('private startup detail');
  });
  const base = await serve(t, app);
  await assert.rejects(load(), /private startup detail/);
  for (let n = 0; n < 3; n++) {
    const response = await fetch(base + '/partial');
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: '业务服务启动失败' });
  }
  assert.equal(loads, 1);
  assert.equal(handled, 0);
});

test('装配期间客户端已断开，之后不执行该请求', { timeout: 15_000 }, async (t) => {
  const app = express();
  const entered = latch();
  const gone = latch();
  const resume = latch();
  let handled = 0;
  app.use((_req, res, next) => {
    res.once('close', gone.open);
    next();
  });
  const load = createRouteLoader(app, async () => {
    entered.open();
    await resume.pending;
    app.post('/save', (_req, res) => { ++handled; res.sendStatus(200); });
  });
  const base = await serve(t, app);
  const abort = new AbortController();
  const request = fetch(base + '/save', { method: 'POST', signal: abort.signal });
  await entered.pending;
  abort.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await gone.pending;
  resume.open();
  await load();
  assert.equal((await fetch(base + '/save', { method: 'POST' })).status, 200);
  assert.equal(handled, 1);
});
