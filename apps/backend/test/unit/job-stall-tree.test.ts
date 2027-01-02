/**
 * 定时任务的引擎卡死时要停干净（2026-12-23）：看门狗原先只结束引擎这一个进程，它拉起的视频处理、用户命令留在后台
 * 继续占着 CPU、继续写文件；而这一轮按瞬时失败交回上层整轮重跑，新旧两份会同时写同一批文件。
 * 真起两层进程（引擎替身 → 不理会退出信号的孙进程，每 50 毫秒记一笔），时钟用假的，按共享的静默上限逐分钟推进。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import cp, { type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { ENGINE_NO_PROGRESS_MS } from '../../src/core/no-progress.js';
import { runEngineToSummary } from '../../src/jobs/executor.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('超过静默上限没有新事件 → 引擎和它拉起的程序都停掉，结果标成可以重跑', { timeout: 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-jobstall-'));
  const beat = path.join(dir, 'beat');
  const size = (): number => { try { return fs.statSync(beat).size; } catch { return 0; } };
  const worker = `process.on('SIGTERM',()=>{});setInterval(()=>require('fs').appendFileSync(${JSON.stringify(beat)},'.'),50);setTimeout(()=>process.exit(0),40000)`;
  const engine = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(worker)}],{stdio:'ignore'});setInterval(()=>{},1000);setTimeout(()=>process.exit(0),40000)`;
  const realSpawn = cp.spawn;
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dir;
  Reflect.set(cp, 'spawn', (_py: string, _args: string[], opts: SpawnOptions) => realSpawn(process.execPath, ['-e', engine], { ...opts, cwd: dir, stdio: 'pipe' }));
  syncBuiltinESMExports();
  t.after(() => {
    Reflect.set(cp, 'spawn', realSpawn);
    syncBuiltinESMExports();
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });

  t.mock.method(performance, 'now', () => Date.now());
  const run = runEngineToSummary('python', dir, { ...process.env }, { providers: [], messages: [], memory: '', logo: null });
  for (let i = 0; i < 1_000 && size() < 3; i += 1) await sleep(10);
  assert.ok(size() >= 3, '前提：引擎拉起的程序正在写文件');
  for (let elapsed = 0; elapsed <= ENGINE_NO_PROGRESS_MS; elapsed += 60_000) t.mock.timers.tick(60_000);
  const r = await run;
  assert.match(String(r.error), /长时间无响应/);
  assert.equal(r.transient, true, '上层据此整轮重跑');

  await sleep(2_500); // 先请它退、到点再强行结束，过了这段时间就该全停了
  const before = size();
  await sleep(400);
  assert.equal(size(), before, '它拉起的程序还在后台写文件，会和重跑的那一份撞在一起');
});
