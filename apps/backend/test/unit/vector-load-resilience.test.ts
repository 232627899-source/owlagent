// 知识库向量索引载入容错（2026-09-15 优化盘点·第一批）：一份向量文件读不出来，绝不连累别的工作区、绝不被拿去覆盖。
//   老写法一个 try 包住整个载入循环——读坏一份，排在后面的全没载入却已标成「载入完成」，
//   这些工作区下次增量建索引，就把盘上完整的向量盖成只剩新条目（语义检索悄悄失效、云端嵌入还得重花钱重算）。
// 末尾几条：几条一起建不能互相盖掉；大条目建到一半就退出的，重启后要认得出它没建完，旧版留下的也要认得出；
//   建的途中条目删了、智能检索关了，要停下，删掉的不能又写回硬盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as vecCore from '../../src/knowledge/vector-core.js';
import { setLocalEmbedVia } from '../../src/knowledge/embedder.js';
import { KnowledgeVectorIndex } from '../../src/knowledge/vector-store.js';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-vecload-'));
}
function vecB64(vals: number[]): string {
  return Buffer.from(new Float32Array(vals).buffer).toString('base64');
}
function fileFor(root: string, username: string): string {
  return path.join(root, 'knowledge-vectors', `${Buffer.from(username).toString('base64url')}.json`);
}
/** 旧版写的向量文件：没有 partial 那一项。 */
function writeUser(root: string, username: string, entryIds: string[]): string {
  const f = fileFor(root, username);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ sig: 'local:test', chunks: entryIds.map((e) => ({ e, t: `${e} 的正文`, v: vecB64([1, 0, 0, 0]) })) }));
  return f;
}
/** 从盘上重新载入一份（全新运行态）看某工作区存着哪些条目——走产品自己的载入逻辑，不在测试里读文件内容。 */
function storedIds(root: string, username: string): string[] {
  const fresh = vecCore.createState(root);
  vecCore.ensureLoaded(fresh);
  return (vecCore.indexedEntryIds(fresh, username) ?? []).sort();
}
/** 切出来 300 块的正文：多于 256 块，要分两次存。 */
const LONG = Array.from({ length: 300 }, (_, i) => `第${i}段${'字'.repeat(380)}`).join('\n\n');
/** 让某一份文件在读取时抛 EBUSY（模拟杀毒/同步软件正占用它）；返回还原函数（finally 里必调）。 */
function lockRead(target: string): () => void {
  const orig = fs.readFileSync;
  const want = path.resolve(target);
  Object.defineProperty(fs, 'readFileSync', {
    configurable: true,
    writable: true,
    value: function (...args: unknown[]) {
      if (typeof args[0] === 'string' && path.resolve(args[0]) === want) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${want}'`), { code: 'EBUSY' });
      }
      return Reflect.apply(orig, fs, args);
    },
  });
  return () => {
    Object.defineProperty(fs, 'readFileSync', { configurable: true, writable: true, value: orig });
  };
}

test('一份向量文件读不出来：别的工作区照常载入（不管它排在读目录的第几个）', () => {
  const root = tmpRoot();
  // Bob 的文件名在大小写敏感/不敏感两种排序里都夹在中间——前后各有一个健康的工作区
  const fBob = writeUser(root, 'Bob', ['b1', 'b2']);
  writeUser(root, 'Alice', ['a1']);
  writeUser(root, 'zed', ['z1']);
  const unlock = lockRead(fBob);
  try {
    const st = vecCore.createState(root);
    vecCore.ensureLoaded(st);
    assert.equal(vecCore.chunkCount(st, 'Alice'), 1, '排在它前面的照常载入');
    assert.equal(vecCore.chunkCount(st, 'zed'), 1, '排在它后面的也照常载入（老写法这里是 0）');
    assert.equal(st.unreadable.has('Bob'), true, '读不出来的那个进暂停名单');
  } finally {
    unlock();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('读不出来期间绝不改写它的向量文件；放开后先补读、再照常改，旧向量一块不丢', async () => {
  const root = tmpRoot();
  const fBob = writeUser(root, 'Bob', ['b1', 'b2']);
  const before = fs.statSync(fBob);
  let unlock: (() => void) | null = lockRead(fBob);
  try {
    const st = vecCore.createState(root);
    vecCore.ensureLoaded(st);
    vecCore.removeEntry(st, 'Bob', 'b1');
    vecCore.removeEntries(st, 'Bob', ['b2']);
    await assert.rejects(
      vecCore.indexEntry(st, 'Bob', 'b9', '新条目的正文'),
      new RegExp(vecCore.VEC_FILE_UNREADABLE),
      '增量建索引必须如实拒绝（绝不拿只含新条目的一份去覆盖）',
    );
    const mid = fs.statSync(fBob);
    assert.equal(mid.size, before.size, '文件一字节没变');
    assert.equal(mid.mtimeMs, before.mtimeMs, '文件没被改写过');
    unlock();
    unlock = null;
    vecCore.removeEntry(st, 'Bob', 'b1'); // 放开后：先补读，再只删这一条
    assert.deepEqual(storedIds(root, 'Bob'), ['b2'], '补读成功后照常改：删掉 b1，b2 原样留着');
    assert.equal(st.unreadable.has('Bob'), false, '补读成功即撤出暂停名单');
  } finally {
    if (unlock) unlock();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('已损坏的向量文件：按空索引处理、别的工作区照常，而且不会每问一次就再留一份证', () => {
  const root = tmpRoot();
  writeUser(root, 'Alice', ['a1']);
  const fCarol = fileFor(root, 'Carol');
  fs.writeFileSync(fCarol, '{ 这不是 JSON');
  try {
    const st = vecCore.createState(root);
    vecCore.ensureLoaded(st);
    assert.equal(vecCore.chunkCount(st, 'Alice'), 1, '损坏的那份不连累别人');
    assert.equal(st.unreadable.has('Carol'), false, '损坏≠暂时读不出：不进暂停名单（原文件里的向量本就救不回，照常可重建）');
    assert.equal(vecCore.hasVectors(st, 'Carol'), false);
    assert.equal(vecCore.chunkCount(st, 'Carol'), 0);
    assert.equal(vecCore.chunkCount(st, 'Carol'), 0);
    const proofs = fs.readdirSync(path.dirname(fCarol)).filter((n) => n.includes('.corrupt-'));
    assert.equal(proofs.length, 1, '损坏件原样留证一份；之后反复问也不再重复留证');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('热重载读失败：丢掉恢复前的旧内存态并暂停写入（绝不拿旧数据盖掉刚换进来的文件）', () => {
  const root = tmpRoot();
  const fDan = writeUser(root, 'Dan', ['d1', 'd2']);
  let unlock: (() => void) | null = null;
  try {
    const st = vecCore.createState(root);
    vecCore.ensureLoaded(st);
    assert.equal(vecCore.chunkCount(st, 'Dan'), 2);
    // 一键恢复把 Dan 的文件换成了新的一份（只有 d3），偏偏热重载那一刻文件正被占用
    fs.writeFileSync(fDan, JSON.stringify({ sig: 'local:test', chunks: [{ e: 'd3', t: 'd3 的正文', v: vecB64([0, 1, 0, 0]) }] }));
    unlock = lockRead(fDan);
    assert.equal(vecCore.reloadUser(st, 'Dan'), -1, '读失败如实回 -1');
    vecCore.removeEntry(st, 'Dan', 'd1'); // 旧内存态若还留着，这里会把 d2 写回去、盖掉 d3
    unlock();
    unlock = null;
    assert.deepEqual(storedIds(root, 'Dan'), ['d3'], '换进来的新文件原样在');
    assert.equal(vecCore.chunkCount(st, 'Dan'), 1, '放开后补读到的是新文件');
  } finally {
    if (unlock) unlock();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('几条一起建索引：都留得下，先建好的不会被后写完的盖掉', async (t) => {
  const root = tmpRoot();
  t.after(() => { setLocalEmbedVia(null); fs.rmSync(root, { recursive: true, force: true }); });
  setLocalEmbedVia(async (texts) => { await new Promise((r) => setTimeout(r, 10)); return texts.map(() => new Float32Array([1, 0])); });
  const st = vecCore.createState(root);
  await Promise.all(['一', '二', '三'].map((id) => vecCore.indexEntry(st, 'Eve', id, `${id} 的正文`)));
  assert.deepEqual(storedIds(root, 'Eve'), ['一', '三', '二']);
});

test('大条目建到一半就退出：重启后不能当成建好了，补建完才算；已有的块照样留着', async (t) => {
  const root = tmpRoot();
  t.after(() => { setLocalEmbedVia(null); fs.rmSync(root, { recursive: true, force: true }); });
  let calls = 0;
  setLocalEmbedVia(async (texts) => { calls += 1; if (calls === 3) throw new Error('这时退出了'); return texts.map(() => new Float32Array([1, 0])); });
  const st = vecCore.createState(root);
  await vecCore.indexEntry(st, 'Eve', '短', '短的正文');
  await assert.rejects(vecCore.indexEntry(st, 'Eve', '长', LONG), /这时退出了/);
  assert.deepEqual(storedIds(root, 'Eve'), ['短']);

  const again = vecCore.createState(root);
  vecCore.ensureLoaded(again);
  assert.equal(vecCore.chunkCount(again, 'Eve'), 257);
  await vecCore.indexEntry(again, 'Eve', '又一条', '别的正文');
  assert.deepEqual(storedIds(root, 'Eve'), ['又一条', '短'], '建了别的条目，也不能忘了它没建完');
  await vecCore.indexEntry(again, 'Eve', '长', LONG);
  assert.deepEqual(storedIds(root, 'Eve'), ['又一条', '短', '长']);
});

test('旧版留下的向量文件：停在半路的条目认得出来；碰巧也是这个块数的，重建一次就不再当成没建完', async (t) => {
  const root = tmpRoot();
  t.after(() => { setLocalEmbedVia(null); fs.rmSync(root, { recursive: true, force: true }); });
  setLocalEmbedVia(async (texts) => texts.map(() => new Float32Array([1, 0])));
  const blocks = (id: string, n: number): string[] => Array.from({ length: n }, () => id);
  writeUser(root, 'Old', [...blocks('停在半路', 256), ...blocks('停在第二段后', 512), ...blocks('建完的', 300), ...blocks('短的', 3)]);
  assert.deepEqual(storedIds(root, 'Old'), ['建完的', '短的']);

  const st = vecCore.createState(root);
  const exact = Array.from({ length: 256 }, (_, i) => `第${i}段${'字'.repeat(380)}`).join('\n\n');
  await vecCore.indexEntry(st, 'New', '正好', exact);
  assert.equal(vecCore.chunkCount(st, 'New'), 256);
  assert.deepEqual(storedIds(root, 'New'), ['正好']);
});

test('建到一半条目删了、智能检索关了 → 停下不再调模型，删掉的不会又写回硬盘；别的条目途中删掉也不会复活', async (t) => {
  const root = tmpRoot();
  t.after(() => { setLocalEmbedVia(null); fs.rmSync(root, { recursive: true, force: true }); });
  const st = vecCore.createState(root);
  let calls = 0;
  let during = (): void => {};
  setLocalEmbedVia(async (texts) => { calls += 1; during(); return texts.map(() => new Float32Array([1, 0])); });
  /** 建一条，途中第一次等模型时做 what。返回这一条调了几次模型。 */
  const build = async (id: string, what: () => void): Promise<number> => {
    calls = 0;
    during = () => { during = () => {}; what(); };
    await vecCore.indexEntry(st, 'Eve', id, LONG);
    return calls;
  };
  await build('别的', () => {});
  assert.equal(await build('长', () => vecCore.removeEntry(st, 'Eve', '长')), 1);
  assert.deepEqual(storedIds(root, 'Eve'), ['别的']);
  assert.equal(await build('长', () => vecCore.removeEntries(st, 'Eve', ['别的'])), 2);
  assert.deepEqual(storedIds(root, 'Eve'), ['长']);
  assert.equal(await build('又一条', () => vecCore.clear(st, 'Eve')), 1);
  assert.equal(fs.existsSync(fileFor(root, 'Eve')), false, '关了智能检索，索引文件不能又建出来');
  assert.equal(await build('又一条', () => {}), 2, '重新打开后照常建');
});

test('建索引途中别的账号改名、导入交接包（内存整个清掉）→ 接着建完，盘上原有的也不丢；一键恢复、自己改名才停下', async (t) => {
  const root = tmpRoot();
  t.after(() => { setLocalEmbedVia(null); fs.rmSync(root, { recursive: true, force: true }); });
  const st = vecCore.createState(root);
  let calls = 0;
  let during = (): void => {};
  setLocalEmbedVia(async (texts) => { calls += 1; await new Promise((r) => setTimeout(r, 5)); during(); return texts.map(() => new Float32Array([1, 0])); });
  await vecCore.indexEntry(st, 'Eve', '别的', '短短一条');
  during = () => { during = () => {}; vecCore.invalidateAll(st); };
  await Promise.all([vecCore.indexEntry(st, 'Eve', '长', LONG), vecCore.indexEntry(st, 'Eve', '短', '也是短的')]);
  assert.deepEqual(storedIds(root, 'Eve'), ['别的', '短', '长']);
  during = () => { during = () => {}; vecCore.reloadUser(st, 'Eve'); };
  await vecCore.indexEntry(st, 'Eve', '再一条', LONG);
  assert.deepEqual(storedIds(root, 'Eve'), ['再一条', '别的', '短', '长']);

  for (const stop of [undefined, 'Eve']) {
    calls = 0;
    during = () => { during = () => {}; vecCore.stopBuilding(st, stop); vecCore.invalidateAll(st); };
    await vecCore.indexEntry(st, 'Eve', '过时的', LONG);
    assert.equal(calls, 1, '停下就不再调模型');
    assert.deepEqual(storedIds(root, 'Eve'), ['再一条', '别的', '短', '长']);
  }
});

test('云端向量模型限流，一条没建成 → 如实报错；不换主线程拿旧索引再建一遍，免得盖掉工作线程写好的', async (t) => {
  const root = tmpRoot();
  const hits: string[] = [];
  let limited = '';
  let at429 = async (): Promise<void> => {};
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const { input } = JSON.parse(raw) as { input: string[] };
      hits.push(...input);
      const no = Boolean(limited) && input.some((s) => s.includes(limited));
      if (no) await at429();
      res.writeHead(no ? 429 : 200, { 'Content-Type': 'application/json', 'Retry-After': '0' });
      res.end(JSON.stringify(no ? { error: { message: '太快了' } } : { data: input.map((_, index) => ({ index, embedding: [1, 2] })) }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const baseURL = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const index = new KnowledgeVectorIndex(root);
  t.after(async () => { await index.shutdownWorker(); srv.close(); fs.rmSync(root, { recursive: true, force: true }); });
  index.setEmbeddingResolver(() => ({ sig: 'remote:测试', remote: { baseURL, model: 'm' } }));
  for (const id of ['甲', '乙', '丙']) await index.indexEntry('Eve', id, `${id}的正文`);
  hits.length = 0;
  limited = '限流一';
  await assert.rejects(index.indexEntry('Eve', '限流一', '限流一的正文'), /太快了|429|限流/);
  assert.equal(hits.length, 5, '一次加四次重试，不再换主线程又来五次');
  for (const id of ['丁', '戊']) await index.indexEntry('Eve', id, `${id}的正文`);
  await index.removeEntry('Eve', '甲');
  limited = '限流二';
  await assert.rejects(index.indexEntry('Eve', '限流二', '限流二的正文'));
  assert.deepEqual(storedIds(root, 'Eve'), ['丁', '丙', '乙', '戊']);
  at429 = async () => { at429 = async () => {}; await index.clear('Eve'); };
  await index.indexEntry('Eve', '限流二', '限流二的正文').catch(() => {});
  assert.equal(fs.existsSync(fileFor(root, 'Eve')), false, '途中关掉智能检索，索引文件不能又写出来');
});
