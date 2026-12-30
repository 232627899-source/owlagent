#!/usr/bin/env node
/**
 * T151 · 提交说明门禁：拒第三方品牌名（词表 docs/brand-words.txt）与 AI 署名。
 *
 * T92（2026-09-06）· 验证三段「后端 N/N · 引擎 M/M · 前端 K/K」升为**硬门禁**，判定真源在
 * scripts/commit-counts.mjs。这道闸保证的是「三段齐全、格式统一、没跑的那一面写明没跑」，
 * 它保证不了数字为真——别在别处把它引用成「已对账」。
 * 为了不把文档提交、并回提交、单面提交拦死（也为了不逼人编数字），判定分三档：
 *   · 只动文档/留档 → 免检；git 正在续做一次操作（merge/revert/rebase…）→ 免检；
 *   · 按本次改动面裁剪必填段（只动引擎就只要引擎段），未动的面写「—（未跑）」照样算在场；
 *   · 拿不到暂存清单 → 只要求至少一段（不知道改了什么就没有依据点名某个面）。
 * 判完之后再拿 qa_reports/verify-<父提交短 sha>-*.json 里的机器计数对一次账：**只提示、永不拦**
 * （只改一个面时另一面本来就没跑，拦了就是把「本来能提交的活」变成「做不到 + 一句提示」）。
 *
 * 逃生口：OWL_HOOKS_SKIP=1 跳过全部判定并留痕；OWL_COMMIT_COUNTS_SKIP=1 只跳过三段判定并留痕；
 * OWL_HOOKS_REQUIRE_COUNTS=0/false/no 显式关掉三段判定并留痕（1/true/yes 强制开，老脚本原样可用；
 * 不设值或空串＝开）；git commit --no-verify 也能跳过但不留痕。
 *
 * 测试注入口：OWL_COMMIT_FILES（逗号分隔的暂存清单）、OWL_COMMIT_GIT_DIR（git 状态目录）。
 * 这两个能直接改判定结果（伪造暂存清单＝伪造必填段；伪造 git 目录＝伪造「正在续做」免检），
 * 所以给它们上了**两道**——两道都在，才算跟三个正规逃生口一样强：
 *   ① 只在 OWL_HOOKS_TEST=1 时生效，没有这个开关一律忽略并打一行警告；
 *   ② 真用上了就照样往 logs/hooks-bypass.log 写一行 skip=TEST_INJECTION:<用了哪个>。
 * 上一轮只做了 ①，实测 `OWL_HOOKS_TEST=1 OWL_COMMIT_FILES=README.md` 仍能让任意提交走文档免检
 * 且一行痕都不留——比三个正规逃生口更强。现在两道齐了。
 * 另两个（OWL_COMMIT_REPORT_DIR / OWL_HOOKS_LOG_DIR）只改「去哪读/去哪写」、不改判定，未加开关；
 * 但要知道改 OWL_HOOKS_LOG_DIR 会把逃生口留痕写到别处去。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadBrandWords, findBrandHits, findAiSignature } from '../brand-words.mjs';
import { checkCommitCounts, matchGitStateMarker, SEGMENT_LABELS, FACE_ORDER, FACE_LABEL } from '../commit-counts.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 逃生口留痕：单行、可 grep（与 pre-push.mjs 同款——钩子各自自包含，少一个 import 少一个炸点）。 */
function logBypass(hook, reason) {
  try {
    const dir = process.env.OWL_HOOKS_LOG_DIR || path.join(root, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    let branch = 'unknown';
    try {
      const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
      if (!r.error && r.status === 0 && r.stdout) branch = r.stdout.trim() || 'unknown';
    } catch { /* 取不到分支名不影响留痕 */ }
    let user = 'unknown';
    try { user = os.userInfo().username || 'unknown'; } catch { /* 容器里可能没有用户信息 */ }
    fs.appendFileSync(
      path.join(dir, 'hooks-bypass.log'),
      `${new Date().toISOString()}\t${hook}\tskip=${reason}\tuser=${user}\tbranch=${branch}\n`,
      'utf8',
    );
    return true;
  } catch (e) {
    console.log(`[${hook}] 逃生口留痕失败（不拦提交）：${e && e.message ? e.message : e}`);
    return false;
  }
}

const skip = String(process.env.OWL_HOOKS_SKIP || '').toLowerCase();
if (skip === '1' || skip === 'true' || skip === 'yes') {
  logBypass('commit-msg', 'OWL_HOOKS_SKIP');
  console.log('[commit-msg] 已按 OWL_HOOKS_SKIP 跳过门禁，已在 logs/hooks-bypass.log 留痕一行。');
  process.exit(0);
}

const msgFile = process.argv[2];
if (!msgFile || !fs.existsSync(msgFile)) {
  console.log('[commit-msg] ✖ 没拿到提交说明文件（钩子被错误调用）——为免漏检，本次提交按失败处理。');
  process.exit(1);
}

// git 的模板注释行（# 开头）不参与判定。
const raw = fs.readFileSync(msgFile, 'utf8');
const msg = raw.split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n');

let words;
try {
  words = loadBrandWords(root);
} catch (e) {
  console.log(`[commit-msg] ✖ ${e.message}`);
  process.exit(1);
}

const hits = findBrandHits(msg, words.deny, words.allow);
if (hits.length) {
  for (const h of hits) {
    console.log(`[commit-msg] ✖ 提交说明含第三方品牌名：「${h.word}」（第 ${h.line} 行）`);
  }
  console.log('[commit-msg]   项目规则：品牌名不进源码/注释/界面文案/README/提交说明，改用中性说法（如「主流剪辑软件」）。');
  console.log('[commit-msg]   词表：docs/brand-words.txt');
  process.exit(1);
}

const sig = findAiSignature(msg);
if (sig) {
  console.log(`[commit-msg] ✖ 提交说明含 AI 署名：「${sig.snippet}」——本项目绝不加 AI 署名，请删掉该行。`);
  process.exit(1);
}

// ── 验证三段（T92·硬门禁）──────────────────────────────────────────────────────
// 上面的品牌词与 AI 署名两段已经判完：下面这些豁免与逃生口**只对三段生效**，
// 对那两段一律无效（文档提交照样禁品牌名与 AI 署名）。

const countsSkip = String(process.env.OWL_COMMIT_COUNTS_SKIP || '').toLowerCase();
if (countsSkip === '1' || countsSkip === 'true' || countsSkip === 'yes') {
  logBypass('commit-msg', 'COUNTS');
  console.log('[commit-msg] 已按 OWL_COMMIT_COUNTS_SKIP 跳过三段判定（品牌词与 AI 署名照查），已在 logs/hooks-bypass.log 留痕一行。');
  process.exit(0);
}
// 开关两种写法都认：0/false/no 显式关（打包验证目录、外部克隆环境）；1/true/yes 强制开（老脚本原样可用）；
// 不设值或空串＝开——空串必须落在「开」这一侧，否则老调用方的语义会被悄悄改掉。
const requireCounts = String(process.env.OWL_HOOKS_REQUIRE_COUNTS || '').toLowerCase();
if (requireCounts === '0' || requireCounts === 'false' || requireCounts === 'no') {
  logBypass('commit-msg', 'COUNTS_OFF');
  console.log('[commit-msg] 已按 OWL_HOOKS_REQUIRE_COUNTS=0 关掉三段判定，已在 logs/hooks-bypass.log 留痕一行。');
  process.exit(0);
}

/** 跑一条 git 子命令取 stdout；取不到（没装 git / 不是工作副本）返回 null。 */
function gitOut(args) {
  try {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return null;
    return r.stdout;
  } catch { return null; }
}

/**
 * 注入口的总闸：只有 OWL_HOOKS_TEST=1 才认 OWL_COMMIT_FILES / OWL_COMMIT_GIT_DIR。
 * 没开开关却设了值＝有人在真环境里试图伪造判定输入，忽略并当场喊一声（判定照常走真仓库）。
 */
const testMode = String(process.env.OWL_HOOKS_TEST || '').toLowerCase();
const injectionAllowed = testMode === '1' || testMode === 'true' || testMode === 'yes';
function injected(name) {
  const v = String(process.env[name] || '').trim();
  if (!v) return '';
  if (!injectionAllowed) {
    console.log(`[commit-msg] ⚠ 忽略 ${name}：它能直接改判定结果，只在 OWL_HOOKS_TEST=1 下生效。本次按真仓库状态判。`);
    return '';
  }
  return v;
}
if (injectionAllowed) {
  console.log('[commit-msg] ⚠ OWL_HOOKS_TEST=1：判定用的可能是注入的假暂存清单/假 git 目录，不是真仓库状态。');
  // 第二道：真用上了注入口就照样留一行痕。开关本身只挡住「顺手设一个环境变量」，
  // 挡不住「连开关一起设」；没有这一行，注入口仍然比三个正规逃生口更强——它们都会 logBypass，
  // 它却能悄没声地把任意提交判成免检（2026-09-07 复核实测：hooks-bypass.log 一行都不写）。
  // 只在**真设了值**时写，免得所有测试都白白多出一行。
  const used = ['OWL_COMMIT_FILES', 'OWL_COMMIT_GIT_DIR'].filter((n) => String(process.env[n] || '').trim());
  if (used.length) logBypass('commit-msg', `TEST_INJECTION:${used.join('+')}`);
}

/** 按 NUL 切 `-z` 输出（末尾那个 NUL 会切出一个空串，filter 掉）。 */
const splitZ = (out) => out.split('\0').map((s) => s.trim()).filter(Boolean);

/**
 * 机器留档里的「是不是这么回事」标志位怎么读——**默认拒绝**那一侧。
 * 留档是别的程序写的 JSON，同一个意思可能写成 true / "true" / 1 / "yes"；
 * 只认 `=== true` 就等于给「写法不标准」开了一道免检门。所以反过来：
 * 字段没出现、或明确写着「没有这回事」（false / 0 / 空串 / "false" / "no"）才算否，其余一律算是。
 */
function isTruthyFlag(v) {
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== 'false' && s !== '0' && s !== 'no';
}

/**
 * 本次要提交哪些文件。
 * 取不到一律返回 null（**不是空数组**）——「不知道改了什么」与「什么都没改」是两回事，
 * 判定那边靠这个区别决定要不要按面裁剪。
 * 只兜到 git diff --cached 为止：`git ls-files --cached` 列的是**整棵已跟踪的树**而不是本次暂存，
 * 拿它兜底会让每一笔提交都被判成「跨三个面」＝要求三段全写，反而造出误拦。
 * （实测：新建的空仓库还没有 HEAD 时，git diff --cached --name-only 照样 rc=0 正常列出暂存文件。）
 *
 * `-z` 到底管什么（2026-09-07 复核实测重写——上一版把两道防线的分工写反了）：
 *   · **它管切分**。`-z` 用 NUL 分隔，下面的 splitZ 才切得开。把 `-z` 撤掉，输出是换行分隔的，
 *     splitZ 找不到一个 NUL，于是**整份输出被当成一个路径**：实测暂存 `.gitignore` +
 *     `apps/backend/src/a.ts` 两个文件、说明只写「前端 1/1」，带 `-z` 当场拦下并点名「后端」，
 *     撤掉 `-z` 就 exit 0 放行了（那一坨假路径既不算文档也归不了面 → 掉进 unknown → 松成「至少一段」）。
 *     这条由「钩子 29」正面咬住。
 *   · **它不是中文名那条坑的唯一防线**。core.quotepath（默认 true）确实会把非 ASCII 路径输出成
 *     `"docs/RPA/RPA\345\217\257….md"`（扩展名成 `.md"`、目录前缀也对不上，本仓现有 10 个这样的路径），
 *     但 normPath 里的 unquoteGitPath 是第二道，会把它反解回来。实测把 `-z` 单独撤掉之后，
 *     中文名的四个方向（文档免检、后端归面、补齐放行、中文加空格）**全部仍然正确**。
 *     所以别把「不带 -z 扩展名就会变成 .md 加一个引号」写成后果——那是**没有第二道**时的后果。
 * `-z` 仍然要带：它让第一道从根上不产生引用，也是多文件切得开的唯一依据。
 *
 * **输入集的已知边界**（2026-09-07 用探针钩子逐个实测，写在这里免得下一个人以为它覆盖了全集）：
 *   · `git commit -a` 与 `git commit <路径>` —— git 会把临时索引经 GIT_INDEX_FILE 传给钩子，
 *     这里读到的正是「这一笔要提交的那些文件」，两种都实测对得上，不需要另外兜；
 *   · `git commit --amend` **同时还暂存了别的文件**时，这里读到的是**增量**（索引相对 HEAD 的差异），
 *     不含被改写的那一笔原有的文件。也就是说：先提交一笔后端改动，再 amend 上一个文档并把说明改成
 *     纯文档说明，本闸会按「只动文档」免检。git 对 `--amend -m` 不给钩子任何可区分的信号
 *    （实测 prepare-commit-msg 拿到的来源同样是 message、没有 sha），所以这一条现在**没堵**。
 *     反方向的「宁可多要求」也不行：拿 HEAD^ 去兜会让每一笔普通提交都被当成含上一笔的内容，
 *     那是把本来能提交的活堵死。留成已知边界，别写成「所以不会漏」。
 */
function stagedFiles() {
  const inj = injected('OWL_COMMIT_FILES');
  if (inj) return { files: inj.split(',').map((s) => s.trim()).filter(Boolean), fromParent: false };
  const out = gitOut(['diff', '--cached', '--name-only', '-z']);
  if (out === null) return { files: null, fromParent: false };
  const list = splitZ(out);
  if (list.length) return { files: list, fromParent: false };
  // 暂存区差异为空：**不等于**不知道改了什么。`git commit --amend` 只改说明时就是这个状态，
  // 而这次提交真正的内容摆在 HEAD^..索引 里。旧版把它和「拿不到清单」并成一档，
  // 实测同一条文档提交 commit 放行、紧接着 amend 改个错别字就被拦。
  // 没有 HEAD^（仓库第一笔或对根提交做 amend）就如实返回 null——宁可少要求，也不拿一棵整树当依据。
  //
  // fromParent=true 是**给判定那边的诚实标注**：这份清单说的是上一笔的内容，不是这一笔的。
  // `--allow-empty` 走的也是这条路，而它这一笔真的什么都没改——上一轮漏了这个区别，
  // 实测把「上一笔改了后端、这一笔 --allow-empty」判成「必须写后端段」。
  // 两者在钩子这里分不开（见 commit-counts.mjs 里 parentFallback 那段实测），所以标注出来、由判定取并集。
  if (gitOut(['rev-parse', '--verify', '--quiet', 'HEAD^']) === null) return { files: null, fromParent: false };
  const amended = gitOut(['diff', '--cached', '--name-only', '-z', 'HEAD^']);
  if (amended === null) return { files: null, fromParent: false };
  const amendedList = splitZ(amended);
  if (amendedList.length) {
    console.log(`[commit-msg] ⓘ 暂存区没有差异：这一笔要么是 --amend（内容＝上一笔那 ${amendedList.length} 个文件），`
      + '要么是 --allow-empty（什么都没改）——git 不给钩子任何可区分的信号，所以两种解释都算数。');
  }
  return { files: amendedList, fromParent: true };
}

/**
 * git 是不是正处在「续做一次操作」的中途（merge / revert / cherry-pick / rebase…）。
 * 用 git rev-parse --git-path 取真实 git 目录，绝不拼 .git/——worktree 里 .git 是文件不是目录。
 * 读不到 git 目录时返回 null＝不免检（默认拒绝方向）。
 */
function gitStateMarker() {
  const dirRaw = injected('OWL_COMMIT_GIT_DIR') || (gitOut(['rev-parse', '--git-path', '.']) || '').trim();
  if (!dirRaw) return null;
  try {
    return matchGitStateMarker(fs.readdirSync(path.resolve(root, dirRaw)));
  } catch {
    return null;
  }
}

const staged = stagedFiles();
const marker = gitStateMarker();
const verdict = checkCommitCounts({
  msg,
  files: staged.files,
  gitState: marker ? { resuming: true, marker } : null,
  filesFromParent: staged.fromParent,
});

for (const w of verdict.warnings) console.log(`[commit-msg] ⓘ ${w}`);

if (verdict.exempt) {
  console.log(`[commit-msg] 三段判定免检：${verdict.exemptReason}。`);
} else if (!verdict.ok) {
  if (verdict.mode === 'any-one') {
    console.log('[commit-msg] ✖ 提交说明里一段验证计数都没有。');
    const why = {
      'no-list': '拿不到暂存清单',
      // 空清单只有一条来路：暂存区没差异，退到 HEAD^ 也没差异（HEAD^ 压根不在时走的是 no-list 那档）。
      empty: staged.fromParent ? '暂存区没有差异，退到 HEAD^ 看也是空的' : '暂存区没有差异',
      'no-face': '没识别出改动面',
    };
    console.log(`[commit-msg]   本次${why[verdict.anyOneWhy] || '判不出改动面'}，所以不点名某一段，但至少要写一段（${SEGMENT_LABELS.join(' / ')} 任选）。`);
  } else {
    console.log(`[commit-msg] ✖ 提交说明缺验证段：${verdict.missing.map((s) => `「${s}」`).join('、')}（本次必填：${verdict.required.join(' · ')}）。`);
    if (verdict.parentFallback) {
      console.log(`[commit-msg]   （这一笔暂存区没差异：写「${verdict.required.join(' · ')}」段，或者随便写一段——`
        + '本次要是 --allow-empty，什么都没改，那就写哪一段都行。）');
    }
  }
  for (const m of verdict.malformed) {
    console.log(`[commit-msg] ✖ 「${m.label} ${m.raw}」有数字却不是「通过数/总数」——要么写成 ${m.label} N/N，要么写成占位。`);
  }
  if (verdict.triggers.length) {
    console.log(`[commit-msg]   点名依据（本次暂存的文件，最多列 3 个）：${verdict.triggers.join('、')}`);
  }
  console.log('[commit-msg]   三条出路，任选一条：');
  console.log(`[commit-msg]     1) 补写真数字，例：${(verdict.missing[0] || verdict.required[0] || '后端')} 1942/1942`);
  console.log(`[commit-msg]     2) 这一面本次确实没跑，就写诚实占位，例：${(verdict.missing[0] || verdict.required[0] || '后端')} —（未跑）——闸认这种写法，绝不要求编数字`);
  console.log('[commit-msg]     3) 确有急事：OWL_COMMIT_COUNTS_SKIP=1 git commit …（放行，并在 logs/hooks-bypass.log 留一行）');
  console.log('[commit-msg]   这道闸保证的是「三段齐全、格式统一、没跑的写明没跑」，它保证不了数字为真。');
  process.exit(1);
}

/**
 * 与机器留档对账：**只提示，永不拦**。
 * 合法场景太多（只改一个面时另一面压根没跑、定向档只跑一支、报告在另一台机器上、这次没跑 verify），
 * 拦了就是把「本来能提交的活」变成「做不到 + 一句提示」。第一阶段只把差异摆出来给人看。
 */
function reconcileWithReport() {
  const dir = process.env.OWL_COMMIT_REPORT_DIR || path.join(root, 'qa_reports');
  const handWritten = SEGMENT_LABELS.filter((l) => verdict.parsed[l].status === 'counts');
  if (!handWritten.length) return; // 一个真数字都没写（全是占位）＝没什么可对账的
  const sha = (gitOut(['rev-parse', '--short', 'HEAD']) || '').trim();
  if (!sha) return; // 还没有父提交（仓库第一笔）
  let picked = null;
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith(`verify-${sha}-`) || !f.endsWith('.json')) continue;
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!j || !j.counts || !FACE_ORDER.some((k) => j.counts[k])) continue;
    if (!picked || String(j.generatedAt || '') > String(picked.json.generatedAt || '')) picked = { file: f, json: j };
  }
  if (!picked) {
    console.log(`[commit-msg] ⓘ 没找到本次提交对应的机器留档（qa_reports/verify-${sha}-*.json 里没有带计数的报告）——三段数字无从对账，只提示不拦。`);
    console.log('[commit-msg]   跑一次 `npm run verify` 就会生成；跑完记得把 qa_reports/verify-*.json 一起 git add。');
    return;
  }
  if (picked.json.status !== 'passed') {
    console.log(`[commit-msg] ⓘ 机器留档 ${picked.file} 是 status=${picked.json.status}（没全绿），不拿它对账，只提示一句。`);
    return;
  }
  const diffs = [];
  const unmeasured = []; // 这一面根本没得比（机器侧留白 / 标着残缺 / 数字不可读）
  let compared = 0;
  for (const label of handWritten) {
    const face = FACE_ORDER.find((k) => FACE_LABEL[k] === label);
    const m = picked.json.counts[face];
    if (!m || typeof m.pass !== 'number' || typeof m.total !== 'number') {
      unmeasured.push(`${label}（这份留档里没有这一面的机器计数）`);
      continue;
    }
    // 「这份计数能不能当完整结果比」按**默认拒绝**判，不按 `=== true` 判：
    // 留档是别的程序写的 JSON，partial 写成字符串 "true"、写成 1，都是「那一趟没跑完」的意思。
    // 上一版用严格相等，实测喂 {"partial":"true"} 就绕过了这道守卫、照打「✓ …一致」。
    // 所以反过来写：字段在场且不是明确的「没有这回事」，一律当残缺。
    if (isTruthyFlag(m.partial)) {
      unmeasured.push(`${label}（机器计数标着 partial＝那一趟没跑完，不拿它当完整结果）`);
      continue;
    }
    // 那一面有失败条目时同样不比。留档整体 status 已经在上面挡过一道，但单面 failed 是另一回事：
    // 实测 {pass:1940,total:1942,failed:1,skipped:1,passCountsSkipped:false} 手打「1941/1942」
    // 会命中下面「跳过计入通过」的读法而拿到一个 ✓——可那一趟明明败了 1 条。
    // 跳过的条目算不算通过是**口径**问题（两种读法都算数），失败的条目不是口径问题，是真没过。
    const failed = Number(m.failed);
    if (Number.isFinite(failed) && failed > 0) {
      unmeasured.push(`${label}（机器计数里有 ${failed} 条失败，那一趟不是全绿，不拿它对账）`);
      continue;
    }
    compared += 1;
    const mine = verdict.parsed[label];
    // 三个面的 pass 口径不一样（见 scripts/test-count-reporter.mjs 与 scripts/run-engine-tests.mjs 的
    // passCountsSkipped 字段）：node 运行器「跳过不算通过」，引擎的 unittest 尾行「跳过算进通过」。
    // 同一个 counts.<面>.pass 承载两种含义，硬按一种去比就会天天对不上、天天往 mismatch 日志灌噪音。
    // 所以两种读法都算数：命中哪一种就注明哪一种。
    const readings = [{ pass: m.pass, note: '' }];
    if (typeof m.skipped === 'number' && m.skipped > 0) {
      if (m.passCountsSkipped === true) readings.push({ pass: m.pass - m.skipped, note: '（跳过不计入通过的读法）' });
      if (m.passCountsSkipped === false) readings.push({ pass: m.pass + m.skipped, note: '（跳过计入通过的读法）' });
    }
    const hit = readings.find((r) => mine.pass === r.pass && mine.total === m.total);
    if (hit) {
      if (hit.note) console.log(`[commit-msg] ✓ 「${label} ${mine.pass}/${mine.total}」与机器留档对得上${hit.note}。`);
      continue;
    }
    const alt = readings.slice(1).map((r) => `${r.pass}/${m.total}${r.note}`).join('，');
    diffs.push(`${label} 手打 ${mine.pass}/${mine.total}，机器 ${m.pass}/${m.total}`
      + `${typeof m.skipped === 'number' && m.skipped > 0 ? `（另有 ${m.skipped} 条跳过${alt ? `，另一种读法是 ${alt}` : ''}）` : ''}`);
  }
  if (!diffs.length) {
    // 真比过 0 段时绝不打 ✓：旧版对着 counts 全是 null 的留档也照打「三段与机器留档一致」，
    // 实测手打「后端 9999/8888」都能得到那句 ✓——那正是本卡自己反复强调的「绝不假装对过账」。
    if (!compared) {
      console.log(`[commit-msg] ⓘ 机器留档 ${picked.file} 里没有可比的机器计数，三段数字无从对账（不拦，也不当成对上了）：`);
      for (const u of unmeasured) console.log(`[commit-msg]     ${u}`);
      return;
    }
    console.log(`[commit-msg] ✓ 三段中真比过的 ${compared} 段与机器留档 ${picked.file} 一致。`);
    for (const u of unmeasured) console.log(`[commit-msg]   ⓘ ${u}——这一段没对账。`);
    return;
  }
  console.log(`[commit-msg] ⓘ 三段与机器留档 ${picked.file} 对不上（只提示不拦，也不判谁对谁错）：`);
  for (const d of diffs) console.log(`[commit-msg]     ${d}`);
  for (const u of unmeasured) console.log(`[commit-msg]   ⓘ ${u}——这一段没对账。`);
  try {
    const logDir = process.env.OWL_HOOKS_LOG_DIR || path.join(root, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(
      path.join(logDir, 'commit-counts-mismatch.log'),
      `${new Date().toISOString()}\treport=${picked.file}\t${diffs.join(' | ')}\n`,
      'utf8',
    );
  } catch { /* 记不成这一行不影响提交 */ }
}
try {
  reconcileWithReport();
} catch (e) {
  console.log(`[commit-msg] ⓘ 机器留档对账没跑成（不影响提交）：${e && e.message ? e.message : e}`);
}

process.exit(0);
