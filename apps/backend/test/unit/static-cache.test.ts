/* 静态产物缓存口径（2026-10-19）：把「为什么 assets 不能 immutable」这件事钉成断言，防止以后又有人为了性能加回去。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { servePdfWorker } from '../../src/core/pdf-worker.js';
import { staticCacheRule, cacheControlFor } from '../../src/core/static-cache.js';

test('PDF 解析脚本按请求头返回 gzip 或原始字节，旧版、错误路径与其他请求交给静态服务', async (t) => {
  const dist = mkdtempSync(path.join(tmpdir(), 'owl-pdf-'));
  t.after(() => rmSync(dist, { force: true, recursive: true }));
  mkdirSync(path.join(dist, 'assets'));
  const name = 'pdf.worker.min-Ab_9-z.mjs';
  const js = Buffer.from('export const title = "测试文件";\n');
  writeFileSync(path.join(dist, 'assets', name + '.gz'), gzipSync(js));
  writeFileSync(path.join(dist, 'private.gz'), gzipSync('private'));
  const middleware = servePdfWorker(dist);
  const server = createServer((req, res) => middleware(req, res, (err) => {
    res.writeHead(err ? 500 : 404).end();
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const get = (enc: string, url = '/assets/' + name, method = 'GET') =>
    new Promise<{ body: Buffer; headers: IncomingHttpHeaders; status: number | undefined }>((resolve, reject) => {
      request({ host: '127.0.0.1', port: addr.port, path: url, method, headers: { 'Accept-Encoding': enc } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', buf => chunks.push(buf));
        res.on('error', reject);
        res.on('end', () => resolve({ body: Buffer.concat(chunks), headers: res.headers, status: res.statusCode }));
      }).on('error', reject).end();
    });
  const packed = await get('br, gzip', '/assets/' + name + '?v=2');
  assert.equal(packed.status, 200);
  assert.equal(packed.headers['content-encoding'], 'gzip');
  assert.match(packed.headers['content-type'] || '', /javascript/);
  assert.equal(packed.headers.vary, 'Accept-Encoding');
  assert.deepEqual(gunzipSync(packed.body), js);
  for (const enc of ['identity', 'gzip;q=0', 'br', '']) {
    const plain = await get(enc);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.deepEqual(plain.body, js);
  }
  const head = await get('gzip', undefined, 'HEAD');
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers['content-length']), packed.body.length);
  for (const url of ['/assets/pdf.worker.min-old.mjs', '/assets/pdf.worker.min-../../private', '/assets/pdf.worker.min-xx%2f.mjs', '/private']) {
    assert.equal((await get('gzip', url)).status, 404);
  }
  assert.equal((await get('gzip', undefined, 'POST')).status, 404);
});

test('index.html（含 SPA 回退）永远 no-store：升级后旧标签页必须拿到新入口', () => {
  assert.equal(cacheControlFor('C:/x/dist/index.html'), 'no-store');
  assert.equal(cacheControlFor('index.html'), 'no-store');
  assert.equal(staticCacheRule('/opt/app/dist/index.html'), 'no-store');
});

test('assets/* 绝不设长缓存：实测 immutable 会让旧 chunk 从缓存复活、把升级链顶红', () => {
  const files = ['C:/x/dist/assets/index-abc123.js', 'C:/x/dist/assets/vendor-zzz.css'];
  for (const f of files) {
    assert.equal(cacheControlFor(f), null, f + ' 不该由我们设 Cache-Control（保持可校验）');
    assert.equal(staticCacheRule(f), 'default');
  }
});

test('推荐技能目录给 5 分钟：不是哈希名，升级后最多 5 分钟拿到新目录', () => {
  assert.equal(cacheControlFor('C:/x/dist/skill-catalog.json'), 'public, max-age=300');
  assert.equal(staticCacheRule('/a/b/skill-catalog.json'), 'catalog');
});

test('反斜杠路径同口径（Windows 真实路径）', () => {
  assert.equal(cacheControlFor('C:\\x\\dist\\index.html'), 'no-store');
  assert.equal(cacheControlFor('C:\\x\\dist\\skill-catalog.json'), 'public, max-age=300');
  assert.equal(cacheControlFor('C:\\x\\dist\\assets\\a-1.js'), null);
});
