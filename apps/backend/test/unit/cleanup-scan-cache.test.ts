/* 清理扫描的落盘缓存（2026-10-20·P1-1④ 第一刀）：重启后仍能秒开，但绝不把陈旧数字当刚扫的。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadScanCache, saveScanCache, pruneScanCache, MAX_ENTRIES } from '../../src/cleanup/scan-cache.js';

test('落盘再读回：同一口径的数据在（模拟重启）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-sc-'));
  try {
    const file = path.join(dir, 'scan-cache.json');
    const m = new Map([['["7",null]', { at: 1000, data: { totalBytes: 42 } }]]);
    saveScanCache(file, m, { now: 1000, ttlMs: 120_000 });
    const back = loadScanCache(file);
    assert.equal(back.size, 1);
    assert.deepEqual(back.get('["7",null]'), { at: 1000, data: { totalBytes: 42 } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('过期与超额的口径不落盘（TTL / 最多 8 条）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-sc2-'));
  try {
    const file = path.join(dir, 'scan-cache.json');
    const m = new Map();
    m.set('old', { at: 0, data: {} });
    for (let i = 0; i < 12; i++) m.set('k' + i, { at: 1000 + i, data: {} });
    saveScanCache(file, m, { now: 1000 + 11, ttlMs: 5 });
    const back = loadScanCache(file);
    assert.ok(back.size <= MAX_ENTRIES, '最多留 8 条，实得 ' + back.size);
    assert.ok(!back.has('old'), '过期的丢掉');
    assert.ok(!back.has('k0'), '最旧的先丢');
    assert.ok(back.has('k11'), '最新的留着');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('坏文件 / 版本不对 / 不存在 → 当没有缓存（不抛）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-sc3-'));
  try {
    const file = path.join(dir, 'scan-cache.json');
    assert.equal(loadScanCache(file).size, 0, '不存在＝空');
    writeFileSync(file, 'not json', 'utf8');
    assert.equal(loadScanCache(file).size, 0, '坏文件＝空');
    writeFileSync(file, JSON.stringify({ version: 99, entries: { a: { at: 1, data: {} } } }), 'utf8');
    assert.equal(loadScanCache(file).size, 0, '版本不对＝空');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('prune 是纯函数：按新鲜度排序、封顶、不改入参', () => {
  const m = new Map([['a', { at: 3, data: {} }], ['b', { at: 9, data: {} }], ['c', { at: 1, data: {} }]]);
  const kept = pruneScanCache(m, { now: 10, ttlMs: 100, max: 2 });
  assert.deepEqual([...kept.keys()].sort(), ['a', 'b']);
  assert.equal(m.size, 3, '入参不动');
});