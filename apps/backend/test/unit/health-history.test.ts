/* 2026-10-21（云上空闲崩溃两次、死前日志空白）：健康快照的格式与轮转。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { healthSampleLine, appendHealthSample, HEALTH_HISTORY_MAX_BYTES, memoryJump } from '../../src/core/health-history.js';

test('快照行：只写数字与状态，字段稳定、可人眼读', () => {
  const line = healthSampleLine({
    rssMB: 878.4, heapUsedMB: 762.2, externalMB: 9.1, arrayBuffersMB: 5.5,
    uptimeSec: 118285, activeJobs: 2, vectorWorker: true, vectorModel: true,
  }, Date.parse('2026-10-20T01:49:00.000Z'));
  const o = JSON.parse(line) as Record<string, unknown>;
  assert.equal(o.at, '2026-10-20T01:49:00.000Z');
  assert.equal(o.rssMB, 878);
  assert.equal(o.heapMB, 762);
  assert.equal(o.jobs, 2);
  assert.equal(o.vec, 'model', '线程在且模型在 → model');
  const off = JSON.parse(healthSampleLine({ rssMB: 1, heapUsedMB: 1, externalMB: 0, arrayBuffersMB: 0, uptimeSec: 1, activeJobs: 0, vectorWorker: false, vectorModel: false })) as { vec?: string };
  assert.equal(off.vec, 'off', '线程不在 → vec=off');
  assert.deepEqual(Object.keys(o).sort(), ['abMB', 'at', 'extMB', 'heapMB', 'jobs', 'rssMB', 'upSec', 'vec'], '字段固定为这八个，绝不含密钥类字段');
});

test('追加与轮转：超上限先转成 .1，再写新文件；目录不存在会自建；失败静默', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-health-'));
  try {
    appendHealthSample(dir, 'a', 10);
    appendHealthSample(dir, 'bbbbbbbbbbbb', 10); // 写入后超过 10 字节
    appendHealthSample(dir, 'c', 10); // 触发轮转
    const main = path.join(dir, 'health-history.ndjson');
    assert.equal(fs.existsSync(main), true);
    assert.equal(fs.statSync(main).size, 2, '新文件里只有最后一行（含换行共 2 字节）');
    assert.equal(fs.existsSync(main + '.1'), true, '旧档留一份');
    assert.ok(fs.statSync(main + '.1').size > 10, '旧档里确实有前面那几行');
    assert.equal(HEALTH_HISTORY_MAX_BYTES, 2 * 1024 * 1024);
    const missing = path.join(dir, 'nested', 'deep');
    appendHealthSample(missing, 'x', 10);
    assert.equal(fs.existsSync(path.join(missing, 'health-history.ndjson')), true, '目录不存在会自建');
    appendHealthSample('', 'x'); // 空目录：静默失败，不抛
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('内存跳变：10 分钟内涨超 100MB 才报警，人话里带前后数字', () => {
  assert.equal(memoryJump(500, 450), null, '涨 50MB 不算');
  assert.equal(memoryJump(450, undefined), null, '第一次采样没有对照');
  assert.equal(memoryJump(600, 450), '常驻内存 10 分钟内涨了 150MB（450MB → 600MB）');
  assert.equal(memoryJump(400, 600), null, '下降不报（释放是好事）');
  assert.equal(memoryJump(700, 100, 700), null, '阈值可调（涨 600 < 阈值 700）');
  assert.ok(memoryJump(700, 100, 500), '阈值调低则同一跳变要报');
});
