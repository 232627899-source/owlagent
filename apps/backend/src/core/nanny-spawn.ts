/**
 * 看护的看护（2026-10-21）：后端起来时顺手拉一个**独立进程**的 nanny，专门盯 supervisor.lock 的心跳。
 *
 * 为什么由后端拉：启动链（_start.ps1 / 启动器 CMD）是 T91 红线，动它要隔离验证 10/10；
 *   而后端拉起一个 detached 子进程是应用内的加法——不碰任何启动脚本，打包版也不需要额外步骤。
 *
 * 为什么 nanny 不能是后端的子进程：今天遇到的三次「无声消失」里，监督器和后端是一起没的；
 *   nanny 必须 detached 活在他们之外，才有资格把它们拉回来。
 *
 * 边界：
 *   · 测试里不拉（node:test 会设 NODE_TEST_CONTEXT），以免每次跑测试留野进程；
 *   · OWLAGENT_NO_NANNY=1 可关；
 *   · 找不到脚本静默跳过（打包版若没带 scripts/nanny.mjs，功能退化为原样，绝不拦启动）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLogger } from './logger.js';

const log = createLogger('nanny');

export interface NannyPlan {
  cmd: string;
  args: string[];
  script: string;
}

/** 纯函数：该不该拉、拉什么。便于单测，不在测试里真起进程。 */
export function nannyPlan(opts: {
  env: Record<string, string | undefined>;
  script: string;
  execPath?: string;
}): NannyPlan | null {
  if (opts.env.OWLAGENT_NO_NANNY === '1') return null;
  if (opts.env.NODE_TEST_CONTEXT) return null; // node:test 的每个子进程都带这个变量
  // 只在「被监督器管着」的进程里拉（启动器会给监督器、监督器再给后端带上 OWLAGENT_LAUNCHER）：
  //   没有监督器就没有值得盯的对象；更重要——测试/脚本直起的后端绝不因此拉起真监督器（会把被测端口抢掉）。
  const supervised = !!String(opts.env.OWLAGENT_LAUNCHER || '').trim();
  if (!supervised && opts.env.OWLAGENT_NANNY !== '1') return null;
  try { if (!fs.existsSync(opts.script)) return null; } catch { return null; }
  return { cmd: opts.execPath || process.execPath, args: [opts.script], script: opts.script };
}

/** 脚本位置：与 nanny-spawn 同目录的 nanny-main.js（编译产物随包发布；打包只拷 scripts 的两个文件，脚本版到不了用户机器）。 */
export function resolveNannyScript(fromModuleUrl: string): string {
  const here = path.dirname(fileURLToPath(fromModuleUrl));
  return path.join(here, 'nanny-main.js');
}

let spawned = false;

/** 拉起 nanny（幂等：本进程只拉一次；失败静默，绝不拦启动）。 */
export function spawnNanny(): void {
  if (spawned) return;
  spawned = true;
  try {
    const script = resolveNannyScript(import.meta.url);
    const plan = nannyPlan({ env: process.env, script });
    if (!plan) return;
    const child = spawn(plan.cmd, plan.args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env } });
    child.unref();
    log.info(`看护的看护已拉起（pid=${child.pid}）——监督器若无声消失，20 秒内拉回`);
  } catch (e) {
    log.warn('拉起看护失败（不影响启动）：' + (e as Error).message);
  }
}