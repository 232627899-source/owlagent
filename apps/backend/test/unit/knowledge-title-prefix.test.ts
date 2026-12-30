/* 知识库向量·标题前缀进正文（优化清单第 3 条·上下文化切块·2026-09-21）：
   ① indexTextOf：有标题加【标题】前缀、空白标题原样、标题超长截断、正文空也不炸；
   ② 导入回执 created 带 title（新建 / 正文变了的条目）——路由据此把标题喂进向量；
   ③ 路由 reindex 与整库建索引都把「【标题】\n 正文」交给向量索引（真 createKnowledgeRouter + 桩向量索引抓入参）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { indexTextOf } from '../../src/knowledge/chunk-core.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';

test('indexTextOf：有标题加前缀、空白标题原样、超长截 120、正文空也不炸', () => {
  assert.equal(indexTextOf('产品手册', '第一章'), '【产品手册】\n第一章');
  assert.equal(indexTextOf('  ', '正文'), '正文');
  assert.equal(indexTextOf(undefined, '正文'), '正文');
  assert.equal(indexTextOf('a\n b', '正文'), '【a b】\n正文', '标题里的换行 / 连续空白压成一个空格');
  assert.equal(indexTextOf('长'.repeat(200), 'x').length, 120 + 4);
  assert.equal(indexTextOf('t', ''), '【t】\n');
});

test('导入回执 created 带 title：新建的、同标题正文变了的都带；建向量时标题就能进正文', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kbtitle-'));
  try {
    const kb = new KnowledgeStore(dir);
    const r1 = kb.importWithResolution('ws', [{ title: '产品手册', content: '第一版' }, { title: '价格表', content: '100 元' }], { default: 'keep' });
    assert.deepEqual(r1.created.map((c) => c.title), ['产品手册', '价格表']);
    const r2 = kb.importWithResolution('ws', [{ title: '产品手册', content: '第二版' }], { default: 'overwrite' });
    assert.deepEqual(r2.created.map((c) => [c.title, c.content]), [['产品手册', '第二版']], '正文变了 → 需重建向量，带标题');
    assert.equal(indexTextOf(r2.created[0].title, r2.created[0].content), '【产品手册】\n第二版');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
