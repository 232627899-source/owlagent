// C25-E · mcp/http-client.ts 补测（此前零测试）。起一个本机临时 HTTP server 当对端，真跑两种传输的握手。
//
// ★关于 SSRF：本卡的方案稿曾要求在这里断言「内网地址被拒」。**没有写这条，也没有去加那道拦截**——
//   因为 http-client.ts 从来就没有主机校验（三处 fetch 全是裸调），写下去当场红；更要命的是，为了让它变绿
//   而给 MCP 探活加一道「内网地址被拒」，会**当场掐死本地 MCP server**——http://127.0.0.1:<端口>/mcp
//   正是 MCP 最主流的接法（本测试自己用的就是它）。那是明确的能力弱化，铁律 0 不许。
//   「MCP 出站 URL 无主机校验」已作为待拍板项单独交上去（真要做也该是「内网地址二次确认」而不是一刀拒）。
// 本支只钉**现存的真护栏**：超时在、reader 不泄漏、任何失败统一返回 {ok:false,error} 从不抛、
//   请求头里的凭据绝不进错误字符串。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { probeHttpMcp, probeSseMcp } from '../../src/mcp/http-client.js';

/** 起一个临时 HTTP server，返回基址与关闭函数。handler 收到已解析的请求体。 */
async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => handler(req, res, body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
const rpcId = (body: string): number => (JSON.parse(body) as { id?: number }).id ?? 0;
const jsonRes = (res: http.ServerResponse, o: unknown, status = 200, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(o));
};

// ————— Streamable HTTP —————

test('C25·MCP① Streamable HTTP 握手成功（单条 JSON 响应）：列出工具名与 serverInfo', async () => {
  const s = await serve((req, res, body) => {
    const id = rpcId(body);
    if (id === 1) return jsonRes(res, { jsonrpc: '2.0', id: 1, result: { serverInfo: { name: '样例服务', version: '2.0' } } }, 200, { 'Mcp-Session-Id': 'SESS-9' });
    if (id === 2) return jsonRes(res, { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'search' }, { name: 'fetch' }, { notName: 1 }] } });
    return jsonRes(res, { ok: true }, 202); // notifications/initialized（无 id）
  });
  try {
    const r = await probeHttpMcp(`${s.base}/mcp`, {});
    assert.equal(r.ok, true, `握手应成功，实得 ${r.error ?? ''}`);
    assert.deepEqual(r.tools, ['search', 'fetch'], '只取有 name 的工具（坏条目跳过而不是整条崩）');
    assert.equal(r.toolCount, 2, '工具数与列表一致');
    assert.deepEqual(r.serverInfo, { name: '样例服务', version: '2.0' }, 'serverInfo 原样带回');
  } finally { await s.close(); }
});

test('C25·MCP② 会话头回带：initialize 下发的 Mcp-Session-Id 必须出现在后续每一条请求里', async () => {
  const seen: Array<string | undefined> = [];
  const s = await serve((req, res, body) => {
    seen.push(req.headers['mcp-session-id'] as string | undefined);
    const id = rpcId(body);
    if (id === 1) return jsonRes(res, { jsonrpc: '2.0', id: 1, result: {} }, 200, { 'Mcp-Session-Id': 'SESS-abc' });
    if (id === 2) return jsonRes(res, { jsonrpc: '2.0', id: 2, result: { tools: [] } });
    return jsonRes(res, {}, 202);
  });
  try {
    const r = await probeHttpMcp(`${s.base}/mcp`, {});
    assert.equal(r.ok, true, '握手成功');
    assert.equal(seen[0], undefined, '第一条（initialize）本来就没有会话 id');
    assert.deepEqual(seen.slice(1), ['SESS-abc', 'SESS-abc'], '★后续两条都必须回带会话 id（不回带，有状态的 server 会把你当新连接）');
  } finally { await s.close(); }
});

test('C25·MCP③ SSE 形态的响应也认：按 \\n\\n 拆事件、按 id 配对取回（多行 data 要拼起来）', async () => {
  const s = await serve((req, res, body) => {
    const id = rpcId(body);
    if (!id) return jsonRes(res, {}, 202);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    // 先塞一条不相干的事件与一条 id 不匹配的响应，确保是「按 id 配对」而不是「取第一条」
    res.write('event: ping\ndata: {"note":"心跳"}\n\n');
    res.write('data: {"jsonrpc":"2.0","id":99,"result":{"nope":true}}\n\n');
    const payload = id === 1 ? { jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'sse' } } } : { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'ping' }] } };
    // 多行 data：按 SSE 规范，同一事件的多条 data 行以 \n 连接后才是完整载荷（这里用缩进 JSON 天然跨行）
    res.write(JSON.stringify(payload, null, 2).split('\n').map((l) => `data: ${l}`).join('\n') + '\n\n');
    res.end();
  });
  try {
    const r = await probeHttpMcp(`${s.base}/mcp`, {});
    assert.equal(r.ok, true, `SSE 形态应握手成功，实得 ${r.error ?? ''}`);
    assert.deepEqual(r.tools, ['ping'], '★多行 data 要按 \\n 拼回再解析，且只认 id 对得上的那条');
  } finally { await s.close(); }
});

test('C25·MCP④ 401 / 500：统一返回 {ok:false,error} 且带上状态码，绝不抛（探活失败不许把接口打 500）', async () => {
  for (const [status, want] of [[401, /HTTP 401/], [500, /HTTP 500/]] as const) {
    const s = await serve((req, res) => jsonRes(res, { error: '没权限' }, status));
    try {
      let r: Awaited<ReturnType<typeof probeHttpMcp>> | undefined;
      await assert.doesNotReject(async () => { r = await probeHttpMcp(`${s.base}/mcp`, {}); }, `HTTP ${status} 不许抛`);
      assert.equal(r!.ok, false, `HTTP ${status} → ok:false`);
      assert.match(r!.error!, want, `错误里带得出状态码，实得「${r!.error}」`);
    } finally { await s.close(); }
  }
});

test('C25·MCP⑤ 凭据只出现在请求头里：客户端自己绝不把它拼进错误串；对端回话则截到 200 字（日志不许被灌爆）', async () => {
  const SECRET = 'Bearer sk-super-secret-token-value';
  let gotAuth: string | undefined;
  // ① 正常的对端（不回声凭据）：错误串里只有状态码 + 对端自己的话，客户端不会画蛇添足把请求头带上
  let s = await serve((req, res) => {
    gotAuth = req.headers.authorization;
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('拒绝：没有权限');
  });
  try {
    const r = await probeHttpMcp(`${s.base}/mcp`, { Authorization: SECRET });
    assert.equal(gotAuth, SECRET, '凭据确实作为请求头发出去了（这才是它该待的地方）');
    assert.equal(r.ok, false, '403 → 失败');
    assert.ok(!r.error!.includes('sk-super-secret'), `★客户端绝不把自己发出去的凭据拼进错误串，实得「${r.error}」`);
    assert.match(r.error!, /HTTP 403：拒绝：没有权限/, '错误串＝状态码 + 对端原话，便于排查');
  } finally { await s.close(); }

  // ② 对端回一大段：必须被截断，恶意/故障的对端不能靠回话把日志灌爆
  //    ⚠ 已知取舍（本卡只报不改）：截断段落**原样**取自对端响应正文——若对端把收到的鉴权头回声出来，
  //      用户自己的令牌就会随错误串进日志。severity 不高（令牌本来就是发给该对端的），
  //      但「本机日志里多出一份令牌」这件事值得用户拍一下板，已作为待拍板项交上去。
  s = await serve((req, res) => { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('X'.repeat(5000)); });
  try {
    const r = await probeHttpMcp(`${s.base}/mcp`, {});
    assert.equal(r.ok, false, '500 → 失败');
    assert.ok(r.error!.length <= 240, `★对端回话必须截断（源码是 slice(0,200)），实得 ${r.error!.length} 字`);
  } finally { await s.close(); }
});

test('C25·MCP⑥ 非 JSON / 非 MCP 响应：如实报「响应非合法 JSON」或 initialize 失败，不装作成功', async () => {
  let s = await serve((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('<html>登录页</html>'); });
  try {
    const r = await probeHttpMcp(`${s.base}/mcp`, {});
    assert.equal(r.ok, false, '拿到 HTML 不许当成功');
    assert.match(r.error!, /响应非合法 JSON/, '如实说是解析不了');
  } finally { await s.close(); }
  // 是合法 JSON-RPC，但对方回的是错误 → 带出对方原话
  s = await serve((req, res, body) => jsonRes(res, { jsonrpc: '2.0', id: rpcId(body), error: { code: -32601, message: '不支持 initialize' } }));
  try {
    const r = await probeHttpMcp(`${s.base}/mcp`, {});
    assert.equal(r.ok, false, 'JSON-RPC error → 失败');
    assert.match(r.error!, /initialize 失败：不支持 initialize/, '对方的原话原样带出，便于排查');
  } finally { await s.close(); }
});

test('C25·MCP⑦ 空地址：立刻返回「缺少服务地址」，一个字节都不发出去', async () => {
  for (const bad of ['', null as unknown as string, undefined as unknown as string]) {
    const r = await probeHttpMcp(bad, {});
    assert.equal(r.ok, false, '空地址 → 失败');
    assert.equal(r.error, '缺少服务地址', '人话提示');
    const r2 = await probeSseMcp(bad, {});
    assert.equal(r2.error, '缺少服务地址', 'SSE 传输同口径');
  }
});

test('C25·MCP⑧★超时护栏真在：对端只挂着不回，到点必须以「连接超时」收口，绝不永久挂死', async () => {
  const held: http.ServerResponse[] = [];
  const s = await serve((req, res) => { held.push(res); /* 故意不回复 */ });
  try {
    const t0 = Date.now();
    const r = await probeHttpMcp(`${s.base}/mcp`, {}, 900);
    const dt = Date.now() - t0;
    assert.equal(r.ok, false, '超时 → 失败');
    assert.equal(r.error, '连接超时', '★TimeoutError 被翻成人话「连接超时」（不是丢一串英文给用户）');
    assert.ok(dt < 8000, `必须在超时窗口内收口，实测 ${dt}ms`);
  } finally { for (const h of held) h.end(); await s.close(); }
});

test('C25·MCP⑨★半截 SSE 流不挂死：server 发了半条事件就不动了，到点仍以超时收口', async () => {
  const held: http.ServerResponse[] = [];
  const s = await serve((req, res, body) => {
    const id = rpcId(body);
    if (!id) return jsonRes(res, {}, 202);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"jsonrpc":"2.0","id":1,"resu'); // 半条，且没有结尾空行
    held.push(res);
  });
  try {
    const t0 = Date.now();
    const r = await probeHttpMcp(`${s.base}/mcp`, {}, 900);
    assert.equal(r.ok, false, '半截流 → 失败而不是永久等待');
    assert.ok(Date.now() - t0 < 8000, '在超时窗口内收口');
  } finally { for (const h of held) h.end(); await s.close(); }
});

// ————— HTTP+SSE（旧版） —————

test('C25·MCP⑩ 旧版 HTTP+SSE 握手成功：先收 endpoint 事件，再把 JSON-RPC POST 过去、从同一条流按 id 取回', async () => {
  let sse: http.ServerResponse | null = null;
  const posted: number[] = [];
  const s = await serve((req, res, body) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse = res;
      res.write('event: endpoint\ndata: /messages?sid=1\n\n'); // 相对端点：必须被 new URL(endpoint, url) 解析成绝对
      return;
    }
    const id = rpcId(body);
    posted.push(id);
    res.writeHead(202); res.end();
    if (id === 1) sse?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: '旧版' } } })}\n\n`);
    if (id === 2) sse?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'a' }, { name: 'b' }] } })}\n\n`);
  });
  try {
    const r = await probeSseMcp(`${s.base}/sse`, {}, 6000);
    assert.equal(r.ok, true, `旧版传输应握手成功，实得 ${r.error ?? ''}`);
    assert.deepEqual(r.tools, ['a', 'b'], '工具名取回');
    assert.deepEqual(r.serverInfo, { name: '旧版' }, 'serverInfo 取回');
    assert.ok(posted.includes(1) && posted.includes(2), 'initialize 与 tools/list 都 POST 过去了');
  } finally { try { (sse as http.ServerResponse | null)?.end(); } catch { /* 已关 */ } await s.close(); }
});

test('C25·MCP⑪ 旧版：SSE 在握手完成前被对端关掉 → 如实报「流在握手完成前关闭」，不装成功也不挂死', async () => {
  const s = await serve((req, res) => {
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); return; }
    res.writeHead(202); res.end();
  });
  try {
    const r = await probeSseMcp(`${s.base}/sse`, {}, 3000);
    assert.equal(r.ok, false, '流提前关 → 失败');
    assert.match(r.error!, /SSE 流在握手完成前关闭/, '如实说明是流被关了');
  } finally { await s.close(); }
});

test('C25·MCP⑫ 旧版：GET 建连就 404 → 报「建立 SSE 连接失败：HTTP 404」，绝不抛', async () => {
  const s = await serve((req, res) => { res.writeHead(404); res.end(); });
  try {
    let r: Awaited<ReturnType<typeof probeSseMcp>> | undefined;
    await assert.doesNotReject(async () => { r = await probeSseMcp(`${s.base}/sse`, {}); }, '不许抛');
    assert.equal(r!.ok, false, '失败');
    assert.match(r!.error!, /建立 SSE 连接失败：HTTP 404/, '带出状态码');
  } finally { await s.close(); }
});

test('C25·MCP⑬★探活成功后长连接必须被关掉：对端不主动收流，只能靠客户端 finally 里的 cancel/abort 释放', async () => {
  // 这条堵的是最阴的一种泄漏：**握手成功**的那条 SSE 长连接。失败路径有超时哨兜底（到点自动 abort），
  //   成功路径没有——全靠 probeSseMcp 末尾 finally 里的 reader.cancel() / releaseLock() / controller.abort()。
  //   谁把那几行「顺手清理掉」，症状是「MCP 面板点几次探活之后，后端的出站连接池被占满、别的请求全排队」，
  //   而且不报任何错。所以这里让对端**永远不主动关流**，看客户端自己关不关。
  const sseAlive = new Set<http.ServerResponse>();
  let opened = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'GET') {
        opened++;
        sseAlive.add(res);
        res.on('close', () => sseAlive.delete(res));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: endpoint\ndata: /messages\n\n');
        return; // 故意一直挂着，绝不 end()
      }
      const id = (JSON.parse(body) as { id?: number }).id ?? 0;
      res.writeHead(202); res.end();
      // 把 JSON-RPC 响应推回最近那条 SSE 流（握手因此会成功）
      const target = [...sseAlive].at(-1);
      if (id === 1) target?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n\n`);
      if (id === 2) target?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 't' }] } })}\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    for (let i = 0; i < 8; i++) {
      const r = await probeSseMcp(`http://127.0.0.1:${port}/sse`, {}, 6000);
      assert.equal(r.ok, true, `第 ${i + 1} 次探活应成功，实得 ${r.error ?? ''}`);
    }
    // 给事件循环几拍，让 abort 引发的关闭事件落地
    for (let i = 0; i < 20 && sseAlive.size > 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(opened, 8, `建了 8 条 SSE 长连接，实得 ${opened}`);
    assert.equal(sseAlive.size, 0, `★8 次成功探活之后，server 上不许还挂着任何一条 SSE 长连接，实得 ${sseAlive.size} 条没关`);
  } finally {
    for (const h of sseAlive) { try { h.end(); } catch { /* 已关 */ } }
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

async function inPublicMode(run: () => void | Promise<void>): Promise<void> {
  const previousPublic = process.env.OWLAGENT_PUBLIC_MODE;
  const previousAllow = process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  try {
    await run();
  } finally {
    if (previousPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = previousPublic;
    if (previousAllow === undefined) delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
    else process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = previousAllow;
  }
}

const publicLookup = (_hostname: string, options: { all?: boolean }, callback: (error: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void): void => {
  const addresses = [{ address: '93.184.216.34', family: 4 }];
  if (options.all) callback(null, addresses);
  else callback(null, addresses[0].address, 4);
};

test('P1-03 MCP⑭ 公开普通用户的私网初始 URL 在 fetch 前拒绝', async () => {
  await inPublicMode(async () => {
    const { Response: UndiciResponse } = await import('undici');
    let calls = 0;
    const r = await probeHttpMcp('http://127.0.0.1:8080/mcp', {}, 1000, {
      fetchImpl: async (_url, _init) => { calls++; return new UndiciResponse('{}'); },
    });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /内网|本地/);
    assert.equal(calls, 0);
  });
});

test('P1-03 MCP⑮ SSE endpoint 第二跳指到内网时零 POST', async () => {
  await inPublicMode(async () => {
    const { Response: UndiciResponse } = await import('undici');
    let calls = 0;
    const r = await probeSseMcp('http://public.example/sse', {}, 1000, {
      lookup: publicLookup,
      fetchImpl: async () => {
        calls++;
        return new UndiciResponse('event: endpoint\ndata: http://127.0.0.1:9/messages\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /内网|本地/);
    assert.equal(calls, 1, '只允许初始 GET，不得发 endpoint POST');
  });
});

test('P1-03 MCP⑯ 跨源 SSE endpoint 秘密头为 0，获批私网握手仍成功', async () => {
  await inPublicMode(async () => {
    let sse: http.ServerResponse | null = null;
    let messageBase = '';
    let initialAuth: string | undefined;
    let messageHeaders: http.IncomingHttpHeaders | undefined;
    const initial = await serve((req, res) => {
      if (req.method === 'GET') {
        initialAuth = req.headers.authorization;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        sse = res;
        res.write(`event: endpoint\ndata: ${messageBase}/messages\n\n`);
      }
    });
    const messages = await serve((req, res, body) => {
      messageHeaders = req.headers;
      const id = rpcId(body);
      res.writeHead(202); res.end();
      if (id === 1) sse?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n\n`);
      if (id === 2) sse?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'safe' }] } })}\n\n`);
    });
    messageBase = messages.base;
    try {
      const r = await probeSseMcp(`${initial.base}/sse`, {
        Authorization: 'Bearer secret', 'X-Custom-Secret': 'secret',
      }, 6000, { allowPrivate: true });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual(r.tools, ['safe']);
      assert.equal(initialAuth, 'Bearer secret');
      assert.equal(messageHeaders?.authorization, undefined);
      assert.equal(messageHeaders?.['x-custom-secret'], undefined);
      assert.equal(messageHeaders?.accept, 'text/event-stream');
    } finally {
      try { (sse as http.ServerResponse | null)?.end(); } catch { /* 已关 */ }
      await initial.close();
      await messages.close();
    }
  });
});

test('P1-03 MCP⑰ 路由按角色传网络策略：普通用户零请求，管理员保留真实握手', async () => {
  await inPublicMode(async () => {
    let hits = 0;
    const upstream = await serve((_req, res, body) => {
      hits++;
      const id = rpcId(body);
      if (id === 1) return jsonRes(res, { jsonrpc: '2.0', id: 1, result: {} });
      if (id === 2) return jsonRes(res, { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'admin-ok' }] } });
      return jsonRes(res, {}, 202);
    });
    const [{ default: express }, { createMcpRouter }, { DEFAULT_USER_PERMISSIONS, adminPermissions }] = await Promise.all([
      import('express'), import('../../src/mcp/routes.js'), import('../../src/auth/permissions.js'),
    ]);
    const runAs = async (role: 'admin' | 'user') => {
      const entry = { id: 'm', transport: 'http', url: `${upstream.base}/mcp`, enabled: true };
      const store = {
        get: () => entry,
        getSecrets: () => ({ env: {}, headers: {} }),
        setStatus: (_ws: string, _id: string, status: string, info: { error?: string }) => ({
          ...entry, status, updatedAt: 1, lastError: info.error,
        }),
      } as never;
      const app = express();
      app.use(express.json());
      app.use((_req, res, next) => {
        res.locals.auth = {
          username: role, role, profileDir: role,
          permissions: role === 'admin' ? adminPermissions() : DEFAULT_USER_PERMISSIONS,
          via: 'session', workspaceKey: role,
        };
        next();
      });
      app.use('/api/mcp', createMcpRouter(store));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp/m/test`, { method: 'POST' });
        return await response.json() as { ok?: boolean; error?: string; tools?: string[] };
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };
    try {
      const denied = await runAs('user');
      assert.equal(denied.ok, false);
      assert.match(denied.error ?? '', /内网|本地/);
      assert.equal(hits, 0);
      const allowed = await runAs('admin');
      assert.equal(allowed.ok, true, allowed.error);
      assert.deepEqual(allowed.tools, ['admin-ok']);
      assert.equal(hits, 3);
    } finally {
      await upstream.close();
    }
  });
});
