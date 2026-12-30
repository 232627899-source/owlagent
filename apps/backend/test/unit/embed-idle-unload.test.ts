/* 2026-10-18：知识库向量工作线程的「空闲收线」判据。
   背景：那份 ONNX 模型常驻 ~280MB 原生内存（实测常驻 318→604MB、堆才 130MB），一整天不检索也占着。
   这里只钉判据本身：在途请求一律不动、阈值 0 表示关掉、静够久才收。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeVectorIndex } from '../../src/knowledge/vector-store.js';

const should = KnowledgeVectorIndex.shouldIdleUnload;
const MIN = 60_000;

test('空闲够久且没有在途 → 收线', () => {
  assert.equal(should({ hadWorker: true, pending: 0, idleMs: 31 * MIN, thresholdMs: 30 * MIN }), true);
});

test('还有在途请求 → 绝不收（正在算的活不能被抽走）', () => {
  assert.equal(should({ hadWorker: true, pending: 1, idleMs: 999 * MIN, thresholdMs: 30 * MIN }), false);
});

test('没线程可收 → 不做任何事', () => {
  assert.equal(should({ hadWorker: false, pending: 0, idleMs: 999 * MIN, thresholdMs: 30 * MIN }), false);
});

test('阈值 0（或负数）＝关闭这条优化', () => {
  assert.equal(should({ hadWorker: true, pending: 0, idleMs: 999 * MIN, thresholdMs: 0 }), false);
  assert.equal(should({ hadWorker: true, pending: 0, idleMs: 999 * MIN, thresholdMs: -1 }), false);
});

test('还没静够 → 不动（别把刚用完的线程立刻收掉）', () => {
  assert.equal(should({ hadWorker: true, pending: 0, idleMs: 5 * MIN, thresholdMs: 30 * MIN }), false);
});
