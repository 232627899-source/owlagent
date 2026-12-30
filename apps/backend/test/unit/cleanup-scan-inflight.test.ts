/* 2026-10-20（P1-1④ 续）：同一口径的扫描在飞时只跑一次——预热与用户打开面板可能同时发生。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleanupStore } from '../../src/cleanup/store.js';
import { createCleanupRouter } from '../../src/cleanup/routes.js';

test('并发两次同口径扫描：只真扫一次，两个请求拿到同一份结果', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-scaninflight-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  try {
    const store = new CleanupStore(files);
    let scans = 0;
    const orig = store.scanOffThread.bind(store);
    Object.assign(store, {
      scanOffThread: async (...args: Parameters<typeof store.scanOffThread>) => {
        scans += 1;
        await new Promise((r) => setTimeout(r, 50)); // 拖一下，保证两次请求真重叠
        return orig(...args);
      },
      scan: () => { throw new Error('不该回落到主线程'); },
    });
    const router = createCleanupRouter(store);
    const stack = Reflect.get(router as object, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => void }> } }>;
    const handle = stack.find((l) => l.route?.path === '/scan' && l.route?.methods?.get)!.route!.stack.at(-1)!.handle;
    const call = (): Promise<Record<string, unknown>> => new Promise((resolve) => {
      void handle({ query: {} }, { json: (o: Record<string, unknown>) => resolve(o) });
    });
    const [a, b] = await Promise.all([call(), call()]);
    assert.equal(scans, 1, '同口径并发只该真扫一次（实得 ' + scans + ' 次）');
    assert.equal(a.totalBytes, b.totalBytes, '两个请求拿到同一份结果');
    assert.equal(a.cached, false, '第一个是真扫出来的');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('扫完之后再来：走缓存（不在飞，也不重复扫）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-scaninflight2-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  try {
    const store = new CleanupStore(files);
    let scans = 0;
    const orig = store.scanOffThread.bind(store);
    Object.assign(store, { scanOffThread: async (...args: Parameters<typeof store.scanOffThread>) => { scans += 1; return orig(...args); } });
    const router = createCleanupRouter(store);
    const stack = Reflect.get(router as object, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => void }> } }>;
    const handle = stack.find((l) => l.route?.path === '/scan' && l.route?.methods?.get)!.route!.stack.at(-1)!.handle;
    const call = (force?: string): Promise<Record<string, unknown>> => new Promise((resolve) => {
      void handle({ query: { olderThanDays: 7, force } }, { json: (o: Record<string, unknown>) => resolve(o) });
    });
    await call();
    const second = await call();
    assert.equal(scans, 1, '第二次应命中缓存');
    assert.equal(second.cached, true);
    const refreshed = await call('1');
    assert.equal(scans, 2, '用户重新扫描必须读取磁盘');
    assert.equal(refreshed.cached, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});