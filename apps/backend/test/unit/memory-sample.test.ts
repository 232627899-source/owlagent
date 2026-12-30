/* 2026-10-18：内存新高只记「常驻/堆已用」不够——看到 577MB 也分不清是 JS 对象、还是大缓冲没放。
   这里钉住新加的三格（堆总量 / external / arrayBuffers）：带上就不丢、缺失就不编。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSample } from '../../src/core/memory-monitor.js';

const MB = 1024 * 1024;

test('buildSample：不带细分时行为与原先一致（只有四格）', () => {
  const s = buildSample(600 * MB, 200 * MB, 4000 * MB);
  assert.deepEqual(s, { rssMB: 600, heapUsedMB: 200, heapLimitMB: 4000, ratio: 0.05 });
});

test('buildSample：带细分就一并带出（MB 取整）', () => {
  const s = buildSample(600 * MB, 200 * MB, 4000 * MB, {
    heapTotalBytes: 300 * MB,
    externalBytes: 180 * MB,
    arrayBuffersBytes: 120 * MB,
  });
  assert.equal(s.heapTotalMB, 300);
  assert.equal(s.externalMB, 180);
  assert.equal(s.arrayBuffersMB, 120);
  assert.equal(s.rssMB, 600, '原有四格不受影响');
});

test('buildSample：脏值/缺失不编造（该格干脆不带）', () => {
  const s = buildSample(600 * MB, 200 * MB, 4000 * MB, { heapTotalBytes: Number.NaN, externalBytes: undefined });
  assert.equal('heapTotalMB' in s, false);
  assert.equal('externalMB' in s, false);
});
