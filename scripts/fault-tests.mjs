#!/usr/bin/env node
// RWR-B00 · 故障注入测试入口（2026-08-22 升级审查收口）：按分组**自动发现**故障用例并真跑。
//   旧版分组靠手工登记、D05/D06 用例早已落地却仍空组放行（「空组≠失败」被钻成「永远没跑过还回成功」）——
//   现改为按目录发现：目录里有 *.test.ts 就逐文件真跑（带墙钟超时），目录不存在/为空才如实说明并放行。
//   新故障用例只要放进对应目录就自动进门禁，永不烂尾。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { needsShell, spawnCommand, spawnArguments } from './spawn-policy.mjs'; // 「该不该经 shell 起」的唯一真源（自己算一遍就会漏掉规则的下一次调整）
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const beCwd = path.join(root, 'apps', 'backend'); // 故障用例一律以后端目录为 cwd（用例会按相对路径 spawn 子进程——cwd 错了子进程找不到帮手脚本）
// T154 去重：storage / scheduler 两组的目录（test/storage、test/jobs）**已在 apps/backend 的 npm test glob 里**，
//   必跑门禁那一趟（覆盖率门禁带插桩跑 npm test）会连着跑掉——本脚本再跑一遍是纯重复。
//   但 runtime 组指向的 test/fault **不在**那条 glob 里，它是本脚本**唯一**跑得到的东西
//   （T97 的忙循环卡死取证 + 真后端高负载零误杀，单支约 110 秒）：把本脚本整支摘出 required，
//   那条真验就从此零运行器＝少跑一道真验（卡面「fault-tests 从 required 去重」照字面做就是这个后果）。
//   处置：必跑档只留真独立的 fault 目录；storage/scheduler 保留为**可点名的独立入口**（定向复跑用），
//        `--group storage` / `--group scheduler` 照跑不误。能力一条不减，重复的那一遍去掉。
//   ★ 也不要把 test/fault/*.test.ts 塞进 npm test 的 glob：loop-stall 的「真后端 60 秒高负载零误杀」是在
//     机器安静的前提下成立的，扔进 150+ 文件的 node --test 并发池里几乎必然跑成偶发红。保持它独占一次 spawn。
const GROUP_DIRS = {
  runtime: 'apps/backend/test/fault', // T97 运行期故障注入（事件循环忙循环卡死 → 看门狗取证 + 专属码退出；真后端高负载零误杀）
};
const EXTRA_GROUPS = {
  storage: 'apps/backend/test/storage', // RWR-D05 存储故障（空文件/截断/崩溃残留/目录不可写…）——默认已被 npm test glob 覆盖
  scheduler: 'apps/backend/test/jobs', // RWR-D06 调度/任务故障——默认已被 npm test glob 覆盖
};
const PER_FILE_TIMEOUT_MS = 300_000; // 单文件墙钟上限 5 分钟（防挂死 CI；正常每项秒级）

const args = process.argv.slice(2);
const wantGroup = args.includes('--group') ? args[args.indexOf('--group') + 1] : '';
const ALL_GROUPS = { ...GROUP_DIRS, ...EXTRA_GROUPS };
// 点名 --group 时到全表里查（storage/scheduler 定向复跑照旧能用）；不点名只跑默认档（避免必跑档里跑第二遍）。
const entries = wantGroup ? [[wantGroup, ALL_GROUPS[wantGroup] || '']] : Object.entries(GROUP_DIRS);
if (wantGroup && !ALL_GROUPS[wantGroup]) {
  console.error(`[fault] ✖ 没有分组「${wantGroup}」。可用：${Object.keys(ALL_GROUPS).join(' / ')}`);
  process.exit(1);
}
let ran = 0;
let failed = 0;
for (const [g, dir] of entries) {
  const abs = path.join(root, dir || '__nonexistent__');
  const files = fs.existsSync(abs) ? fs.readdirSync(abs).filter((f) => /\.test\.ts$/.test(f)) : [];
  if (!files.length) {
    console.log(`[fault] 分组「${g}」：${dir || '（未登记目录）'} 下尚无故障用例——如实放行（没有用例≠失败）`);
    continue;
  }
  console.log(`\n[fault] 分组「${g}」：发现 ${files.length} 项，逐文件真跑`);
  for (const f of files) {
    const r = spawnSync(spawnCommand('npx'), spawnArguments('npx', ['tsx', '--test', path.join(abs, f)]), {
      cwd: beCwd,
      stdio: 'inherit',
      shell: needsShell(spawnCommand('npx')),
      timeout: PER_FILE_TIMEOUT_MS,
    });
    ran++;
    if (r.status !== 0 || r.error || r.signal) {
      failed++;
      console.error(`[fault] ✖ ${g}/${f} 失败${r.error ? '（' + r.error.message + '）' : ''}${r.signal ? '（信号 ' + r.signal + '·疑似超墙钟被杀）' : ''}`);
    }
  }
}
console.log(`\n[fault] 完成：跑了 ${ran} 项，失败 ${failed} 项`);
if (!wantGroup) console.log(`[fault] ⓘ 存储/调度两组默认不在这里重复跑（已由 apps/backend 的 npm test 覆盖）——定向复跑：node scripts/fault-tests.mjs --group ${Object.keys(EXTRA_GROUPS).join(' / --group ')}`);
process.exit(failed ? 1 : 0);
