import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { RealtimeRegistry } from '../../src/server/realtime-registry.js';

function rawUpgrade(port: number, pathname: string): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(port, '127.0.0.1');
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(Buffer.concat(chunks).toString()));
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('connect', () => {
      socket.write(`GET ${pathname} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nproof`);
    });
  });
}

test('实时通道注册表：按前缀交接完整 upgrade、拒绝未登记路径并阻断重复注册', async () => {
  const registry = new RealtimeRegistry();
  const calls: Array<{ url: string; head: string }> = [];
  registry.register('/ws-chat', '对话流', (req, socket, head) => {
    calls.push({ url: req.url || '', head: head.toString() });
    socket.end('accepted');
  });
  assert.throws(() => registry.register('/ws-chat', '重复通道', () => undefined), /重复登记/);
  assert.deepEqual(registry.list(), [{ path: '/ws-chat', description: '对话流' }]);

  const server = http.createServer();
  registry.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    assert.equal(await rawUpgrade(port, '/ws-chat'), 'accepted');
    assert.equal(await rawUpgrade(port, '/ws-chat/room?ticket=1'), 'accepted');
    assert.deepEqual(calls, [
      { url: '/ws-chat', head: 'proof' },
      { url: '/ws-chat/room?ticket=1', head: 'proof' },
    ]);

    assert.equal(await rawUpgrade(port, '/api/not-registered'), '');
    assert.equal(await rawUpgrade(port, '/outside-scanner'), '');
    assert.equal(calls.length, 2, '未登记请求绝不能到达业务处理器');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
