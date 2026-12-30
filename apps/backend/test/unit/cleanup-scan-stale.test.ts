/* 2026-10-20（P1-1④ 续）：缓存过期但一天内 → 先给旧数字 + stale 标记，后台再刷（stale-while-revalidate）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleanupStore } from '../../src/cleanup/store.js';
import { createCleanupRouter } from '../../src/cleanup/routes.js';
import { saveScanCache } from '../../src/cleanup/scan-cache.js';

type Handler = (req: unknown, res: unknown) => void;
function scanHandle(router: unknown): Handler {
  const stack = Reflect.get(router as object, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: Handler }> } }>;
  return stack.find((l) => l.route?.path === '/scan' && l.route?.methods?.get)!.route!.stack.at(-1)!.handle;
}
function call(handle: Handler): Promise<Record<string, unknown>> {
  return new Promise((resolve) => { void handle({ query: { olderThanDays: 7 } }, { json: (o: Record<string, unknown>) => resolve(o) }); });
}

test('过期但在一天内：立刻给旧数字（stale=true），后台真扫一次并刷新缓存', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stale-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  const cacheFile = path.join(root, 'cleanup', 'scan-cache.json');
  try {
    const store = new CleanupStore(files);
    let scans = 0;
    const orig = store.scanOffThread.bind(store);
    Object.assign(store, { scanOffThread: async (...args: Parameters<typeof store.scanOffThread>) => { scans += 1; return orig(...args); } });
    // 先塞一份「5 分钟前」的缓存（超过 2 分钟 TTL、但在一天内）
    const key = JSON.stringify([7, null]);
    saveScanCache(cacheFile, new Map([[key, { at: Date.now() - 5 * 60_000, data: { totalBytes: 123, byUser: [] } }]]), { now: Date.now(), ttlMs: 24 * 3600_000 });
    const router = createCleanupRouter(store, undefined, cacheFile);
    const handle = scanHandle(router);
    const t0 = Date.now();
    const first = await call(handle);
    const ms = Date.now() - t0;
    assert.equal(first.stale, true, '过期缓存要先标 stale');
    assert.equal(first.cached, true);
    assert.equal(first.totalBytes, 123, '先给旧数字（不让人干等）');
    assert.ok(ms < 1000, '立刻返回（实得 ' + ms + 'ms）');
    let second = first;
    for (let i = 0; i < 40; i++) {
      if (scans === 1) {
        second = await call(handle);
        if (second.stale === undefined) break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(scans, 1, '后台应真扫一次（实得 ' + scans + '）');
    assert.equal(second.stale, undefined, '刷新后再取不该还是 stale');
    assert.equal(second.cached, true, '刷新后拿到的是刚扫出来那份缓存');
    assert.notEqual(second.totalBytes, 123, '数字要换成真扫出来的（旧的那份 123 是假数据）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('超过一天的旧缓存：不当 stale 用，照旧现场扫', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stale2-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  const cacheFile = path.join(root, 'cleanup', 'scan-cache.json');
  try {
    const store = new CleanupStore(files);
    const key = JSON.stringify([7, null]);
    saveScanCache(cacheFile, new Map([[key, { at: Date.now() - 2 * 24 * 3600_000, data: { totalBytes: 999 } }]]), { now: Date.now() - 2 * 24 * 3600_000, ttlMs: 3 * 24 * 3600_000 });
    const router = createCleanupRouter(store, undefined, cacheFile);
    const res = await call(scanHandle(router));
    assert.equal(res.stale, undefined, '隔夜旧数字不给 stale 通道');
    assert.notEqual(res.totalBytes, 999, '必须现场扫出真数据');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});