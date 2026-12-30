#!/usr/bin/env node
// C26（2026-09-06）· 源码文本闸棘轮 —— 判据在这里，量具在 scripts/textgate-count.mjs。
//
// 这道闸要挡的是一个已经真实发生过的病：三轮 60 张卡里，每张卡补测试时都顺手又加了几条
// 「读源码 + 正则断字面量」的门禁。它们写了也白写——把断言条件在脑子里取反、源码依然含有那串字，
// 测试照绿。存量还没转完，新的又在涨，所以先关水龙头。
//
// 判定形状是「默认拒绝」，不是「列出会错的写法」：
//   · 文本断言按文件设上限，上限＝基线里记的存量数；**基线里没有的文件上限就是 0**
//     （新文件想带文本断言，必须往 allow 里登记并写明理由——没理由当场红，理由不是话术是必填字段）；
//   · 抑制点（@ts-expect-error / @ts-ignore / @ts-nocheck / as any / as unknown as）同一套规矩，
//     免得「文本闸转不动就改成 as any 压过类型检查」这条侧门被打开；
//   · 行为断言条数**只许涨不许跌**。这一条是前一条的分母：单看「文本断言只许降」，最省事的降法
//     是把断言整条删掉，那不是转换是拆门禁；两本账一起看，删断言会让行为断言也掉下去，当场露馅。
//
// 2026-09-07 返工补的第四条判据：**统计范围本身也上棘轮**。
//   前一版两本账的范围不一样（文本账只扫 apps/backend/test），于是「把读源码断言原样搬进
//   apps/frontend/test」＝文本账凭空少 5 条、行为账一个数没动、闸打印「棘轮通过」——一条都没转换，
//   指标却「降了 5」。光把两本账的范围并齐还不够：范围本身要是能被悄悄改小，棘轮照样是纸的。
//   所以这里三重盯范围：
//     ① 登记的每条 spec 必须解析出文件（解析到 0 份＝那条范围漂了）；
//     ② 基线里记过的文件，只要还在盘上，就必须仍在范围内（掉出去当场点名）；
//     ③ 拿**测试资产清单**（scripts/test-manifest.report.json·它自己另有只涨不降的棘轮）对账：
//        清单里登记在跑的非引擎测试文件，必须一份不落地落在范围内。
//        这一条是「分母由清单钉住」——范围不再靠目录约定，靠的是「谁在真跑」这件事实。
//
// 2026-09-10 补的第五条判据（台账第 1 条的**主修**）：**被调对象运行期才挑出来的调用，一条都不许无声通过**。
//   前四条判据全都落在「被调链的根标识符名字」上，于是旁路只有一种长相：
//   把断言函数藏进容器 / 三元 / 另一个调用的返回值里，再取出来调——名字判据整体失明。
//   语料实测（2026-09-10）：五种藏法里，`apply` / `call` 因为根字面就是 assert 今天已认得出，
//   `bind` 别名靠新加的值传播认出来，剩下四种靠形状认出来后**不猜它是不是断言**（猜＝回到白名单），
//   而是连位置一起报出来，由人在 hiddenAllow 里逐条签字。本仓今天需要签的是 **0 条**。
//
// 刷新基线：node scripts/textgate-gate.mjs --write（要写大必须在 allow 里写清理由，或在提交说明里交代）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countTextGates, countSuppressions, SCAN_SPECS } from './textgate-count.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_REL = 'scripts/textgate-baseline.json';
const MANIFEST_REL = 'scripts/test-manifest.report.json';

const SUPPRESSION_KINDS = ['expectError', 'tsIgnore', 'tsNocheck', 'asAny', 'asUnknownAs'];

/**
 * 最低扫描份数：只用来兜住「一份都没扫到」这种整条链路断掉的情形（夹具用 --min-scanned 调小）。
 * **它不是范围的判据**——真判据是下面第 ①②③ 三条（登记 spec 解析得出文件、基线文件不许掉出范围、
 * 与测试资产清单逐份对账）。前一版把 60 这个魔数当成防空转的主力，而实测扫到 138 份，
 * 意味着搬走一半文件都不会触发它；魔数只配当最后一道兜底。
 */
const MIN_SCANNED_TS = 1;

export function readBaseline(root = SELF_ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, BASELINE_REL), 'utf8'));
}

/**
 * 统计范围的三条判据（见文件头）。范围能被悄悄改小，上面那些「只许降」的棘轮就全是纸的。
 * 返回违例文案数组（空＝范围没缩）。
 */
export function checkScope(root, gates, baseline) {
  const out = [];
  const scanned = new Set(gates.scannedList || []);
  const baseScope = (baseline && baseline.scope) || {};

  // ① 基线里有份数的 spec，今天不许解析到 0 份（整条范围被摘掉的情形）。
  for (const spec of SCAN_SPECS) {
    const was = (baseScope.perSpec || {})[spec.id];
    if (typeof was === 'number' && was > 0 && !(gates.perSpec || {})[spec.id]) {
      out.push(`统计范围 ${spec.id} 解析到 0 份文件（基线 ${was} 份）——范围被摘掉了，不是「没有违例」。理由登记见 scripts/textgate-count.mjs 的 SCAN_SPECS。`);
    }
  }

  // ② 基线记过、今天还在盘上的文件，必须仍在范围内（加 exclude / 收窄目录会在这里当场露馅）。
  const dropped = [];
  for (const rel of (baseScope.files || [])) {
    if (scanned.has(rel)) continue;
    if (!fs.existsSync(path.join(root, rel))) continue; // 文件真被删了：由测试资产清单那道棘轮管
    dropped.push(rel);
  }
  if (dropped.length) {
    out.push(`这 ${dropped.length} 份文件还在盘上，却从文本闸的统计范围里掉出去了（范围被改小＝指标凭空变好）：\n    · `
      + dropped.slice(0, 20).join('\n    · ') + (dropped.length > 20 ? `\n    · …另有 ${dropped.length - 20} 份` : ''));
  }

  // ③ 与测试资产清单对账：清单里登记在跑的非引擎测试文件，一份都不许漏在范围外。
  //    分母因此不再是「目录约定」，而是「谁在真跑」这件事实（清单自己另有只涨不降的棘轮）。
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_REL), 'utf8')); } catch { /* 夹具/干净克隆上没有：下面如实跳过 */ }
  if (manifest && Array.isArray(manifest.entries)) {
    const missing = manifest.entries
      .filter((e) => e && typeof e.path === 'string' && e.module !== 'engine' && /\.([cm]?[tj]s|tsx)$/.test(e.path))
      .map((e) => e.path)
      .filter((p) => !scanned.has(p) && fs.existsSync(path.join(root, p)));
    if (missing.length) {
      out.push(`测试资产清单里这 ${missing.length} 份非引擎测试没进文本闸的统计范围（搬出范围比删断言省事得多，这条就是拦它的）：\n    · `
        + missing.slice(0, 20).join('\n    · ') + (missing.length > 20 ? `\n    · …另有 ${missing.length - 20} 份` : ''));
    }
  }

  // ④ 「解析不到来源」的相对引用只许变少：追不过去的引用越多，两本账就越不作数。
  const wasUnresolved = baseScope.unresolved;
  const now = (gates.unresolved || []).length;
  if (typeof wasUnresolved === 'number' && now > wasUnresolved) {
    out.push(`有 ${now} 处相对引用解析不到来源（基线 ${wasUnresolved} 处）——追不过去的引用越多，两本账越不作数：\n    · `
      + (gates.unresolved || []).slice(0, 10).map((u) => `${u.file} → ${u.spec}`).join('\n    · '));
  }
  return out;
}

export function measure(root = SELF_ROOT) {
  const gates = countTextGates(root);
  const sup = countSuppressions(root);
  return { gates, sup };
}

/**
 * 拿实测与基线比。返回 { violations: string[], gates, sup, allowIssues }。
 * root 可指向夹具目录（单测就是这么跑的：造一份临时仓库、往里加一条文本闸、看这里红不红）。
 */
export function checkTextGate(root = SELF_ROOT, baseline = readBaseline(root), opts = {}) {
  // minScanned 只为夹具可调（临时仓库里当然没有六十份测试文件）；产品跑一律用 MIN_SCANNED_TS。
  const minScanned = Number.isInteger(opts.minScanned) ? opts.minScanned : MIN_SCANNED_TS;
  const { gates, sup } = measure(root);
  const violations = [];

  // ① 防空转（兜底）：一份都没扫到肯定是链路断了。真正盯范围的是紧跟其后的三条。
  if (gates.scannedFiles < minScanned) {
    violations.push(`门禁空转：只扫到 ${gates.scannedFiles} 份（应 ≥ ${minScanned}）——路径漂移或目录被裁剪，不是「没有违例」`);
  }
  violations.push(...checkScope(root, gates, baseline));
  // ② 守恒：合计必须等于各文件之和。不等＝量具自己算漏了一类，后面所有比对都不作数。
  const sum = Object.values(gates.byFile).reduce((a, b) => a + b, 0);
  if (sum !== gates.total) violations.push(`量具自检失败：文本断言合计 ${gates.total} ≠ 各文件之和 ${sum}`);

  // ③ allow 里每条都必须带非空 reason。这是判据不是提醒：没写理由的豁免直接红。
  const allow = Array.isArray(baseline.allow) ? baseline.allow : [];
  const allowByFile = new Map();
  allow.forEach((e, i) => {
    const where = `allow[${i}]${e && e.file ? `（${e.file}）` : ''}`;
    if (!e || typeof e.file !== 'string' || !e.file) { violations.push(`${where} 缺 file 字段`); return; }
    if (typeof e.reason !== 'string' || !e.reason.trim()) violations.push(`${where} 缺非空 reason——豁免必须写清为什么，不写＝不豁免`);
    if (!Number.isInteger(e.cap) || e.cap < 0) violations.push(`${where} 缺合法 cap（非负整数）`);
    const slot = e.kind === 'suppression' ? 'suppression' : 'text';
    const perFile = allowByFile.get(e.file) || {};
    perFile[slot] = e;
    allowByFile.set(e.file, perFile);
  });

  // ④ 文本断言：按文件比上限（基线没登记的文件上限 0）。
  const base = baseline.textAsserts || {};
  const baseByFile = base.byFile || {};
  // 写清理由的豁免会把合计上限一并抬高对应的额度——否则 allow 形同虚设（按文件放行了、合计照样红）。
  let allowedExtra = 0;
  for (const e of allow) {
    if (!e || e.kind === 'suppression' || !Number.isInteger(e.cap)) continue;
    if (typeof e.reason !== 'string' || !e.reason.trim()) continue;
    allowedExtra += Math.max(0, e.cap - (baseByFile[e.file] ?? 0));
  }
  for (const [file, n] of Object.entries(gates.byFile)) {
    const ov = allowByFile.get(file)?.text;
    const capFromAllow = ov && typeof ov.reason === 'string' && ov.reason.trim() ? ov.cap : undefined;
    const cap = capFromAllow !== undefined ? capFromAllow : (baseByFile[file] ?? 0);
    if (n > cap) {
      violations.push(
        baseByFile[file] === undefined && capFromAllow === undefined
          ? `${file} 是基线外的新文件，却带了 ${n} 条源码文本断言。新门禁一律行为级（真造输入、真跑、真看输出）；\n    确需文本断言：往 ${BASELINE_REL} 的 allow 里加一条 { file, cap, reason, batch }，reason 必填。`
          : `${file} 源码文本断言 ${n} 条 > 上限 ${cap}（只许降不许涨）`,
      );
    }
  }
  if (typeof base.total === 'number' && gates.total > base.total + allowedExtra) {
    violations.push(`源码文本断言合计 ${gates.total} > 基线 ${base.total}${allowedExtra ? ` + 已写理由的豁免额度 ${allowedExtra}` : ''}（只许降不许涨）`);
  }

  // ⑤ 行为断言只许涨：这是 ④ 的分母，防「靠删断言把文本断言数做低」。
  //    容差 0：真要减断言（比如整块搬去别的套件）就更新基线并在提交说明写清搬到哪儿了。
  if (typeof base.behavior === 'number' && gates.behavior < base.behavior) {
    violations.push(
      `行为断言合计 ${gates.behavior} < 基线 ${base.behavior}（少了 ${base.behavior - gates.behavior} 条）——\n    文本断言只许降的那条棘轮，最省事的降法是把断言整条删掉；本条就是拦这个的。真搬走了就更新基线并写清搬去哪。`,
    );
  }

  // ⑤b 断言**合计**（文本 + 行为）只许涨（2026-09-10 立·docs/known-gaps.md 第 1 条的配套）。
  //    病根：量具的 `isAssertCall` 有四条判据，**认不出的一律返回 false**——认不出的调用
  //    既不进文本账、也不进行为账。于是「把一条读源码断言改写成量具认不出的形状」
  //    （`const fns = [assert.ok]; fns[0](…)` 这类）会表现为：文本账 -1（正合「只许降」的意）、
  //    行为账纹丝不动（也满足「只许涨」）——**两道棘轮谁都不叫，指标却白白变好了**。
  //    合计能接住它：认不出的那条从合计里掉出来，合计 -1，当场红。
  //
  //    **这条不是那个洞的主修，别把它读成「补上了」**（2026-09-10 三份夹具实测）：
  //      | 改动 | 文本 | 行为 | 合计 | 谁能拦 |
  //      | 改写成认不出的形状 | -1 | 0 | **-1** | 只有本条 |
  //      | **新增**一条认不出形状的读源码断言 | 0 | 0 | **0** | **谁也拦不住** |
  //    新增那个方向才是「文本断言只许降」真正要防的事，本条对它毫无反应。
  //    主修是换维度做默认拒绝，但**维度不是「按污点判」**——那条 2026-09-10 实测走不通：
  //    「实参带读源码污点、却没被认成断言」的调用全仓有 **42730 条、4938 种形态**
  //    （光 `test(…)` 就 4218 条，因为回调体里提到了污点变量），没法逐条签字。
  //    可行的维度是**「被调的那个函数是不是运行期才挑出来的」**：现有四条判据全都落在
  //    调用表达式的**根标识符名字**上，所以旁路一律得把断言函数藏进容器/三元/参数里再取出来调。
  //    实测在册 305 份测试文件、77054 次调用里，这种形态共 **28 条**：
  //    apply/call/bind 转发 15、被调本身是下标访问 7、被调是另一个调用的返回值 6，三元与 Reflect 各 0。
  //    28 条是逐条签得动的量（对比「按污点判」的 42730 条），这才是「认不出所以放过」那一支
  //    不许存在的落地方式：先把这 28 条签进台账，以后谁添一条谁签。
  //    （**更正**：这里一度写着「0 条」。那个数是拿更粗的口径——「链条里出现过下标没有」——
  //     量的，而且只翻了 127 种写法里的前 20 种就下了结论。按「被调表达式本身是什么种类」重量才是 28。
  //     拿样本的头部当全体，这条教训比判据本身值钱。）
  //    详见 docs/known-gaps.md 第 1 条。
  if (typeof base.allAsserts === 'number' && gates.allAsserts < base.allAsserts) {
    violations.push(
      `断言合计 ${gates.allAsserts} < 基线 ${base.allAsserts}（少了 ${base.allAsserts - gates.allAsserts} 条）——\n`
      + '    合计＝文本账 + 行为账。它掉下去只有两种可能：断言真被删了，或者被改写成了量具认不出的形状\n'
      + '    （后者会让文本账变好、行为账不动，另两道棘轮谁都不叫）。真删/真搬就更新基线并写清去向。',
    );
  }

  // ⑤c 被调对象运行期才挑出来的调用：**一条都不许无声通过**（台账第 1 条的主修）。
  //    这是全闸唯一一条**默认拒绝**：不问「它是不是断言」，只问「判据认不认得出它是什么」。
  //    认不出就报出来签字——签字这个动作本身就是判据，而不是提醒文字。
  //    为什么不猜：四条名字判据的盲区正是「函数被藏起来再取出来调」，
  //    在这里再补一条「猜它是不是断言」的规则，等于把白名单游戏又玩一遍，下一种藏法照样绕过去。
  const hiddenAllow = Array.isArray(baseline.hiddenAllow) ? baseline.hiddenAllow : [];
  const signed = new Map();
  hiddenAllow.forEach((e, i) => {
    const where = `hiddenAllow[${i}]${e && e.file ? `（${e.file}）` : ''}`;
    if (!e || typeof e.file !== 'string' || !e.file) { violations.push(`${where} 缺 file 字段`); return; }
    if (!Number.isInteger(e.line)) { violations.push(`${where} 缺 line（整数行号）`); return; }
    if (typeof e.reason !== 'string' || !e.reason.trim()) {
      violations.push(`${where} 缺非空 reason——签字必须写清「为什么这处不是在藏一条读源码断言」，不写＝没签`);
      return;
    }
    signed.set(`${e.file}:${e.line}`, e);
  });
  const unsigned = (gates.hiddenList || []).filter((h) => !signed.has(`${h.file}:${h.line}`));
  if (unsigned.length) {
    violations.push(
      `这 ${unsigned.length} 处调用的**被调对象是运行期才挑出来的**，而且实参带着「读源码」的污点——\n`
      + '    判据认不出它到底是不是一条源码文本断言，所以不放过（这一条是默认拒绝，不是提醒）。\n'
      + '    要么改成判据认得出的写法（直接 `assert.xxx(…)` 或本文件内具名的断言包装），\n'
      + `    要么往 ${BASELINE_REL} 的 hiddenAllow 里逐条登记 { file, line, reason }，reason 写清为什么它不是在藏断言：\n    · `
      + unsigned.slice(0, 20).map((h) => `${h.file}:${h.line}  ${h.text}`).join('\n    · ')
      + (unsigned.length > 20 ? `\n    · …另有 ${unsigned.length - 20} 处` : ''),
    );
  }

  // ⑥ 抑制点：同一套「按文件设上限 + 基线外上限 0」的规矩。
  const bsup = baseline.suppressions || {};
  const bsupByFile = bsup.byFile || {};
  for (const [file, counts] of Object.entries(sup.byFile)) {
    const ov = allowByFile.get(file)?.suppression;
    const allowCap = ov && typeof ov.reason === 'string' && ov.reason.trim() ? ov.cap : undefined;
    const baseCounts = bsupByFile[file];
    for (const kind of SUPPRESSION_KINDS) {
      const n = counts[kind] || 0;
      if (!n) continue;
      const cap = allowCap !== undefined ? allowCap : (baseCounts ? (baseCounts[kind] || 0) : 0);
      if (n > cap) violations.push(`${file} 的 ${kind} 有 ${n} 处 > 上限 ${cap}——类型检查的抑制点只许降；确需新增请往 allow 里登记并写明理由`);
    }
  }
  for (const kind of SUPPRESSION_KINDS) {
    const cap = (bsup.totals || {})[kind];
    if (typeof cap === 'number' && sup.totals[kind] > cap) {
      violations.push(`${kind} 合计 ${sup.totals[kind]} > 基线 ${cap}（只许降不许涨）`);
    }
  }

  return { violations, gates, sup };
}

export function buildBaseline(root = SELF_ROOT, prev = null) {
  const { gates, sup } = measure(root);
  return {
    generatedAt: new Date().toISOString(),
    note: '源码文本断言 / 行为断言 / 类型抑制点三本账的存量基线（C26）。'
      + '**2026-09-07 第二轮返工重新立账**：这一轮把「断言那半」接上了读那半早就有的传播机制'
      + '（本地包装函数 / 跨文件 helper / re-export 桶 / t.assert.* 按形状认），量具从此看得见'
      + '返工前完全数不到的那些断言——所以数字是涨的，涨的是**尺子的分辨率**，不是新增了文本闸。'
      + '（同一份工作树上：旧尺子 文本 6237 · 行为 11700；换新尺子后 文本 6269 · 行为 12131。）'
      + '判据见 scripts/textgate-gate.mjs：'
      + '文本断言与抑制点按文件只许降、基线外的新文件上限 0；行为断言只许涨；**统计范围只许扩不许缩**'
      + '（scope.files 里还在盘上的文件必须仍在范围内，且要与测试资产清单逐份对得上）。'
      + '想在某个文件里新增文本断言或抑制点，往 allow 里加 { file, cap, reason, batch }——reason 必填，缺了当场红。',
    // 两本账共用同一份范围（scripts/textgate-count.mjs 的 SCAN_SPECS），所以 scope 只记一份。
    scope: {
      count: gates.scannedFiles,
      perSpec: gates.perSpec,
      unresolved: (gates.unresolved || []).length,
      outOfScope: gates.outOfScope,
      files: gates.scannedList,
    },
    textAsserts: { total: gates.total, behavior: gates.behavior, allAsserts: gates.allAsserts, scannedFiles: gates.scannedFiles, byFile: gates.byFile },
    behavior: gates.behavior,
    suppressions: { totals: sup.totals, scannedFiles: sup.scannedFiles, byFile: sup.byFile },
    allow: (prev && Array.isArray(prev.allow)) ? prev.allow : [],
  };
}

if (process.argv[1] && process.argv[1].endsWith('textgate-gate.mjs')) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  if (process.argv.includes('--write')) {
    let prev = null;
    try { prev = readBaseline(root); } catch { /* 首次生成 */ }
    const b = buildBaseline(root, prev);
    // baseline.textAsserts.behavior 与顶层 behavior 是同一个数：顶层那份给判据读，
    // textAsserts 里那份给人看（三个数摆在一起才看得出「文本降了多少、行为涨了多少」）。
    fs.writeFileSync(path.join(root, BASELINE_REL), JSON.stringify(b, null, 2) + '\n');
    console.log(`[textgate] 基线已写入 ${BASELINE_REL}：文本 ${b.textAsserts.total} · 行为 ${b.behavior} · 抑制点 ` + SUPPRESSION_KINDS.map((k) => `${k}=${b.suppressions.totals[k]}`).join(' '));
  } else {
    // --min-scanned 只给夹具用（临时仓库里没有六十份测试文件）；产品跑不带这个参数。
    const mi = process.argv.indexOf('--min-scanned');
    const opts = mi >= 0 && process.argv[mi + 1] ? { minScanned: Number(process.argv[mi + 1]) } : {};
    const r = checkTextGate(root, readBaseline(root), opts);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ violations: r.violations, gates: r.gates, suppressions: r.sup }, null, 2));
      process.exit(r.violations.length ? 1 : 0);
    }
    console.log(`[textgate] 范围 ${r.gates.scannedFiles} 份（${Object.entries(r.gates.perSpec || {}).map(([k, v]) => `${k}=${v}`).join(' ')}）`
      + ` · 文本断言 ${r.gates.total} · 行为断言 ${r.gates.behavior} · 抑制点 ` + SUPPRESSION_KINDS.map((k) => `${k}=${r.sup.totals[k]}`).join(' '));
    // 「没算清的那些」每趟都报出来：解析不到来源的相对引用（判据④盯着它只许降），
    // 与指向统计范围之外的相对引用（taint 追不过去——这是本量具**已知追不到**的那一类，
    // 不假装算清了；范围为什么不外扩，理由写在 textgate-count.mjs 的 countTextGates 注释里）。
    console.log(`[textgate] 没算清的：相对引用解析不到 ${(r.gates.unresolved || []).length} 处 · 指向范围外 ${r.gates.outOfScope} 处（这两类的断言按行为断言计，量具追不到它们的读源码来源）`);
    if (r.violations.length) {
      console.error('\n[textgate] ✖ 棘轮被触发：\n  · ' + r.violations.join('\n  · '));
      process.exit(1);
    }
    console.log('[textgate] ✓ 棘轮通过');
  }
}
