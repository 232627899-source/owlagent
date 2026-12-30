import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LoopbackTLS } from '../unit/fixtures/loopback-tls.js';

const loopback = '127.0.0.1';
const endpoint = new LoopbackTLS();
const source = fileURLToPath(new URL('../../../../scripts/owlagent-https-proxy.js', import.meta.url));

async function listen(server: net.Server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

function fixture(t: TestContext, backendPort: number, frontPort: number, manual = false) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'owl-cloud-proxy-'));
  const proxy = path.join(root, 'owlagent-https-proxy.js');
  const cert = path.join(root, 'cert');
  const flag = path.join(root, 'backend.stop');
  fs.copyFileSync(source, proxy);
  endpoint.install(cert);
  if (manual) {
    fs.mkdirSync(path.join(root, 'app/scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app/scripts/supervisor.mjs'), 'process.exit(0)');
    fs.writeFileSync(flag, 'paused');
  }
  const before = manual ? fs.statSync(flag, { bigint: true }) : null;
  const child = spawn(process.execPath, [proxy], {
    cwd: root, windowsHide: true,
    env: { ...process.env, OWLAGENT_HTTPS_BIND: loopback, OWLAGENT_HTTPS_NO_SPAWN: manual ? '0' : '1',
      OWLAGENT_HTTPS_MANUAL: manual ? '1' : '0', OWLAGENT_APP_DATA: root, OWLAGENT_CERT_DIR: cert,
      OWLAGENT_PORT: String(backendPort), OWLAGENT_HTTPS_PORT: String(frontPort), OWLAGENT_HTTP_PORT: '0' },
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const probe = () => endpoint.probe(frontPort);
  return { child, flag, before, probe, log: () => log };
}

test('云端 HTTPS 端口冲突时保留人工停止标记，退出前不会启动后端', { timeout: 10000 }, async t => {
  const server = net.createServer(socket => socket.destroy());
  const occupied = await listen(server);
  t.after(() => { server.close(); });
  const proxy = fixture(t, occupied, occupied, true);
  const [code] = await once(proxy.child, 'exit', { signal: AbortSignal.timeout(5000) });
  assert.equal(code, 3, proxy.log());
  const after = fs.statSync(proxy.flag, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs, after.size], [proxy.before?.ino, proxy.before?.mtimeNs, 6n]);
});

test('云端 HTTPS 只接受本产品完整健康响应，分块成功后开始转发并保留来源', { timeout: 15000 }, async t => {
  let count = 0;
  let accept = false;
  let forwarded = '';
  const errors = [
    [503, '{"product":"OwlAgent","alive":true}'],
    [200, '{"product":"OwlAgent","nested":{"alive":true}}'],
    [200, '{"product":"Other","alive":true}'],
    [200, '{"product":"OwlAgent","alive":true'],
  ] as const;
  const server = net.createServer(socket => {
    let data = '';
    socket.on('error', () => socket.destroy());
    socket.on('data', chunk => {
      data += chunk.toString('ascii');
      if (!data.includes('\r\n\r\n')) return;
      if (data.includes('GET /probe ')) {
        forwarded = data;
        return socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
      }
      assert.match(data, /^PROXY TCP4 127\.0\.0\.1 127\.0\.0\.1 1 \d+\r\nGET \/api\/health /);
      if (accept) {
        const chunks = ['{"product":"OwlAgent","ali', 've":true}'];
        const body = chunks.map(part => part.length.toString(16) + '\r\n' + part + '\r\n').join('');
        return socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n' + body + '0\r\n\r\n');
      }
      const [status, body] = errors[count++ % errors.length]!;
      socket.end('HTTP/1.1 ' + status + ' Test\r\nContent-Length: ' + body.length + '\r\n\r\n' + body);
    });
  });
  const port = await listen(server);
  t.after(() => { server.close(); });
  const free = net.createServer();
  const tlsPort = await listen(free);
  free.close();
  await once(free, 'close');
  const proxy = fixture(t, port, tlsPort);
  const wait = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition() && proxy.child.exitCode === null; i++) await delay(25);
    assert.ok(condition(), proxy.log());
  };
  await wait(() => count >= errors.length);
  assert.equal(await proxy.probe(), 503);
  assert.equal(forwarded, '');
  accept = true;
  await wait(() => proxy.log().includes('READY'));
  assert.equal(await proxy.probe(), 204);
  assert.match(forwarded, /^PROXY TCP4 127\.0\.0\.1 127\.0\.0\.1 \d+ \d+\r\nGET \/probe /);
});
