#!/usr/bin/env node
// C26（2026-09-07 第二轮返工）· 「收口过的规则不许再出现第二份副本」闸。
//
// 病根：C26 把两条规则收口成了唯一真源——引擎 Python 解释器（scripts/engine-python.mjs）、
// 「该不该经 shell 起子进程」（scripts/spawn-policy.mjs）。收口的做法是**枚举式清点**：
// 「原先有六份 / 五处，现在都改成调这里」。而枚举在写下的当天就已经不全：
//   · engine-python.mjs 的文件头刚从「三份」改成「六份」，同一个工作区里还躺着第七、八、九份
//     （apps/backend/test/unit/context-window.test.ts、knowledge-budget.test.ts、usage-store.test.ts
//     三处逐字相同的「venv 优先 + OWLAGENT_PYTHON + 'python'」）；
//   · spawn-policy.mjs 说「那五处都改成调这里」，实测 scripts/ 下仍有**四份文件**自己算：
//     coverage-gate.mjs、fault-tests.mjs、typecheck-test.mjs（一个 isWin 被两处 spawnSync 用着）、
//     git-hooks/pre-push.mjs。前三份里有一份就是同一张卡自己新写的文件——「改一处先摸全链」
//     在同一张卡里当场破了；第四份（pre-push）连复核都没点到，是这道闸立起来后自己扫出来的
//     ——这正是「按形状扫」比「照名单清点」强的地方。
//
// 所以这道闸的判据是**默认拒绝**：登记的每条规则，除了它的真源文件，扫描范围里再出现一处
// 匹配那个形状的写法，当场红并点名文件:行。注入一份副本必须当场红——这是它的反向自检。
//
// 已知的口子（如实写明，别当成「覆盖了全集」）：
//   · 判据是**行级正则**：同一条逻辑被拆到相邻两行（比如把 '.venv' 与 'Scripts/python.exe' 分两行拼）
//     看不见。这是行级判据的通病，不是这条规则特有的；
//   · 扫描范围是 git 认识的源码（见 scripts/repo-files.mjs），盘上的依赖树 / 产物 / 历史快照副本不在内；
//   · 每条规则的 scope 是**明写的前缀**：写窄了就有范围外的副本看不见。写窄的那条要写清为什么
//     （见下面 spawn-shell 的 why）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSourceFiles, readTextFile } from './repo-files.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 已收口的规则登记册。每条＝「这条逻辑的真源在哪、长什么形状、范围到哪、抄了一份该怎么改」。
 * 加一条就是一次明摆着的决定（在 diff 里看得见）。
 */
export const RULES = [
  {
    id: 'engine-python',
    what: '引擎 Python 解释器路径（受控 venv > OWLAGENT_PYTHON > 全局默认名）',
    owner: 'scripts/engine-python.mjs',
    // 形状：自己拼 `.venv/Scripts/python.exe` 或 `.venv/bin/python`（含反斜杠写法与转义写法）。
    // 只认「.venv + Scripts/bin + python」这一串连着出现，`r.exe.includes('.venv')` 这类断言不算。
    shape: /\.venv[\\/]+(?:Scripts[\\/]+python(?:\.exe)?|bin[\\/]+python\d?)/i,
    scope: [''], // 全仓：漏掉的三份副本全都在 apps/backend/test 下，收窄到 scripts/ 就等于白收口
    canary: "  const venvPy = path.join(REPO, 'engine', win ? '.venv/Scripts/python.exe' : '.venv/bin/python');",
    antiCanary: "  assert.ok(r.exe.includes('.venv'), '受控 venv 的路径里该有 .venv');",
    how: '改成 import scripts/engine-python.mjs 的 enginePythonExe(root) / venvPythonPath(root)'
      + '（测试文件用 `await import(new URL("…/scripts/engine-python.mjs", import.meta.url).href)`，'
      + '范本见 apps/backend/test/unit/rpa-idle-watchdog.test.ts）',
  },
  {
    id: 'spawn-shell',
    what: '「这条命令该不该经 shell 起」的判据',
    owner: 'scripts/spawn-policy.mjs',
    shape: /\bshell\s*:\s*(?:process\.platform\s*===\s*['"]win32['"]|isWin\b|IS_WIN\b)/,
    // 范围只到 scripts/：真源那句「那几处都改成调这里」谈的就是 scripts/ 下的运行器与门禁。
    // apps/backend/test 下另有几处 `shell: process.platform === 'win32'`（e2e-parallel.mjs、
    // storage-concurrency.test.ts、coverage-gate.test.ts），它们是**测试自己起子进程**、
    // 且 regression-packaging.test.ts 有一条闸正盯着 e2e-parallel.mjs 那一行的字面量——
    // 一并改会踩到别人的闸。范围写窄是明摆着的决定，写在这里，不假装「全仓都管住了」。
    scope: ['scripts/'],
    canary: "    shell: process.platform === 'win32',",
    antiCanary: "    shell: needsShell('npx'),",
    how: "改成 import { needsShell } from './spawn-policy.mjs'，写 shell: needsShell(cmd)",
  },
];

/** 一条路径在不在某条规则的范围里（scope 是前缀清单，'' ＝ 全仓）。 */
const inScope = (rel, scope) => scope.some((p) => p === '' || rel.startsWith(p));

// 两份**点名的**文件整份不扫（不是「test 目录一律放行」那种能吞掉一切的通配）：
//   · 本闸自己：它**按定义**要把每条规则的形状与样例（canary/antiCanary）原样写下来，扫它就是拿判据判判据自己；
//   · 本闸的行为测试：里面的副本是**夹具素材**（故意造的违例，用来验「注入一份当场红」）。
// 这两条与 scripts/python-version-gate.mjs 的 'self' / 'fixture' 角色是同一套做法。
// 代价写明：这两份文件里真藏了一份会跑的副本也看不见——而它们本来就不起子进程、不算解释器路径
// （本闸只 import path / url / repo-files，测试只 spawn node 跑闸本身，diff 里看得见）。
const UNSCANNED = new Set([
  'scripts/single-source-gate.mjs',
  'apps/backend/test/unit/single-source-gate.test.ts',
]);

// **整行注释**不算副本：注释不会被执行，本闸自己的判据说明、各处「这里原本抄了一份」的复现记录、
// 文档里的引用都长这样。判据是「这一行从头到尾就是注释」，不是「这一行里出现了 //」——
// `const p = '.venv/Scripts/python.exe'; // 说明` 那种前半截是代码的行照样红。
// 已知代价：被整行注释掉的实现也看不见（那本来就不会跑）。
const COMMENT_LINE = /^\s*(?:\/\/|\*\s|\*$|\/\*|#|<!--|--\s)/;

/**
 * 跑一遍。返回 { violations, skipped, scanned, from, perRule }。
 * from ＝ 文件清单是 git 给的还是盘上走出来的（夹具目录不是 git 仓库，走后者）。
 */
export function checkSingleSource(root = SELF_ROOT) {
  const violations = [];
  const skipped = [];
  const { files, from } = listSourceFiles(root);
  const perRule = {};
  let scanned = 0;

  // 防空转两条，缺一条这道闸都可能安安静静报「没有违例」：
  //   ① **判据自检**：每条规则自带一句必须命中的样例（canary）与一句必须不命中的样例（antiCanary）。
  //      有人把形状改窄改坏时，这里当场红——而不是靠「真源文件里恰好还留着那串字」来间接证明
  //      （那种证法一删注释就塌，且真源被改造成不含字面量时会误报空转）。
  //   ② **真源在不在**：真源文件不在盘上（干净夹具 / 裁剪副本），这条规则如实跳过，不假装通过。
  for (const rule of RULES) {
    if (!rule.shape.test(rule.canary)) {
      violations.push(`门禁空转：规则「${rule.id}」的形状连它自己的样例都匹配不上（${rule.canary.trim()}）——判据被改坏了，这时报「没有违例」是假绿。`);
    }
    if (rule.antiCanary && rule.shape.test(rule.antiCanary)) {
      violations.push(`规则「${rule.id}」的形状把不该算的也算进来了（${rule.antiCanary.trim()}）——判据过宽会把正常写法判成副本。`);
    }
    if (readTextFile(root, rule.owner) === null) {
      skipped.push(`规则「${rule.id}」的真源 ${rule.owner} 不在（干净夹具/裁剪副本），这条规则本趟不判——如实跳过，不假装通过`);
    }
  }
  const live = RULES.filter((r) => readTextFile(root, r.owner) !== null);
  for (const r of live) perRule[r.id] = 0;

  for (const rel of files) {
    if (UNSCANNED.has(rel)) continue;
    const rules = live.filter((r) => r.owner !== rel && inScope(rel, r.scope));
    if (!rules.length) continue;
    const text = readTextFile(root, rel);
    if (text === null) continue; // 二进制 / 读不到：不是「通过」，只是没得看
    scanned += 1;
    const lines = text.split(/\r?\n/);
    for (const rule of rules) {
      for (let i = 0; i < lines.length; i++) {
        if (!rule.shape.test(lines[i])) continue;
        if (COMMENT_LINE.test(lines[i])) continue;
        perRule[rule.id] += 1;
        violations.push(`${rel}:${i + 1} 又写了一份「${rule.what}」——这条逻辑的唯一真源是 ${rule.owner}。\n`
          + `    ${lines[i].trim().slice(0, 140)}\n`
          + `    修法：${rule.how}。副本的害处不是重复，是**它不会跟着真源一起变**：`
          + '真源那边的口径一调整，抄来的这份会静默走到另一个答案上。');
      }
    }
  }
  return { violations, skipped, scanned, from, perRule };
}

if (process.argv[1] && process.argv[1].endsWith('single-source-gate.mjs')) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  const r = checkSingleSource(root);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.violations.length ? 1 : 0);
  }
  console.log(`[single-source] 登记 ${RULES.length} 条收口规则 · 扫了 ${r.scanned} 份文本文件（清单来自 ${r.from === 'git' ? 'git' : '盘上递归'}）`);
  for (const s of r.skipped) console.log(`[single-source] 跳过：${s}`);
  if (r.violations.length) {
    console.error('\n[single-source] ✖ 收口过的规则又出现了副本：\n  · ' + r.violations.join('\n  · '));
    process.exit(1);
  }
  console.log('[single-source] ✓ 每条收口规则都只有一份真源');
}
