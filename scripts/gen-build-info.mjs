#!/usr/bin/env node
// 构建信息（2026-09-27·自检提示词第二版）：安装包里没有代码仓库，跑起来的程序说不出自己是哪一次提交、最近修了什么——
//   云端自检读不到 README，只能把已经修好的毛病再报一遍，也分不清「还没修」和「修了但没装新版」。
//   构建后端时把「提交号 + 构建时刻 + 最近几天升级记录的标题」写进 apps/backend/dist/build-info.json，随包带走；
//   版本接口与系统体检都从这里读。拿不到 git / README 就如实留空，绝不挡构建。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 从 README 的升级历程里取最近 maxDays 天：每天一节「### 2026-09-27 · 标题」，条目取「- **小标题**：…」里的小标题。
 * 只取标题不取正文——体检回执要短，拿标题核对「这件修过没有」足够；要细节再读 README。
 * @param {string} md
 * @param {number} [maxDays]
 * @returns {Array<{ date: string, title: string, items: string[] }>}
 */
export function readmeNotes(md, maxDays = 10) {
  const days = [];
  let cur = null;
  for (const line of String(md || '').replace(/\r\n/g, '\n').split('\n')) {
    const h = /^###\s+(\d{4}-\d{2}-\d{2})\s*[·・]\s*(.+?)\s*$/.exec(line);
    if (h) {
      cur = { date: h[1], title: h[2], items: [] };
      days.push(cur);
      continue;
    }
    if (/^#{1,3}\s/.test(line)) {
      cur = null; // 别的标题（如「第三方开源组件」）：升级历程这一节结束
      continue;
    }
    const it = cur && /^-\s+\*\*(.+?)\*\*/.exec(line);
    if (it) cur.items.push(it[1].trim());
  }
  days.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return days.slice(0, Math.max(0, maxDays));
}

/** 当前提交号（短）：不是仓库 / 没装 git → 空串。 */
export function gitCommit(cwd = ROOT) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

/** 拼出构建信息（纯函数：输入 README 文本与提交号，便于测试）。 */
export function buildInfo(readmeText, commit, now = new Date()) {
  return { commit: commit || '', builtAt: now.toISOString(), notes: readmeNotes(readmeText) };
}

function main() {
  const out = path.join(ROOT, 'apps', 'backend', 'dist', 'build-info.json');
  let readme = '';
  try {
    readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  } catch {
    /* 没有 README（源码导出副本等）：升级记录留空 */
  }
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(buildInfo(readme, gitCommit())), 'utf8');
  } catch (e) {
    console.warn('[build-info] 没写成（不挡构建）：' + (e && e.message));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
