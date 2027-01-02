#!/usr/bin/env node
// 回归用例会写入并清理临时附件，禁止继承服务实际使用的独立附件卷。
delete process.env.OWLAGENT_FILES_ROOT;
// RWR-B00 · 后端测试运行器：默认跑 apps/backend 的默认套件（npm test＝regression）；传文件参数则 tsx --test 只跑那些。
// 2026-08-22：补墙钟超时（升级审查「清单里的 timeoutMs 只是描述、从不约束子进程」核验属实收口）——
//   挂死的测试不再拖死 CI/本地：超时被杀即失败并如实说明。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsShell, spawnCommand, spawnArguments } from './spawn-policy.mjs'; // 「该不该经 shell 起」的唯一真源（绝对路径一律不经 shell）
import { testConcurrencyArgs } from './test-concurrency.mjs';
import { sweepBeforeTests } from './sweep-test-temp.mjs'; // 开跑前顺手清过期测试残留（已知问题第 11 条根治）

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
sweepBeforeTests('backend-tests'); // 临时目录攒上万条目会把整台机器拖慢（真机实测），开跑前清一遍过期的
const files = process.argv.slice(2);
const cwd = path.join(root, 'apps', 'backend');
// 2026-10-19：这条注释原先写「全量套件正常约 1 分钟」——**早就不是了**。实测本机 3,151 条要 ~780 秒（13 分钟），
//   而墙钟上限还是当年按 1 分钟定的 900 秒：pre-push 连撞两次 ETIMEDOUT（机器一忙就超），把「配置错」和「跑得慢」混成一个红。
//   现给全量 30 分钟、定向 15 分钟——仍是「超时即失败、绝不假绿」，只是不再卡在刀口上。
// 2026-10-19：全量从 1,800s 提到 2,700s——真机上出现过「套件跑完 3182/3183 全绿、用时 1,817s，却被 1,800s 墙钟掐断」
//   （退出码非 0 → 钩子把一次全绿判成未过）。超时只是防挂死的保险，不该比本机最慢一次还紧。
const timeout = files.length ? 900_000 : 2_700_000;
const r = files.length
  ? spawnSync(process.execPath, ['--import', 'tsx', '--test', ...testConcurrencyArgs().slice(1), ...files.map((f) => path.resolve(f))], { cwd, stdio: 'inherit', shell: false, timeout })
  : spawnSync(spawnCommand('npm'), spawnArguments('npm', ['test']), { cwd, stdio: 'inherit', shell: needsShell(spawnCommand('npm')), timeout });
if (r.error || r.signal) {
  console.error(`[backend-tests] ✖ 子进程异常终止${r.signal ? `（信号 ${r.signal}）` : ''}${r.error ? `：${r.error.message}` : ''}——疑似超过墙钟 ${Math.round(timeout / 1000)}s 被杀（按失败处理，绝不假绿）`);
  process.exit(1);
}
process.exit(r.status ?? 1);
