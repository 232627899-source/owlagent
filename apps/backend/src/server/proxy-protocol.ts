/**
 * 域名版（HTTPS 前置代理）后面的「真实来源」（2026-09-16）。
 *
 * 问题：云端「HTTPS 域名版」由 owlagent-https-proxy.js 在 443 上解开 TLS，再把字节原样直通给只听回环的后端。
 *   直通保住了流式回复、WebSocket、大文件上传一个字节不改——代价是后端看到的对端**全是 127.0.0.1**：
 *   ① 登录按 IP 节流退化成全员一只桶：一个人连错几次密码，全公司一起被挡在门外；
 *   ② 「只受理本机回环」的那一道防线失效（关停接口还有机器令牌兜着，没被打穿，但少了一层）；
 *   ③ 排障时看不出请求到底从哪来。
 *
 * 做法：代理对每条外网连接**先写一行 PROXY 协议 v1 头**（`PROXY TCP4 <来源IP> <本机IP> <来源端口> <本机端口>\r\n`），
 *   随后照旧逐字节直通。后端在 HTTP 解析器接手**之前**读掉这一行、把真实来源记在这条连接上，再把连接原样交给 HTTP 服务。
 *
 * 只在两件事同时成立时才认这一行：OWLAGENT_PROXY_PROTOCOL=1（只有域名版代理拉起后端时才带）、对端确是本机回环。
 *   外网碰不到回环端口；就算有人在自己的请求正文里写一行 PROXY，也排在代理那一行之后，只会被当成坏请求。
 *   没带这一行的本机直连（监督器探活、停止脚本）照旧按「本机」处理。
 * 没开开关（桌面版、IP 直连版、所有测试）走原来的 server.listen，一个字节不变。
 *
 * 实测过的两处 Node 细节（2026-09-16·Node 24），改这里别丢：
 *   · 交接过来的连接要让 HTTP 服务「登记在册」，靠的是它自己的 'listening' 事件——外层监听好之后必须替它补发一次。
 *     不补：关停时收不掉进行中的连接，更要紧的是请求头超时检查不跑（慢速攻击拖不死服务的那道防线就没了）。
 *   · HTTP 服务自己从没 listen 过，它的 close 回调会立刻回来、不等连接收完——所以 close 改由外层来等。
 */
import net from 'node:net';
import type http from 'node:http';

/** PROXY 协议 v1 头的规范上限（含结尾 CRLF）。 */
const V1_MAX_BYTES = 107;
/** 本机连进来却一个字节都不发时，最多等这么久就照常交给 HTTP 服务（之后由它自己的超时管）。 */
const PEEK_TIMEOUT_MS = 10_000;

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** 代理递过来的真实来源，按连接记（连接一断自然回收）。 */
const realRemote = new WeakMap<object, string>();

export function isLoopbackAddress(addr: string | undefined): boolean {
  return LOOPBACK.has(String(addr || ''));
}

export function proxyProtocolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OWLAGENT_PROXY_PROTOCOL === '1';
}

/** 这条连接真正的来源：代理递过真实来源就用它，否则就是 TCP 对端。 */
export function peerAddress(socket: { remoteAddress?: string } | null | undefined): string {
  if (!socket) return '';
  return realRemote.get(socket) ?? String(socket.remoteAddress || '');
}

/** 这个请求是不是真从本机来（「只受理本机」的接口与健康探针共用这一处判断）。 */
export function isLocalPeer(req: { socket?: { remoteAddress?: string } }): boolean {
  return isLoopbackAddress(peerAddress(req.socket));
}

/**
 * 解析一行 PROXY v1 头（不含结尾 CRLF），返回来源 IP；形状不对一律 null。纯函数。
 * `PROXY UNKNOWN …` 也返回 null——调用方见 null 就断开连接，绝不把说不清来源的外网连接当成本机。
 */
export function parseProxyV1Line(line: string): string | null {
  const parts = line.split(' ');
  if (parts.length !== 6 || parts[0] !== 'PROXY') return null;
  const [, family, src, dst, sport, dport] = parts;
  const want = family === 'TCP4' ? 4 : family === 'TCP6' ? 6 : 0;
  if (!want || net.isIP(src) !== want || net.isIP(dst) !== want) return null;
  const portOk = (p: string): boolean => /^\d{1,5}$/.test(p) && Number(p) <= 65535;
  return portOk(sport) && portOk(dport) ? src : null;
}

/** 读掉一条新连接开头可能带着的 PROXY 头，然后把连接交给 onReady。头坏了直接断开（只有代理会发它，坏头＝有鬼）。 */
function takeProxyHeader(sock: net.Socket, honor: boolean, onReady: (sock: net.Socket) => void): void {
  let buf: Buffer = Buffer.alloc(0);
  let done = false;
  const handOver = (): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    sock.removeListener('data', onData);
    sock.removeListener('error', onEarlyError);
    sock.pause();
    if (buf.length) sock.unshift(buf);
    onReady(sock);
    sock.resume();
  };
  const onData = (chunk: Buffer): void => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    const head = buf.subarray(0, 6).toString('latin1');
    if (honor && head === 'PROXY ') {
      const eol = buf.indexOf('\r\n');
      if (eol < 0) {
        if (buf.length >= V1_MAX_BYTES) sock.destroy();
        return;
      }
      if (eol + 2 > V1_MAX_BYTES) {
        sock.destroy();
        return;
      }
      const src = parseProxyV1Line(buf.subarray(0, eol).toString('latin1'));
      // 认不出来源就断开，绝不「当它没带这一行」——那样这条外网连接会被当成本机，反倒摸得到只受理本机的接口。
      if (!src) {
        sock.destroy();
        return;
      }
      realRemote.set(sock, src);
      buf = buf.subarray(eol + 2);
      handOver();
      return;
    }
    // 还没收全「PROXY 」这 6 个字节，而且对得上前缀：再等一口（代理的首行偶尔会被拆包）
    if (honor && buf.length < 6 && 'PROXY '.startsWith(head)) return;
    handOver();
  };
  const onEarlyError = (): void => {
    done = true;
    clearTimeout(timer);
    sock.destroy();
  };
  const timer = setTimeout(handOver, PEEK_TIMEOUT_MS);
  timer.unref();
  sock.on('data', onData);
  sock.once('error', onEarlyError);
  sock.resume();
}

/**
 * 域名版专用的监听：外层 net 服务按原端口监听，读掉 PROXY 头再把连接交给 HTTP 服务。
 * 监听出错（端口被占等）照原样转给 server 的 'error'——调用方原有的人话报错一个字不用改。
 * 返回外层服务（测试要读实际端口）。
 */
export function listenWithProxyProtocol(server: http.Server, port: number, host: string): Promise<net.Server> {
  const outer = net.createServer({ pauseOnConnect: true }, (sock) => {
    takeProxyHeader(sock, isLoopbackAddress(sock.remoteAddress), (s) => server.emit('connection', s));
  });
  outer.on('error', (e) => server.emit('error', e));

  // close 改由外层来等：外层数着每一条交接出去的连接，全收完才回调——与原来 server.close 的等待语义一致。
  //   HTTP 服务自己那一下 close 照调：它会收空闲连接、停掉请求头超时检查的定时器（它没 listen 过，回调里的「没在运行」可忽略）。
  const httpClose = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void): http.Server => {
    outer.close((err) => cb?.(err));
    httpClose(() => {});
    return server;
  }) as typeof server.close;

  return new Promise((resolve) => {
    outer.listen(port, host, () => {
      server.emit('listening'); // 让 HTTP 服务把交接过来的连接登记在册（请求头超时检查、关停收连接都靠它）
      resolve(outer);
    });
  });
}
