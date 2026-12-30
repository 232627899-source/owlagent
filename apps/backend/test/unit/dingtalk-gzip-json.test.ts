/* 钉钉开放接口回包是 gzip 压缩体却没标 Content-Encoding（2026-09-25 真机日志查出）：
   9/23 起本机钉钉通道「取长连接地址」连续失败六百多次——建连口回的是压缩字节，Node 的 fetch 只按响应头解压，
   JSON 解析报「Unexpected token '\x1f'」，通道从此连不上、收不到消息。钉死：
   ① 认出 gzip 魔数就自己解压、照常解析；普通 JSON 照旧；
   ② 真解析不了就如实报 HTTP 状态和前几个字节（不只丢一句 Unexpected token）；
   ③ 建连、取 token、换下载地址这些 JSON 回包都走同一处（同一逻辑只留一处）；文件下载本身不碰（真 .gz 文件也是这个魔数）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readDingtalkJson, openDingtalkStream } from '../../src/channels/dingtalk-stream.js';
import { getAccessToken } from '../../src/channels/dingtalk-rich.js';

const gz = (o: unknown): Response =>
  new Response(gzipSync(Buffer.from(JSON.stringify(o))), { status: 200, headers: { 'content-type': 'application/json' } });

test('回包是 gzip 压缩体却没标：自己解压、照常解析；普通 JSON 照旧', async () => {
  assert.deepEqual(await readDingtalkJson(gz({ endpoint: 'wss://x', ticket: 't' })), { endpoint: 'wss://x', ticket: 't' });
  assert.deepEqual(await readDingtalkJson(new Response(JSON.stringify({ a: 1 }), { status: 200 })), { a: 1 });
});

test('解析不了：如实报 HTTP 状态和前几个字节', async () => {
  await assert.rejects(readDingtalkJson(new Response('<html>', { status: 502 })), /钉钉返回的不是 JSON（HTTP 502·开头 3c68746d6c3e）/);
});

test('建连与取 token 都走同一处：压缩回包照样连得上', async () => {
  const old = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) =>
    String(url).includes('connections/open')
      ? gz({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'tk' })
      : gz({ accessToken: 'AT-gz', expireIn: 7200 })) as typeof fetch;
  try {
    const c = await openDingtalkStream('id', 'secret');
    assert.equal(c.ticket, 'tk');
    assert.equal(await getAccessToken('app-gz-unique-1', 'secret'), 'AT-gz');
  } finally {
    globalThis.fetch = old;
  }
});
