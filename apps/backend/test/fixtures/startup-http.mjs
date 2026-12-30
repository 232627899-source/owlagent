// 后台的任务定时器会常驻，整个用例在临时数据根的独立进程中运行。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthService } from '../../src/auth/service.ts';
import { resolveDataRoots } from '../../src/config/paths.ts';
import { createMinimalApp } from '../../src/server/bootstrap.ts';

const base = process.argv[2];
assert.equal(path.dirname(base), path.resolve(os.tmpdir()));
assert.match(path.basename(base), /^owl-start-http-/);
const dist = path.join(base, '.隐藏目录', '网页 (1)');
assert.equal(process.env.OWLAGENT_FRONTEND_DIST, dist);
assert.equal(process.env.OWLAGENT_APP_DATA, path.join(base, 'app'));
assert.equal(process.env.OWLAGENT_AGENT_DATA, path.join(base, 'agent'));

async function exercise() {
  const roots = resolveDataRoots();
  fs.writeFileSync(path.join(roots.appDataRoot, 'supervisor.lock'), 'null');
  const auth = new AuthService(roots.appDataRoot, { publicMode: false });
  auth.init();
  const { app, loadRoutes } = createMinimalApp(roots, auth);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const http = (route, opts) => fetch(origin + route, { signal: AbortSignal.timeout(15_000), ...opts });
  try {
    const health = await (await http('/api/health')).json();
    assert.equal(health.alive, true);
    assert.equal(health.ready, false);
    assert.equal(health.supervisorHeartbeatAgeMs, -1);
    assert.equal(health.supervisorMissing, false);
    assert.deepEqual(await (await http('/api/bootstrap/state')).json(), { ready: false, loginRequired: false });
    assert.equal((await (await http('/api/version')).json()).product, 'OwlAgent');
    assert.equal((await http('/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: 'x'.repeat(70_000) }),
    })).status, 413);
    await loadRoutes();
    const pending = await http('/');
    assert.equal(pending.status, 200);
    assert.equal(pending.headers.get('cache-control'), 'no-store');
    assert.equal(pending.headers.get('x-owlagent-starting'), '1');
    assert.match(await pending.text(), /等待网页文件/);
    const probe = '/favicon.svg?owlagent=start';
    assert.equal((await http(probe)).status, 404);
    assert.equal((await http(probe, { method: 'HEAD' })).status, 404);
    assert.equal((await http('/api/home/suggestions')).status, 401);
    const headers = { authorization: 'Bearer ' + auth.tokens.getStaticToken(), 'content-type': 'application/json' };
    const use = await http('/api/home/suggestions/use', { method: 'POST', headers, body: JSON.stringify({ text: '整理今天的会议纪要' }) });
    assert.deepEqual(await use.json(), { ok: true });
    assert.ok(Array.isArray((await (await http('/api/home/suggestions', { headers })).json()).items));

    const assets = path.join(dist, 'assets');
    const html = '<!doctype html><link rel="stylesheet" href="/assets/main.css"><script type="module" src="/assets/app.js"></script>';
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(dist, 'index.html'), html);
    fs.writeFileSync(path.join(assets, 'main.css'), 'body { color: #333; }');
    fs.writeFileSync(path.join(assets, 'app.js'), '');
    assert.equal((await http('/', { method: 'HEAD' })).headers.get('x-owlagent-starting'), '1');
    assert.equal((await http('/assets/app.js')).status, 404);
    fs.writeFileSync(path.join(assets, 'app.js'), 'void 0;');
    const ready = await http(probe, { method: 'HEAD' });
    assert.equal(ready.status, 200);
    assert.match(ready.headers.get('content-type'), /^image\/svg\+xml/);
    assert.equal((await http('/', { method: 'HEAD' })).headers.get('x-owlagent-starting'), null);
    assert.match((await http(probe)).headers.get('content-type'), /^image\/svg\+xml/);
    for (const url of ['/', '/index.html', '/chat/local']) {
      const r = await http(url);
      assert.equal(r.status, 200, url);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(await r.text(), html);
    }
    assert.equal(await (await http('/assets/app.js')).text(), 'void 0;');
    assert.equal((await http('/assets/old-hash.js')).status, 404);
    assert.equal((await http('/api/not-a-route', { headers })).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

exercise().then(() => {
  process.stdout.write('STARTUP_HTTP_OK\n', () => process.exit(0));
}, (err) => {
  process.stderr.write(String(err.stack) + '\n', () => process.exit(1));
});
