import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packZipFile } from '../../src/admin/backup-scheduler.js';
import { CleanupStore } from '../../src/cleanup/store.js';
import { KnowledgeVectorIndex } from '../../src/knowledge/vector-store.js';
import { loopHeartbeatAgeMs, startLoopWatchdog, stopLoopWatchdog } from '../../src/runtime/loop-watchdog.js';

const launchPrefix = 'owlagent-ts-worker-';

function launchDirs(temp: string): string[] {
  return fs.readdirSync(temp).filter((name) => name.startsWith(launchPrefix));
}

async function waitForLaunchCleanup(temp: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (launchDirs(temp).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(launchDirs(temp), []);
}

async function withSandbox(run: (root: string, temp: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-worker-lifecycle-'));
  const temp = path.join(root, 'tmp');
  fs.mkdirSync(temp);
  const keys = ['TEMP', 'TMP', 'TMPDIR'] as const;
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) process.env[key] = temp;
  try {
    await run(root, temp);
  } finally {
    stopLoopWatchdog();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('备份 Worker 同步构造失败立即清理，合法条目仍按原降级路径打包', async () => {
  await withSandbox(async (root, temp) => {
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'fallback.zip');
    fs.writeFileSync(source, 'backup-body');
    const entries = [Object.assign({ name: 'source.txt', abs: source }, { injected: () => undefined })];
    const result = await packZipFile(entries, destination);
    assert.deepEqual(result, { fileCount: 1, totalBytes: Buffer.byteLength('backup-body') });
    assert.ok(fs.statSync(destination).size > 0);
    assert.deepEqual(launchDirs(temp), []);
  });
});

test('清理扫描 Worker 同步构造失败立即清理', async () => {
  await withSandbox(async (root, temp) => {
    const files = path.join(root, 'files');
    fs.mkdirSync(files);
    const store = new CleanupStore(files, { convIds: () => [], refUrls: () => [] });
    await assert.rejects(store.scanOffThread(() => undefined), /could not be cloned/);
    assert.deepEqual(launchDirs(temp), []);
  });
});

test('向量 Worker 同步构造失败立即清理并保留原降级返回', async () => {
  await withSandbox(async (_root, temp) => {
    const index: KnowledgeVectorIndex = Reflect.construct(KnowledgeVectorIndex, [() => undefined]);
    assert.equal(Reflect.apply(Reflect.get(index, 'getWorker'), index, []), null);
    assert.equal(index.hasWorker(), false);
    assert.deepEqual(launchDirs(temp), []);
  });
});

test('看门狗 Worker 同步构造失败立即清理且不阻挡调用方', async () => {
  await withSandbox(async (root, temp) => {
    Reflect.apply(startLoopWatchdog, undefined, [{ appDataRoot: root, stallMs: () => undefined }]);
    assert.equal(loopHeartbeatAgeMs(), -1);
    assert.deepEqual(launchDirs(temp), []);
  });
});

test('正常 Worker 结果保持一致，常驻与短任务退出后都清理转译目录', { timeout: 60_000 }, async () => {
  await withSandbox(async (root, temp) => {
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'worker.zip');
    fs.writeFileSync(source, 'backup-body');
    const packed = await packZipFile([{ name: 'source.txt', abs: source }], destination);
    assert.deepEqual(packed, { fileCount: 1, totalBytes: Buffer.byteLength('backup-body') });
    assert.ok(fs.statSync(destination).size > 0);
    await waitForLaunchCleanup(temp);

    const files = path.join(root, 'files');
    const bucket = path.join(files, 'user');
    fs.mkdirSync(bucket, { recursive: true });
    const media = path.join(bucket, 'old.bin');
    fs.writeFileSync(media, 'old-content');
    const old = new Date(Date.now() - 100 * 86_400_000);
    fs.utimesSync(media, old, old);
    const store = new CleanupStore(files, { convIds: () => [], refUrls: () => [] });
    const expected = store.scan(30);
    const scanned = await store.scanOffThread(30);
    assert.equal(scanned.totalFiles, expected.totalFiles);
    assert.equal(scanned.totalBytes, expected.totalBytes);
    assert.equal(scanned.expiredCount, expected.expiredCount);
    assert.deepEqual(scanned.expired, expected.expired);
    await waitForLaunchCleanup(temp);

    const index = new KnowledgeVectorIndex(path.join(root, 'vector-data'));
    try {
      assert.equal(await index.chunkCount('probe'), 0);
      assert.equal(index.hasWorker(), true);
    } finally {
      await index.shutdownWorker();
    }
    await waitForLaunchCleanup(temp);

    const watchdogData = path.join(root, 'watchdog-data');
    try {
      startLoopWatchdog({ appDataRoot: watchdogData, stallMs: 60_000, graceMs: 60_000, beatMs: 200 });
      assert.ok(loopHeartbeatAgeMs() >= 0);
    } finally {
      stopLoopWatchdog();
    }
    await waitForLaunchCleanup(temp);
    assert.deepEqual(launchDirs(temp), []);
  });
});

test('看门狗常驻 Worker 随主进程自然退出也清理', { timeout: 30_000 }, async () => {
  await withSandbox(async (root, temp) => {
    const backendRoot = fileURLToPath(new URL('../../', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', 'test/unit/fixtures/loop-stall-stub.ts'], {
      cwd: backendRoot,
      env: {
        ...process.env,
        TEMP: temp,
        TMP: temp,
        TMPDIR: temp,
        OWLAGENT_APP_DATA: path.join(root, 'child-data'),
        OWLAGENT_LOOP_WATCHDOG: '1',
        OWLAGENT_LOOP_STALL_MS: '60000',
        STALL_FOR_MS: '0',
        KEEPALIVE_MS: '0',
      },
      stdio: 'ignore',
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code));
    });
    const timer = setTimeout(() => child.kill(), 15_000);
    try {
      assert.equal(await exited, 0);
      assert.deepEqual(launchDirs(temp), []);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exited;
      }
    }
  });
});
