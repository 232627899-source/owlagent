#!/usr/bin/env node
/**
 * T92 · 写长说明时把 .gitmessage 的骨架带出来（只在不带 -m、真开编辑器的那一次）。
 *
 * 为什么是钩子而不是 `git config commit.template .gitmessage`：
 *   commit.template 指着的文件**一旦读不到，git 直接 fatal、exit 128、提交彻底做不成**
 *   （2026-09-07 自建 main+worktree 的临时仓库实测：worktree 里 `git commit` 就是这个下场）。
 *   而 commit.template 写的是**共享**的 .git/config，对全部 linked worktree 一起生效，
 *   .gitmessage 又不一定在每个 worktree 的工作副本里（本仓当时挂着 8 个 worktree，一个都没有），
 *   `git stash -u` / `git clean -xdf` / checkout 到旧提交也会让主仓落进同一个状态。
 *   拿「有可能让提交做不成」去换一个便利，是拿能力换方便——所以改成钩子：
 *   骨架照样带出来，而这份钩子无论出什么岔子都 exit 0，绝不挡住提交。
 *
 * git 传进来的三个参数：<消息文件> [<来源>] [<sha>]。来源为空＝普通 `git commit`（要开编辑器），
 * 这正是 commit.template 生效的那一种；message(-m) / merge / squash / commit(--amend, -c) 一律不动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

try {
  const skip = String(process.env.OWL_HOOKS_SKIP || '').toLowerCase();
  const msgFile = process.argv[2];
  const source = String(process.argv[3] || '');
  if (!(skip === '1' || skip === 'true' || skip === 'yes') && msgFile && !source) {
    const tpl = path.join(root, '.gitmessage');
    // 模板不在就什么都不做：它是便利不是门禁，缺了顶多少一份骨架，绝不能变成提交做不成。
    if (fs.existsSync(tpl)) {
      const skeleton = fs.readFileSync(tpl, 'utf8');
      const current = fs.existsSync(msgFile) ? fs.readFileSync(msgFile, 'utf8') : '';
      // 骨架全是 # 注释行，放最前面（跟 commit.template 一样的位置），git 与 commit-msg 都会把它剔掉。
      if (!current.includes(skeleton.split('\n')[0])) {
        fs.writeFileSync(msgFile, `${skeleton}${skeleton.endsWith('\n') ? '' : '\n'}${current}`, 'utf8');
      }
    }
  }
} catch (e) {
  console.log(`[prepare-commit-msg] ⓘ 带骨架时出错，已跳过（绝不因此挡住提交）：${e && e.message ? e.message : e}`);
}
process.exit(0);
