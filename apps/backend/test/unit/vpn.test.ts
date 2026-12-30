// VPN 回环测试。解析样例使用合成 UUID 和文档保留地址，所有测试服务均监听本机。
// ① 校验 VLESS URI 和不支持的选项。② 核对请求头字节格式。③ 检查 vlessUnwrap 分段处理。
// ④ 回环桥全链（假 VLESS 服务器：CONNECT 与绝对形式 http 都通）；⑤ 路由仅管理员 + 连接联动代理字段 + 断开清场。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import type { VlessConfig } from '../../src/net/vless.js';
import { createLoopbackCertificate } from './fixtures/loopback-tls.js';

const TEST_URI = 'vless://00112233-4455-4677-8899-aabbccddeeff@192.0.2.42:443?encryption=none&security=none&type=tcp#fixture-vpn';

test('VPN① vless URI 解析：合成样例通过、非 vless/坏格式/不支持形态如实拒', async () => {
  const { parseVlessUri } = await import('../../src/net/vless.js');
  const p = parseVlessUri(TEST_URI);
  assert.ok(p.ok, '合成配置必须解析通过');
  if (p.ok) {
    assert.equal(p.config.uuid, '00112233-4455-4677-8899-aabbccddeeff');
    assert.equal(p.config.host, '192.0.2.42');
    assert.equal(p.config.port, 443);
    assert.equal(p.config.name, 'fixture-vpn');
  }
  assert.equal(parseVlessUri('ss://abc').ok, false, '非 vless 协议必须拒');
  assert.equal(parseVlessUri('vless://bad').ok, false, '坏格式必须拒');
  const tls = parseVlessUri('vless://00112233-4455-4677-8899-aabbccddeeff@relay.example.invalid:443?security=tls&sni=mask.example.com&type=tcp');
  assert.ok(tls.ok, 'TLS 安全层必须支持（2026-09-02 起）');
  if (tls.ok) assert.equal(tls.config.sni, 'mask.example.com', 'sni 参数必须解析出来');
  const reality = parseVlessUri('vless://00112233-4455-4677-8899-aabbccddeeff@relay.example.invalid:443?security=reality&type=tcp');
  assert.equal(reality.ok, false, 'REALITY 必须如实拒（暂不支持）');
  assert.ok(!reality.ok && /REALITY|安全层/.test(reality.error), '拒绝原因要点名安全层');
  const ws = parseVlessUri('vless://00112233-4455-4677-8899-aabbccddeeff@relay.example.invalid:443?type=ws');
  assert.equal(ws.ok, false, 'ws 传输必须如实拒');
  const enc = parseVlessUri('vless://00112233-4455-4677-8899-aabbccddeeff@relay.example.invalid:443?encryption=aes');
  assert.equal(enc.ok, false, '非 none 加密必须如实拒');
});

test('VPN② VLESS 请求头字节格式（版本+UUID+附加长0+命令TCP+端口+地址）', async () => {
  const { parseVlessUri, buildVlessHeader } = await import('../../src/net/vless.js');
  const p = parseVlessUri(TEST_URI);
  assert.ok(p.ok);
  if (!p.ok) return;
  const h = buildVlessHeader(p.config, 'example.com', 80);
  assert.equal(h[0], 0x00, '版本字节=0');
  assert.equal(h.subarray(1, 17).toString('hex'), '00112233445546778899aabbccddeeff', 'UUID 16 字节');
  assert.equal(h[17], 0x00, '附加长度=0');
  assert.equal(h[18], 0x01, '命令=TCP');
  assert.equal(h.readUInt16BE(19), 80, '端口大端');
  assert.equal(h[21], 0x02, '地址类型=域名');
  assert.equal(h[22], 'example.com'.length, '域名长度');
  assert.equal(h.subarray(23).toString('latin1'), 'example.com');
  // IPv4 地址形态
  const h4 = buildVlessHeader(p.config, '1.2.3.4', 443);
  assert.equal(h4[21], 0x01, 'IPv4 类型');
  assert.deepEqual([...h4.subarray(22, 26)], [1, 2, 3, 4]);
});

test('VPN③ vlessUnwrap：懒头（头随首段数据）与勤头（头单独先来）都剥干净', async () => {
  const { vlessUnwrap } = await import('../../src/net/vless.js');
  const { PassThrough } = await import('node:stream');
  // 懒头：首段=响应头+数据一起
  {
    const fake = new PassThrough() as unknown as net.Socket;
    const got: Buffer[] = [];
    vlessUnwrap(fake, (c) => got.push(c));
    fake.write(Buffer.concat([Buffer.from([0, 0]), Buffer.from('HTTP/1.1 200 OK')]));
    fake.write(Buffer.from('rest'));
    assert.equal(Buffer.concat(got).toString('latin1'), 'HTTP/1.1 200 OKrest', '懒头必须剥掉头、保留全部数据');
  }
  // 勤头：头 2 字节单独一段
  {
    const fake = new PassThrough() as unknown as net.Socket;
    const got: Buffer[] = [];
    vlessUnwrap(fake, (c) => got.push(c));
    fake.write(Buffer.from([0, 0]));
    fake.write(Buffer.from('ABC'));
    assert.equal(Buffer.concat(got).toString('latin1'), 'ABC', '勤头单独成段也要剥');
  }
  // 带附加内容的头（N>0）
  {
    const fake = new PassThrough() as unknown as net.Socket;
    const got: Buffer[] = [];
    vlessUnwrap(fake, (c) => got.push(c));
    fake.write(Buffer.concat([Buffer.from([0, 3, 1, 2, 3]), Buffer.from('DATA')]));
    assert.equal(Buffer.concat(got).toString('latin1'), 'DATA', '带附加内容的头按长度剥');
  }
});

/** 假 VLESS 服务器：收请求头→回 2 字节响应头→回显一段目标数据；之后收到的数据原样弹回（验证 CONNECT 同包捎带字节不丢）。 */
function fakeVlessServer(echo: string): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const srv = net.createServer((s) => {
      // 桥断开时会把连到这里的线路直接掐掉，此时回显写到一半会报错——假服务器接住即可，
      // 没人接就成了「测试结束后的未捕获异常」、整份测试文件判红（2026-09-23 推送前钩子实录：write ECONNABORTED）
      s.on('error', () => {});
      let seen = 0;
      let headDone = false;
      s.on('data', (c) => {
        seen += c.length;
        if (!headDone && seen >= 23 && seen - c.length < 23) {
          headDone = true;
          s.write(Buffer.from([0, 0])); // 响应头
          s.write(echo);
          // 本段里超出请求头的部分也算捎带数据，弹回
          const extra = c.subarray(c.length - (seen - 23));
          if (extra.length) s.write(extra);
          return;
        }
        if (headDone) s.write(c); // 原样弹回
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      resolve({ port, close: () => srv.close() });
    });
  });
}

test('VPN④ 回环桥全链：CONNECT 与绝对形式 http 都经假 VLESS 服务器中转', async () => {
  const { startVlessBridge } = await import('../../src/net/vless.js');
  const echo = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';
  const fake = await fakeVlessServer(echo);
  const cfg: VlessConfig = { uuid: '00112233-4455-4677-8899-aabbccddeeff', host: '127.0.0.1', port: fake.port, name: 'fake', encryption: 'none', security: 'none', type: 'tcp' };
  const bridge = await startVlessBridge(cfg);
  try {
    // CONNECT 形态
    const viaConnect = await new Promise<string>((resolve, reject) => {
      const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
        c.write('CONNECT example.com:80 HTTP/1.1\r\n\r\n');
      });
      let buf = Buffer.alloc(0);
      c.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        if (buf.includes('ok')) resolve(buf.toString('latin1'));
      });
      c.once('error', reject);
      setTimeout(() => reject(new Error('CONNECT 超时')), 5000);
    });
    assert.ok(viaConnect.includes('200 Connection established'), 'CONNECT 必须先回 200 established');
    assert.ok(viaConnect.includes('ok'), 'CONNECT 必须拿到中转数据');
    // 绝对形式 http 形态
    const viaAbs = await new Promise<string>((resolve, reject) => {
      const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
        c.write('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n');
      });
      let buf = Buffer.alloc(0);
      c.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        if (buf.includes('ok')) resolve(buf.toString('latin1'));
      });
      c.once('error', reject);
      setTimeout(() => reject(new Error('绝对形式超时')), 5000);
    });
    assert.ok(viaAbs.includes('HTTP/1.1 200 OK'), '绝对形式必须拿到中转响应');
    // CONNECT 同包捎带首段数据（浏览器不等 200 直接开始 TLS 握手的形态）绝不丢
    const viaPipe = await new Promise<string>((resolve, reject) => {
      const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
        c.write('CONNECT example.com:80 HTTP/1.1\r\n\r\nPIPELINED-HELLO'); // 头与首段数据同一包
      });
      let buf = Buffer.alloc(0);
      c.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        if (buf.includes('PIPELINED-HELLO')) resolve(buf.toString('latin1'));
      });
      c.once('error', reject);
      setTimeout(() => reject(new Error('捎带数据超时')), 5000);
    });
    assert.ok(viaPipe.includes('PIPELINED-HELLO'), '同包捎来的首段数据必须原样中转回来');
    // 发送和接收的字节数均应实时更新。
    const st = bridge.stats();
    assert.ok(st.up > 0, '上行字节必须有计数');
    assert.ok(st.down >= echo.length, '下行字节必须覆盖中转数据');
  } finally {
    await bridge.close();
    fake.close();
  }
});

test('VPN⑥ 智能分流：国内/内网直连、海外走 VPN；桥内直连路径不碰 VLESS 服务器', async () => {
  const { isCnIp, isPrivateIp, shouldGoDirect, startVlessBridge } = await import('../../src/net/vless.js');
  // 网段表与内网判定
  assert.equal(isCnIp('114.114.114.114'), true, '114 DNS 是国内');
  assert.equal(isCnIp('1.1.8.1'), true, '网段表首条 1.1.8.0/24 命中');
  assert.equal(isCnIp('8.8.8.8'), false, '谷歌 DNS 不是国内');
  assert.equal(isCnIp('192.0.2.42'), false, '文档保留地址不属于国内网段');
  assert.equal(isPrivateIp('192.168.1.1'), true);
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  // 分流判定：内网 IP/国内域名后缀直连；海外域名不直连（DNS 失败也走 VPN）
  assert.equal(await shouldGoDirect('127.0.0.1'), true);
  assert.equal(await shouldGoDirect('localhost'), true);
  assert.equal(await shouldGoDirect('www.baidu.com'), true, '国内域名后缀必须直连');
  assert.equal(await shouldGoDirect('api.deepseek.com'), true);
  assert.equal(await shouldGoDirect('www.google.com'), false, '海外站绝不放去直连');
  assert.equal(await shouldGoDirect('nonexistent.invalid-host-owlagent.test'), false, '解析失败走 VPN');
  // 桥内直连路径：目标在内网 → 直连到假目标服务器，假 VLESS 服务器零流量
  const directSrv = net.createServer((s) => {
    s.on('error', () => {}); // 桥断开时掐线，假目标接住（同 fakeVlessServer）
    s.on('data', (c) => s.write('DIRECT:' + c.toString('latin1')));
  });
  await new Promise<void>((r) => directSrv.listen(0, '127.0.0.1', () => r()));
  const directPort = (directSrv.address() as net.AddressInfo).port;
  const fake = await fakeVlessServer('SHOULD-NOT-APPEAR');
  const cfg: VlessConfig = { uuid: '00112233-4455-4677-8899-aabbccddeeff', host: '127.0.0.1', port: fake.port, name: 'fake', encryption: 'none', security: 'none', type: 'tcp' };
  const bridge = await startVlessBridge(cfg);
  try {
    const got = await new Promise<string>((resolve, reject) => {
      const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
        c.write(`CONNECT 127.0.0.1:${directPort} HTTP/1.1\r\n\r\n`);
      });
      let buf = Buffer.alloc(0);
      let established = false;
      c.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const t = buf.toString('latin1');
        if (!established && t.includes('200 Connection established')) {
          established = true;
          c.write('ping');
          buf = Buffer.alloc(0);
          return;
        }
        if (established && t.includes('DIRECT:ping')) resolve(t);
      });
      c.once('error', reject);
      setTimeout(() => reject(new Error('直连路径超时')), 5000);
    });
    assert.ok(got.includes('DIRECT:ping'), '内网目标必须直连拿到数据');
    assert.ok(!got.includes('SHOULD-NOT-APPEAR'), '直连路径绝不能碰 VLESS 服务器');
  } finally {
    await bridge.close();
    fake.close();
    directSrv.close();
  }
});

test('VPN⑦ security=tls 全链：TLS 隧道里跑 VLESS，CONNECT 经假 TLS 服务器中转', async (t) => {
  const { startVlessBridge } = await import('../../src/net/vless.js');
  const { default: tls } = await import('node:tls');
  const { cert, key } = createLoopbackCertificate();
  const echo = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';
  // 假 TLS+VLESS 服务器：TLS 里收请求头→回 2 字节响应头→回显
  const srv = tls.createServer({ cert, key }, (s) => {
    s.on('error', () => {}); // 桥断开时掐线，假服务器接住（同 fakeVlessServer）
    let seen = 0;
    let headDone = false;
    s.on('data', (c) => {
      seen += c.length;
      if (!headDone && seen >= 23 && seen - c.length < 23) {
        headDone = true;
        s.write(Buffer.from([0, 0]));
        s.write(echo);
        const extra = c.subarray(c.length - (seen - 23));
        if (extra.length) s.write(extra);
        return;
      }
      if (headDone) s.write(c);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  const connect = tls.connect;
  let authorized = false;
  try {
    // 仅给本次测试的回环连接添加临时信任，保留真实握手和主机名校验。
    t.mock.method(tls, 'connect', (options: ConnectionOptions) => {
      assert.equal(options.host, '127.0.0.1');
      assert.equal(options.port, port);
      assert.equal(options.servername, 'localhost');
      const client = connect({ ...options, ca: cert, rejectUnauthorized: true });
      client.once('secureConnect', () => { authorized = client.authorized; });
      return client;
    });
    const cfg: VlessConfig = { uuid: '00112233-4455-4677-8899-aabbccddeeff', host: '127.0.0.1', port, name: 'tls-fake', encryption: 'none', security: 'tls', type: 'tcp', sni: 'localhost' };
    const bridge = await startVlessBridge(cfg);
    try {
      const got = await new Promise<string>((resolve, reject) => {
        const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
          c.write('CONNECT example.com:80 HTTP/1.1\r\n\r\n');
        });
        let buf = Buffer.alloc(0);
        c.on('data', (d: Buffer) => {
          buf = Buffer.concat([buf, d]);
          if (buf.includes('ok')) resolve(buf.toString('latin1'));
        });
        c.once('error', reject);
        setTimeout(() => reject(new Error('TLS 隧道超时')), 8000);
      });
      assert.ok(got.includes('200 Connection established'), 'CONNECT 必须先回 200');
      assert.ok(got.includes('ok'), 'TLS 隧道里必须拿到中转数据');
      assert.equal(authorized, true, '回环服务端必须通过证书和主机名校验');
    } finally {
      await bridge.close();
    }
  } finally {
    srv.close();
  }
});

test('VPN⑧ 断开桥时即使仍有长连接也应立即完成', async () => {
  const { startVlessBridge } = await import('../../src/net/vless.js');
  const fake = await fakeVlessServer('HTTP/1.1 200 OK\r\n\r\nx');
  const cfg: VlessConfig = { uuid: '00112233-4455-4677-8899-aabbccddeeff', host: '127.0.0.1', port: fake.port, name: 'fake', encryption: 'none', security: 'none', type: 'tcp' };
  const bridge = await startVlessBridge(cfg);
  try {
    // 挂一条不断开的长连接隧道（模拟浏览器 keep-alive）
    const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
      c.write('CONNECT example.com:80 HTTP/1.1\r\n\r\n');
    });
    c.on('error', () => {}); // 本测试就是要桥把这条长连接当场掐断，客户端这头报错是预期的
    await new Promise<void>((r) => c.once('data', () => r())); // 等到 200 established，隧道挂住不关
    const t0 = Date.now();
    await bridge.close();
    assert.ok(Date.now() - t0 < 3000, `有存活长连接时断开也必须 3 秒内完成（实际 ${Date.now() - t0}ms）`);
    c.destroy();
  } finally {
    fake.close();
  }
});

test('VPN⑤ 状态管理与联动：connect→代理字段自动指回环口、disconnect→清场；路由仅管理员', async () => {
  const src = fs.readFileSync(new URL('../../src/chat/system-routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/r\.get\('\/system\/vpn'/.test(src), '必须有 GET /system/vpn');
  assert.ok(/r\.post\('\/system\/vpn\/connect'/.test(src), '必须有 POST /system/vpn/connect');
  assert.ok(/r\.post\('\/system\/vpn\/disconnect'/.test(src), '必须有 POST /system/vpn/disconnect');
  assert.ok(/仅管理员可配置 VPN/.test(src), 'VPN 路由必须仅管理员');
  assert.ok(/r\.post\('\/system\/vpn\/test'/.test(src), '必须有 POST /system/vpn/test（连通性真探针）');
  assert.ok(/仅管理员可测试 VPN/.test(src), 'VPN 测试路由必须仅管理员');
  assert.ok(/r\.post\('\/system\/vpn\/system-proxy'/.test(src), '必须有 POST /system/vpn/system-proxy（整机出海）');
  assert.ok(/仅管理员可配置整机出海/.test(src), '整机出海路由必须仅管理员');
  const vpnSrc = fs.readFileSync(new URL('../../src/net/vpn.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // 整机出海读写系统代理、断开还原、广播、不把自己的桥口写回去、被外部改动就拉回：2026-12-23 起三个系统共用一套，
  //   行为由 unit/sysproxy-takeover.test.ts 用记账的假执行器真跑，不再在这里按源码文字断言。
  assert.ok(/VPN_BRIDGE_PORT\s*=\s*17890/.test(vpnSrc), '回环桥必须钉固定口 17890（重启/崩溃后系统代理指针仍有效）');
  assert.ok(/startVlessBridge\(config, VPN_BRIDGE_PORT\)/.test(vpnSrc), '连接必须优先监听固定口');
  assert.ok(/savedUri/.test(vpnSrc) && /reconnectVpn/.test(vpnSrc), '断开必须保留配置可一键重连（Karing 式随时开关）');
  // 断开不丢配置·一键重连（真跑：连接假服务器→断开→重连）
  {
    process.env.OWLAGENT_VPN_NO_AUTOSYS = '1'; // 测试机别真动注册表（整机自动开只验源码钉，不真写）
    const { connectVpn, disconnectVpn, reconnectVpn, vpnStatus } = await import('../../src/net/vpn.js');
    const fake = await fakeVlessServer('x');
    const fakeUri = `vless://00112233-4455-4677-8899-aabbccddeeff@127.0.0.1:${fake.port}?encryption=none&security=none&type=tcp#reconnect-test`;
    // ★T143：代理/VPN 一连上就补做一次「代理通了」的事——network 类失败（够不着）此前要干等到下一个周期。
    //   同一个桥口重连时代理字符串没变、setUiProxy 不会自触发，故 connectVpn 必须显式 notifyProxyChanged()。
    const { setProxyChangedHook } = await import('../../src/core/proxy.js');
    let proxyHookHits = 0;
    setProxyChangedHook(() => { proxyHookHits += 1; });
    await connectVpn(fakeUri, true);
    assert.equal(vpnStatus().connected, true, '连接后必须 connected');
    assert.ok(proxyHookHits >= 1, 'VPN 连上必须触发一次「代理通了」钩子（当场补做）');
    await connectVpn(fakeUri, true); // 同一节点重连：桥口不变、代理字符串没变
    assert.ok(proxyHookHits >= 2, '同口重连也必须补触发（否则要干等到下一个周期）');
    setProxyChangedHook(null);
    await disconnectVpn();
    const st = vpnStatus();
    assert.equal(st.connected, false, '断开后必须 disconnected');
    assert.equal(st.savedName, 'reconnect-test', '断开后必须保留节点名供一键重连');
    await reconnectVpn();
    assert.equal(vpnStatus().connected, true, '一键重连必须连回来');
    await disconnectVpn();
    fake.close();
    delete process.env.OWLAGENT_VPN_NO_AUTOSYS;
  }
  assert.ok(/整机出海随 VPN 连接自动生效/.test(vpnSrc), 'VPN 连接必须自动开整机出海');
  const vlessSrc = fs.readFileSync(new URL('../../src/net/vless.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/preferredPort/.test(vlessSrc) && /EADDRINUSE/.test(vlessSrc), '固定口被占必须回退随机口');
  assert.ok(/拨号失败[\s\S]{0,80}改走/.test(vlessSrc), '拨号失败必须自动换路（代理↔直连互救）');
  const { probeVpn } = await import('../../src/net/vpn.js');
  const noSession = await probeVpn(1000);
  assert.equal(noSession.ok, false, '未连接时探针必须如实说未连接');
  assert.ok(!noSession.ok && /未连接/.test(noSession.error), '未连接的报错要点名');
  const vpn = fs.readFileSync(new URL('../../src/net/vpn.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/setUiProxy\(`http:\/\/127\.0\.0\.1:\$\{bridge\.port\}`\)/.test(vpn), '连接成功必须把代理字段联动到回环口');
  assert.ok(/setUiProxy\(''\)/.test(vpn), '断开必须清掉代理字段');
  assert.ok(/notifyProxyChanged\(\)/.test(vpn), 'connectVpn 必须显式补触发代理变更（同口重连时 setUiProxy 不会自触发）');
  const proxySrc = fs.readFileSync(new URL('../../src/core/proxy.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export function setProxyChangedHook/.test(proxySrc) && /export function notifyProxyChanged/.test(proxySrc), 'core/proxy 必须导出代理变更钩子与显式触发');
  assert.ok(/uiProxy !== prev/.test(proxySrc), '只在「配上/换成新代理」时触发（清空代理不该去补做）');
  const boot = fs.readFileSync(new URL('../../src/server/bootstrap.ts', import.meta.url), 'utf8');
  assert.ok(/initVpn\(roots\.appDataRoot\)/.test(boot), '启动必须把存档节点读进来（读进来≠连上，见下面那条）');
});

// 启动时恢复节点配置，由用户主动连接。
// 连接会变更网络路径，避免启动时自动切换。
// 已保存的节点应仍可手动重连。
test('VPN · 开机不自动连接：存档节点照旧读得到，但启动后必须是断开状态', async () => {
  const { initVpn, vpnStatus, disconnectVpn } = await import('../../src/net/vpn.js');
  const { Vault, setActiveVault } = await import('../../src/core/vault.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-vpn-noauto-'));
  try {
    const fake = await fakeVlessServer('noauto');
    try {
      const UUID = '00112233-4455-4677-8899-aabbccddeeff';   // 与本文件其它用例同一个测试用 UUID
      const uri = `vless://${UUID}@127.0.0.1:${fake.port}?encryption=none&security=none&type=tcp#不自动连`;
      setActiveVault(new Vault(dir));
      const v = new Vault(dir);
      fs.writeFileSync(path.join(dir, 'vpn-config.json'),
        JSON.stringify({ uriEncrypted: v.encrypt(uri), sysProxy: true }), 'utf8');
      initVpn(dir);
      await new Promise((r) => setTimeout(r, 300)); // 给「万一还在连」留足时间，别用时序侥幸过关
      const st = vpnStatus();
      assert.equal(st.connected, false, '开机绝不许自动连上——用户明确要求手动启动');
      assert.equal(st.savedName, '不自动连', '存档节点必须照旧读得到（不然「一键连接」就没了＝丢能力）');
      assert.ok(!st.sysProxy, '整机出海同样不许自动恢复');
    } finally {
      await disconnectVpn().catch(() => {});
      fake.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ★T108 保险库三件之二：节点配置（uri 里带着 UUID＝凭据）绝不再明文躺在数据根。
test('VPN⑨ 节点配置进保险库：落盘无 vless:// 明文、旧明文自动迁移且「整机出海」偏好不丢、解不开绝不改写文件', async () => {
  const { Vault, setActiveVault } = await import('../../src/core/vault.js');
  const { initVpn, connectVpn, disconnectVpn, vpnStatus } = await import('../../src/net/vpn.js');
  const UUID = '00112233-4455-4677-8899-aabbccddeeff';
  process.env.OWLAGENT_VPN_NO_AUTOSYS = '1'; // 测试机绝不真动注册表
  const dirs: string[] = [];
  const mk = (): string => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t108-vpn-')));
    dirs.push(d);
    return d;
  };
  try {
    // ① 连接后落盘：密文形态，原文里一个字节的凭据都找不到
    {
      const dir = mk();
      setActiveVault(new Vault(dir));
      initVpn(dir); // 配置文件不存在 → 只认下 configFile 就返回
      const fake = await fakeVlessServer('x');
      const fakeUri = `vless://${UUID}@127.0.0.1:${fake.port}?encryption=none&security=none&type=tcp#t108-node`;
      await connectVpn(fakeUri, true);
      const raw = fs.readFileSync(path.join(dir, 'vpn-config.json'), 'utf8');
      assert.ok(!raw.includes('vless://'), '落盘原文里绝不许出现 vless:// 明文');
      assert.ok(!raw.includes(UUID), '落盘原文里绝不许出现节点 UUID（那就是凭据）');
      const j = JSON.parse(raw) as { uri?: string; uriEncrypted?: string };
      assert.equal(j.uri, undefined, '不许再写明文 uri 字段');
      assert.ok(j.uriEncrypted, '必须写 uriEncrypted');
      const v2 = new Vault(dir); // 复用同一把主钥（合法 → 不重写）
      assert.equal(v2.decrypt(j.uriEncrypted!), fakeUri, '密文必须能解回原节点配置（能力一分不减）');
      await disconnectVpn();
      fake.close();
    }
    // ② 老版本落的明文自动迁移；**文件里原来的 sysProxy 值必须原样带过去**
    //    （复用裸 persist() 会把当时还是 false 的内存态写回去，把用户的「整机出海」偏好抹掉）
    {
      const dir = mk();
      const fake = await fakeVlessServer('x');
      const fakeUri = `vless://${UUID}@127.0.0.1:${fake.port}?encryption=none&security=none&type=tcp#t108-plain`;
      const cfg = path.join(dir, 'vpn-config.json');
      fs.writeFileSync(cfg, JSON.stringify({ uri: fakeUri, sysProxy: true }), 'utf8');
      setActiveVault(new Vault(dir));
      initVpn(dir); // 迁移在 connectVpn 之前同步完成
      const raw = fs.readFileSync(cfg, 'utf8');
      assert.ok(!raw.includes('vless://') && !raw.includes(UUID), '迁移后盘上不许再留明文凭据');
      const j = JSON.parse(raw) as { uriEncrypted?: string; sysProxy?: boolean };
      assert.ok(j.uriEncrypted, '迁移必须写成密文');
      assert.equal(j.sysProxy, true, '迁移绝不许把用户的「整机出海」偏好抹成 false');
      assert.equal(vpnStatus().savedName, 't108-plain', '迁移后配置照旧在（能力零损失）');
      await new Promise((r) => setTimeout(r, 120)); // 等自动重连落定再拆
      await disconnectVpn();
      fake.close();
    }
    // ③ 主钥换过 → 解不开：绝不改写这个文件（主钥日后从 .vault-key.bak 恢复，配置还能用回来）
    {
      const dir = mk();
      const other = mk();
      const va = new Vault(other);
      const cfg = path.join(dir, 'vpn-config.json');
      const body = JSON.stringify({ uriEncrypted: va.encrypt(`vless://${UUID}@127.0.0.1:1?encryption=none&security=none&type=tcp#x`), sysProxy: false });
      fs.writeFileSync(cfg, body, 'utf8');
      setActiveVault(new Vault(dir)); // 换成另一把主钥
      initVpn(dir);
      assert.equal(fs.readFileSync(cfg, 'utf8'), body, '解不开时文件必须逐字符未变（绝不清空用户配置）');
      assert.ok(vpnStatus().lastError?.includes('解不开'), `必须如实告知解不开，实际：${vpnStatus().lastError}`);
    }
  } finally {
    delete process.env.OWLAGENT_VPN_NO_AUTOSYS;
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});
