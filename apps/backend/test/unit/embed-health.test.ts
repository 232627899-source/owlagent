import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  parseMaxBatch,
  healthOf,
  cooledDown,
  batchOf,
  noteFail,
  noteOk,
  _resetForTest,
  EMBED_COOLDOWN_MS,
} from '../../src/knowledge/embed-health.js';
import { embedRemote, embedWith, REMOTE_EMBED_BATCH, REMOTE_EMBED_BUILD_RETRIES, type KbEmbedding } from '../../src/knowledge/embedder.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { createKnowledgeRouter } from '../../src/knowledge/routes.js';
import type { KnowledgeVectorIndex } from '../../src/knowledge/vector-store.js';
import { embedHealthText } from '../../../frontend/src/utils/vecstatus.js';

/**
 * T117 云端嵌入源健康表：永久错记云端原话 + 冷却（交互查询立刻回落、**后台建索引照旧真发**）、
 * 400「max N, got M」自适应缩批（总条数一条不少）、到点半开 1 次探测、换源即刻重试。
 * 全部走**真 HTTP**（本机临时服务器）——请求计数是真的，绝不靠打桩自说自话。
 */

interface Stub {
  url: string;
  /** 收到的每一批（解析后的 input 数组）。 */
  batches: string[][];
  close: () => Promise<void>;
  /** 下一次怎么应答（每次请求都调一次）。 */
  reply: (input: string[]) => { status: number; body: unknown };
}

async function startStub(reply: (input: string[]) => { status: number; body: unknown }): Promise<Stub> {
  const stub: Partial<Stub> & { batches: string[][] } = { batches: [], reply };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += String(c)));
    req.on('end', () => {
      let input: string[] = [];
      try {
        input = (JSON.parse(raw) as { input?: string[] }).input || [];
      } catch {
        /* 解析不出就当空批 */
      }
      stub.batches.push(input);
      const r = (stub.reply as Stub['reply'])(input);
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  stub.url = `http://127.0.0.1:${port}`;
  stub.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return stub as Stub;
}

/** 一批 8 维假向量（够用即可；embedRemote 会逐条 L2 归一）。 */
const fakeEmbeddings = (input: string[]): unknown => ({
  data: input.map((_, i) => ({ index: i, embedding: [1, 0, 0, 0, 0, 0, 0, 0] })),
});

test('T117 parseMaxBatch：抠得出就用、抠不出必须回 null（绝不猜——猜错会白白把批变小、拖慢建索引）', () => {
  assert.equal(parseMaxBatch('input must have max 10, got 16'), 10);
  assert.equal(parseMaxBatch('Invalid request: maximum is 8, got 20'), 8);
  assert.equal(parseMaxBatch('Maximum batch size is 8'), 8);
  assert.equal(parseMaxBatch('rate limited, please retry later'), null);
  assert.equal(parseMaxBatch(''), null);
  // 「上限 4、实发 2」不是这类错（M 没超 N）→ 不许据此缩批
  assert.equal(parseMaxBatch('max 4, got 2'), null);
});

test('T117 自适应缩批：400「max 10, got 16」→ 当轮缩到 10 重发、按 sig 记住；★16 条一条不少全部嵌到', async () => {
  _resetForTest();
  const stub = await startStub((input) =>
    input.length > 10
      ? { status: 400, body: { error: { message: 'input must have max 10, got ' + input.length } } }
      : { status: 200, body: fakeEmbeddings(input) },
  );
  try {
    const remote = { baseURL: stub.url, model: 'emb-x' };
    const sig = `remote:${stub.url}#emb-x`;
    const texts = Array.from({ length: 16 }, (_, i) => `第 ${i} 段`);
    const vecs = await embedRemote(remote, texts, 20_000, 0);
    assert.equal(vecs.length, 16, '总条数一条不少（缩批只缩每批、分更多批照发——绝不因此少嵌一块）');
    assert.equal(stub.batches[0].length, 16, '第一批按默认上限发');
    assert.equal(stub.batches[1].length, 10, '被云端顶回来后当轮就缩到 10 重发');
    assert.equal(stub.batches[2].length, 6, '剩下的 6 条接着发完');
    assert.equal(batchOf(sig), 10, '云端自报的每批上限按 sig 记住（下次起手就用它）');
    assert.equal(healthOf(sig).ok, true, '缩批不是「源坏了」：绝不记冷却');
    // 记住之后再来一次：起手就是 10，不再白撞一次 400
    stub.batches.length = 0;
    await embedRemote(remote, texts, 20_000, 0);
    assert.deepEqual(stub.batches.map((b) => b.length), [10, 6], '记住上限后起手即缩批（不再白撞 400）');
  } finally {
    await stub.close();
  }
});

test('T117 永久错冷却：404 之后 20 条交互查询对该端点只打 1 次请求；★后台建索引照旧真发（铁律 0：绝不把「能建索引」变成「做不到＋一句提示」）', async () => {
  _resetForTest();
  const stub = await startStub(() => ({ status: 404, body: { error: { message: 'model not found: emb-typo' } } }));
  try {
    const emb: KbEmbedding = { sig: `remote:${stub.url}#emb-typo`, remote: { baseURL: stub.url, model: 'emb-typo' } };
    let firstErr = '';
    for (let i = 0; i < 20; i++) {
      // retries===0 ＝交互查询（技能匹配/记忆召回/知识库检索，三处本就 catch 回落关键词）
      await embedWith(emb, ['问一句'], 20_000).catch((e: Error) => {
        if (!firstErr) firstErr = e.message;
      });
    }
    assert.equal(stub.batches.length, 1, '20 条消息对坏端点只打 1 次请求（其余立刻回落关键词，不再每条白等一遍）');
    const h = healthOf(emb.sig);
    assert.equal(h.ok, false);
    assert.match(h.reason, /model not found/, '面板要看到**云端原话**，不是笼统一句「算不出向量」');
    assert.ok(h.until - Date.now() > 0 && h.until - Date.now() <= EMBED_COOLDOWN_MS, '冷却到点落在 (0, 10 分钟]');
    assert.match(firstErr, /远程嵌入失败/, '第一次仍如实抛真因（调用方照旧 catch 回落）');

    // ★铁律 0：同一冷却期内，后台建索引 / 换源重建 / 用户手点重试（retries>0）**照旧真发请求**
    await embedWith(emb, ['建索引的一块'], 60_000, REMOTE_EMBED_BUILD_RETRIES).catch(() => {});
    assert.equal(stub.batches.length, 2, '冷却绝不挡后台建索引：照旧真发（永久错不重试，故恰好 +1）');
  } finally {
    await stub.close();
  }
});

test('T117 半开与换源：冷却到点放 1 次探测（成功即清零）；换个模型名 sig 一变即刻重试、不等冷却', async () => {
  _resetForTest();
  let mode: 'bad' | 'good' = 'bad';
  const stub = await startStub((input) =>
    mode === 'bad'
      ? { status: 404, body: { error: { message: 'model not found' } } }
      : { status: 200, body: fakeEmbeddings(input) },
  );
  try {
    const emb: KbEmbedding = { sig: `remote:${stub.url}#emb-a`, remote: { baseURL: stub.url, model: 'emb-a' } };
    // 造一个「已经冷却满 10 分钟」的历史失败（把失败时刻放到过去，免得测试真等 10 分钟）
    noteFail(emb.sig, '远程嵌入失败：model not found', true, Date.now() - EMBED_COOLDOWN_MS - 1000);
    assert.equal(healthOf(emb.sig).ok, false);
    // 换个模型名（sig 变）→ 另一个源，压根不在冷却里
    assert.equal(cooledDown(`remote:${stub.url}#emb-b`), false, '换源即刻重试、不等冷却（健康按 sig 存）');

    mode = 'good';
    const v = await embedWith(emb, ['探一下'], 20_000);
    assert.equal(stub.batches.length, 1, '到点放行 1 次半开探测');
    assert.equal(v.length, 1);
    assert.equal(healthOf(emb.sig).ok, true, '探测成功即整条清零（模型一修好就回准）');
    assert.equal(healthOf(emb.sig).reason, '');
  } finally {
    await stub.close();
  }
});

test('T117 瞬时错不记冷却：429 限流只是抖动，绝不因此把这个源判死（下一条消息照旧真发）', async () => {
  _resetForTest();
  const stub = await startStub(() => ({ status: 429, body: { error: { message: 'rate limited' } } }));
  try {
    const emb: KbEmbedding = { sig: `remote:${stub.url}#emb-r`, remote: { baseURL: stub.url, model: 'emb-r' } };
    await embedWith(emb, ['一'], 20_000).catch(() => {});
    await embedWith(emb, ['二'], 20_000).catch(() => {});
    assert.equal(stub.batches.length, 2, '限流是瞬时错：不进冷却，后续照旧真发');
    assert.equal(healthOf(emb.sig).ok, true, '瞬时错绝不记账（免得一次限流就把源判死＝弱化能力）');
  } finally {
    await stub.close();
  }
});

test('T117 /vector/status 真跑生产路由：云端源不健康时带 embedHealth（云端原话 + cooldownUntil）；本地嵌入不带这段', async () => {
  _resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-embhealth-'));
  try {
    const store = new KnowledgeStore(dir);
    let mode: 'remote' | 'local' = 'remote';
    const sig = 'remote:https://api.example.com/v1#emb-typo';
    const stubVec = {
      chunkCount: async () => 3,
      status: async () => ({ status: 'ready', error: '' }),
      embeddingInfo: () => (mode === 'remote'
        ? { mode: 'remote', model: 'emb-typo', sig }
        : { mode: 'local', model: 'bge-small-zh', sig: 'local:x' }),
      reconcile: async () => ({ stale: false, rebuilding: false, failed: false }),
      warmup: async () => true,
    } as unknown as KnowledgeVectorIndex;
    const router = createKnowledgeRouter(store, stubVec);
    const stack = (router as unknown as {
      stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
    }).stack;
    const layer = stack.find((l) => l.route?.path === '/vector/status' && l.route.methods?.get);
    assert.ok(layer?.route, '应能找到 GET /vector/status');
    const handle = layer!.route!.stack[layer!.route!.stack.length - 1]!.handle;
    const auth = { username: 'u', workspaceKey: 'ws', role: 'admin', permissions: {} };
    const call = async (): Promise<{ embedHealth?: { ok: boolean; reason: string; cooldownUntil: number } }> => {
      let body: { embedHealth?: { ok: boolean; reason: string; cooldownUntil: number } } = {};
      await handle({}, { locals: { auth }, json: (o: unknown) => { body = o as typeof body; } }, () => {});
      return body;
    };

    noteFail(sig, '远程嵌入失败：model not found: emb-typo', true);
    const bad = await call();
    assert.ok(bad.embedHealth, '云端源必须带 embedHealth');
    assert.equal(bad.embedHealth!.ok, false);
    assert.match(bad.embedHealth!.reason, /model not found/, '带云端原话（面板照着原话就知道是模型名写错还是密钥不对）');
    assert.ok(bad.embedHealth!.cooldownUntil > Date.now(), '出口字段叫 cooldownUntil（内部 until 不漏到 API）');

    noteOk(sig);
    const good = await call();
    assert.equal(good.embedHealth!.ok, true, '修好即自动消失（不用重启、不用点任何按钮）');

    mode = 'local';
    const local = await call();
    assert.equal(local.embedHealth, undefined, '本地嵌入无从「失效」——不带这个字段，面板天然不显示');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T117 面板文案（前端纯函数）：如实说清「已回落关键词·功能不受影响」+ 云端原话 + 多久自动重试；健康时空串', () => {
  const s = embedHealthText({ ok: false, reason: 'model not found: emb-typo', cooldownUntil: Date.now() + 600_000 });
  assert.match(s, /model not found: emb-typo/, '必须带云端原话');
  assert.match(s, /关键词/, '必须如实说已自动回落关键词（功能不受影响）');
  assert.match(s, /分钟后自动重试/, '必须说清多久自动重试');
  assert.match(s, /换一个向量\(嵌入\)模型名可立刻重试/, '必须给一条用户自己就能做的路');
  assert.equal(embedHealthText(undefined), '', '没这段＝不显示');
  assert.equal(embedHealthText({ ok: true, reason: '', cooldownUntil: 0 }), '', '健康＝不显示');
});

test('T117 默认上限不变：REMOTE_EMBED_BATCH 仍是 16（缩批只在云端自报更小时发生，绝不无故变小）', () => {
  assert.equal(REMOTE_EMBED_BATCH, 16);
});

test('多模态嵌入逐片提交，不能把不同片段融合成一条向量', async t => {
  const server = await startStub(() => ({ status: 200, body: { data: { embedding: [3, 4] } } }));
  t.after(server.close);
  for (const model of ['doubao-embedding-vision-251215', 'kinfra-vl-embedding-2b']) {
    const vectors = await embedRemote({ baseURL: server.url + '/', model }, ['物料', '交期']);
    assert.equal(vectors.length, 2);
    assert.ok(Math.abs(vectors[0][0] - 0.6) < 1e-6);
    assert.deepEqual(server.batches.slice(-2), [[{ type: 'text', text: '物料' }], [{ type: 'text', text: '交期' }]]);
  }
});

test('16 条 4096 维向量不截断，逆序返回仍正确对齐', async t => {
  const server = await startStub(input => ({ status: 200, body: { data: input.map((_, index) => {
    const embedding = Array(4096).fill(0.00023562);
    embedding[index] = 1;
    return { index, embedding };
  }).reverse() } }));
  t.after(server.close);
  const output = await embedRemote({ baseURL: server.url, model: 'kinfra-text-embedding-4b' },
    Array.from({ length: 16 }, (_, i) => String(i)));
  assert.equal(output.length, 16);
  assert.equal(server.batches.length, 1);
  output.forEach((v, i) => { assert.equal(v.length, 4096); assert.ok(v[i] > .99); });
});

test('拒绝无效向量、重复序号、错乱维数和只有 HTTP 200 的空结果', async t => {
  const cases = [
    [], [{ embedding: [0, 0] }, { embedding: [0, 0] }],
    [{ embedding: [null, 1] }, { embedding: [1, 2] }],
    [{ index: 0, embedding: [1, 2] }, { index: 0, embedding: [2, 1] }],
    [{ index: -1, embedding: [1, 2] }, { index: 1, embedding: [2, 1] }],
    [{ embedding: [1] }, { embedding: [1, 2] }],
  ];
  const server = await startStub(() => ({ status: 200, body: { data: cases.shift() } }));
  t.after(server.close);
  for (let n = cases.length; n; n--) {
    await assert.rejects(embedRemote({ baseURL: server.url, model: 'embedding' }, ['a', 'b']), /远程嵌入/);
  }
});
