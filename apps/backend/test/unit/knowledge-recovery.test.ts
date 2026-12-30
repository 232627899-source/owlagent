// 恢复演练（《知识库能力升级与优化方案》工作包八·§12.3 恢复场景/§13.3「需通过演练验证，不能只写在文档」）：
// ① 派生索引损坏/删除 → 按事实源（主库条目）重建，检索恢复（恢复点：索引可重建、绝不作唯一副本）；
// ② 事实日志尾部损坏（半写崩溃）→ 重放救回完整前缀（修订链不丢）；
// ③ 事实日志全丢 → 一次性回填重建首版、对账闭合（如实标注：旧修订历史不可恢复，绝不假装还在）。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { KnowledgeFactStore } from '../../src/knowledge/fact-store.js';
import * as vecCore from '../../src/knowledge/vector-core.js';
import type { KbEmbedding } from '../../src/knowledge/embedder.js';

/** 本地桩嵌入服务（8 维·按关键词定向，离线确定性）：退换→v0、发货→v1、其余→v2。 */
async function withStubEmbed(fn: (emb: KbEmbedding) => Promise<void>): Promise<void> {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body) as { input: string[] };
      const mk = (t: string) => {
        const v = new Array<number>(8).fill(0);
        if (t.includes('退换')) v[0] = 3;
        else if (t.includes('发货')) v[1] = 3;
        else v[2] = 3;
        return v;
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: parsed.input.map((t, i) => ({ index: i, embedding: mk(t) })) }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    await fn({ sig: `remote:${base}#stub-embed`, remote: { baseURL: base, apiKey: 'SK-DRILL', model: 'stub-embed' } });
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
}

test('演练① 派生索引整目录删除 → 按事实源重建后语义检索恢复（§12.3 索引损坏场景）', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-drill-idx-'));
  try {
    await withStubEmbed(async (emb) => {
      const kb = new KnowledgeStore(dir);
      const e1 = kb.create('u', { title: '退换货标准', content: '七天无理由退换货。' } as never)!;
      const e2 = kb.create('u', { title: '发货时效', content: '48 小时内发货。' } as never)!;
      let state = vecCore.createState(dir);
      await vecCore.indexEntry(state, 'u', e1.id, e1.content, emb);
      await vecCore.indexEntry(state, 'u', e2.id, e2.content, emb);
      assert.equal((await vecCore.search(state, 'u', '退换货政策', 4, emb))[0].entryId, e1.id, '建索引后语义命中');
      // 灾难：派生索引整目录删除
      fs.rmSync(path.join(dir, 'knowledge-vectors'), { recursive: true, force: true });
      state = vecCore.createState(dir); // 重启重来
      assert.equal(await vecCore.hasVectors(state, 'u', emb), false, '索引确已丢失（演练前提）');
      // 恢复：按事实源（主库条目仍在）逐条重建
      for (const e of kb.list('u').entries) await vecCore.indexEntry(state, 'u', e.id, e.content, emb);
      const hits = await vecCore.search(state, 'u', '退换货政策', 4, emb);
      assert.equal(hits[0]?.entryId, e1.id, '重建后语义检索恢复（索引可重建·绝不作唯一副本）');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('演练② 事实日志尾部损坏（半写崩溃）→ 重放救回完整前缀、修订链不丢', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-drill-tail-'));
  try {
    const kb = new KnowledgeStore(dir);
    const facts = new KnowledgeFactStore(dir);
    kb.onFactEvent((ev) => facts.handle(ev));
    const e = kb.create('u', { title: '口径', content: '旧口径。' } as never)!;
    kb.update('u', e.id, { content: '新口径。' } as never);
    assert.equal(facts.docOf(e.id)!.revisions.length, 2, '演练前：两版修订');
    // 灾难：日志尾部半截行（进程崩在 append 中途）
    appendFileSync(path.join(dir, 'knowledge-facts', 'events.ndjson'), '{"type":"ev","ev":{"kind":"cre', 'utf-8');
    // 恢复：重启重放——坏尾行跳过、完整前缀分毫不少
    const facts2 = new KnowledgeFactStore(dir);
    const doc = facts2.docOf(e.id)!;
    assert.equal(doc.revisions.length, 2, '尾部损坏不丢已落盘修订（重放救回完整前缀）');
    assert.deepEqual(facts2.reconcile(kb), { missingInFacts: [], extraLiveDocs: [], staleFingerprints: [] }, '恢复后对账闭合');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('演练③ 事实日志全丢 → 一次性回填重建首版、对账闭合（如实：旧修订历史不可恢复、绝不假装还在）', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-drill-lost-'));
  try {
    const kb = new KnowledgeStore(dir);
    const facts = new KnowledgeFactStore(dir);
    kb.onFactEvent((ev) => facts.handle(ev));
    const e = kb.create('u', { title: '历史条目', content: '老内容。' } as never)!;
    kb.update('u', e.id, { content: '新内容。' } as never);
    assert.equal(facts.docOf(e.id)!.revisions.length, 2);
    // 灾难：事实日志整目录丢失
    fs.rmSync(path.join(dir, 'knowledge-facts'), { recursive: true, force: true });
    const facts2 = new KnowledgeFactStore(dir);
    assert.equal(facts2.stats().docs, 0, '事实层确已全丢（演练前提）');
    assert.equal(facts2.reconcile(kb).missingInFacts.length, 1, '对账如实报缺失（绝不静默）');
    // 恢复：一次性回填按主库当前内容重建首版
    await facts2.backfillFromStore(kb);
    const doc = facts2.docOf(e.id)!;
    assert.equal(doc.revisions.length, 1, '回填重建首版');
    assert.equal(doc.revisions[0].origin, 'backfill', '如实标注回填版（不冒充原修订历史）');
    assert.deepEqual(facts2.reconcile(kb), { missingInFacts: [], extraLiveDocs: [], staleFingerprints: [] }, '恢复后对账闭合');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
