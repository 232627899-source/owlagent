// 钉钉长连接的客户端心跳（2026-09-19·真机：本机代理软件开着虚拟网卡模式的那些天，钉钉通道每条连接都在连上后
//   60 秒左右被掐断——一天重连几百次，断开的空档里收不到消息。连接上一直没有动静，中间的代理当它闲置掐掉了；
//   官方开发包也带这种客户端心跳（主动发协议层 ping 帧），这里补上）。
// 真起一个假钉钉（Stream 建连接口 + WebSocket 服务）和一个「闲置 1.2 秒就掐线」的中转，钉死：
//   ①有心跳：中转一次没掐、全程只建过一次连接；钉钉自己发来的 ping 帧照常回 pong（换了连接实现，收发不受影响）；
//   ②同一个中转、心跳间隔拉到测试窗口之外：连接被掐——证明①里的中转真会掐闲置连接，①不是白过；连接一断，心跳定时器当场清掉；
//   ③服务端要求断开 → 重连后心跳照常接上；停掉通道当场清掉心跳定时器（不等连接关完），之后一下都不再发。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Vault } from '../../src/core/vault.js';
import { ChannelsStore } from '../../src/channels/store.js';
import { ChannelMessagesStore } from '../../src/channels/messages-store.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { DingtalkGateway } from '../../src/channels/dingtalk-gateway.js';
import { gatewayConnKey } from '../../src/channels/gateway-common.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPEN_URL = 'https://api.dingtalk.com/v1.0/gateway/connections/open';
const WK = 'admin';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`等了 ${ms} 毫秒还没等到：${what}`);
    await sleep(20);
  }
}

/** 从解析出来的 JSON 里按键取值（不做类型硬压）。 */
function field(o: unknown, k: string): unknown {
  return o !== null && typeof o === 'object' ? Reflect.get(o, k) : undefined;
}

/** 服务端→客户端的帧（按协议不掩码）。 */
function serverFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x80 | opcode, len]), payload]);
  const head = Buffer.alloc(4);
  head[0] = 0x80 | opcode;
  head[1] = 126;
  head.writeUInt16BE(len, 2);
  return Buffer.concat([head, payload]);
}

interface FakeDingtalk {
  port: number;
  /** connections：握手成功的连接数；pingsByConn：每条连接收到的协议层 ping 帧数；texts：收到的文本帧（ACK / pong 应答）。 */
  stats: { connections: number; pingsByConn: number[]; texts: string[] };
  pings(): number;
  sendText(text: string): void;
  close(): Promise<void>;
}

/** 假钉钉 WebSocket 服务：认标准握手、收客户端帧（掩码）、ping 回 pong、close 回 close。 */
async function startFakeDingtalk(): Promise<FakeDingtalk> {
  const stats = { connections: 0, pingsByConn: [] as number[], texts: [] as string[] };
  const sockets = new Set<net.Socket>();
  let latest: net.Socket | undefined;
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    const s = socket instanceof net.Socket ? socket : undefined;
    if (!s) return;
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key'] || '') + WS_GUID).digest('base64');
    s.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
    const idx = stats.connections;
    stats.connections += 1;
    stats.pingsByConn.push(0);
    sockets.add(s);
    latest = s;
    let buf = Buffer.alloc(0);
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const mask = masked ? buf.subarray(off, off + 4) : undefined;
        if (masked) off += 4;
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i % 4];
        buf = buf.subarray(off + len);
        if (opcode === 0x9) {
          stats.pingsByConn[idx] += 1;
          s.write(serverFrame(0xa, payload));
        } else if (opcode === 0x1) {
          stats.texts.push(payload.toString('utf8'));
        } else if (opcode === 0x8) {
          try {
            s.write(serverFrame(0x8, Buffer.alloc(0)));
          } catch {
            /* 已断 */
          }
          s.end();
        }
      }
    });
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    stats,
    pings: () => stats.pingsByConn.reduce((a, b) => a + b, 0),
    sendText: (text) => {
      if (!latest) throw new Error('还没有连接');
      latest.write(serverFrame(0x1, Buffer.from(text, 'utf8')));
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** 中转：两个方向都没动静超过 idleMs 就把两头直接掐断（模拟代理 / 路由器掐闲置连接）。 */
async function startIdleRelay(targetPort: number, idleMs: number): Promise<{ port: number; stats: { kills: number }; close(): Promise<void> }> {
  const stats = { kills: 0 };
  const open = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    open.add(client);
    open.add(upstream);
    let lastAt = Date.now();
    client.on('data', (d: Buffer) => {
      lastAt = Date.now();
      upstream.write(d);
    });
    upstream.on('data', (d: Buffer) => {
      lastAt = Date.now();
      client.write(d);
    });
    const watch = setInterval(() => {
      if (Date.now() - lastAt <= idleMs) return;
      stats.kills += 1;
      clearInterval(watch);
      client.resetAndDestroy();
      upstream.resetAndDestroy();
    }, 25);
    const end = () => {
      clearInterval(watch);
      client.destroy();
      upstream.destroy();
      open.delete(client);
      open.delete(upstream);
    };
    client.on('close', end);
    upstream.on('close', end);
    client.on('error', () => {});
    upstream.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of open) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** 建连接口桩：只接管钉钉 Stream 建连那一个网址，把接入点指到本机。 */
function stubOpenEndpoint(endpoint: string): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === OPEN_URL) {
      return new Response(JSON.stringify({ endpoint, ticket: 'tk-test' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return real(input, init);
  };
  return () => {
    globalThis.fetch = real;
  };
}

function makeGateway(appData: string, pingEveryMs: number) {
  const vault = new Vault(appData);
  const store = new ChannelsStore(appData, vault);
  const ch = store.create(WK, { platform: 'dingtalk', name: '测试钉钉', credentials: { clientId: 'dingtest0001', clientSecret: 'test-secret' } });
  if (!ch) throw new Error('建测试通道失败');
  class TestGateway extends DingtalkGateway {
    protected override keepaliveMs = pingEveryMs;
    /** 取这条通道的连接上下文（测试里看心跳定时器清没清）。 */
    ctxOf(channelId: string) {
      return this.conns.get(gatewayConnKey(WK, channelId));
    }
  }
  const gw = new TestGateway(store, {
    modelStore: new ModelStore(appData, vault),
    memory: new MemoryStore(appData),
    knowledge: new KnowledgeStore(appData),
    personas: new PersonaStore(appData),
    messages: new ChannelMessagesStore(appData),
  });
  return { gw, channelId: ch.id };
}

test('①有心跳：闲置就掐线的中转掐不断它——中转一次没掐、全程一条连接；钉钉自己发来的 ping 帧照常回 pong', async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-dd-keepalive-'));
  const fake = await startFakeDingtalk();
  const relay = await startIdleRelay(fake.port, 1200);
  const restore = stubOpenEndpoint(`ws://127.0.0.1:${relay.port}/connect`);
  const { gw, channelId } = makeGateway(appData, 150);
  try {
    gw.startLoop(WK, channelId);
    await waitFor(() => gw.isLive(WK, channelId), 5000, '连上假钉钉');
    await sleep(3000); // 中转 1.2 秒没动静就掐：没有心跳的话，这三秒里早该被掐两回了
    assert.equal(relay.stats.kills, 0, '中转一次也没掐（线路上一直有动静）');
    assert.equal(fake.stats.connections, 1, '全程只建过一次连接（没被掐、没重连）');
    assert.ok(gw.isLive(WK, channelId), '连接一直在');
    assert.ok(fake.pings() >= 12, `三秒里该有近二十次心跳，实收 ${fake.pings()} 次`);
    // 钉钉自己发来的 ping 帧（业务层）：照常原样回 pong——换了连接实现，收发都不受影响
    fake.sendText(JSON.stringify({ specVersion: '1.0', type: 'SYSTEM', headers: { topic: 'ping', messageId: 'm-ping-1', contentType: 'application/json' }, data: JSON.stringify({ opaque: 'op-1' }) }));
    await waitFor(() => fake.stats.texts.length > 0, 3000, '回 pong');
    const pong: unknown = JSON.parse(fake.stats.texts[0]);
    assert.equal(field(pong, 'code'), 200);
    assert.equal(field(field(pong, 'headers'), 'messageId'), 'm-ping-1', 'pong 回填同一个消息编号');
    assert.deepEqual(JSON.parse(String(field(pong, 'data'))), { opaque: 'op-1' }, 'pong 原样带回 opaque');
  } finally {
    gw.stop();
    restore();
    await relay.close();
    await fake.close();
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test('②同一个中转、心跳间隔拉到测试窗口之外：连接被掐（证明①里的中转真会掐闲置连接）；连接一断心跳定时器当场清掉', async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-dd-keepalive-'));
  const fake = await startFakeDingtalk();
  const relay = await startIdleRelay(fake.port, 1200);
  const restore = stubOpenEndpoint(`ws://127.0.0.1:${relay.port}/connect`);
  const { gw, channelId } = makeGateway(appData, 60_000);
  try {
    gw.startLoop(WK, channelId);
    await waitFor(() => gw.isLive(WK, channelId), 5000, '连上假钉钉');
    await waitFor(() => relay.stats.kills >= 1, 4000, '中转掐掉闲置连接');
    await waitFor(() => !gw.isLive(WK, channelId), 3000, '网关察觉连接被掐');
    assert.equal(fake.pings(), 0, '这段时间一次心跳也没发');
    assert.ok(relay.stats.kills >= 1, '没有心跳的连接被中转掐掉了');
    assert.equal(gw.ctxOf(channelId)?.pingTimer, undefined, '连接断了，心跳定时器随之清掉（不等重连）');
  } finally {
    gw.stop();
    restore();
    await relay.close();
    await fake.close();
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test('③服务端要求断开 → 重连后心跳照常接上；停掉通道当场清掉心跳定时器，之后一下都不再发', async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-dd-keepalive-'));
  const fake = await startFakeDingtalk();
  const restore = stubOpenEndpoint(`ws://127.0.0.1:${fake.port}/connect`);
  const { gw, channelId } = makeGateway(appData, 150);
  try {
    gw.startLoop(WK, channelId);
    await waitFor(() => gw.isLive(WK, channelId), 5000, '连上假钉钉');
    await waitFor(() => fake.stats.pingsByConn[0] >= 2, 3000, '第一条连接上有心跳');
    // 钉钉定时要求断开（真机约 12 小时一次）：网关关掉旧连接、退避后建新连接
    fake.sendText(JSON.stringify({ specVersion: '1.0', type: 'SYSTEM', headers: { topic: 'disconnect', messageId: 'm-dc-1' }, data: '{}' }));
    await waitFor(() => fake.stats.connections === 2 && gw.isLive(WK, channelId), 10_000, '断开后重连上');
    await waitFor(() => fake.stats.pingsByConn[1] >= 3, 3000, '新连接上心跳照常接上');
    const ctx = gw.ctxOf(channelId);
    assert.ok(ctx?.pingTimer, '在连时有心跳定时器');
    gw.stop();
    assert.equal(ctx?.pingTimer, undefined, '停连接当场就清掉心跳定时器并置空（不等连接关完——对面没了的时候，关连接可能迟迟收不了尾）');
    await sleep(100); // 停之前刚发出去的那一下可能还在路上
    const settled = fake.pings();
    await sleep(600);
    assert.equal(fake.pings(), settled, '停掉之后一下都不再发');
    assert.ok(!gw.isLive(WK, channelId), '通道已停');
  } finally {
    gw.stop();
    restore();
    await fake.close();
    fs.rmSync(appData, { recursive: true, force: true });
  }
});
