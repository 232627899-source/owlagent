// 事实仓库·影子层（阶段1 第三刀·2026-08-23）行为测试：
// 修订链（实质变化才生新修订·旧版只读保留）/ 删除墓碑 / 幂等 / 重启重放 / 一次性回填 / 对账三类漂移。
import { test } from 'node:test';
import assert from 'node:assert';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { KnowledgeFactStore, contentFingerprint } from '../../src/knowledge/fact-store.js';

function mk() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-facts-'));
  const store = new KnowledgeStore(dir);
  const facts = new KnowledgeFactStore(dir);
  store.onFactEvent((ev) => facts.handle(ev));
  return { dir, store, facts, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('修订链：实质内容变化才生新修订、旧修订只读保留；元数据触碰不生新版', () => {
  const { store, facts, cleanup } = mk();
  try {
    const e = store.create('u', { title: '价目', content: '标准价 88 元。' } as never)!;
    let doc = facts.docOf(e.id)!;
    assert.equal(doc.revisions.length, 1, '入库即首版');
    assert.equal(doc.revisions[0].seq, 1);
    assert.equal(doc.revisions[0].fingerprint, contentFingerprint('标准价 88 元。'), '指纹=正文 sha256');
    // 改标题（元数据）→ 不生新修订；改正文 → 生第二版、首版仍在
    store.update('u', e.id, { title: '价目表' } as never);
    doc = facts.docOf(e.id)!;
    assert.equal(doc.revisions.length, 1, '只改标题不生新修订（§6.1 实质变化才生修订）');
    assert.equal(doc.title, '价目表', '元数据照常更新');
    store.update('u', e.id, { content: '标准价 99 元。' } as never);
    doc = facts.docOf(e.id)!;
    assert.equal(doc.revisions.length, 2, '正文变了生第二版');
    assert.equal(doc.revisions[0].fingerprint, contentFingerprint('标准价 88 元。'), '旧修订只读保留（可回指）');
    assert.equal(doc.revisions[1].fingerprint, contentFingerprint('标准价 99 元。'));
    const units = facts.unitsOf(e.id);
    assert.equal(units.length, 2, '每修订一知识单元');
    assert.equal(units[1].unitId, `${e.id}#r2`, '单元可稳定定位到「条目#第几版」');
  } finally {
    cleanup();
  }
});

test('删除＝墓碑：修订链完整保留；对账把「主库已删」如实反映（活文档不计入）', () => {
  const { store, facts, cleanup } = mk();
  try {
    const e = store.create('u', { title: '售后', content: '保修三年。' } as never)!;
    store.remove('u', e.id);
    const doc = facts.docOf(e.id)!;
    assert.ok(doc.deletedAt, '墓碑已立');
    assert.equal(doc.revisions.length, 1, '修订链保留（回收站/恢复的数据基础）');
    const rec = facts.reconcile(store);
    assert.deepEqual(rec.missingInFacts, [], '墓碑文档不算「主库有而影子无」');
    assert.deepEqual(rec.extraLiveDocs, [], '墓碑文档不算「影子活文档多余」——对账闭合');
    const st = facts.stats();
    assert.equal(st.deletedDocs, 1);
    assert.equal(st.liveDocs, 0);
  } finally {
    cleanup();
  }
});

test('批量导入裁决事件齐全：新增/都留→create、覆盖→update；重启重放状态一致', () => {
  const { dir, store, facts, cleanup } = mk();
  try {
    const e = store.create('u', { title: '报价', content: '每件 88 元。' } as never)!;
    store.importWithResolution('u', [
      { title: '报价', content: '每件 99 元。' }, // 同标题不同正文 → 覆盖
      { title: '新条目', content: '全新内容。' }, // 新增
    ], { default: 'overwrite' } as never);
    const doc = facts.docOf(e.id)!;
    assert.equal(doc.revisions.length, 2, '覆盖→第二版');
    assert.equal(doc.revisions[1].fingerprint, contentFingerprint('每件 99 元。'));
    const added = store.list('u').entries.find((x) => x.title === '新条目')!;
    assert.ok(facts.docOf(added.id), '新增条目有事实文档');
    // 重启重放：新实例从 JSONL 恢复，状态一致
    const facts2 = new KnowledgeFactStore(dir);
    const doc2 = facts2.docOf(e.id)!;
    assert.deepEqual(doc2.revisions, doc.revisions, '重启后修订链一致（事件溯源可恢复）');
    const rec = facts2.reconcile(store);
    assert.deepEqual(rec, { missingInFacts: [], extraLiveDocs: [], staleFingerprints: [] }, '重放后对账闭合');
  } finally {
    cleanup();
  }
});

test('一次性回填：影子层建立前的历史条目合成首版（origin=backfill）·幂等·对账闭合', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-facts-bf-'));
  try {
    const store = new KnowledgeStore(dir);
    const e1 = store.create('u', { title: '历史一', content: '老资料甲。' } as never)!;
    const e2 = store.create('u', { title: '历史二', content: '老资料乙。' } as never)!;
    const facts = new KnowledgeFactStore(dir); // 没接监听器——模拟「影子层后建」
    assert.equal(facts.stats().docs, 0);
    const recBefore = facts.reconcile(store);
    assert.equal(recBefore.missingInFacts.length, 2, '回填前对账如实报缺失（绝不静默）');
    const n = await facts.backfillFromStore(store);
    assert.equal(n, 2, '回填两条');
    assert.equal(facts.docOf(e1.id)!.revisions[0].origin, 'backfill', '回填版如实标注');
    assert.equal(await facts.backfillFromStore(store), 0, '再回填幂等（不翻倍）');
    assert.deepEqual(facts.reconcile(store), { missingInFacts: [], extraLiveDocs: [], staleFingerprints: [] }, '回填后对账闭合');
    assert.ok(e2 && facts.docOf(e2.id), '两条都在');
    assert.equal(new KnowledgeFactStore(dir).docOf(e1.id)?.revisions[0].origin, 'backfill', '重启后保留回填来源');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('对账能抓到指纹漂移：主库正文变了而影子没收到事件 → staleFingerprints 如实报出', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-facts-drift-'));
  try {
    const store = new KnowledgeStore(dir);
    const e = store.create('u', { title: '口径', content: '旧口径。' } as never)!;
    const facts = new KnowledgeFactStore(dir);
    await facts.backfillFromStore(store);
    assert.deepEqual(facts.reconcile(store).staleFingerprints, [], '回填后闭合');
    store.update('u', e.id, { content: '新口径。' } as never); // 没接监听器 → 影子收不到（模拟漂移）
    const rec = facts.reconcile(store);
    assert.deepEqual(rec.staleFingerprints, [e.id], '指纹漂移被对账如实抓出（绝不静默）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('影子层绝不连累主链：订阅方抛异常，知识写入照常成功', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-facts-iso-'));
  try {
    const store = new KnowledgeStore(dir);
    store.onFactEvent(() => {
      throw new Error('影子层炸了');
    });
    const e = store.create('u', { title: '不受影响', content: '主链照常。' } as never);
    assert.ok(e, '订阅方异常也不影响落库');
    assert.equal(store.list('u').entries.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('回填结果以成功写入的份数为准，失败时不报已回填，清除磁盘障碍后可重试', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-facts-io-'));
  try {
    const store = new KnowledgeStore(dir);
    const entry = store.create('u', { title: '资料', content: '出厂' })!;
    const facts = new KnowledgeFactStore(dir);
    const block = path.join(dir, 'knowledge-facts');
    fs.writeFileSync(block, '保留', 'utf8');
    const identity = () => {
      const { ino, size, mtimeNs } = fs.statSync(block, { bigint: true });
      return { ino, size, mtimeNs };
    };
    const before = identity();
    assert.equal(await facts.backfillFromStore(store), 0);
    assert.deepEqual(identity(), before, '不改写或替换原文件');
    assert.deepEqual(facts.reconcile(store).missingInFacts, [entry.id]);
    fs.unlinkSync(block);
    assert.equal(await facts.backfillFromStore(store), 1);
    assert.equal(new KnowledgeFactStore(dir).docOf(entry.id)?.revisions[0].origin, 'backfill');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('事实日志最后一行没有换行或写到一半时，下一次追加的整条记录重启后仍能重放', (t) => {
  const appends = t.mock.method(fs, 'appendFileSync');
  for (const tail of ['', '\n{"type":"ev","ev":']) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-facts-tail-'));
    try {
      const file = path.join(dir, 'knowledge-facts', 'events.ndjson');
      fs.mkdirSync(path.dirname(file));
      const ev = { kind: 'create' as const, username: 'u', entryId: 'first', at: 1, content: '甲' };
      const raw = JSON.stringify({ type: 'ev', ev }) + tail;
      fs.writeFileSync(file, raw);
      new KnowledgeFactStore(dir).handle({ ...ev, entryId: 'next', content: '乙' });
      const replayed = new KnowledgeFactStore(dir);
      assert.equal(replayed.stats().docs, 2);
      assert.equal(replayed.docOf('next')!.revisions[0].fingerprint, contentFingerprint('乙'));
      assert.equal(replayed.docOf('first')!.revisions[0].fingerprint, contentFingerprint('甲'));
      const writes = appends.mock.calls.filter(c => c.arguments[0] === file);
      assert.equal(writes.length, 1);
      const addition = String(writes[0].arguments[1]);
      assert.ok(addition.startsWith('\n'), '分隔前一条没有换行的记录');
      assert.equal(fs.statSync(file).size, Buffer.byteLength(raw + addition), '原始日志仍在');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('压实后的快照行不计入待压实的事件数，超过两千份文档后仍能增量追加', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-facts-limit-'));
  try {
    const file = path.join(dir, 'knowledge-facts', 'events.ndjson');
    fs.mkdirSync(path.dirname(file));
    const ev = { kind: 'create' as const, username: 'u', entryId: 'new', at: 1, content: '甲' };
    fs.writeFileSync(file, Array.from({ length: 2000 }, (_, i) =>
      JSON.stringify({ type: 'ev', ev: { ...ev, entryId: 'doc-' + i } }) + '\n').join(''));
    const renames = t.mock.method(fs, 'renameSync');
    const appends = t.mock.method(fs, 'appendFileSync');
    const snapshots = () => renames.mock.calls.filter(c => c.arguments[1] === file);
    const facts = new KnowledgeFactStore(dir);
    facts.handle(ev);
    assert.equal(snapshots().length, 1, '首次超过两千条必须生成快照');
    const compacted = fs.statSync(file).size;
    appends.mock.resetCalls();
    facts.handle({ ...ev, entryId: 'next' });
    new KnowledgeFactStore(dir).handle({ ...ev, entryId: 'reloaded' });
    assert.equal(snapshots().length, 1, '重启前后都不再重写快照');
    const writes = appends.mock.calls.filter(c => c.arguments[0] === file).map(c => String(c.arguments[1]));
    assert.deepEqual(writes.map(line => JSON.parse(line).ev.entryId), ['next', 'reloaded']);
    assert.equal(fs.statSync(file).size, compacted + Buffer.byteLength(writes.join('')));
    assert.equal(new KnowledgeFactStore(dir).stats().docs, 2003);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批量新增、裁决和删除按原有顺序写入，单条监听器仍逐条收到事件', (t) => {
  const { dir, store, facts, cleanup } = mk();
  try {
    const log = path.join(dir, 'knowledge-facts', 'events.ndjson');
    const calls = t.mock.method(fs, 'appendFileSync');
    const batches: number[] = [];
    store.onFactEvent(ev => facts.handle(ev), events => {
      batches.push(events.length);
      facts.handleBatch(events);
    });
    const created = store.createBatch('u', Array.from({ length: 205 }, (_, i) => ({ title: '资料 ' + i, content: '正文 ' + i })));
    assert.equal(created.length, 205);
    const writes = calls.mock.calls.filter(c => c.arguments[0] === log);
    assert.equal(writes.length, 2, '205 条短记录拆成两次有界追加');
    const rows = writes.map(c => String(c.arguments[1])).join('').trimEnd().split('\n').map(line => JSON.parse(line).ev.entryId);
    assert.deepEqual(rows, created.map(row => row.id));
    store.importWithResolution('u', [{ title: '资料 1', content: '修订' }, { title: '补录', content: '新内容' }], { default: 'overwrite' });
    assert.equal(store.removeMany('u', [created[7].id, created[8].id]), 2);
    assert.deepEqual(batches, [205, 2, 2]);
    const replayed = new KnowledgeFactStore(dir);
    assert.deepEqual(replayed.stats(), { spaces: 1, docs: 206, liveDocs: 204, deletedDocs: 2, revisions: 207 });
    assert.deepEqual(replayed.reconcile(store), { missingInFacts: [], extraLiveDocs: [], staleFingerprints: [] });
    const single: string[] = [];
    store.onFactEvent(ev => single.push(ev.entryId));
    const other = store.createBatch('v', [{ title: '甲', content: '甲' }, { title: '乙', content: '乙' }]);
    assert.deepEqual(single, other.map(e => e.id));
    assert.deepEqual(batches, [205, 2, 2], '换监听器后不再触发旧的批量回调');
  } finally {
    cleanup();
  }
});

test('回填跨分片时只记真正新增的文档，重新加载保留历史来源与原有的实时修订', async () => {
  const { dir, store, facts, cleanup } = mk();
  try {
    const ids = store.createBatch('u', Array.from({ length: 405 }, (_, i) => ({ title: '历史 ' + i, content: '记录 ' + i })));
    assert.equal(ids.length, 405);
    const file = path.join(dir, 'knowledge-facts', 'events.ndjson');
    const first = { kind: 'create', username: 'u', entryId: ids[0].id, content: ids[0].content, at: 1 };
    fs.writeFileSync(file, JSON.stringify({ type: 'ev', ev: first }) + '\nnull\n{}\n{"type":"ev","ev":{"kind":"remove","entryId":"bad","content":5}}\n');
    facts.reload();
    assert.equal(facts.stats().docs, 1);
    assert.equal(await facts.backfillFromStore(store), 404);
    facts.reload();
    assert.equal(facts.docOf(ids[0].id)?.revisions[0].origin, 'live');
    assert.equal(facts.docOf(ids[1].id)?.revisions[0].origin, 'backfill');
    assert.deepEqual(facts.reconcile(store), { missingInFacts: [], extraLiveDocs: [], staleFingerprints: [] });
    assert.equal(await facts.backfillFromStore(store), 0);
  } finally {
    cleanup();
  }
});
