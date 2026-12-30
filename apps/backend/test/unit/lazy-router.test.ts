import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import express, { Router } from 'express';
import { lazyRouter } from '../../src/server/lazy-router.js';

test('按需装配保留前置权限、参数与后续路由，并发首访只创建一次，构造失败可重试', async () => {
  const app = express();
  let loads = 0;
  app.use('/tools', (req, res, next) => {
    if (req.headers.authorization === 'test') next();
    else res.sendStatus(401);
  }, lazyRouter(async () => {
    loads++;
    if (loads === 1) throw new Error('initialization failed');
    await sleep(20);
    const router = Router();
    router.get('/item/:id', (req, res) => { res.send(req.baseUrl + '/' + req.params.id); });
    return router;
  }));
  app.get('/tools/fallback', (_req, res) => { res.send('fallback'); });
  app.use(((err, _req, res, _next) => { res.status(503).send(err.message); }) as express.ErrorRequestHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port + '/tools/';
    const get = (endpoint: string) => fetch(base + endpoint, { headers: { authorization: 'test' } });
    assert.equal((await fetch(base + 'item/0')).status, 401);
    assert.equal(loads, 0);
    assert.equal((await get('item/1')).status, 503);
    await Promise.all(Array.from({ length: 10 }, async (_, n) => {
      const res = await get('item/' + n);
      assert.equal(await res.text(), '/tools/' + n);
    }));
    assert.equal(await (await get('fallback')).text(), 'fallback');
    assert.equal(loads, 2);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
