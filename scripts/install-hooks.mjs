#!/usr/bin/env node
/**
 * T151 · 把 git 的 core.hooksPath 指到仓库内的 scripts/git-hooks（随 npm install 的 prepare 自动执行）。
 *
 * 铁律 0：任何异常都不许让 `npm install` 失败——装依赖是最基础的能力，
 * 所以这里一律「打印中文说明后 exit 0」；只有显式 --strict 时才返回非 0（供单测校验错误分支）。
 *
 * 用法：node scripts/install-hooks.mjs [--root <目录>] [--strict]
 *   --root 供单测指定一个非 git 目录，避免动到真仓库的 git 配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const strict = process.argv.includes('--strict');
const rootArg = process.argv.indexOf('--root');
const root = rootArg >= 0 && process.argv[rootArg + 1]
  ? path.resolve(process.argv[rootArg + 1])
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function bye(code) { process.exit(strict ? code : 0); }

try {
  // worktree 场景 .git 是文件不是目录，两种都算。
  if (!fs.existsSync(path.join(root, '.git'))) {
    console.log('[hooks] 不是 git 工作副本，跳过安装（打包产物 / 源码导出副本里属正常现象）。');
    bye(1);
  } else {
    const probe = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: root, encoding: 'utf8', windowsHide: true,
    });
    if (probe.error || probe.status !== 0) {
      console.log('[hooks] 未找到可用的 git，跳过安装（不影响装依赖，装好 git 后跑 npm run hooks:install 即可）。');
      bye(1);
    } else {
      // macOS / Linux 只执行带可执行位的钩子，没有就悄悄跳过——提交检查等于没装。从 Windows 拷来的副本常常丢这一位。
      if (process.platform !== 'win32') {
        const dir = path.join(root, 'scripts', 'git-hooks');
        for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (!name.includes('.')) fs.chmodSync(path.join(dir, name), 0o755);
      }
      // 用仓库相对路径：整个目录搬到别的机器/别的盘也不失效。
      const set = spawnSync('git', ['config', 'core.hooksPath', 'scripts/git-hooks'], {
        cwd: root, encoding: 'utf8', windowsHide: true,
      });
      if (set.error || set.status !== 0) {
        console.log(`[hooks] 写 core.hooksPath 失败，跳过安装：${(set.stderr || set.error?.message || '').trim()}`);
        bye(1);
      } else {
        console.log('[hooks] ✓ core.hooksPath → scripts/git-hooks（pre-push 跑 类型检查+后端测试+源码门禁；commit-msg 查品牌词、AI 署名与验证三段；prepare-commit-msg 带出 .gitmessage 骨架）');
        // 提交骨架**不再**走 `git config commit.template`。
        // 实测（2026-09-07，自建 main+worktree 的临时仓库）：commit.template 指着的文件读不到时，
        // `git commit` 直接 `fatal: could not read '.gitmessage'`、exit 128，提交彻底做不成；
        // 而这条 config 写的是**共享**的 .git/config，对全部 linked worktree 一起生效，
        // .gitmessage 又未必在每个 worktree 的工作副本里。骨架改由 prepare-commit-msg 钩子带出来，
        // 那份钩子缺了模板只是少一份骨架，绝不会挡住提交。
        // 这里顺手把**我们自己**早先设进去的那条拆掉（只认字面值 '.gitmessage'，别人手设的别的值一律不碰）。
        const cur = spawnSync('git', ['config', '--get', 'commit.template'], {
          cwd: root, encoding: 'utf8', windowsHide: true,
        });
        if (!cur.error && cur.status === 0 && (cur.stdout || '').trim() === '.gitmessage') {
          const un = spawnSync('git', ['config', '--unset', 'commit.template'], {
            cwd: root, encoding: 'utf8', windowsHide: true,
          });
          console.log(un.error || un.status !== 0
            ? `[hooks] ⓘ 想拆掉旧的 commit.template=.gitmessage 没成（不影响钩子）：${(un.stderr || un.error?.message || '').trim()}`
            : '[hooks] ✓ 已拆掉旧的 commit.template=.gitmessage（它在没有该文件的 worktree 里会让 git commit 直接 fatal），骨架改由 prepare-commit-msg 钩子带出来');
        }
        console.log('[hooks] 逃生口：OWL_HOOKS_SKIP=1 会跳过并在 logs/hooks-bypass.log 留一行；git --no-verify 也能跳过但不留痕。');
      }
    }
  }
} catch (e) {
  console.log(`[hooks] 安装钩子时出错，已跳过（不影响装依赖）：${e && e.message ? e.message : e}`);
  bye(1);
}
