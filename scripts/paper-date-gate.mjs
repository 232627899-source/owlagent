#!/usr/bin/env node
/**
 * P12 · 纸面日期对账闸（2026-09-06）
 *
 * 一句话：**README 的升级历程末节日期，不许落后于最新提交的北京日期。**
 * 落后就说明「今天干的活没写进那张给人看的纸」——纸面与代码历史一漂开，过堂时谁都对不上账。
 *
 * 用法：
 *   npm run paper                                      同下（推荐入口）
 *   node scripts/paper-date-gate.mjs                   对本仓库跑（README 落后 → 退 1）
 *   node scripts/paper-date-gate.mjs --root <dir>      换一个仓库根（测试用）
 *   node scripts/paper-date-gate.mjs --from-date <d>   不跑 git，直接把该日期当「最新提交的北京日期」（测试用，
 *                                                      与 t-status-table.mjs 的 --from-file 同一类测试接缝）
 *
 * 三条口径：
 *   ① 最新提交时刻取 `git log -1 --format=%at`——**秒级 UNIX 戳，与任何时区无关**，比取渲染串稳；
 *      换算成北京日期这一步走 scripts/beijing-time.mjs 的偏移法（Node 侧永不吃 TZ）。
 *   ② 取不到提交时刻（不是 git 仓库 / git 不可用，例如源码导出副本）＝**如实跳过并退 0**。
 *      判不了就说判不了：既不假红（把人堵在一个它根本没检查的事情上），也不假绿（不说自己通过了）。
 *   ③ 「本周一页纸还没生成」只提示、**绝不阻断**——一页纸缺席不该堵死一次紧急推送。
 *
 * 接线说明（重要）：
 *   · 已挂：`package.json` 的 `npm run paper`——**人跑得到、脚本调得到**。先有这一个入口，
 *     免得这支闸建了却谁都不会跑（那样它今天就是零防护，下一轮还极容易被当成「已做」）。
 *   · 未挂：推送前钩子的步骤表。要不要挂进去由钩子那张卡定，理由是钩子文件同时被别的卡认领，
 *     两边同时改必撞车。真要挂，请只挂这一支：它幂等、不随自身提交漂移。
 *   · **不许挂**：编号状态表的 `--check`——重新生成要提交，提交说明里带个编号表就又变了，
 *     结构上追不上自己；挂上去就是落地即假红。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bjDate, bjWeekId } from './beijing-time.mjs';

const selfRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** README 升级历程的节标题：`### YYYY-MM-DD · 标题`。返回最大（最新）那个日期，一个都没有就 null。 */
export function readmeMaxDate(text) {
  const dates = [...String(text ?? '').matchAll(/^### (\d{4}-\d{2}-\d{2}) · /gm)].map((m) => m[1]);
  if (!dates.length) return null;
  return dates.sort()[dates.length - 1];
}

/** 最新提交的北京日期。取不到（非 git 仓库 / git 不可用）返回 null——由调用方如实跳过。 */
export function latestCommitBjDate(rootDir) {
  try {
    const at = execFileSync('git', ['log', '-1', '--format=%at'], { cwd: rootDir, encoding: 'utf8' }).trim();
    if (!/^\d+$/.test(at)) return null;
    return bjDate(Number(at) * 1000);
  } catch {
    return null;
  }
}

/** 纯判定：README 末节日期 ≥ 最新提交北京日期＝过。两个日期都是 `YYYY-MM-DD`，字典序即时间序。 */
export function judgePaperDate({ commitDate, readmeDate }) {
  if (!commitDate) return { ok: true, skipped: true, why: '取不到最新提交时刻（不是 git 仓库或 git 不可用）' };
  if (!readmeDate) return { ok: false, skipped: false, why: 'README 里一个「### 日期 · 标题」节都没有，纸面无从对账' };
  return { ok: readmeDate >= commitDate, skipped: false, why: '' };
}

function argOf(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function main() {
  const rootArg = argOf('--root');
  const root = rootArg ? path.resolve(rootArg) : selfRoot;
  const fromDate = argOf('--from-date');

  const commitDate = fromDate || latestCommitBjDate(root);
  let readmeText = '';
  try { readmeText = fs.readFileSync(path.join(root, 'README.md'), 'utf8'); } catch { readmeText = ''; }
  const readmeDate = readmeMaxDate(readmeText);

  // 只提示不阻断：本周一页纸在不在（缺席不该堵死一次紧急推送）。
  const wid = bjWeekId();
  const weekly = path.join(root, 'docs', 'weekly', `${wid}.md`);
  if (!fs.existsSync(weekly)) {
    console.log(`[paper] 提示：本周一页纸 docs/weekly/${wid}.md 尚未生成——跑一次 node scripts/weekly-onepager.mjs（不阻断本次推送）。`);
  }

  const r = judgePaperDate({ commitDate, readmeDate });
  if (r.skipped) {
    console.log(`[paper] ⓘ 跳过：${r.why}——本闸如实跳过，不假红也不假绿。`);
    return 0;
  }
  if (r.ok) {
    console.log(`[paper] ✓ README 末节 ${readmeDate} ≥ 最新提交北京日期 ${commitDate}`);
    return 0;
  }
  console.error('[paper] ✖ 纸面落后于代码历史：');
  console.error(`    最新提交（北京日期）：${commitDate}`);
  console.error(`    README 升级历程末节：${readmeDate ?? '（一节都没有）'}`);
  console.error(`  ⇒ 给 README 补一节 "### ${commitDate} · <白话标题>"（逐个列全编号，别写区间）再推。`);
  console.error('    确需强推：OWL_HOOKS_SKIP=1 git push（留痕）或 git push --no-verify（不留痕）——两条逃生口一条没少。');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.exit(main());
}
