// 检索性能基线闸（《知识库能力升级与优化方案》§13.2/§13.3·2026-08-23 实测定基线）：
// §13.2「禁止随语料规模线性扫描所有知识单元」是**规模上限**目标——先用实测回答「当前形态到哪」：
//   2026-08-23 实测（本仓库门禁机）：2000 条×1.7KB 约 20ms/次、30 条×200KB 约 26ms/次，
//   远低于 §13.3「标准查询 P95 ≤ 1.5s」——线性扫描在桌面/小规模部署达标，词项倒排索引留作十万条级的规模演进项
//   （§17.2「不应提前做的事」精神：没到规模不盲目上马）。本闸把性能地板钉死：谁把检索改慢一个量级，当场红。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeStore } from '../../src/knowledge/store.js';

/**
 * 性能闸的预算：以「8 核 500ms」为基准按核数放宽（2 核 runner → 2000ms），上限 4000ms。
 * 为什么不再用绝对 500ms：GitHub 的托管 runner 只有 2 核、这一趟还带 V8 插桩，实测 1231ms/858ms——
 * 那不是代码慢了一个量级，是机器慢；绝对阈值只会让 CI 永久红（2026-10-18 审查）。
 * 放宽的是「机器的差异」，不是「代码的退步」：本机 8 核以上仍按 500ms 卡，且始终不超过 4000ms 的硬顶。
 */
function perfBudgetMs(base = 500): number {
  const cores = Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
  return Math.min(4000, base * Math.max(1, Math.ceil(8 / cores)));
}

/** 取三次里最快的一次（第一次带冷缓存，单次测量在慢机上抖动太大）。 */
function bestOf3(fn: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) { const t0 = Date.now(); fn(); best = Math.min(best, Date.now() - t0); }
  return best;
}

test('性能基线：2000 条常规条目单次检索 < 500ms（实测约 20ms·留 25 倍裕量）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-kb-perf-'));
  try {
    const kb = new KnowledgeStore(dir);
    const filler = '这是一段用于性能测量的知识库正文内容，包含产品参数与售后政策等常见词汇。'.repeat(40); // ~1.7KB
    // 批量导入一次落盘（逐条 create 会每条全量落盘、铺数据要近一分钟——测的是检索不是写入）
    kb.importWithResolution('u', Array.from({ length: 2000 }, (_, i) => ({ title: `条目${i} 产品说明`, content: filler + `编号${i}` })));
    const r = kb.retrieveForChat('u', '售后政策是怎样的', 4);
    assert.ok(r.results.length > 0, '真命中（防空对空假快）');
    const ms = bestOf3(() => void kb.retrieveForChat('u', '售后政策是怎样的', 4));
    const budget = perfBudgetMs(500);
    assert.ok(ms < budget, `2000 条单次检索必须 < 预算 ${budget}ms（三次最快 ${ms}ms·核数 ${os.cpus().length}）——检索慢一个量级当场红`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('性能基线：30 条大文档（200KB 级）单次检索 < 500ms（实测约 26ms）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-kb-perf-big-'));
  try {
    const kb = new KnowledgeStore(dir);
    const big = '整篇知识库文档的正文段落，含产品参数、售后政策、发货时效等章节内容。'.repeat(5000); // ~200KB
    kb.importWithResolution('u', Array.from({ length: 30 }, (_, i) => ({ title: `大文档${i}`, content: big + `编号${i}` })));
    const r = kb.retrieveForChat('u', '发货时效是多久', 4);
    assert.ok(r.results.length > 0, '真命中');
    const ms = bestOf3(() => void kb.retrieveForChat('u', '发货时效是多久', 4));
    const budget = perfBudgetMs(500);
    assert.ok(ms < budget, `30 条×200KB 单次检索必须 < 预算 ${budget}ms（三次最快 ${ms}ms·核数 ${os.cpus().length}）`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
