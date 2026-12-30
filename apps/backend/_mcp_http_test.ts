/**
 * 离线自验：mcp/http-client.ts 的 Streamable-HTTP 与 SSE 探测。
 *
 * 用 node 内置 `http` 起最小 mock server：
 *  - Streamable-HTTP：对 POST 的 initialize/tools/list 回 JSON-RPC，并下发 Mcp-Session-Id；
 *    工具给 3 个假的。另起一个变体用 SSE（text/event-stream）回响应，验证流式解析。
 *  - SSE（旧版）：GET 下发 `event: endpoint`，POST 的响应从同一条 SSE 流回。
 * 再用不存在的端口验证错误兜底。跑完确认无端口/连接泄漏（关闭所有 server）。
 *
 * 运行：cd apps/backend && npx tsx _mcp_http_test.ts
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { probeHttpMcp, probeSseMcp } from './src/mcp/http-client.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) {
    passed++;
    console.log('  PASS ' + msg);
  } else {
    failed++;
    console.error('  FAIL ' + msg);
  }
}
function eq(a: unknown, b: unknown, msg: string): void {
  assert(JSON.stringify(a) === JSON.stringify(b), msg + ' (got ' + JSON.stringify(a) + ')');
}

const FAKE_TOOLS = [
  { name: 'echo', description: '回声' },
  { name: 'add', description: '加法' },
  { name: 'now', description: '当前时间' },
];
const TOOL_NAMES = FAKE_TOOLS.map((t) => t.name);
const SERVER_INFO = { name: 'mock-mcp', version: '0.0.1' };

function jsonRpcResult(id: number, method: string): Record<string, unknown> {
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: SERVER_INFO } };
  }
  return { jsonrpc: '2.0', id, result: { tools: FAKE_TOOLS } };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => resolve(b));
  });
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}
function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

// —— mock A：Streamable-HTTP，单条 JSON 响应 + Mcp-Session-Id ——
function mockHttpJson(): http.Server {
  let sid = '';
  return http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const body = JSON.parse((await readBody(req)) || '{}') as { id?: number; method?: string };
    // initialize：下发会话 id；后续请求须回带。
    if (body.method === 'initialize') sid = 'sess-' + Date.now();
    else {
      // 校验后续请求带回了会话 id（否则视为错误）。
      if (req.headers['mcp-session-id'] !== sid) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'missing session' } }));
        return;
      }
    }
    if (typeof body.id !== 'number') {
      // 通知（notifications/initialized）：202 无体。
      res.writeHead(202, sid ? { 'Mcp-Session-Id': sid } : {}).end();
      return;
    }
    const h: http.OutgoingHttpHeaders = { 'Content-Type': 'application/json' };
    if (body.method === 'initialize') h['Mcp-Session-Id'] = sid;
    res.writeHead(200, h);
    res.end(JSON.stringify(jsonRpcResult(body.id, body.method || '')));
  });
}

// —— mock B：Streamable-HTTP，SSE 流式响应 ——
function mockHttpSse(): http.Server {
  return http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const body = JSON.parse((await readBody(req)) || '{}') as { id?: number; method?: string };
    if (typeof body.id !== 'number') {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const payload = JSON.stringify(jsonRpcResult(body.id, body.method || ''));
    res.write('event: message\ndata: ' + payload + '\n\n');
    res.end();
  });
}

// —— mock C：HTTP+SSE（旧版）传输 ——
function mockSseLegacy(): http.Server {
  // GET 建流；POST 把响应写回对应的 GET 流。单连接够测。
  let sseRes: http.ServerResponse | null = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      sseRes = res;
      // 下发 endpoint 事件（相对 URL）。
      res.write('event: endpoint\ndata: /messages\n\n');
      req.on('close', () => {
        if (sseRes === res) sseRes = null;
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      const body = JSON.parse((await readBody(req)) || '{}') as { id?: number; method?: string };
      res.writeHead(202).end();
      if (typeof body.id === 'number' && sseRes) {
        const payload = JSON.stringify(jsonRpcResult(body.id, body.method || ''));
        sseRes.write('event: message\ndata: ' + payload + '\n\n');
      }
      return;
    }
    res.writeHead(404).end();
  });
  return server;
}

async function main(): Promise<void> {
  const a = mockHttpJson();
  const b = mockHttpSse();
  const c = mockSseLegacy();
  const [pa, pb, pc] = [await listen(a), await listen(b), await listen(c)];

  try {
    console.log('[1] Streamable-HTTP（单条 JSON + Mcp-Session-Id 回带）');
    const r1 = await probeHttpMcp('http://127.0.0.1:' + pa + '/mcp', {});
    assert(r1.ok, 'initialize/tools/list 握手成功');
    eq(r1.toolCount, 3, 'toolCount=3');
    eq(r1.tools, TOOL_NAMES, '工具名正确');
    eq((r1.serverInfo as { name?: string } | undefined)?.name, 'mock-mcp', 'serverInfo 透传');

    console.log('[2] Streamable-HTTP（SSE 流式响应解析）');
    const r2 = await probeHttpMcp('http://127.0.0.1:' + pb + '/mcp', {});
    assert(r2.ok, 'SSE 流式响应握手成功');
    eq(r2.toolCount, 3, 'toolCount=3');
    eq(r2.tools, TOOL_NAMES, '工具名正确');

    console.log('[3] HTTP+SSE（旧版）endpoint → POST → 按 id 配对');
    const r3 = await probeSseMcp('http://127.0.0.1:' + pc + '/sse', {});
    assert(r3.ok, 'SSE 旧版传输握手成功');
    eq(r3.toolCount, 3, 'toolCount=3');
    eq(r3.tools, TOOL_NAMES, '工具名正确');

    console.log('[4] 错误兜底：HTTP 连不存在端口 → 优雅返回 error');
    const r4 = await probeHttpMcp('http://127.0.0.1:1/mcp', {}, 3000);
    assert(!r4.ok, '不抛异常，ok=false');
    assert(typeof r4.error === 'string' && r4.error.length > 0, '带 error 文案：' + r4.error);

    console.log('[5] 错误兜底：SSE 连不存在端口 → 优雅返回 error');
    const r5 = await probeSseMcp('http://127.0.0.1:1/sse', {}, 3000);
    assert(!r5.ok, '不抛异常，ok=false');
    assert(typeof r5.error === 'string' && r5.error.length > 0, '带 error 文案：' + r5.error);

    console.log('[6] 错误兜底：HTTP 超时 → 优雅返回 error 且不挂死');
    const slow = http.createServer((_req, res) => {
      // 永不响应，触发超时；保活连接但 server 会被关闭。
      void res;
    });
    const ps = await listen(slow);
    const t0 = Date.now();
    const r6 = await probeHttpMcp('http://127.0.0.1:' + ps + '/mcp', {}, 800);
    const dt = Date.now() - t0;
    assert(!r6.ok, '超时 ok=false：' + r6.error);
    assert(dt >= 700 && dt < 4000, '在超时窗口内返回（' + dt + 'ms）');
    await close(slow);

    console.log('[7] 无 url → 直接返回 error，不发请求');
    const r7 = await probeHttpMcp('', {});
    assert(!r7.ok && !!r7.error, 'HTTP 空 url 返回 error');
    const r8 = await probeSseMcp('', {});
    assert(!r8.ok && !!r8.error, 'SSE 空 url 返回 error');
  } finally {
    await Promise.all([close(a), close(b), close(c)]);
  }

  console.log('\n========================================');
  console.log('总计：' + (passed + failed) + ' 断言 | PASS ' + passed + ' | FAIL ' + failed);
  if (failed === 0) console.log('ALL PASS ✅');
  console.log('（所有 mock server 已关闭，无端口/连接泄漏）');
  console.log('========================================');
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('测试自身异常：', e);
  process.exit(1);
});
