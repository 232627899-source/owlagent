/* 2026-10-18：清理扫描搬到工作线程后，scan-worker.ts 必须有测试跑到——否则覆盖率门禁会（正确地）把这个目录判跌。
   这条真起一个工作线程跑一次扫描，断言它算出来的数字与实际文件对得上。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { CleanupStore } from '../../src/cleanup/store.js';
import { prepareTsWorker } from '../../src/runtime/ts-worker.js';

test('禁止目录联接时工作线程仍能导入依赖、保留相对导入并找到本地模型', async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-nolink-'));
  const runtime = path.join(fixture, 'src', 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  fs.mkdirSync(path.join(fixture, 'models'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const noLink = t.mock.method(fs, 'symlinkSync', () => { throw Object.assign(new Error('no link'), { code: 'EPERM' }); });
  fs.writeFileSync(path.join(runtime, 'dep.ts'), 'export const n = 12;');
  const entry = path.join(runtime, 'test.ts');
  fs.writeFileSync(entry, `
    import { parentPort } from 'node:worker_threads';
    import { version } from 'esbuild';
    import { n } from './dep.js';
    const same = (await import("esbuild")).version === version;
    parentPort?.postMessage([same, n, process.env.OWL_EMBED_MODELS_DIR]);
  `);
  const launch = prepareTsWorker(pathToFileURL(entry), true);
  noLink.mock.restore();
  const worker = new Worker(launch.url, { execArgv: [] });
  try {
    const result = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('worker exited without a result')));
    });
    assert.deepEqual(result, [true, 12, process.env.OWL_EMBED_MODELS_DIR?.trim() || path.join(fixture, 'models')]);
  } finally {
    await worker.terminate();
    launch.cleanup();
  }
});

const MIN = 60_000;

test('scanOffThread：真起工作线程扫描，数字与实际文件一致', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-scanworker-'));
  const files = path.join(root, 'files');
  const bucket = path.join(files, 'u-abc');
  fs.mkdirSync(bucket, { recursive: true });
  const old = new Date(Date.now() - 100 * 24 * 60 * MIN);
  for (let i = 0; i < 3; i++) {
    const f = path.join(bucket, `s${i}.png`);
    fs.writeFileSync(f, 'x'.repeat(10));
    fs.utimesSync(f, old, old);
  }
  try {
    const store = new CleanupStore(files, { convIds: () => [], refUrls: () => [] });
    const scan = await store.scanOffThread(30);
    assert.equal(scan.totalFiles, 3, '线程扫到的文件数应与实际一致');
    assert.ok(scan.totalBytes >= 30, `字节数应 >= 30，实测 ${scan.totalBytes}`);
    assert.equal(scan.expiredCount, 3, '三个都是 100 天前的文件');
    // 2026-10-19（审查 P1-1 第一步）：耗时分解必须跟结果一起回来（线程里跑的也是同一个 scan()）。
    assert.ok(scan.timings, 'timings 必须在');
    assert.ok(scan.timings!.totalMs >= 0 && scan.timings!.walkMs >= 0, '各段耗时为非负数');
    assert.ok(scan.timings!.walkMs <= scan.timings!.totalMs, 'walk 不可能比整趟还久');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prepareTsWorker：系统临时目录转译、真执行并退出清理', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-ts-worker-fixture-'));
  const runtime = path.join(fixture, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const entry = path.join(runtime, 'probe.ts');
  fs.writeFileSync(path.join(runtime, 'probe-dep.ts'), 'export const answer = 42;\n', 'utf8');
  fs.writeFileSync(entry, "import { parentPort } from 'node:worker_threads';\nimport { version } from 'esbuild';\nimport { answer } from './probe-dep.js';\nparentPort?.postMessage({ ok: typeof version === 'string' && version.length > 0 && answer === 42 });\n", 'utf8');
  const launch = prepareTsWorker(pathToFileURL(entry), true);
  const generatedRoot = path.resolve(path.dirname(fileURLToPath(launch.url)), '../..');
  try {
    const relative = path.relative(os.tmpdir(), fileURLToPath(launch.url));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), '转译产物必须落在系统临时目录');
    assert.deepEqual(fs.readdirSync(runtime), ['probe-dep.ts', 'probe.ts'], '源码目录只能有输入文件，不能混入转译副本');
    const map = JSON.parse(fs.readFileSync(fileURLToPath(launch.url) + '.map', 'utf8'));
    assert.deepEqual(map.sources, [pathToFileURL(entry).href], '覆盖率必须映射回原始源码');
    assert.deepEqual(map.sourcesContent, [fs.readFileSync(entry, 'utf8')], '映射必须使用原文件内容，不能用改写后的临时文本');
    const worker = new Worker(launch.url, { execArgv: [] });
    const exited = new Promise<void>((resolve) => worker.once('exit', () => { launch.cleanup(); resolve(); }));
    const message = new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    assert.deepEqual(await message, { ok: true }, '转译后的入口必须真在工作线程执行');
    await exited;
    assert.equal(fs.existsSync(generatedRoot), false, '线程退出必须删除临时转译目录');
  } finally {
    launch.cleanup();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
