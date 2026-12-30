/* 2026-10-18：/api/health 要能看出「知识库向量线程是不是常驻」——它一常驻，整进程 RSS 就高 ~700MB。
   这里钉两件事：①没起过线程时是 false；②这个读法本身**绝不拉起线程**（探活不该把模型加载进来）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeVectorIndex } from '../../src/knowledge/vector-store.js';

test('hasWorker：没起过线程＝false，且读它不会把线程叫起来', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-hasworker-'));
  try {
    const idx = new KnowledgeVectorIndex(dir);
    assert.equal(idx.hasWorker(), false);
    assert.equal(idx.hasWorker(), false, '连读两次也不该拉起');
    assert.equal(idx.hasModel(), false, '模型没加载过＝false（线程都没有就更不该是 true）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
