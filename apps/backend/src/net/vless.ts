/**
 * VLESS 极简客户端 + 回环 HTTP 代理桥（用户 2026-09-01「能否扫码直连 VPN，不用开 Karing」）。
 *
 * 支持形态：纯 TCP 无加密（security=none）与 TLS 安全层（security=tls，可带 sni 参数——整条连接包进 TLS，
 * 链路上看不到访问的真实网站名，无加密形态被定点封锁的站点用它能通）。
 * 明确不支持（诚实边界）：Vision/REALITY/ws/grpc 等形态——扫到这类配置如实提示「暂不支持」，绝不静默连错。
 *
 * 用法：startVlessBridge(vlessUri) 在 127.0.0.1 起一个 HTTP CONNECT 代理（回环口），
 * 系统的「网络代理」字段指到 http://127.0.0.1:<port> 即全链生效（海外大模型/海外网页经它出海，国产照旧直连）。
 * 桥内智能分流（2026-09-02）：国内/内网目标自动直连不绕海外，只有海外流量走 VPN。
 */
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import { createLogger } from '../core/logger.js';
import { CN_RANGES } from './cn-ranges.js';
import type { VlessConfig } from './vless-config.js';
export { parseVlessUri, type VlessConfig } from './vless-config.js';

const log = createLogger('vpn');

function uuidBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

/** VLESS 请求头（版本 0 + UUID + 附加长度 0 + 命令 TCP + 端口 + 地址）。 */
export function buildVlessHeader(cfg: VlessConfig, targetHost: string, targetPort: number): Buffer {
  const ver = Buffer.from([0x00]);
  const id = uuidBytes(cfg.uuid);
  const addonsLen = Buffer.from([0x00]);
  const cmd = Buffer.from([0x01]); // 1 = TCP
  const port = Buffer.alloc(2);
  port.writeUInt16BE(targetPort);
  let addr: Buffer;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(targetHost)) {
    addr = Buffer.concat([Buffer.from([0x01]), Buffer.from(targetHost.split('.').map(Number))]); // IPv4
  } else {
    const d = Buffer.from(targetHost, 'utf8');
    addr = Buffer.concat([Buffer.from([0x02, d.length]), d]); // 域名
  }
  return Buffer.concat([ver, id, addonsLen, cmd, port, addr]);
}

/** 经 VLESS 服务器拨一条到 targetHost:targetPort 的流（socket 就绪即可用）。
 *  security=tls 时先把整条连接包进 TLS（SNI 取 sni 参数或服务器地址），再在里头写 VLESS 请求头——
 *  链路上看不到您访问的真实网站名（无加密形态会被定点封锁的站，这种形态能通）。
 *  ★请求头绝不单独先写（2026-09-02 真机铁证）：无加密形态下「首段数据＝孤零零的 VLESS 头」是链路 DPI 的完美指纹——
 *  一旦被锁定为代理协议，后续段里的 SNI（个别海外站点）就被定点掐断；sing-box 能过的原因就是它把头与首个
 *  有效载荷合并成一段发。故本函数只拨号不写头，头由调用方与首笔数据合并发出（见 openTunnel 的 headerPending）。
 *  注意：有的 VLESS 服务器懒到首个数据段才回响应头——绝不先等响应头再用流，响应头由 vlessUnwrap 在首段数据里剥掉。 */
export function dialVless(cfg: VlessConfig, timeoutMs = 15000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let sock: net.Socket;
    const fail = (e: Error) => { try { sock.destroy(); } catch { /* */ } reject(e); };
    const onReady = () => {
      sock.removeAllListeners('timeout');
      resolve(sock);
    };
    if (cfg.security === 'tls') {
      sock = tls.connect({
        host: cfg.host,
        port: cfg.port,
        servername: cfg.sni || cfg.host,
        timeout: timeoutMs,
      });
      sock.once('timeout', () => fail(new Error(`连接 VPN 服务器 ${cfg.host}:${cfg.port}（TLS）超时`)));
      sock.once('error', (e) => fail(new Error(`连不上 VPN 服务器 ${cfg.host}:${cfg.port}（TLS：${e.message}）`)));
      sock.once('secureConnect', onReady);
    } else {
      sock = net.connect({ host: cfg.host, port: cfg.port, timeout: timeoutMs });
      sock.once('timeout', () => fail(new Error(`连接 VPN 服务器 ${cfg.host}:${cfg.port} 超时`)));
      sock.once('error', (e) => fail(new Error(`连不上 VPN 服务器 ${cfg.host}:${cfg.port}（${e.message}）`)));
      sock.once('connect', onReady);
    }
  });
}

/**
 * VLESS 响应头剥离器：把上游 socket 的首段数据里的响应头（版本 1 字节 + 附加长度 1 字节 + 附加内容 N 字节）剥掉，
 * 之后原样透传。用法：`vlessUnwrap(upstream, (chunk) => client.write(chunk))`。
 * 懒头服务器（首段数据才带头）与勤头服务器（立刻单独回 2 字节头）都兼容。
 */
export function vlessUnwrap(sock: net.Socket, onData: (chunk: Buffer) => void): void {
  let headDone = false;
  let buf = Buffer.alloc(0);
  sock.on('data', (chunk: Buffer) => {
    if (headDone) {
      onData(chunk);
      return;
    }
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 2) return;
    const n = buf[1];
    if (buf.length < 2 + n) return;
    headDone = true;
    const rest = buf.subarray(2 + n);
    buf = Buffer.alloc(0);
    if (rest.length) onData(rest);
  });
}

export interface VlessBridge {
  port: number;
  close: () => Promise<void>;
  /** 实时流量计数（字节）：up＝经桥上传（本机→海外），down＝经桥下载（海外→本机）。 */
  stats: () => { up: number; down: number };
}

// —— 智能分流（用户 2026-09-02「国外网站自动走 VPN，国内网站还是直连，全走 VPN 国内有些网站会打不开」）——
// 桥接到目标先判国内/海外：国内→本机直连（不绕海外），海外→经 VLESS 出海。判法三层：
// ① 内网/环回永远直连；② 国内主流域名后缀快表（不等 DNS 秒判）；③ 其余域名本机 DNS 解析，落国内网段表（cn-ranges）即直连。
// 解析失败/超时一律走 VPN（被污染的域名恰好也是要走 VPN 的那些），绝不误把海外站放去直连。

/** 国内主流域名快表（后缀匹配，命中即直连——只是加速层，查不到的国内站还有 DNS+网段表兜底）。 */
const DOMESTIC_SUFFIX: readonly string[] = [
  '.cn', '.xn--fiqs8s', // .中国 的 punycode
  '.baidu.com', '.bdstatic.com', '.bcebos.com',
  '.qq.com', '.tencent.com', '.qpic.cn', '.weixin.qq.com', '.gtimg.com', '.myqcloud.com', '.qcloud.com',
  '.taobao.com', '.tmall.com', '.alipay.com', '.alibaba.com', '.aliyun.com', '.aliyuncs.com', '.taobao.org',
  '.jd.com', '.jdcloud.com', '.jingdong.com',
  '.weibo.com', '.sina.com', '.sina.com.cn', '.sohu.com', '.163.com', '.126.com', '.netease.com',
  '.bilibili.com', '.biliapi.net', '.zhihu.com', '.zhimg.com',
  '.douyin.com', '.bytedance.com', '.toutiao.com', '.volces.com', '.volcengine.com', '.ixigua.com',
  '.meituan.com', '.dianping.com', '.xiaohongshu.com', '.kuaishou.com',
  '.mi.com', '.xiaomi.com', '.huawei.com', '.oppo.com', '.vivo.com', '.honor.com',
  '.csdn.net', '.oschina.net', '.gitee.com', '.jianshu.com', '.douban.com', '.juejin.cn', '.segmentfault.com',
  '.didiglobal.com', '.12306.cn', '.iqiyi.com', '.youku.com', '.hunantv.com', '.migu.cn',
  '.deepseek.com', '.moonshot.cn', '.bigmodel.cn', '.zhipuai.cn', '.baichuan-ai.com', '.minimaxi.com',
];

function ipToInt(ip: string): number {
  const p = ip.split('.');
  return ((+p[0] << 24) | (+p[1] << 16) | (+p[2] << 8) | +p[3]) >>> 0;
}

/** 内网/环回/保留段（这些永远不经过 VPN）。 */
export function isPrivateIp(ip: string): boolean {
  const n = ipToInt(ip);
  const inRange = (a: number, b: number) => n >= a && n <= b;
  return inRange(0x0a000000, 0x0affffff) // 10/8
    || inRange(0xac100000, 0xac1fffff) // 172.16/12
    || inRange(0xc0a80000, 0xc0a8ffff) // 192.168/16
    || inRange(0x7f000000, 0x7fffffff) // 127/8
    || inRange(0xa9fe0000, 0xa9feffff) // 169.254/16
    || inRange(0x64400000, 0x647fffff) // 100.64/10
    || inRange(0xe0000000, 0xffffffff); // 组播/保留
}

/** 落国内网段表？（CN_RANGES 排平 [起,止] 升序，二分） */
export function isCnIp(ip: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const n = ipToInt(ip);
  let lo = 0;
  let hi = CN_RANGES.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = CN_RANGES[mid * 2];
    const end = CN_RANGES[mid * 2 + 1];
    if (n < start) hi = mid - 1;
    else if (n > end) lo = mid + 1;
    else return true;
  }
  return false;
}

const routeCache = new Map<string, { direct: boolean; at: number; ip?: string }>();
const ROUTE_CACHE_TTL = 10 * 60_000;

function lookupWithTimeout(host: string, timeoutMs = 3500): Promise<string> {
  return Promise.race([
    dns.promises.lookup(host, { family: 4 }).then((r) => r.address),
    new Promise<string>((_, reject) => setTimeout(() => reject(new Error('DNS 解析超时')), timeoutMs)),
  ]);
}

/** 分流判定：{direct, ip?}——ip 为分类时解析到的国内 IPv4（直连就拨它，避免二次解析漂到 IPv6/别的地址）。 */
export async function resolveRoute(host: string): Promise<{ direct: boolean; ip?: string }> {
  const h = (host || '').toLowerCase();
  if (!h) return { direct: false };
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return { direct: true, ip: '127.0.0.1' };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return { direct: isPrivateIp(h) || isCnIp(h), ip: h };
  for (const s of DOMESTIC_SUFFIX) {
    if (h === s.slice(1) || h.endsWith(s)) return { direct: true }; // 快表命中：拨域名（系统解析，国内站无妨）
  }
  const cached = routeCache.get(h);
  if (cached && Date.now() - cached.at < ROUTE_CACHE_TTL) return { direct: cached.direct, ip: cached.ip };
  let direct = false;
  let ip: string | undefined;
  try {
    ip = await lookupWithTimeout(h);
    direct = isPrivateIp(ip) || isCnIp(ip);
  } catch { /* 解析失败/超时＝走 VPN（被污染域名恰是该走 VPN 的） */ }
  routeCache.set(h, { direct, at: Date.now(), ip: direct ? ip : undefined });
  if (routeCache.size > 5000) routeCache.clear(); // 防无限膨胀（极端批量场景）
  return { direct, ip: direct ? ip : undefined };
}

/** 这个目标该直连（true）还是走 VPN（false）？ */
export async function shouldGoDirect(host: string): Promise<boolean> {
  return (await resolveRoute(host)).direct;
}

/** 直连拨号（优先拨分类时定下的国内 IPv4，12 秒超时）。 */
function dialDirect(host: string, port: number, ip?: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = ip
      ? net.connect({ host: ip, port, timeout: 12_000 }) // 拨定下的国内 IPv4：不二次解析，绝不漂到 IPv6
      : net.connect({ host, port, family: 4, timeout: 12_000 });
    sock.once('timeout', () => { try { sock.destroy(); } catch { /* */ } reject(new Error(`直连 ${host}:${port} 超时`)); });
    sock.once('error', (e) => { try { sock.destroy(); } catch { /* */ } reject(new Error(`直连 ${host}:${port} 失败（${e.message}）`)); });
    sock.once('connect', () => resolve(sock));
  });
}

/**
 * 回环 HTTP 代理桥：监听 127.0.0.1:<端口>，接受 CONNECT（https 隧道）与绝对形式 http 转发，
 * 每条连接按智能分流（国内/内网直连、海外经 VLESS 服务器中转）。纯 Node 标准库、无外部依赖。
 * preferredPort：优先监听的固定口（整机出海场景系统代理指着它，端口钉死才能让重启/崩溃自愈）；
 * 被占用（如旧实例残留）时回退随机口，调用方负责把新口同步给代理设置。
 */
export function startVlessBridge(cfg: VlessConfig, preferredPort = 0): Promise<VlessBridge> {
  let upBytes = 0; // 经桥上传总量（本机→海外）
  let downBytes = 0; // 经桥下载总量（海外→本机）
  const live = new Set<net.Socket>(); // 存活的客户端连接（断开桥时要主动销毁，否则 server.close 傻等长连接）
  const server = net.createServer((client) => {
    live.add(client);
    client.once('close', () => live.delete(client));
    client.setTimeout(120_000, () => client.destroy());
    let pre = Buffer.alloc(0);
    const onPre = (chunk: Buffer) => {
      pre = Buffer.concat([pre, chunk]);
      const idx = pre.indexOf('\r\n\r\n');
      if (idx === -1) {
        // CONNECT 是单行头，检查单行
        const one = pre.indexOf('\r\n');
        if (one === -1) return;
      }
      client.off('data', onPre);
      // 头块之后同包捎来的字节（如浏览器发完 CONNECT 不等 200 就直接开始 TLS 握手）绝不丢——拆出来转交给上游
      const headEnd = idx >= 0 ? idx + 4 : pre.indexOf('\r\n') + 2;
      const headText = pre.subarray(0, headEnd).toString('latin1');
      const rest = pre.subarray(headEnd);
      const firstLine = headText.split('\r\n')[0];
      void openTunnel(firstLine, headText, rest);
    };
    const openTunnel = async (firstLine: string, headText: string, rest: Buffer) => {
      let targetHost = '';
      let targetPort = 80;
      let isConnect = false;
      const cm = firstLine.match(/^CONNECT\s+(\S+):(\d+)\s+HTTP/i);
      if (cm) {
        isConnect = true;
        targetHost = cm[1];
        targetPort = Number(cm[2]);
      } else {
        const am = firstLine.match(/^\w+\s+https?:\/\/([^/:]+)(?::(\d+))?/i);
        if (am) {
          targetHost = am[1];
          targetPort = am[2] ? Number(am[2]) : 80;
        }
      }
      if (!targetHost) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      let upstream: net.Socket;
      let viaVpn = true;
      let directIp: string | undefined;
      try {
        const route = await resolveRoute(targetHost); // 智能分流：国内/内网直连，海外走 VPN
        viaVpn = !route.direct;
        directIp = route.ip;
      } catch { viaVpn = true; }
      try {
        upstream = viaVpn
          ? await dialVless(cfg)
          : await dialDirect(targetHost, targetPort, directIp);
      } catch (e) {
        // 拨号级自愈（用户 2026-09-02「走代理打不开就自动直连，直连打不开自动走代理」）：
        // 主路拨不通就换条路再拨一次（VPN 服务器宕→直连；直连拨不通→VPN）。
        // 诚实边界：TLS 握手阶段被链路段掐（个别海外站点）发生在拨号成功之后，这层救不了。
        const alt = viaVpn ? '直连' : 'VPN';
        log.warn(`${viaVpn ? 'VPN 中转' : '直连'}拨号失败 ${targetHost}:${targetPort}（${(e as Error).message}），改走${alt}再试`);
        viaVpn = !viaVpn;
        try {
          upstream = viaVpn
            ? await dialVless(cfg)
            : await dialDirect(targetHost, targetPort, undefined);
        } catch (e2) {
          log.warn(`${alt}也拨不通 ${targetHost}:${targetPort}：${(e2 as Error).message}`);
          client.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n`);
          return;
        }
      }
      upstream.setTimeout(120_000, () => upstream.destroy());
      // VPN 路径：VLESS 请求头与首笔有效载荷合并成一段发（反 DPI 指纹——孤零零的头会被锁定为代理协议，sing-box 能过正因合并）；
      // 直连路径原样写。headerPending 在首笔写出时一次性并入；1.5 秒还没等到首笔（服务器先开口的协议）就单独补发，绝不干等。
      let headerPending: Buffer | null = viaVpn ? buildVlessHeader(cfg, targetHost, targetPort) : null;
      let flushTimer: NodeJS.Timeout | null = null;
      const writeUp = (chunk: Buffer | string): boolean => {
        if (headerPending) {
          const buf = Buffer.concat([headerPending, typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk]);
          headerPending = null;
          if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
          return upstream.write(buf);
        }
        return upstream.write(typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk);
      };
      if (headerPending) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          if (headerPending) {
            const h = headerPending;
            headerPending = null;
            upstream.write(h);
          }
        }, 1500);
        flushTimer.unref();
      }
      if (isConnect) {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (rest.length) { upBytes += rest.length; writeUp(rest); } // 同包捎来的首段数据（如抢先开始的 TLS 握手）绝不丢
      } else {
        upBytes += Buffer.byteLength(headText, 'latin1') + rest.length;
        writeUp(headText); // 绝对形式 http：请求头块（VPN 路径与 VLESS 头合并一段发）
        if (rest.length) writeUp(rest);
      }
      // 上行：本机→目标（带背压，手动转发以便实时计字节）
      client.on('data', (c: Buffer) => {
        upBytes += c.length;
        if (!writeUp(c)) {
          client.pause();
          upstream.once('drain', () => client.resume());
        }
      });
      // 下行：目标→本机（VPN 路径剥 VLESS 响应头；直连路径原样透传。都计字节、带背压）
      const pushDown = (chunk: Buffer) => {
        downBytes += chunk.length;
        if (!client.write(chunk)) {
          upstream.pause();
          client.once('drain', () => upstream.resume());
        }
      };
      if (viaVpn) {
        vlessUnwrap(upstream, pushDown);
      } else {
        upstream.on('data', pushDown);
      }
      const kill = () => {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        headerPending = null;
        try { client.destroy(); } catch { /* */ }
        try { upstream.destroy(); } catch { /* */ }
      };
      client.once('error', kill);
      upstream.once('error', kill);
      client.once('close', () => { try { upstream.destroy(); } catch { /* */ } });
      upstream.once('close', () => { try { client.destroy(); } catch { /* */ } });
    };
    client.on('data', onPre);
    client.once('error', () => client.destroy());
  });

  return new Promise((resolve, reject) => {
    const onUp = () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      log.info(`VPN 桥已就绪：127.0.0.1:${port} → ${cfg.host}:${cfg.port}（${cfg.name}）`);
      resolve({
        port,
        // 断开＝先销毁全部存活连接（浏览器长连接隧道不毁，server.close 会傻等——2026-09-02 真机「断开中…」卡死），再关监听
        close: () => new Promise<void>((res) => {
          for (const s of live) { try { s.destroy(); } catch { /* */ } }
          let done = false;
          const fin = () => { if (!done) { done = true; res(); } };
          server.close(() => fin());
          setTimeout(fin, 2000).unref(); // 兜底 2 秒
        }),
        stats: () => ({ up: upBytes, down: downBytes }),
      });
    };
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (preferredPort && e.code === 'EADDRINUSE') {
        // 固定口被占（多半是旧实例残留的桥还活着）：回退随机口，由调用方把新口同步给代理设置
        log.warn(`固定口 ${preferredPort} 被占用，回退随机口`);
        server.listen(0, '127.0.0.1', onUp);
        return;
      }
      reject(e);
    });
    server.listen(preferredPort || 0, '127.0.0.1', onUp);
  });
}
