#!/usr/bin/env node
import path from 'node:path';
// C26（2026-09-07 返工）· 「这条命令该不该经 shell 起」的**唯一真源**（纯函数，好单测）。
//
// 病根（复核实测）：verify.mjs 的 run() 一律 `shell: process.platform === 'win32'`。
// 同一次收口把两处 compileall 的命令从裸词 `python` 换成了受控 venv 的**绝对路径**，
// 而 shell:true 只做字符串拼接、不加引号——仓库一旦落在带空格的路径下（`C:\Users\某某\My Projects\owlagent`），
// 命令就在空格处被劈开。端到端实测：
//   spawnSync('C:/…/sp ace/Scripts/python.exe', ['-c','print(1)'], {shell:true})
//     → cmd 报「'C:/…/sp' 不是内部或外部命令」，status=1；
//   同一路径 shell:false → 真的把那个 exe 起起来了（拿到的是它自己的输出）。
// 换绝对路径之前那两行传的是裸词 python（由 PATH 解析，永远没有这个问题），
// 所以这是收口新引入的能力弱化：干净克隆到带空格的路径下就跑不了根验证（铁律 0）。
//
// 判据（按事实，不按命令名，也不按「绝对还是相对」）：
//   · 非 Windows：一律不用 shell（POSIX 上 spawn 直接找 PATH，本来就不需要）；
//   · Windows 上只有**裸词命令**（npm / npx / node —— 整串里一个路径分隔符都没有）才要 shell：
//     它们在 Windows 上是 .cmd 包装，spawn 不替你补 PATHEXT，不经 shell 找不到；
//   · 只要串里带了路径分隔符（绝对路径、UNC、`./tools/x.exe`、`my tools/x.exe` 都算），
//     spawn 自己就按 cwd / 盘符解析得到，**本来就不需要 PATH**；走 shell 反而只做字符串拼接、
//     不加引号，在空格处被劈开。
//
// 2026-09-07 第二轮返工修正了判据的写法：原来写的是「绝对路径不用 shell」，于是
// `needsShell('my tools/x.exe','win32')` 与 `needsShell('./tools/x.exe','win32')` 都答 true——
// 而真起进程的实测表明劈开的原因是**空格**、跟「绝对还是相对」没关系（同一份 exe：
// shell:true 报「'C:\…\sp' 不是内部或外部命令」status=1；shell:false 拿到 'ok'）。
// 今天没有调用点传相对路径，所以那是潜伏，但文件头把判据讲成「绝对路径本来就不需要 PATH 解析」，
// 读者会以为空格这件事已经被判据本身管住了。现在判据换成「有没有路径分隔符」，两种形态一起管住。
//
// 为什么单独一个模块：这条规则原先在 scripts/ 下多处各写一遍字面量 `shell: process.platform === 'win32'`
// （run-legacy-tests.mjs 已经因为同一个坑显式写死过一处 shell:false 并留了注释，只是 verify 漏了）。
// 现在 scripts/ 下**全部**起子进程的地方都改成调这里——verify.mjs 的 run()、run-legacy-tests.mjs、
// run-frontend-tests.mjs、run-backend-tests.mjs、coverage-gate.mjs、fault-tests.mjs、typecheck-test.mjs。
// 「全部」不是数出来的，是 scripts/single-source-gate.mjs 盯着的：scripts/ 下再出现一处自己算
// `shell: process.platform === 'win32'` 当场红（枚举式清点在写下的当天就会不全，这一轮吃过这个亏）。
// 判据独立出来还有一层好处：测得动。夹具喂一组命令进去直接看它答什么，
// 再拿一个**路径带空格的真可执行文件**两种起法各起一次，看谁起得来（见
// apps/backend/test/unit/spawn-policy.test.ts，不是「读源码看有没有写 shell:false」）。

/**
 * 这条命令该不该经 shell 起。
 * @param {string} cmd 要执行的命令（裸词、绝对路径或相对路径）
 * @param {string} [platform] 平台标识，默认当前进程的（测试可显式传 'win32' / 'linux'）
 * @returns {boolean}
 */
export function needsShell(cmd, platform = process.platform) {
  if (platform !== 'win32') return false;
  const c = String(cmd || '');
  if (!c) return false;
  if (/\.(?:cmd|exe)$/i.test(c)) return false;
  // 盘符相对形态（`C:python`）里没有分隔符，但它同样由 spawn 自己解析，不需要 shell。
  if (/^[A-Za-z]:/.test(c)) return false;
  return !/[\\/]/.test(c);
}

/**
 * Resolve common Windows command shims without enabling shell argument parsing.
 * The returned executable can be passed directly to spawnSync with shell false.
 */
export function spawnCommand(cmd, platform = process.platform) {
  const value = String(cmd || '');
  if (platform !== 'win32' || !value || /[\\/]/.test(value) || /\.cmd$/i.test(value)) {
    return value;
  }
  if (/^(npm|npx)$/i.test(value) && platform === process.platform) return process.execPath;
  const shims = { npm: 'npm.cmd', npx: 'npx.cmd', node: 'node.exe', git: 'git.exe', powershell: 'powershell.exe', python: 'python.exe', py: 'py.exe' };
  return shims[value.toLowerCase()] || value;
}

/**
 * Add the npm CLI entry point when npm or npx is launched through node.exe.
 */
export function spawnArguments(cmd, args = [], platform = process.platform) {
  const value = String(cmd || '').toLowerCase();
  if (platform !== 'win32' || platform !== process.platform || !/^(npm|npx)$/.test(value)) {
    return args;
  }
  const cli = value === 'npm' ? 'npm-cli.js' : 'npx-cli.js';
  return [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', cli), ...args];
}
