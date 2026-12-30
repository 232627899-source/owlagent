/**
 * 云端 HTTPS 域名版后面的「真实来源」（server/proxy-protocol.ts·2026-09-16）的行为测试。
 *
 * 全是真 socket、真 HTTP 服务：外层读掉代理递来的 PROXY 头 → 交给 HTTP 服务 → 看处理函数认出来的来源对不对。
 * 钉的是这几件事（每一件都是实测过、踩得到的）：
 *  ① 真实来源认得对：同一条连接上连发的多个请求都认对；首行被拆包也认对；IPv6 也认对；
 *  ② 流式与升级不受影响：WebSocket 升级照常触发、紧跟在升级请求后的字节原样递到 head；
 *  ③ 安全：坏头 / 说不清来源的头一律断开（绝不把外网连接当本机）；不经回环的连接不认 PROXY 头；
 *     没带头的本机直连（监督器探活、停止脚本）照旧是本机；
 *  ④ 与原来 server.listen 一致：进行中的连接关停时收得掉（请求头超时检查同一套登记）；close 等连接收完才回调；
 *     端口被占照旧报到 server 的 'error' 上。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  isLocalPeer,
  isLoopbackAddress,
  listenWithProxyProtocol,
  parseProxyV1Line,
  peerAddress,
  proxyProtocolEnabled,
} from '../../src/server/proxy-protocol.js';

const cleanups: Array<() => void> = [];
after(() => {
  for (const c of cleanups.splice(0)) {
    try {
      c();
    } catch {
      /* 收尾失败不影响判定 */
    }
  }
});

interface Rig {
  port: number;
  seen: Array<{ url: string; peer: string; local: boolean; body: string }>;
  upgrades: Array<{ url: string; peer: string; head: string }>;
  server: http.Server;
  outer: net.Server;
}

async function rig(opts: { hold?: boolean } = {}): Promise<Rig> {
  const seen: Rig['seen'] = [];
  const upgrades: Rig['upgrades'] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c.toString();
    });
    req.on('end', () => {
      seen.push({ url: String(req.url), peer: peerAddress(req.socket), local: isLocalPeer(req), body });
      if (opts.hold) return; // 故意不答：造一条「进行中」的连接
      res.end(`ok ${req.url}`);
    });
  });
  server.on('upgrade', (req, socket, head: Buffer) => {
    upgrades.push({ url: String(req.url), peer: peerAddress(req.socket), head: head.toString() });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d: Buffer) => socket.write('echo:' + d.toString()));
  });
  const outer = await listenWithProxyProtocol(server, 0, '127.0.0.1');
  cleanups.push(() => outer.close());
  const addr = outer.address();
  return { port: typeof addr === 'object' && addr ? addr.port : 0, seen, upgrades, server, outer };
}

interface Talk {
  readonly out: string;
  /** 实时读（getter）：连接之后才被收掉的也看得见——抄成当时的值会永远是 false（这条用例首版就栽在这儿）。 */
  readonly closedByPeer: boolean;
  sock: net.Socket;
}

/** 连上去、按顺序写几段、等一会儿，交回「对端写回来的全部字节」和「连接是否已被对端断开」（两者都实时读）。 */
function talk(port: number, chunks: string[], waitMs = 250): Promise<Talk> {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    const st = { out: '', closed: false };
    sock.on('data', (d) => {
      st.out += d.toString();
    });
    sock.on('close', () => {
      st.closed = true;
    });
    sock.on('error', () => {
      /* 对端断开时的 ECONNRESET 属预期 */
    });
    sock.on('connect', async () => {
      for (const c of chunks) {
        sock.write(c);
        await new Promise((r) => setTimeout(r, 30));
      }
      setTimeout(
        () =>
          resolve({
            get out() {
              return st.out;
            },
            get closedByPeer() {
              return st.closed;
            },
            sock,
          }),
        waitMs,
      );
    });
  });
}

test('真实来源①：同一条连接连发两个请求都认对来源；首行被拆包也认对；IPv6 也认对', async () => {
  const r = await rig();
  const a = await talk(r.port, [
    'PROXY TCP4 203.0.113.7 10.0.0.2 51000 443\r\nGET /a HTTP/1.1\r\nHost: x\r\n\r\nPOST /b HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhello',
  ]);
  a.sock.destroy();
  assert.deepEqual(
    r.seen.map((s) => `${s.url} ${s.peer} ${s.local}`),
    ['/a 203.0.113.7 false', '/b 203.0.113.7 false'],
    '同一条连接上的第二个请求照样认得出真实来源，而且外网来源绝不算本机',
  );
  assert.equal(r.seen[1].body, 'hello', '请求正文一个字节不少');

  const b = await talk(r.port, ['PRO', 'XY TCP4 198.51.100.9 10.0.0.2 1 443\r\n', 'GET /c HTTP/1.1\r\nHost: x\r\n\r\n']);
  b.sock.destroy();
  assert.match(b.out, /ok \/c/);
  assert.equal(r.seen[2].peer, '198.51.100.9', '首行被拆成几段到达也照认');

  const c = await talk(r.port, ['PROXY TCP6 2001:db8::1 2001:db8::2 5 443\r\nGET /d HTTP/1.1\r\nHost: x\r\n\r\n']);
  c.sock.destroy();
  assert.equal(r.seen[3].peer, '2001:db8::1');
});

test('真实来源②：WebSocket 升级照常，紧跟在升级请求后面的字节原样递到 head，之后双向直通', async () => {
  const r = await rig();
  const t = await talk(
    r.port,
    ['PROXY TCP4 192.0.2.10 10.0.0.2 7 443\r\nGET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhi', 'there'],
    300,
  );
  t.sock.destroy();
  assert.equal(r.upgrades.length, 1, '升级事件照常触发');
  assert.equal(r.upgrades[0].peer, '192.0.2.10', '升级请求也认得出真实来源');
  assert.equal(r.upgrades[0].head, 'hi', '紧跟升级请求的字节一个不丢（落在 head 里）');
  assert.match(t.out, /101 Switching Protocols/);
  assert.match(t.out, /echo:there/, '升级之后字节双向直通');
});

test('真实来源③·安全：坏头和说不清来源的头一律断开；没带头的本机直连照旧算本机', async () => {
  const r = await rig();
  const unknown = await talk(r.port, ['PROXY UNKNOWN\r\nGET /x HTTP/1.1\r\nHost: x\r\n\r\n']);
  assert.equal(unknown.closedByPeer, true, '说不清来源＝断开（绝不当成没带头、把外网连接放成本机）');
  assert.doesNotMatch(unknown.out, /ok \/x/);

  const badIp = await talk(r.port, ['PROXY TCP4 999.1.1.1 10.0.0.2 1 443\r\nGET /y HTTP/1.1\r\nHost: x\r\n\r\n']);
  assert.equal(badIp.closedByPeer, true, 'IP 不合法＝断开');

  const tooLong = await talk(r.port, ['PROXY TCP4 ' + '1'.repeat(120)]);
  assert.equal(tooLong.closedByPeer, true, '超过规范上限还没换行＝断开（不许无限攒）');

  const terminatedTooLong = await talk(r.port, ['PROXY TCP4 ' + '1'.repeat(120) + '\r\nGET /too-long HTTP/1.1\r\nHost: x\r\n\r\n']);
  assert.equal(terminatedTooLong.closedByPeer, true, '带换行但整行超过规范上限同样断开');
  assert.equal(r.seen.some((s) => s.url === '/too-long'), false, '超长代理头后面的请求不能进入 HTTP');

  const direct = await talk(r.port, ['GET /z HTTP/1.1\r\nHost: x\r\n\r\n']);
  direct.sock.destroy();
  const z = r.seen.find((s) => s.url === '/z');
  assert.ok(z, '没带头的直连照常被处理');
  assert.equal(z.local, true, '监督器探活、停止脚本这类本机直连照旧算本机');
  assert.ok(isLoopbackAddress(z.peer));
  assert.equal(r.seen.some((s) => s.url === '/x' || s.url === '/y'), false, '坏头连接后面的请求一个都没进处理函数');
});

test('真实来源④：与原来 server.listen 一致——进行中的连接关停时收得掉；close 等连接收完才回调', async () => {
  const r = await rig({ hold: true });
  const pending = await talk(r.port, ['PROXY TCP4 203.0.113.8 10.0.0.2 1 443\r\nGET /slow HTTP/1.1\r\nHost: x\r\n\r\n']);
  assert.equal(r.seen.length, 1, '请求已进处理函数（故意不答）');
  let closeCalled = false;
  r.server.close(() => {
    closeCalled = true;
  });
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(closeCalled, false, 'close 必须等交接出去的连接收完才回调（不许立刻回来、把进行中的应答截断）');
  r.server.closeAllConnections();
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(pending.closedByPeer, true, '关停时收得掉进行中的连接（交接过来的连接同样登记在册）');
  assert.equal(closeCalled, true, '连接收完后 close 回调到来');
});

test('真实来源⑤：端口被占照旧报到 server 的 error 上（调用方原有的人话报错不用改）', async () => {
  const blocker = net.createServer();
  await new Promise<void>((res) => blocker.listen(0, '127.0.0.1', () => res()));
  cleanups.push(() => blocker.close());
  const addr = blocker.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const server = http.createServer();
  const err = await new Promise<NodeJS.ErrnoException>((res) => {
    server.once('error', (e: NodeJS.ErrnoException) => res(e));
    void listenWithProxyProtocol(server, port, '127.0.0.1');
  });
  assert.equal(err.code, 'EADDRINUSE');
});

test('真实来源⑦：客户端在首行未收全时重置连接，必须清理且不交接给 HTTP', async () => {
  const r = await rig();
  let handovers = 0;
  r.server.on('connection', () => { handovers += 1; });
  const accepted = new Promise<net.Socket>((resolve) => r.outer.once('connection', resolve));
  const client = net.connect(r.port, '127.0.0.1');
  try {
    const incoming = await accepted;
    let partialReceived = false;
    const partial = new Promise<void>((resolve) => {
      incoming.once('data', () => { partialReceived = true; resolve(); });
    });
    const closed = new Promise<void>((resolve) => incoming.once('close', () => resolve()));
    client.write('PR');
    await Promise.race([partial, closed]);
    client.resetAndDestroy();
    await closed;
    assert.equal(partialReceived, true, '必须等真实服务端收到半个首行，不能空跑');
    assert.equal(handovers, 0, '提前断开的连接不能交给 HTTP 服务');
  } finally {
    client.destroy();
  }
});

test('真实来源⑥：解析纯函数与开关——只认 TCP4/TCP6 且 IP 族对得上；开关只认 "1"', () => {
  assert.equal(parseProxyV1Line('PROXY TCP4 1.2.3.4 5.6.7.8 1 443'), '1.2.3.4');
  assert.equal(parseProxyV1Line('PROXY TCP6 ::ffff:1.2.3.4 ::1 1 443'), '::ffff:1.2.3.4');
  assert.equal(parseProxyV1Line('PROXY TCP4 2001:db8::1 5.6.7.8 1 443'), null, 'IP 族对不上');
  assert.equal(parseProxyV1Line('PROXY TCP4 1.2.3.4 5.6.7.8 1 99999'), null, '端口越界');
  assert.equal(parseProxyV1Line('PROXY TCP4 1.2.3.4 5.6.7.8 1'), null, '段数不对');
  assert.equal(parseProxyV1Line('PROXY UNKNOWN'), null);
  assert.equal(proxyProtocolEnabled({ OWLAGENT_PROXY_PROTOCOL: '1' }), true);
  assert.equal(proxyProtocolEnabled({ OWLAGENT_PROXY_PROTOCOL: 'true' }), false, '只认 "1"（与本项目其它开关同口径）');
  assert.equal(proxyProtocolEnabled({}), false, '默认关：桌面版、IP 直连版逐字节不变');
});
