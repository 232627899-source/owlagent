#!/usr/bin/env node
/**
 * T61 · T 编号状态表生成器（2026-09-05）
 *
 * 从 git 提交历史里把升级方案的 T 编号扫出来，判 done / partial / open，出一张 markdown 表到 docs/t-status.md。
 * 目的：纸面真源（README 升级历程 / 升级方案清单）与代码历史能逐条对账，别再靠人脑记「哪件做完了」。
 *
 * 用法：
 *   node scripts/t-status-table.mjs                 生成并写 docs/t-status.md
 *   node scripts/t-status-table.mjs --check         生成后与磁盘上的表逐字节比对，不一致打印首个差异并退 1
 *   node scripts/t-status-table.mjs --out <path>    改写入/比对目标（测试用）
 *   node scripts/t-status-table.mjs --from-file <p> 不跑 git，直接读该文件当 git log 原文（测试喂固定样本用）
 *
 * 两个必须照做的口径（踩过的坑，别改回去）：
 *   ① T 号正则**带边界**且**加日期下限**——不然 2026-08 的 `RWR-T10 标准动作网关`、2026-06 的 `T2A 接口`
 *      会被当成升级方案的 T10 / T2 混进表里。两道一起才干净。
 *   ② 本文件**不写生成时间、也不写 HEAD sha**。它自己要随提交入库，写了就永远追不上自己：
 *      提交一次 sha 就变一次，--check 永远红（amend 也一样，amend 还会换新 sha）。sha 只打印到屏幕上。
 *   ③ 日期列一律**北京时间**，与运行机器的系统时区无关（P12·2026-09-06 归一）。
 *      背景：开发机时区是固定 −8，提交对象里钉死的作者偏移就是 −0800；本表原先直接按那个钉死的
 *      偏移渲染日期，于是同一批提交在这台机器上比北京日期早一天，与 README 升级历程节
 *      （按北京日期分节）天生对不齐。改用 `--date=format-local` + `TZ=CST-8` 后两张纸同源。
 *      三条不许改回去的口径（逐条实测过，见 scripts/beijing-time.mjs 文件头的四组对照）：
 *        · TZ 只能写 POSIX 串 `CST-8`（＝UTC+8，符号与直觉相反）；写 IANA 名 `Asia/Shanghai`
 *          git 会静默忽略——看着像做了、其实一点没变，是最能骗过自己的假修复。
 *        · TZ 只用于**渲染**（`--date=format-local`），绝不用于改写历史。
 *        · Node 侧**永不吃 TZ**（`TZ=CST-8` 会让 Node 把本地时间当成 UTC）；Node 侧要日期一律走
 *          scripts/beijing-time.mjs 的偏移法。
 *      记录格式 `%h|%ad|%s|%b` 与 maxBuffer **一字不动**——动了 test/unit/fixtures/ 下的预渲染样本就得跟着改。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitEnv } from './beijing-time.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 提交范围下限：v6 升级方案元年（此前的 RWR-T10 等旧编号体系不掺和）。 */
export const SINCE = '2026-09-03';
/** 记录分隔符：%b 是多行的，用 \x1e 分隔记录才不会被正文换行冲散。 */
const REC_SEP = '\x1e';

/** T 号：前不许字母/数字/下划线/连字符（挡 RWR-T10），后不许字母数字（挡 T2A）。 */
export const T_RE = () => /(?<![A-Za-z0-9_\-])T(\d{1,3})(?![A-Za-z0-9])/g;

/** 提及行含这些字＝这一件已收口。 */
export const DONE_RE = /收官|收尾/;
/** 提及行含这些字＝还没落地／还欠一截。 */
export const HOLD_RE = /未落地|待确认|待重建|待下轮|尚未|未开始/;

const tNum = (t) => Number(String(t).slice(1));

/** 从任意文本里抽 T 号，返回去重后的数组（保持出现顺序）。 */
export function extractTs(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text ?? '').matchAll(T_RE())) {
    const t = 'T' + Number(m[1]);
    if (!seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}

/**
 * 解析 `git log --format=%x1e%h|%ad|%s|%b` 的原文。
 * 只按前 3 个 '|' 切 sha/date/subject，剩下整块全是 body——body 里再有 '|' 也切不坏。
 */
export function parseGitLog(raw) {
  const out = [];
  for (const chunk of String(raw ?? '').split(REC_SEP)) {
    const rec = chunk.replace(/^[\r\n]+/, '');
    if (!rec.trim()) continue;
    const i1 = rec.indexOf('|');
    if (i1 < 0) continue;
    const i2 = rec.indexOf('|', i1 + 1);
    if (i2 < 0) continue;
    const i3 = rec.indexOf('|', i2 + 1);
    out.push({
      sha: rec.slice(0, i1).trim(),
      date: rec.slice(i1 + 1, i2).trim(),
      subject: (i3 < 0 ? rec.slice(i2 + 1) : rec.slice(i2 + 1, i3)).trim(),
      body: (i3 < 0 ? '' : rec.slice(i3 + 1)).replace(/[\r\n\s]+$/, ''),
    });
  }
  return out;
}

/**
 * 只留「作者时刻按**北京**渲染的日期」≥ SINCE 的提交（git log 天然 newest-first，顺序保持不动，判定要用）。
 * 口径③归一之后，同一条 SINCE 在这台 −8 机器上等于把窗口下限**前移 16 小时**（太平洋 09-02 20:00 之后
 * 的提交现在算 09-03，会进窗口）——只会让更多提交进来，绝不会挤掉本来在表内的任何一条。
 */
export function filterSince(commits, since = SINCE) {
  return commits.filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.date >= since);
}

/**
 * 批次兜底映射：某天只写「P0 加固六件（…首批）」、正文一个 T 号都没写的批量提交，
 * 按门禁文件的用例名把这一批的 T 号补回来（现仓库正文已逐条写了 T 号，这里是双保险）。
 */
export function batchMapFrom(rootDir = root) {
  const rel = 'apps/backend/test/unit/p0-hardening.test.ts';
  let ts = [];
  try {
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    const names = [...src.matchAll(/\btest\(\s*(['"`])([^'"`]+)\1/g)].map((m) => m[2]);
    ts = extractTs(names.join('\n'));
  } catch { ts = []; }
  return ts.length ? [{ re: /^P0 加固/, ts }] : [];
}

/**
 * 逐条提交、逐行抽 T 号。命中的行留成「提及行」，判状态时要读它。
 * 返回 Map<'T11', [{ sha, date, subject, ctx }...]>，数组顺序＝提交顺序（newest-first）。
 */
export function collectMentions(commits, batchMap = []) {
  const mentions = new Map();
  for (const c of commits) {
    const perT = new Map();
    for (const line of (c.subject + '\n' + c.body).split('\n')) {
      for (const t of extractTs(line)) {
        if (!perT.has(t)) perT.set(t, []);
        perT.get(t).push(line);
      }
    }
    if (perT.size === 0) {
      for (const b of batchMap) {
        if (b.re.test(c.subject)) for (const t of b.ts) if (!perT.has(t)) perT.set(t, [c.subject]);
      }
    }
    for (const [t, lines] of perT) {
      if (!mentions.has(t)) mentions.set(t, []);
      mentions.get(t).push({ sha: c.sha, date: c.date, subject: c.subject, ctx: lines.join('\n') + '\n' + c.subject });
    }
  }
  return mentions;
}

/**
 * 升级方案任务行解析——**这一处是唯一真源**：状态表的「未勾选兜底」与每周一页纸的「下周计划」
 * 都必须走这一支。各写一份正则的下场是两张纸边界不同、悄悄对不上账，而且没有任何测试会红。
 *
 * 一行长这样：`- [ ] **T91 监督器自启** · 3 人日`。两条边界：
 *   · 编号后不许紧跟字母数字（挡 `T2A 接口` 这类旧名，与 T_RE 的右边界同一条规矩）；
 *   · 标题里不许有 `*`（`**` 就是标题的收口）。标题与编号之间**不强求空格**——`- [ ] **T5标题**`
 *     这种写法照样算一项（宁可多认，也不许把方案里真有的一项悄悄漏掉）。
 * 返回 `{ open:[{t,title,tail}], checked }`；open 保持方案里的原顺序（一页纸要按方案顺序列前 N 项）。
 */
export function parsePlanTasks(md) {
  const open = [];
  const checkedTs = []; // ★X-01：已勾选编号也收（状态表要摊整本账：方案内已勾但提交史没点名的按「方案已勾」列 done，不许凭空消失）
  for (const m of String(md ?? '').matchAll(/^- \[([ x])\] \*\*(T\d{1,3})(?![A-Za-z0-9])([^*]*)\*\*(.*)$/gm)) {
    if (m[1] === 'x') { checkedTs.push('T' + Number(m[2].slice(1))); continue; }
    // 编号归一成 T5 而不是 T05：与 extractTs 同一把尺，不然状态表里两种写法会各占一行。
    open.push({ t: 'T' + Number(m[2].slice(1)), title: m[3].trim(), tail: m[4].replace(/^\s*·\s*/, '').trim() });
  }
  return { open, checked: checkedTs.length, checkedTs };
}

/** 升级方案里仍是未勾选任务的 T 号集合（兜底判据）。解析口径见 parsePlanTasks，只此一处。 */
export function planOpenSet(rootDir = root) {
  let md = null;
  try { md = fs.readFileSync(path.join(rootDir, 'docs/upgrade-plan.md'), 'utf8'); }
  catch { return new Set(); /* 没有计划文件就只按提交判，不假红 */ }
  return new Set(parsePlanTasks(md).open.map((x) => x.t));
}

/** ★X-01：方案内**全部**任务（勾选+未勾选）的 T 号集合——「幽灵号过滤」的尺：提交史里提过、
 *  方案里根本没有的编号（v6 前的旧编号体系工作记录）不计入方案进度账，单列附录备查。 */
export function planAllSet(rootDir = root) {
  let md = null;
  try { md = fs.readFileSync(path.join(rootDir, 'docs/upgrade-plan.md'), 'utf8'); }
  catch { return null; /* 读不到方案 → 返回 null，调用方退化为旧行为（全算一本账），绝不假红 */ }
  const p = parsePlanTasks(md);
  return { all: new Set([...p.open.map((x) => x.t), ...p.checkedTs]), checked: new Set(p.checkedTs) };
}

/**
 * 状态判定（**新提交优先**）：从最新一条提及往回读，第一条判出结论就停。
 * 都没有关键词时按「升级方案里是否仍未勾选」兜底：未勾选＝partial（有提交但没闭环），已不在清单＝done。
 * ★X-01：planAll 给了方案全量清单时——①方案内已勾选但提交史零提及的补成 done 行（方案勾选真源）；
 *   ②方案外的提及（幽灵号·v6 前旧编号的工作记录）从主账剔出、进附录备查（不计入合计）。
 */
export function judge(mentions, planOpen, planAll = null) {
  const rows = [];
  const ghosts = [];
  for (const [t, list] of mentions) {
    let status = null;
    for (const m of list) {
      if (DONE_RE.test(m.ctx)) { status = 'done'; break; }
      if (HOLD_RE.test(m.ctx)) { status = 'partial'; break; }
    }
    if (!status) status = planOpen.has(t) ? 'partial' : 'done';
    const row = { t, status, sha: list[0].sha, date: list[0].date, count: list.length };
    if (planAll && !planAll.all.has(t)) ghosts.push(row); // 方案外提及→附录
    else rows.push(row);
  }
  for (const t of planOpen) {
    if (!mentions.has(t)) rows.push({ t, status: 'open', sha: '—', date: '—', count: 0 });
  }
  if (planAll) {
    for (const t of planAll.checked) {
      if (!mentions.has(t)) rows.push({ t, status: 'done', sha: '方案已勾', date: '—', count: 0 }); // 勾选真源：方案里打了勾就是 done
    }
  }
  rows.sort((a, b) => tNum(a.t) - tNum(b.t));
  ghosts.sort((a, b) => tNum(a.t) - tNum(b.t));
  return { rows, ghosts };
}

/** 出表。不写生成时间与 HEAD sha——理由见文件头②。
 *  ★X-01 两本账分开：主表只答「方案进度」（方案内 60 项：提交判定 + 勾选兜底 + 未勾选零提及=open）；
 *  方案外的历史提及（幽灵号）单列附录、绝不混入合计——「v6 到底做完没」从此一眼可读。 */
export function buildTable(rows, ghosts = []) {
  const done = rows.filter((r) => r.status === 'done').length;
  const partial = rows.filter((r) => r.status === 'partial').length;
  const open = rows.filter((r) => r.status === 'open').length;
  const lines = [];
  lines.push('# T 编号状态表（自动生成 · 勿手改）');
  lines.push('');
  lines.push('> 生成：`node scripts/t-status-table.mjs`；核对：`node scripts/t-status-table.mjs --check`（不一致退出非 0）。');
  lines.push(`> 提交范围＝**作者时刻按北京渲染的日期** ≥ ${SINCE}（升级方案 v6 元年，此前的旧编号体系不掺和）。`);
  lines.push('> 日期列＝北京时间（UTC+8·无夏令时），与生成这张表的那台机器的系统时区无关；提交对象里钉死的作者偏移只当时刻用，不当日期用。');
  lines.push('> 状态取「最新一条提及该编号的提交」：提及行含「收官/收尾」判 done，含「未落地/待确认/待重建/待下轮/尚未/未开始」判 partial；');
  lines.push('> 两样都没有时按 `docs/upgrade-plan.md` 是否仍是未勾选任务兜底——仍未勾选＝partial（有提交但清单没闭环），已不在未勾选清单＝done；');
  lines.push('> 清单里未勾选且零提交提及＝open；已勾选且零提交提及＝done（方案勾选真源）。本表不写生成时间与 HEAD sha：它自己也要随提交入库，写了就永远追不上自己。');
  lines.push('> **主表只含方案内编号**；提交史里提过、方案里根本没有的编号（v6 前旧编号体系的工作记录）单列在末尾附录、不进合计——X-01 幽灵号过滤。');
  lines.push('');
  lines.push(`> 合计：done=${done} · partial=${partial} · open=${open} · 共 ${rows.length} 项（方案内）。`);
  lines.push('');
  lines.push('| T 号 | 状态 | 最后提交 | 日期 | 提交数 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const r of rows) lines.push(`| ${r.t} | ${r.status} | ${r.sha} | ${r.date} | ${r.count} |`);
  lines.push('');
  if (ghosts.length) {
    lines.push('## 附录：方案外 T 号提及（历史台账 · 不计入上方合计）');
    lines.push('');
    lines.push('> 这些编号在提交史里出现过，但不在 `docs/upgrade-plan.md` 的方案任务里（多为 v6 之前的旧编号体系工作记录）。列此备查，不回答方案进度。');
    lines.push('');
    lines.push('| T 号 | 状态 | 最后提交 | 日期 | 提交数 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const r of ghosts) lines.push(`| ${r.t} | ${r.status} | ${r.sha} | ${r.date} | ${r.count} |`);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * 取 git log 原文（1900+ 条提交，默认 1MB buffer 会炸，给足 256MB）。
 * 日期按北京渲染（口径③）：`--date=format-local` 吃 TZ，`TZ=CST-8` 由 gitEnv() 注入。
 * 走 execFileSync 数组传参、**绝不走 shell**——走 shell 的话 cmd.exe 会把 `%Y` `%m` 当变量吃掉。
 */
export function readGitLog(rootDir = root) {
  return execFileSync('git', ['log', `--format=${REC_SEP}%h|%ad|%s|%b`, '--date=format-local:%Y-%m-%d'], {
    cwd: rootDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: gitEnv(),
  });
}

export function generate({ rootDir = root, raw = null } = {}) {
  const commits = filterSince(parseGitLog(raw ?? readGitLog(rootDir)));
  const mentions = collectMentions(commits, batchMapFrom(rootDir));
  const { rows, ghosts } = judge(mentions, planOpenSet(rootDir), planAllSet(rootDir));
  return { table: buildTable(rows, ghosts), rows, ghosts };
}

/**
 * ★X-01 回写勾选框（--sync-plan）：把「判成 done」的方案内任务在 docs/upgrade-plan.md 里从 `- [ ]` 勾成 `- [x]`。
 * 只勾不摘（partial/open 一律不动；已勾的原样）。返回勾选数。勾完方案与状态表同一张账——三处对账处之一归一。
 * 幂等：再跑一遍没有可勾的就写 0。方案文件只在真有变化时落盘。
 */
export function syncPlanTicks(rows, rootDir = root) {
  const planPath = path.join(rootDir, 'docs/upgrade-plan.md');
  let md;
  try { md = fs.readFileSync(planPath, 'utf8'); } catch { return 0; }
  const doneSet = new Set(rows.filter((r) => r.status === 'done').map((r) => r.t));
  if (!doneSet.size) return 0;
  let n = 0;
  const out = md.replace(/^- \[ \] \*\*(T\d{1,3})(?![A-Za-z0-9])([^\n]*)$/gm, (whole, tRaw, tail) => {
    const t = 'T' + Number(tRaw.slice(1));
    if (!doneSet.has(t)) return whole;
    // ★守门：行尾标了「需用户：是」的（待拍板/待点验类）绝不自动勾——提交关键词再像「收官」，
    //   这类任务的收尾也由人拍板才算数（T64 误勾实录 2026-09-12：台账建成了不等于过堂做完了）。
    if (/需用户：是/.test(tail)) return whole;
    n += 1;
    return whole.replace('- [ ]', '- [x]');
  });
  if (n > 0) fs.writeFileSync(planPath, out);
  return n;
}

function argOf(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function main() {
  const check = process.argv.includes('--check');
  const syncPlan = process.argv.includes('--sync-plan'); // X-01：判 done 的方案内任务回写勾选框（只勾不摘）
  const outRel = argOf('--out') || 'docs/t-status.md';
  const out = path.isAbsolute(outRel) ? outRel : path.join(root, outRel);
  const fromFile = argOf('--from-file');
  const raw = fromFile ? fs.readFileSync(path.isAbsolute(fromFile) ? fromFile : path.join(root, fromFile), 'utf8') : null;

  const g = generate({ rootDir: root, raw });
  const table = g.table;
  if (syncPlan) {
    const n = syncPlanTicks(g.rows, root);
    console.log(`[t-status] 回写勾选框：新勾 ${n} 项（只勾 done、只勾不摘）`);
  }

  if (!check) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, table);
    let head = '';
    try { head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(); } catch { head = '（无 git）'; }
    console.log(`[t-status] 已写 ${path.relative(root, out).replace(/\\/g, '/')}（HEAD ${head}）`);
    return 0;
  }

  let onDisk = null;
  try { onDisk = fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n'); } catch { onDisk = null; }
  if (onDisk === null) {
    console.error(`[t-status] ✖ ${outRel} 不存在——跑一次 node scripts/t-status-table.mjs 生成后入库`);
    return 1;
  }
  const want = table.replace(/\r\n/g, '\n');
  if (onDisk === want) {
    console.log(`[t-status] ✓ ${outRel} 与提交历史一致`);
    return 0;
  }
  const a = onDisk.split('\n');
  const b = want.split('\n');
  let i = 0;
  while (i < Math.max(a.length, b.length) && a[i] === b[i]) i += 1;
  console.error(`[t-status] ✖ ${outRel} 与提交历史不一致（第 ${i + 1} 行起）：`);
  console.error(`    磁盘上：${a[i] === undefined ? '（没有这一行）' : a[i]}`);
  console.error(`    应该是：${b[i] === undefined ? '（没有这一行）' : b[i]}`);
  console.error('  ⇒ 跑一次 node scripts/t-status-table.mjs 重新生成再入库。');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.exit(main());
}
