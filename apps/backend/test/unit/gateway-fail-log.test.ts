// 官方长连接通道（企微/钉钉/飞书）断线时的日志降噪（2026-09-19·真机：代理软件把企微连接拦坏的 5 个多小时里，
//   日志写了 1300 行同一句话——每失败一次记两行、两个通道每分钟 4 行。断线在界面上早有红标与收件箱提醒，
//   日志再刷一遍只是噪声，还把真正该看的东西淹了。个人微信 2026-09-18 已收敛，这三家当时漏了）。
// 本文件钉死（全程离线、只连本机的假服务/关着的端口）：
//   ①判定本身：首条必记 → 之后每 N 次记一条（带累计数） → 连上清零并给一句「此前连续失败 N 次后自愈」；
//     计数跨重连累计（个人微信踩过的坑：计数每轮清零＝条条「第 1 次」、「已恢复」从没记上）；
//   ②真网关（钉钉）：连不上时接住真写出的日志——4 次失败只记第 1、第 3 条（本例每 3 次记一条），
//     第 2、4 次不记；随后真连上假钉钉，那条「已连接」带上「（此前连续失败 4 次后自愈）」。
import { test, mock } from 'node:test';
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
import {
  bumpGatewayFailure,
  clearGatewayFailure,
  failStreakNote,
  recoveredNote,
  gatewayConnKey,
  GATEWAY_FAIL_LOG_EVERY,
  type GatewayConnCtx,
} from '../../src/channels/gateway-common.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPEN_URL = 'https://api.dingtalk.com/v1.0/gateway/connections/open';
const WK = 'admin';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`等了 ${ms} 毫秒还没等到：${what}`);
    await sleep(10);
  }
}

test('①判定：首条必记、之后每 N 次记一条；连上清零并报「此前连续失败 N 次后自愈」；计数跨重连累计', () => {
  const ctx: GatewayConnCtx = { workspaceKey: WK, channelId: 'ch-1', stopped: false };
  const logged: number[] = [];
  for (let i = 0; i < 25; i++) {
    const f = bumpGatewayFailure(ctx);
    if (f.log) logged.push(f.streak);
  }
  assert.deepEqual(logged, [1, GATEWAY_FAIL_LOG_EVERY], '25 次连续失败只记第 1、第 20 条');
  assert.equal(ctx.failStreak, 25, '计数一路累加（不是每次重连从头数）');
  assert.match(failStreakNote(20), /持续失败中/, '第 2 条起说清还在继续失败');
  assert.equal(failStreakNote(1), '', '首条不带「持续失败中」尾注');
  // 连上：清零 + 给一句自愈
  assert.equal(clearGatewayFailure(ctx), 25, '连上时拿得到此前连续失败了多少次');
  assert.equal(ctx.failStreak, 0);
  assert.match(recoveredNote(25), /此前连续失败 25 次后自愈/);
  assert.equal(recoveredNote(clearGatewayFailure(ctx)), '', '本来就好好的连接：那条日志一个字不变');
  // 清零之后再失败：又从第 1 条记起
  assert.deepEqual(bumpGatewayFailure(ctx), { log: true, streak: 1 });
  // 每 N 次可调（网关按 failLogEvery 传）
  const c2: GatewayConnCtx = { workspaceKey: WK, channelId: 'ch-2', stopped: false };
  const small: number[] = [];
  for (let i = 0; i < 7; i++) {
    const f = bumpGatewayFailure(c2, 3);
    if (f.log) small.push(f.streak);
  }
  assert.deepEqual(small, [1, 3, 6], '每 3 次记一条');
});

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

/** 假钉钉长连接服务：只做握手（连上即算「已连接」），不推消息。 */
async function startFakeDingtalk(): Promise<{ port: number; close: () => Promise<void> }> {
  const open = new Set<import('node:stream').Duplex>(); // upgrade 事件给的是 Duplex（不拿类型断言硬压成 Socket）
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  server.on('upgrade', (req, socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', () => { /* 客户端的心跳/回执：收下即可 */ });
    socket.write(serverFrame(0x9, Buffer.alloc(0))); // 先探一下活
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () => new Promise<void>((resolve) => { for (const s of open) s.destroy(); server.close(() => resolve()); }),
  };
}

/** 建连接口桩：只接管钉钉那一个网址，把接入点指到给定地址（可中途换）。 */
function stubOpenEndpoint(endpoint: () => string): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === OPEN_URL) {
      return new Response(JSON.stringify({ endpoint: endpoint(), ticket: 'tk-test' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return real(input, init);
  };
  return () => { globalThis.fetch = real; };
}

/** 一个关着的端口（连上去必被拒）：用来造「连不上」。 */
async function deadPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

test('②真网关（钉钉）：连不上时只记第 1、第 3 条（本例每 3 次记一条），连上那条带「此前连续失败 4 次后自愈」', async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-gw-faillog-'));
  const fake = await startFakeDingtalk();
  const dead = await deadPort();
  let endpoint = `ws://127.0.0.1:${dead}/connect`;
  const restore = stubOpenEndpoint(() => endpoint);
  const vault = new Vault(appData);
  const store = new ChannelsStore(appData, vault);
  const ch = store.create(WK, { platform: 'dingtalk', name: '测试钉钉', credentials: { clientId: 'dingtest0001', clientSecret: 'test-secret' } });
  if (!ch) throw new Error('建测试通道失败');
  class TestGateway extends DingtalkGateway {
    protected override failLogEvery = 3;
    /** 直接建一次连（不等退避定时器，好在秒级窗口里连着失败几次）。 */
    async connectOnce(channelId: string): Promise<void> {
      const key = gatewayConnKey(WK, channelId);
      let ctx = this.conns.get(key);
      if (!ctx) { ctx = this.makeCtx(WK, channelId); this.conns.set(key, ctx); }
      await this.connect(ctx);
    }
    streakOf(channelId: string): number {
      return this.conns.get(gatewayConnKey(WK, channelId))?.failStreak ?? -1;
    }
  }
  const gw = new TestGateway(store, {
    modelStore: new ModelStore(appData, vault),
    memory: new MemoryStore(appData),
    knowledge: new KnowledgeStore(appData),
    personas: new PersonaStore(appData),
    messages: new ChannelMessagesStore(appData),
  });
  const lines: string[] = [];
  // 接住日志的同时**原样转出去（连写完回调一起）**：测试框架自己汇报结果也走 stdout，
  //   吞掉或漏传回调，同一文件里别的用例就会「查无此例」（本文件真踩过：丢了回调那一版，前面的用例整条不见）。
  const realErr = process.stderr.write.bind(process.stderr);
  const realOut = process.stdout.write.bind(process.stdout);
  type WriteArgs = Parameters<typeof process.stdout.write>;
  const errMock = mock.method(process.stderr, 'write', (...args: WriteArgs) => { lines.push(String(args[0])); return realErr(...args); });
  const outMock = mock.method(process.stdout, 'write', (...args: WriteArgs) => { lines.push(String(args[0])); return realOut(...args); });
  try {
    for (let i = 1; i <= 4; i++) {
      await gw.connectOnce(ch.id);
      await waitFor(() => gw.streakOf(ch.id) >= i, 5000, `第 ${i} 次连不上被记下`);
    }
    endpoint = `ws://127.0.0.1:${fake.port}/connect`; // 网络恢复：接入点指回假钉钉
    await gw.connectOnce(ch.id);
    await waitFor(() => gw.isLive(WK, ch.id), 5000, '连上假钉钉');
  } finally {
    errMock.mock.restore();
    outMock.mock.restore();
    gw.stop();
    restore();
    await fake.close();
    fs.rmSync(appData, { recursive: true, force: true, maxRetries: 5 });
  }
  const warns = lines.filter((l) => l.includes('钉钉通道连接出错'));
  assert.equal(warns.length, 2, `连着失败 4 次只记两条（实际 ${warns.length} 条）：${warns.join(' | ')}`);
  assert.match(warns[0], /接入点=127\.0\.0\.1:\d+ 详情=没连上/, '首条说清是哪台接入服务器、连都没连上（系统层给不出原因时也不许只写一句「出错了」）');
  assert.ok(!warns[0].includes('持续失败中'), '首条不带「持续失败中」尾注');
  assert.match(warns[1], /已连续 3 次/, '第二条报累计数');
  const ok = lines.filter((l) => l.includes('钉钉通道已连接'));
  assert.equal(ok.length, 1, '真连上记一条');
  assert.match(ok[0], /此前连续失败 4 次后自愈/, '连上那条说清此前断了多少次');
});
