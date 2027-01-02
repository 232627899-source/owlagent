/* gzip 中间件（2026-10-19 审查）：真跑一遍——文本类大响应压、小响应不压、SSE 不压、已编码不重复压。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import zlib from 'node:zlib';
import http from 'node:http';
import { once } from 'node:events';
import { gzipApiMiddleware, shouldGzip, isLoopback } from '../../src/core/gzip.js';

test('shouldGzip：文本/够大/要 gzip 才压，其余一律不压', () => {
  const base = { acceptEncoding: 'gzip, deflate', contentType: 'application/json; charset=utf-8', alreadyEncoded: false, bytes: 4096 };
  assert.equal(shouldGzip(base), true);
  assert.equal(shouldGzip({ ...base, acceptEncoding: 'deflate' }), false, '没要 gzip 不压');
  assert.equal(shouldGzip({ ...base, contentType: 'image/png' }), false, '二进制不压');
  assert.equal(shouldGzip({ ...base, contentType: 'text/event-stream' }), false, 'SSE 不压');
  assert.equal(shouldGzip({ ...base, alreadyEncoded: true }), false, '已编码不重复压');
  assert.equal(shouldGzip({ ...base, bytes: 10 }), false, '太小不压');
  assert.equal(shouldGzip({ ...base, bytes: 32 * 1024 * 1024 }), false, '超大不压（不吃等大内存）');
  assert.equal(shouldGzip({ ...base, loopback: true }), false, '本机回环不压（实测 7MB：75ms → 338ms，压了更慢）');
  assert.equal(isLoopback('127.0.0.1') && isLoopback('::1') && isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('192.168.1.20') || isLoopback(undefined), false, '局域网/未知地址不算回环');
});

test('中间件真跑：大 JSON 被压缩且可解开；不接受 gzip 时原样', async () => {
  const app = express();
  // 测试客户端永远来自 127.0.0.1（回环），这里注入「非回环」来验压缩路径本身。
  app.use('/api', gzipApiMiddleware({ loopbackFn: () => false }));
  app.get('/api/big', (_req, res) => { res.json({ text: '汉'.repeat(2000) }); });
  app.get('/api/stream', (_req, res) => { res.setHeader('content-type', 'text/event-stream'); res.end('data: ' + 'x'.repeat(2000)); });
  // 仅在本机做 HTTP 回归，避免临时 Node 进程在所有网卡上监听。
  const srv = app.listen(0, '127.0.0.1');
  try {
    await once(srv, 'listening');
    const address = srv.address();
    assert.ok(address && typeof address === 'object' && address.address === '127.0.0.1');
    const { port } = address;
    // 必须用 node:http 看原始字节：fetch/undici 会自动解压，量到的是解压后的长度（会误判成「没压」）。
    const raw = await new Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/big', headers: { 'accept-encoding': 'gzip' } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(raw.headers['content-encoding'], 'gzip', '应带 Content-Encoding: gzip');
    assert.equal(raw.headers['vary'], 'Accept-Encoding', '必须带 Vary');
    assert.ok(raw.body.length < 1500, '压完应明显变小（实得 ' + raw.body.length + ' 字节）');
    assert.equal(JSON.parse(zlib.gunzipSync(raw.body).toString('utf8')).text.length, 2000, '解开后内容一致');

    // 显式 identity：undici 默认会替客户端带上 gzip，不显式声明就量不出「不压」那条路。
    const plain = await fetch('http://127.0.0.1:' + port + '/api/big', { headers: { 'accept-encoding': 'identity' } });
    assert.equal(plain.headers.get('content-encoding'), null, '没要 gzip 就原样');
    const plainBody = (await plain.json()) as { text: string }; // fetch 的 json() 在本仓 lib 里是 unknown——写明形状，不用 any
    assert.equal(plainBody.text.length, 2000);

    const sse = await fetch('http://127.0.0.1:' + port + '/api/stream', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(sse.headers.get('content-encoding'), null, 'SSE 绝不压（压了会攒包）');
    assert.ok((await sse.text()).startsWith('data: '));
  } finally {
    srv.close();
  }
});

test('中间件真跑：本机回环默认不压（压了更慢），响应原样', async () => {
  const app = express();
  app.use('/api', gzipApiMiddleware());
  app.get('/api/big', (_req, res) => { res.json({ text: '汉'.repeat(2000) }); });
  // 仅在本机做 HTTP 回归，避免临时 Node 进程在所有网卡上监听。
  const srv = app.listen(0, '127.0.0.1');
  try {
    await once(srv, 'listening');
    const address = srv.address();
    assert.ok(address && typeof address === 'object' && address.address === '127.0.0.1');
    const { port } = address;
    const res = await fetch('http://127.0.0.1:' + port + '/api/big', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.headers.get('content-encoding'), null, '回环不压');
    const loopBody = (await res.json()) as { text: string };
    assert.equal(loopBody.text.length, 2000, '内容照旧');
  } finally {
    srv.close();
  }
});
