#!/usr/bin/env node
/**
 * P12 · 每周一页纸生成器（2026-09-06）
 *
 * 一页纸＝给用户过堂用的一张纸：**要他拍板的事放最前**，后面依次是本周完成、北极星、下周计划、
 * 需要他动手的阻塞项。骨架照抄 scripts/t-status-table.mjs（纯函数 generate() + --check 逐字节比对 +
 * --out + --from-file），不另发明一套。
 *
 * 用法：
 *   node scripts/weekly-onepager.mjs                  生成并写 docs/weekly/<北京周号>.md
 *   node scripts/weekly-onepager.mjs --check          生成后与磁盘上那份逐字节比对，不一致打印首个差异并退 1
 *   node scripts/weekly-onepager.mjs --out <path>     改写入/比对目标（测试用）
 *   node scripts/weekly-onepager.mjs --week <YYYY-Www> 指定周（不给就按北京时间现算）
 *   node scripts/weekly-onepager.mjs --from-file <p>  不跑 git，直接读该文件当 git log 原文（测试喂固定样本用）
 *   node scripts/weekly-onepager.mjs --data-dir <p>   指标 json 的根（要找 <root>/qa_reports 与 <root>/scripts；测试用）
 *   node scripts/weekly-onepager.mjs --docs-dir <p>   纸面真源目录（decisions.md / t-status.md / upgrade-plan.md；测试用）
 *   node scripts/weekly-onepager.mjs --plan-top <n>   下周计划列前几条（缺省 10；给 0 就一条不列，给个大数就全列；
 *                                                     非负数字之外一律当场退 1 报错，绝不静默出一张缺栏的纸）
 *
 * 也可以 `npm run weekly`（纸面日期对账闸是 `npm run paper`，见 scripts/paper-date-gate.mjs）。
 *
 * 四条必须照做的口径（都是踩过或差点踩的坑，别改回去）：
 *   ① **周号与周界一律现算**，一个样例数字都不许写死进代码。写死过一次就永远错一周：
 *      错的周界会把本周绝大多数提交排除在外，出来一张看着很干净的空表——最难发现的一种错。
 *   ② **不写生成时间、不写 HEAD sha**（与 t-status-table.mjs 同一条口径）：本页自己也要随提交入库，
 *      写了就永远追不上自己。也正因如此，本页的 --check **不适合当推送前硬门禁**——把它生成、提交，
 *      提交本身又进了 git log，重新生成就又不一样了。它是「对账工具」，不是「拦路闸」。
 *   ③ **数字只印机器真跑出来的**。采不到就逐条印「无数据源·未采集」，不留空、不估算、也不藏起来；
 *      门禁上一次是红的就照红印——报喜不报忧比不报更糟。
 *   ④ 日期一律北京（走 scripts/beijing-time.mjs 那把尺），git 侧渲染吃 TZ=CST-8、Node 侧永不吃 TZ。
 *
 * 决策/状态/计划三张纸都是**现读**，本页一个字都不另抄——抄一份就必然漂开。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bjWeekId, bjWeekRange, weekIdRange } from './beijing-time.mjs';
// T 号正则、git log 解析、git log 取数、升级方案任务行解析，全复用编号状态表那一处真源
// （同一逻辑只留一处，别各写一份各漏一截——任务行解析原先各写了一份，两条正则边界不同，已归一）。
import { parseGitLog, extractTs, readGitLog, parsePlanTasks } from './t-status-table.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 三段式验证口径。与 scripts/git-hooks/commit-msg.mjs 里那条同形，只是这里要把原文整段取回来。
 *  中间用非贪婪：一条说明里若出现两组三段式，贪婪会把前一组的「后端」和后一组的「前端」凑成一组假数。 */
const THREE_RE = /后端\s*\d+\s*\/\s*\d+[\s\S]*?引擎\s*\d+\s*\/\s*\d+[\s\S]*?前端\s*\d+\s*\/\s*\d+/;

const NO_DATA = '无数据源·未采集';

const readIf = (p) => { try { return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n'); } catch { return null; } };
const readJsonIf = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

/** markdown 表格 → { header:[…], rows:[[…]] }。分隔行与表头自动剔掉；单元格原样保留，不裁字。 */
export function parseMdTable(block) {
  const out = { header: [], rows: [] };
  for (const line of String(block ?? '').split('\n')) {
    const l = line.trim();
    if (!l.startsWith('|') || !l.endsWith('|')) continue;
    const cells = l.slice(1, -1).split('|').map((s) => s.trim());
    if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue; // 分隔行
    if (!out.header.length) { out.header = cells; continue; }
    out.rows.push(cells);
  }
  return out;
}

/** 取 `## <标题…>` 到下一个 `## ` 之间的正文（不含标题行本身）。 */
export function sectionBody(md, headingPrefix) {
  const lines = String(md ?? '').split('\n');
  const i = lines.findIndex((l) => l.startsWith(headingPrefix));
  if (i < 0) return '';
  let j = i + 1;
  while (j < lines.length && !/^## /.test(lines[j])) j += 1;
  return lines.slice(i + 1, j).join('\n');
}

// ——————————————————————— 纸面真源：现读，不另抄 ———————————————————————

/**
 * docs/decisions.md：整齐 6 列（编号 / 选什么 / 默认怎么办 / 影响哪个任务 / 结论 / 日期）。
 * 「待拍板」＝**结论列为空**；条数一律现数——写死 31 / 41 / 47 这种数字，下一张卡加一行就成了假话。
 */
export function readDecisions(docsDir) {
  const md = readIf(path.join(docsDir, 'decisions.md'));
  if (md === null) return null;
  const rows = [];
  for (const line of md.split('\n')) {
    if (!/^\|\s*D\d+\s*\|/.test(line)) continue;
    const c = line.trim().slice(1, -1).split('|').map((s) => s.trim());
    rows.push({ id: c[0], choice: c[1] ?? '', fallback: c[2] ?? '', task: c[3] ?? '', conclusion: c[4] ?? '', date: c[5] ?? '' });
  }
  // 「哪几条要用户亲自动手」也现读那句话里的编号，别硬编码——那 10 个编号是会改的。
  // **取不到就返回 null，绝不返回空数组**：空数组会被下游印成「共 0 条」，读的人看到的是
  // 「没有事情卡着您」——这张纸最要紧的一栏就这么静默变成了报喜不报忧。null ＝「读不出来」，
  // 由出纸那半照 NO_DATA 口径如实说，与「decisions.md 压根不在」同一种诚实收口。
  const m = /前\s*\d+\s*条（([^）]*)）是\*\*需要用户动手\*\*/.exec(md);
  const blocking = m ? [...m[1].matchAll(/D\d+/g)].map((d) => d[0]) : null;
  const stuck = parseMdTable(sectionBody(md, '## 五、阻塞项'));
  const pool = parseMdTable(sectionBody(md, '## 四、候选池追加区'));
  return { rows, blocking, stuck, pool };
}

/** docs/t-status.md：T 号 → 状态。取不到就返回空表（调用方如实印「状态表里没有这一行」，不假绿）。 */
export function readTStatus(docsDir) {
  const md = readIf(path.join(docsDir, 't-status.md'));
  const map = new Map();
  if (md === null) return map;
  for (const line of md.split('\n')) {
    const m = /^\|\s*(T\d+)\s*\|\s*(done|partial|open)\s*\|/.exec(line.trim());
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

/**
 * docs/upgrade-plan.md：仍是 `- [ ] **T…` 的任务行（连同已勾选的一起数，好如实说「勾了几项」）。
 * 解析本身走 t-status-table.mjs 的 parsePlanTasks——**同一逻辑只留一处真源**：本页说「还剩 60 项」、
 * 状态表按同一批未勾选项判 partial/open，两边同一把尺才对得上账。这里只负责「从哪儿读」（--docs-dir 要用）。
 */
export function readPlanTasks(docsDir) {
  const md = readIf(path.join(docsDir, 'upgrade-plan.md'));
  if (md === null) return null;
  return parsePlanTasks(md);
}

// ——————————————————————— 北极星：能读的一项不漏，读不到的照实说 ———————————————————————

/**
 * qa_reports/verify-<sha>-<时间戳>[-suite].json ＝**机器验证过的必跑门禁真账**。
 * 取 suite==='required' 里 generatedAt 最新的那一份；**红了就照红印**——上一次门禁是红的，
 * 恰恰是这张纸上最该让人看见的一行。
 */
export function latestRequiredVerify(dataDir) {
  const dir = path.join(dataDir, 'qa_reports');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^verify-.*\.json$/.test(n)); } catch { return null; }
  let best = null;
  for (const n of names) {
    const j = readJsonIf(path.join(dir, n));
    if (!j || j.suite !== 'required') continue;
    if (!best || String(j.generatedAt ?? '') > String(best.json.generatedAt ?? '')) best = { file: n, json: j };
  }
  return best;
}

/** 一行「指标：值（样本数…）」；没有数据源时统一说法，且**整行不带数字**，免得读的人把说明里的数字当成指标。 */
const metricLine = (name, value) => `- **${name}**：${value}`;
const noData = (name, why) => metricLine(name, `${NO_DATA}（${why}）`);

export function buildNorthStar(dataDir) {
  const out = [];
  out.push('本栏只印机器真跑出来的数字，每项都点名数据源；采不到的逐条写明「未采集」，不估算、不留空、也不藏。');
  out.push('');

  const v = latestRequiredVerify(dataDir);
  if (!v) {
    out.push(noData('上一次必跑门禁（qa_reports/verify-*.json）', '该目录下没有必跑档的报告'));
  } else {
    const j = v.json;
    const red = j.status !== 'passed';
    const mins = (Number(j.totalMs) / 60000).toFixed(1);
    out.push(metricLine(
      '上一次必跑门禁',
      `**${red ? '红' : '绿'}**（${j.status}）· 提交 ${j.gitSha} · 耗时约 ${mins} 分钟 · 报告 qa_reports/${v.file}`,
    ));
    for (const s of j.suites ?? []) {
      const ms = Number(s.ms);
      out.push(`  - ${s.status === 'passed' ? '绿' : '**红**'}｜${s.label}｜${Number.isFinite(ms) ? (ms / 1000).toFixed(0) + ' 秒' : '耗时缺记'}`);
    }
    if (red) out.push('  - ⇒ 这条是红的：出包/推送前必须先把红的那档修绿，别拿「其余都绿」当通过。');
  }

  const mf = readJsonIf(path.join(dataDir, 'scripts', 'test-manifest.report.json'));
  if (!mf) {
    out.push(noData('用例册（scripts/test-manifest.report.json）', '该文件不在，跑一次清单脚本才有'));
  } else {
    const c = mf.counts ?? {};
    out.push(metricLine('用例册（样本数＝登记在册的用例文件）', `共 ${mf.total} 件`));
    out.push(`  - 分端：引擎 ${c.engineStd ?? '—'} · 引擎遗留 ${c.engineLegacy ?? '—'} · 后端根 ${c.backendRoot ?? '—'} · 后端单测 ${c.backendTest ?? '—'} · 前端 ${c.frontend ?? '—'}`);
    const r = mf.ratchet ?? {};
    out.push(`  - 棘轮（只涨不降）：引擎 ${r.engineStd ?? '—'} · 后端单测 ${r.backendTest ?? '—'} · 前端 ${r.frontend ?? '—'}`);
  }

  const cov = readJsonIf(path.join(dataDir, 'scripts', 'coverage-report.json'));
  if (!cov) {
    out.push(noData('覆盖率（scripts/coverage-report.json）', '该文件不在，跑一次覆盖率门禁才有'));
  } else {
    const t = cov.total ?? {};
    const dirs = Object.keys(cov.byDir ?? {}).length;
    out.push(metricLine('后端覆盖率（样本数＝插桩到的代码行）', `${t.pct ?? '—'}%（${t.covered ?? '—'} / ${t.lines ?? '—'} 行）· 逐目录 ${dirs} 个`));
  }

  const perf = readJsonIf(path.join(dataDir, 'scripts', 'perf-baseline.json'));
  const machines = Object.entries(perf?.machines ?? {});
  if (!machines.length) {
    out.push(noData('性能基线（scripts/perf-baseline.json）', '该文件不在或还没有任何机器的基线'));
  } else {
    for (const [fp, m] of machines) {
      const metrics = Object.entries(m?.metrics ?? {});
      out.push(metricLine(`性能基线 · 机器 ${fp}`, `共 ${metrics.length} 项（逐项现读，不写死项数）`));
      for (const [k, val] of metrics) {
        const num = val && typeof val === 'object' ? (val.value ?? val.v ?? JSON.stringify(val)) : val;
        out.push(`  - ${k}：${num}`);
      }
    }
  }

  out.push('');
  out.push('没有采集点的指标（如实挂着，等采集点接上再印）：');
  out.push(noData('非计划停机累计时长（阈值口径写在 docs/upgrade-plan.md）', '仓库里还没有采集点'));
  out.push(noData('接口落盘耗时（用量报表接口的落盘计时）', '要后端起着才有，离线取不到'));
  return out;
}

// ——————————————————————— 出纸 ———————————————————————

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');

export function generate({
  rootDir = root,
  raw = null,
  weekId = null,
  nowMs = Date.now(),
  dataDir = null,
  docsDir = null,
  planTop = 10,
} = {}) {
  const data = dataDir ?? rootDir;
  const docs = docsDir ?? path.join(rootDir, 'docs');
  // 坏 planTop 在这儿就抛，别让它一路走到 slice 变成一张缺整栏的纸（命令行那半也拦了一道，两处都拦）。
  if (!Number.isFinite(planTop) || planTop < 0) throw new Error(`planTop 只认非负数字，收到：${planTop}`);

  // 口径①：周号与周界现算。给了 --week 就按那一周反算区间，两条路必须给同一个答案。
  const wid = weekId || bjWeekId(nowMs);
  // 周号解析不出来就当场抛，绝不悄悄回落到「本周」——那会出一张标题写着甲周、取数取的是乙周的纸，
  // 看的人一点察觉不到。宁可报错。
  const range = weekId ? weekIdRange(weekId) : bjWeekRange(nowMs);
  if (!range) throw new Error(`weekId 只认 YYYY-Www（ISO 周），收到：${weekId}`);
  const { mondayDate, sundayDate } = range;

  const L = [];
  L.push(`# 一页纸 · ${wid}（北京时间 ${mondayDate} ~ ${sundayDate}）`);
  L.push('');
  L.push('> 自动生成：`node scripts/weekly-onepager.mjs`；核对：`node scripts/weekly-onepager.mjs --check`。**勿手改**。');
  L.push('> 口径一：本页所有日期＝北京时间（UTC+8·无夏令时），与运行机器的系统时区无关。');
  L.push('> 口径二：人日＝一位工程师与 AI 结对一天，与日历天不等（原话见 `docs/upgrade-plan.md` 开头的口径行）。');
  L.push('> 口径三：本页不写生成时间、不写 HEAD sha——它自己也要随提交入库，写了就永远追不上自己。');
  L.push('> 口径四：数字只印机器真跑出来的；采不到的如实写「未采集」，绝不估算、绝不留空、也绝不藏。');
  L.push('');

  // —— 0. 决策项置顶 ——
  L.push('## 0. 需要用户决策的事（置顶）');
  L.push('');
  const dec = readDecisions(docs);
  if (!dec) {
    L.push(`${NO_DATA}：`+'读不到 `docs/decisions.md`（这张纸的决策栏只从那份台账现读，绝不另抄一份）。');
  } else {
    const pending = dec.rows.filter((r) => !r.conclusion);
    const pendingIds = new Set(pending.map((r) => r.id));
    const blockPending = dec.blocking ? dec.blocking.filter((id) => pendingIds.has(id)) : null;
    L.push(`台账共 ${dec.rows.length} 条，其中 **${pending.length} 条还没拍板**（按「结论」列为空现筛，条数不写死）；`);
    if (blockPending) L.push(`这 ${pending.length} 条里有 ${blockPending.length} 条是**需要您亲自动手**的阻塞类，另列在第 4 栏。`);
    else L.push('这里头哪几条要**您亲自动手**，本页从台账那句话现读——这次没读到（详见第 4 栏），所以本栏不报那个条数。');
    L.push('');
    if (pending.length) {
      L.push('| 编号 | 选什么 | 影响哪个任务 |');
      L.push('| --- | --- | --- |');
      for (const r of pending) L.push(`| ${esc(r.id)} | ${esc(r.choice)} | ${esc(r.task)} |`);
      L.push('');
    }
    L.push('> 每条「不拍板时默认怎么办」写在 `docs/decisions.md` 的同一行，本页不复制——复制一份两张纸就会漂开。');
  }
  L.push('');

  // —— 1. 本周完成 ——
  L.push('## 1. 本周完成（对任务号）');
  L.push('');
  const commits = parseGitLog(raw ?? readGitLog(rootDir));
  const week = commits.filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.date >= mondayDate && c.date <= sundayDate);
  const status = readTStatus(docs);
  const byT = new Map();
  const noT = [];
  for (const c of week) {
    const ts = extractTs(`${c.subject}\n${c.body}`);
    if (!ts.length) { noT.push(c); continue; }
    const three = THREE_RE.exec(`${c.subject}\n${c.body}`);
    const threeText = three ? three[0].replace(/\s+/g, ' ').trim() : null;
    for (const t of ts) {
      // git log 天然 newest-first：第一次见到就是最新那笔。三段式**只取这一笔写着的**——
      // 拿更早那笔的数字来填这一行，等于把别的时候跑出来的绿数字挂到这次改动名下，是另一种假绿。
      if (!byT.has(t)) byT.set(t, { t, count: 0, latest: c, three: threeText });
      byT.get(t).count += 1;
    }
  }
  const order = (t) => Number(t.slice(1));
  const rows1 = [...byT.values()].sort((a, b) => order(a.t) - order(b.t));
  const grouped = { done: [], partial: [], other: [] };
  for (const r of rows1) {
    const st = status.get(r.t);
    if (st === 'done') grouped.done.push(r);
    else if (st === 'partial') grouped.partial.push(r);
    else grouped.other.push({ ...r, st });
  }
  L.push(`本周（北京 ${mondayDate} ~ ${sundayDate}）共 **${week.length} 笔提交**：${week.length - noT.length} 笔写了任务号、涉及 **${rows1.length} 个编号**；${noT.length} 笔没写任务号（逐条列在本栏末尾，不省略）。`);
  L.push(`按 \`docs/t-status.md\` 对齐：本周涉及的编号里 done ${grouped.done.length} · partial ${grouped.partial.length} · 其它 ${grouped.other.length}。`);
  L.push('');
  const table1 = (title, list, extraCol) => {
    L.push(`### ${title}`);
    L.push('');
    if (!list.length) { L.push('（本周无）'); L.push(''); return; }
    L.push(`| 任务号 |${extraCol ? ' 状态 |' : ''} 本周提交数 | 最近一次提交 | 三段式口径（提交说明原文） |`);
    L.push(`| --- |${extraCol ? ' --- |' : ''} --- | --- | --- |`);
    for (const r of list) {
      const three = r.three ? esc(r.three) : '—（该提交未附三段式口径）';
      L.push(`| ${r.t} |${extraCol ? ` ${esc(r.st ?? '状态表里没有这一行')} |` : ''} ${r.count} | ${r.latest.sha} · ${r.latest.date} | ${three} |`);
    }
    L.push('');
  };
  table1('1.1 已收口（编号状态表判 done）', grouped.done, false);
  table1('1.2 有提交但清单未闭环（编号状态表判 partial）', grouped.partial, false);
  if (grouped.other.length) {
    // 表里记 open（＝零提交提及）却本周真有提交，只有一种解释：状态表还没跟着新提交重新生成。
    // 这不是错，是「纸面落后于代码历史」——照实说出来，并把修法写在旁边。
    table1('1.3 编号状态表还没跟上的（表里记 open / 查无此行，本周却真有提交）', grouped.other, true);
    L.push('> 这一小节非空＝`docs/t-status.md` 落后于提交历史，跑一次 `node scripts/t-status-table.mjs` 重新生成即可归位。');
    L.push('');
  }
  L.push('### 1.4 本周未写任务号的提交（逐条列全，不省略）');
  L.push('');
  if (!noT.length) L.push('（本周每笔提交都写了任务号）');
  else for (const c of noT) L.push(`- ${c.date} · \`${c.sha}\` · ${c.subject}`);
  L.push('');

  // —— 2. 北极星 ——
  L.push('## 2. 北极星变化（附样本数）');
  L.push('');
  for (const l of buildNorthStar(data)) L.push(l);
  L.push('');

  // —— 3. 下周计划 ——
  L.push('## 3. 下周计划');
  L.push('');
  const plan = readPlanTasks(docs);
  if (!plan) {
    L.push(`${NO_DATA}：`+'读不到 `docs/upgrade-plan.md`。');
  } else {
    L.push(`升级方案里仍未勾选 **${plan.open.length} 项**，已勾选 ${plan.checked} 项。`);
    L.push('（未勾选不等于没动过——每项都还剩真机验收那一截，提前勾就是假绿。逐项进展看第 1 栏与 `docs/t-status.md`。）');
    L.push('');
    const top = plan.open.slice(0, Math.max(0, planTop));
    if (top.length) {
      L.push(`按方案顺序列前 ${top.length} 项（全量永远在 \`docs/upgrade-plan.md\`）：`);
      L.push('');
      for (const p of top) L.push(`- **${p.t} ${p.title}**${p.tail ? ` · ${p.tail}` : ''}`);
      L.push('');
    }
    if (dec && dec.pool.rows.length) {
      L.push('候选池（触发条件是人判的，本页不替您判，原文列出）：');
      L.push('');
      for (const r of dec.pool.rows) L.push(`- ${r[0]}｜触发：${r[1]}｜提出：${r[2]}`);
      L.push('');
    }
  }

  // —— 4. 阻塞项 ——
  L.push('## 4. 需要用户动手的阻塞项');
  L.push('');
  if (!dec) {
    L.push(`${NO_DATA}：`+'读不到 `docs/decisions.md`。');
  } else {
    const pendingIds = new Set(dec.rows.filter((r) => !r.conclusion).map((r) => r.id));
    const byId = new Map(dec.rows.map((r) => [r.id, r]));
    if (!dec.blocking) {
      // 读不出来 ≠ 没有。这一栏是整张纸的头号用途，绝不许因为一句散文改了措辞就静默印成「共 0 条」。
      L.push(`${NO_DATA}：台账里找不到「前 N 条（…）是**需要用户动手**」那句话，本栏无从现读。`);
      L.push('');
      L.push('> **这不是「没有事情卡着您」，是这张纸读不出来。** 请直接看 `docs/decisions.md` 第一节那句话；');
      L.push('> 修法二选一：把台账那句话写回原样，或改 `scripts/weekly-onepager.mjs` 里认那句话的写法。');
      L.push('');
    } else {
      const blockPending = dec.blocking.filter((id) => pendingIds.has(id));
      L.push(`台账点名的「需要您亲自动手」共 ${dec.blocking.length} 条，其中 **${blockPending.length} 条还没拍板**：`);
      L.push('');
      if (blockPending.length) {
        L.push('| 编号 | 要您做什么 | 卡住哪个任务 |');
        L.push('| --- | --- | --- |');
        for (const id of blockPending) {
          const r = byId.get(id);
          L.push(`| ${esc(id)} | ${esc(r?.choice)} | ${esc(r?.task)} |`);
        }
        L.push('');
      }
    }
    if (dec.stuck.rows.length) {
      L.push('另有拿不到前提、如实挂着的事（台账「阻塞项」一节原文）：');
      L.push('');
      for (const r of dec.stuck.rows) L.push(`- ${r[0]}｜卡在：${r[1]}｜需要：${r[2]}`);
      L.push('');
    }
  }

  while (L.length && L[L.length - 1] === '') L.pop();
  L.push('');
  return L.join('\n');
}

function argOf(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

/** 标志给了却没跟值（后面直接是另一个标志、或已到头）——当场认出来，别把它当成「没给这个标志」。 */
function flagWithoutValue(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return false;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--');
}

function main() {
  const check = process.argv.includes('--check');
  const weekArg = argOf('--week');
  const fromFile = argOf('--from-file');
  const dataArg = argOf('--data-dir');
  const docsArg = argOf('--docs-dir');
  const topArg = argOf('--plan-top');
  const abs = (p) => (path.isAbsolute(p) ? p : path.join(root, p));

  // 坏参数一律当场退 1 报错，**绝不静默用默认值**：--plan-top 收到坏值时曾静默出一张缺了整个
  // 「下周计划」列表的纸（NaN → slice 出空数组 → 连标题一起跳过），看的人一点察觉不到——
  // 与 --week 同一类错，就该同一个待遇。
  for (const name of ['--week', '--plan-top']) {
    if (flagWithoutValue(name)) {
      console.error(`[weekly] ✖ ${name} 后面没跟值`);
      return 1;
    }
  }
  if (weekArg && !weekIdRange(weekArg)) {
    console.error(`[weekly] ✖ --week 只认 YYYY-Www（ISO 周，且必须是那一年真有的周），收到：${weekArg}`);
    return 1;
  }
  let planTop = 10;
  if (topArg != null) {
    // 空串要单独挡：`Number('')` 是 0，不挡的话 `--plan-top ""` 会被当成「一条都不列」静默生效。
    planTop = topArg.trim() === '' ? NaN : Number(topArg);
    if (!Number.isFinite(planTop) || planTop < 0) {
      console.error(`[weekly] ✖ --plan-top 只认非负数字（想一条都不列就给 0，想全列就给个大数），收到：${topArg}`);
      return 1;
    }
  }
  const wid = weekArg || bjWeekId();
  const outRel = argOf('--out') || `docs/weekly/${wid}.md`;
  const out = abs(outRel);

  const page = generate({
    rootDir: root,
    raw: fromFile ? fs.readFileSync(abs(fromFile), 'utf8') : null,
    weekId: weekArg,
    dataDir: dataArg ? abs(dataArg) : null,
    docsDir: docsArg ? abs(docsArg) : null,
    planTop,
  });

  if (!check) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, page);
    console.log(`[weekly] 已写 ${path.relative(root, out).replace(/\\/g, '/')}（${wid}）`);
    return 0;
  }

  // 比对前两边都归一行尾：CRLF checkout 的机器上不归一就永远假红，那等于把「在别的机器上核对」这个能力弄没。
  const onDisk = readIf(out);
  if (onDisk === null) {
    console.error(`[weekly] ✖ ${outRel} 不存在——跑一次 node scripts/weekly-onepager.mjs 生成后入库`);
    return 1;
  }
  const want = page.replace(/\r\n/g, '\n');
  if (onDisk === want) {
    console.log(`[weekly] ✓ ${outRel} 与仓库现状一致`);
    return 0;
  }
  const a = onDisk.split('\n');
  const b = want.split('\n');
  let i = 0;
  while (i < Math.max(a.length, b.length) && a[i] === b[i]) i += 1;
  console.error(`[weekly] ✖ ${outRel} 与仓库现状不一致（第 ${i + 1} 行起）：`);
  console.error(`    磁盘上：${a[i] === undefined ? '（没有这一行）' : a[i]}`);
  console.error(`    应该是：${b[i] === undefined ? '（没有这一行）' : b[i]}`);
  console.error('  ⇒ 跑一次 node scripts/weekly-onepager.mjs 重新生成。注意：本页入库那一笔自己也会进 git log，');
  console.error('    所以它天然追不上自己——这条只当对账用，别拿它当推送前硬门禁。');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.exit(main());
}
