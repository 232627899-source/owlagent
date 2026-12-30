/* 扫描缓存落盘（2026-10-20）：模拟「进程重启」——换一个 router 实例读同一份缓存文件，不该再扫一遍。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleanupStore } from '../../src/cleanup/store.js';
import { createCleanupRouter } from '../../src/cleanup/routes.js';
import { loadScanCache } from '../../src/cleanup/scan-cache.js';

type Handler = (req: unknown, res: unknown) => void;
function scanHandler(router: unknown): Handler {
  const stack = Reflect.get(router as object, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: Handler }> } }>;
  const layer = stack.find((l) => l.route?.path === '/scan' && l.route?.methods?.get);
  assert.ok(layer?.route, '应能找到 GET /scan');
  return layer!.route!.stack.at(-1)!.handle;
}
async function callScan(router: unknown, query: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  await scanHandler(router)({ query }, { json: (o: Record<string, unknown>) => { body = o; } });
  return body;
}

test('重启后仍命中落盘缓存：新实例读同一份文件，不再扫一遍', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-scandisk-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  const cacheFile = path.join(root, 'cleanup', 'scan-cache.json');
  try {
    // 第一次：真扫并落盘
    const store1 = new CleanupStore(files);
    const router1 = createCleanupRouter(store1, undefined, cacheFile);
    const first = await callScan(router1, { olderThanDays: '7' });
    assert.equal(first.cached, false, '第一次必须真扫');
    assert.ok(fs.existsSync(cacheFile), '扫描结果要落盘');

    // 模拟重启：新 store + 新 router，scan 一被调用就抛（证明这次不该扫）
    const store2 = new CleanupStore(files);
    const boom = (): never => { throw new Error('不该再扫一遍'); };
    Object.assign(store2, { scan: boom, scanOffThread: async () => boom() });
    const router2 = createCleanupRouter(store2, undefined, cacheFile);
    const second = await callScan(router2, { olderThanDays: '7' });
    assert.equal(second.cached, true, '重启后应命中落盘缓存');
    assert.ok(typeof second.cachedAt === 'number', '要如实带上「这份是几秒前的」');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('真删之后盘上缓存一起作废（重启也不会拿删之前的数字）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-scandisk2-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  const old = new Date(Date.now() - 10 * 86400_000);
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  fs.utimesSync(path.join(files, 'u-abc', 'a.png'), old, old);
  const cacheFile = path.join(root, 'cleanup', 'scan-cache.json');
  try {
    const store = new CleanupStore(files, { refUrls: () => [] });
    const router = createCleanupRouter(store, undefined, cacheFile);
    await callScan(router, { olderThanDays: '7' });
    assert.ok(fs.existsSync(cacheFile));
    // 真删（dryRun=false）→ 缓存该整表作废
    const stack = Reflect.get(router as object, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: Handler }> } }>;
    const clean = stack.find((l) => l.route?.path === '/clean' && l.route?.methods?.post);
    assert.ok(clean?.route, '应能找到 POST /clean');
    await clean!.route!.stack.at(-1)!.handle({ body: { olderThanDays: 7, dryRun: false } }, { locals: { auth: { username: 'u1', role: 'admin' } }, json: () => {} });
    assert.equal(loadScanCache(cacheFile).size, 0, '盘上缓存要清空（用模块自己的读取口，不猜文件形状）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});