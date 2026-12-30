import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { LoopbackTLS } from '../unit/fixtures/loopback-tls.js';

const host = '127.0.0.1';
const endpoint = new LoopbackTLS();
const source = fileURLToPath(new URL('../../../../scripts/owlagent-https-proxy.js', import.meta.url));
async function listen(server: net.Server, port = 0) {
  server.listen(port, host);
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

async function until(ok: () => boolean, message: string) {
  const end = Date.now() + 5000;
  while (!ok() && Date.now() < end) await delay(20);
  assert.ok(ok(), message);
}

async function fixture(t: TestContext) {
  const cert = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stream-'));
  endpoint.install(cert);
  const links = new Set<net.Socket>();
  const streams = new Set<net.Socket>();
  const submitted: string[] = [];
  let probes = 0;
  let accepting = true;
  const servers: net.Server[] = [];
  function backend() {
    const server = net.createServer(socket => {
      links.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => { links.delete(socket); streams.delete(socket); });
      let request = '';
      socket.on('data', chunk => {
        request += chunk.toString('ascii');
        if (!request.includes('\r\n\r\n')) return;
        if (request.includes('\r\nPOST /generate ')) {
          const bytes = Number(/content-length:\s*(\d+)/i.exec(request)?.[1]);
          const payload = request.split('\r\n\r\n')[1];
          if (payload.length < bytes) return;
          assert.match(request, /^PROXY TCP4 127\.0\.0\.1 127\.0\.0\.1 \d+ \d+\r\nPOST /);
          assert.equal(payload.length, bytes);
          submitted.push(payload);
          if (payload === 'drop-after-submit') return socket.resetAndDestroy();
          return socket.end('HTTP/1.1 201 Created\r\nConnection: close\r\nContent-Length: 2\r\n\r\nOK');
        }
        assert.match(request, /^PROXY TCP4 127\.0\.0\.1 127\.0\.0\.1 \d+ \d+\r\nGET /);
        if (request.includes('GET /api/health ')) {
          probes++;
          const info = JSON.stringify({ product: 'OwlAgent', alive: accepting });
          return socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ' + info.length + '\r\n\r\n' + info);
        }
        if (request.includes('GET /events ')) {
          streams.add(socket);
          return socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: first\n\n');
        }
        socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
      });
    });
    servers.push(server);
    return server;
  }
  const initial = backend();
  const local = await listen(initial);
  const temp = net.createServer();
  const port = await listen(temp);
  temp.close();
  await once(temp, 'close');
  const proxy = spawn(process.execPath, [source], {
    env: { ...process.env, OWLAGENT_HTTPS_BIND: host, OWLAGENT_PORT: String(local),
      OWLAGENT_HTTPS_NO_SPAWN: '1', OWLAGENT_HTTPS_PORT: String(port), OWLAGENT_HTTP_PORT: '0',
      OWLAGENT_CERT_DIR: cert },
    windowsHide: true,
  });
  let log = '';
  proxy.stdout.on('data', data => { log += data; });
  proxy.stderr.on('data', data => { log += data; });
  const clients = new Set<tls.TLSSocket>();
  t.after(async () => {
    for (const sock of clients) sock.destroy();
    for (const sock of links) sock.destroy();
    for (const srv of servers) if (srv.listening) srv.close();
    if (proxy.exitCode == null && !proxy.signalCode) {
      const closed = once(proxy, 'close');
      proxy.kill();
      await closed;
    }
    fs.unlinkSync(path.join(cert, 'fullchain.pem'));
    fs.unlinkSync(path.join(cert, 'privkey.pem'));
    fs.rmdirSync(cert);
  });
  await until(() => log.includes('READY') || proxy.exitCode !== null, 'proxy not ready');
  assert.equal(proxy.exitCode, null, log);
  await until(() => links.size === 0, 'health connection not released');
  async function connect() {
    const socket = endpoint.connect(port);
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    await once(socket, 'secureConnect');
    return socket;
  }
  async function request() {
    const socket = await connect();
    socket.write('GET /test HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    let body = '';
    for await (const chunk of socket) body += chunk.toString();
    return body;
  }
  async function submit(payload: string) {
    const socket = await connect();
    socket.write('POST /generate HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: ' +
      payload.length + '\r\n\r\n' + payload);
    let body = '';
    try {
      for await (const chunk of socket) body += chunk.toString();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') throw error;
    }
    return body;
  }
  return { connect, request, submit, submitted, rechecking: () => log.includes('before forwarding'), links, streams, initial, probes: () => probes,
    reopen: () => listen(backend(), local), health: (ok: boolean) => { accepting = ok; } };
}

test('HTTPS 预连接不占用后端，多个并发对话断开后释放连接', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const clients = await Promise.all(Array.from({ length: 16 }, () => f.connect()));
  await delay(200);
  assert.equal(f.links.size, 0, '零请求字节时应保留在 TLS 端');
  for (const client of clients) client.write('GET /events HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await until(() => f.streams.size === clients.length, 'SSE handshakes');
  for (const client of clients) client.destroy();
  await until(() => !f.links.size, 'client disconnect must release upstream');
  assert.match(await f.request(), /^HTTP\/1\.1 204/);
});

test('HTTPS 后端重启后并发请求共享探活，恢复期间的请求给出重试提示，已打开的流仍能传输', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const client = await f.connect();
  let events = '';
  client.on('data', part => { events += part.toString(); });
  client.write('GET /events HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await until(() => events.includes('data: first'), 'first event');
  f.initial.close();
  const response = await f.request();
  assert.match(response, /^HTTP\/1\.1 503/);
  assert.match(response, /Retry-After: 1/);
  for (const stream of f.streams) stream.write('data: still open\n\n');
  await until(() => events.includes('data: still open'), 'ongoing stream lost');
  client.destroy();
  await until(() => !f.links.size, 'old connection leaked');
  f.health(false);
  await f.reopen();
  await until(() => f.probes() >= 2, 'recovery probe missing');
  const before = f.probes();
  const replies = await Promise.all(Array.from({ length: 16 }, () => f.request()));
  for (const reply of replies) assert.match(reply, /^HTTP\/1\.1 503/);
  assert.ok(f.probes() - before < 5, 'one probe loop must serve all waiting clients');
  f.health(true);
  let restored = false;
  for (let i = 0; i < 30 && !restored; i++) {
    restored = (await f.request()).startsWith('HTTP/1.1 204');
    if (!restored) await delay(100);
  }
  assert.ok(restored, 'healthy restarted backend must resume forwarding');
});

test('HTTPS 流建立后允许长时间思考，慢速读取时字节保持完整', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const client = await f.connect();
  client.write('GET /events HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await until(() => f.streams.size === 1, 'stream not open');
  const [stream] = f.streams;
  await delay(1000); // 超过建连阶段的等待上限，模拟流已打开、模型尚未输出。
  const body = Buffer.from('data: 这是分片输出。\n\n'.repeat(90000));
  stream.end(body);
  await delay(100);
  const chunks: Buffer[] = [];
  for await (const chunk of client) chunks.push(chunk);
  const received = Buffer.concat(chunks);
  const marker = Buffer.from('data: first\n\n');
  const at = received.indexOf(marker);
  assert.ok(at >= 0, 'missing initial SSE event');
  assert.ok(received.subarray(at + marker.length).equals(body));
  assert.equal(f.probes(), 1);
});

test('HTTPS 短暂断开只等待尚未转发的请求，恢复后 12 个任务分别只送一次', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const payloads = Array.from({ length: 12 }, (_, i) => 'workshop-' + i + '-' + 'x'.repeat(4096));
  f.initial.close();
  const first = f.submit(payloads[0]);
  await until(f.rechecking, 'not notified of pre-forwarding failure');
  const others = payloads.slice(1).map(p => f.submit(p));
  await delay(85);
  assert.deepEqual(f.submitted, []);
  await f.reopen();
  const results = await Promise.all([first, ...others]);
  for (const body of results) assert.match(body, /^HTTP\/1\.1 201 [\s\S]*\r\n\r\nOK$/);
  assert.equal(f.probes(), 2, 'one startup probe and one successful recovery probe');
  assert.deepEqual([...f.submitted].sort(), [...payloads].sort());
  await until(() => !f.links.size, 'backend did not release recovered requests');
});

test('HTTPS 已交给后端的生成请求遇断线不可重发，后续新请求仍能送达', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const body = await f.submit('drop-after-submit');
  assert.equal(body, '');
  assert.match(await f.submit('next'), /^HTTP\/1\.1 201/);
  await delay(150);
  assert.deepEqual(f.submitted, ['drop-after-submit', 'next']);
  assert.equal(f.probes(), 1);
});
