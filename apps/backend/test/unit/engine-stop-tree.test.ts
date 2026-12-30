/**
 * 用户点「停止」要停干净（2026-12-23）：引擎拉起的程序（视频处理、用户命令）跟着一起停，不留在后台继续改文件。
 * 真起三层进程：父（当作引擎）→ 听话的孙进程、不理会 SIGTERM 的孙进程，各自每 50 毫秒往文件里记一笔。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stopEngineTree } from '../../src/core/engine-run.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (ok()) return true;
  return ok();
};

test('停止后父进程和两个孙进程都不再动；父进程有机会先收尾', { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stoptree-'));
  const beat = (n: string): string => path.join(dir, n);
  const size = (n: string): number => { try { return fs.statSync(beat(n)).size; } catch { return 0; } };
  const worker = (n: string, stubborn: boolean): string =>
    `${stubborn ? "process.on('SIGTERM',()=>{});" : ''}setInterval(()=>require('fs').appendFileSync(${JSON.stringify(beat(n))},'.'),50)`;
  const parent = `
    const { spawn } = require('child_process');
    for (const code of ${JSON.stringify([worker('soft', false), worker('hard', true)])}) spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
    process.on('SIGTERM', () => { require('fs').writeFileSync(${JSON.stringify(beat('bye'))}, 'x'); process.exit(0); });
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', parent], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } fs.rmSync(dir, { recursive: true, force: true }); });
  assert.ok(await until(() => size('soft') > 2 && size('hard') > 2, 10_000), '前提：两个孙进程都在跑');

  stopEngineTree(child);
  assert.equal(child.killed, true, '当场就要记成已停：常驻工位靠它判断还能不能派活');
  assert.ok(await until(() => child.exitCode !== null || child.signalCode !== null, 5_000), '父进程要退出');
  await sleep(2_500); // 过了留给收尾的时间
  const now = [size('soft'), size('hard')];
  await sleep(400);
  assert.deepEqual([size('soft'), size('hard')], now, '孙进程一个都不许还在动');
  if (process.platform !== 'win32') assert.ok(fs.existsSync(beat('bye')), '先给收尾的机会（引擎借此松开替用户按着的键）');
});

test('还没起来的、没有进程号的：不抛，照旧调它自己的 kill', () => {
  let killed = 0;
  stopEngineTree({ kill: () => { killed++; return true; } });
  assert.equal(killed, 1);
  assert.doesNotThrow(() => stopEngineTree({}));
});
