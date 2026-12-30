#!/usr/bin/env node
/**
 * T151 · 源码门禁（grep 级秒跑）：八项结构性红线，任一红即整条验证红。
 *   ① 品牌词表扫描（apps/*\/src、engine/owlagent_engine、README.md 与最近 50 条提交说明）
 *   ② Markdown 渲染器单点（new MarkdownIt 只许在 apps/frontend/src/utils/markdown.ts）
 *   ③ 服务端 upgrade 必经实时通道注册表（apps/backend/src/server/realtime-registry.ts）
 *   ④ en / zh-CN / zh-TW 三语文案键集合一致
 *   ⑤ prefers-reduced-motion 规则在 apps/frontend/src/App.vue 在场
 *   ⑥ 源码里不许出现控制字符（壳把 \b 吃成退格符那一类）
 *   ⑦ 收口过的规则（引擎 Python 解释器 / 该不该经 shell 起）不许再出现第二份副本
 *   ⑧ 三面清单：一件事在哪几面在场、哪几面刻意缺席，必须与代码对得上（对话面新加一个事件分支
 *     而不做四面表态就过不了闸）
 *
 * 用法：node scripts/source-gates.mjs [--root <目录>]
 *   --root 让单测指向夹具副本注入违例，绝不污染工作树。
 *
 * 铁律 0 三处两全解（别照字面一刀切）：
 *   · 「微软雅黑」这类**功能性字体名**只进观察档（只打印不阻断）——做成硬禁，唯一「修法」就是删字体名、成品中文出方框。
 *   · 第③项按**接收者变量名**放行出站 WebSocket 客户端（req/request/clientReq/clientRequest 的 .on('upgrade')），
 *     裸匹配会把 channels/raw-ws.ts 的出站握手判违例，「修」它等于删掉出站 WS 通道。
 *   · 第①项的提交说明子项在**没有 git 的环境**（打包验证目录、源码导出副本）只打印跳过、不计违例，
 *     否则「能在无 git 环境跑 verify」这个能力就没了；CI 靠 fetch-depth 保证取得到。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadBrandWords, findBrandHits, findAiSignature } from './brand-words.mjs';
import { checkSingleSource } from './single-source-gate.mjs';
import { checkThreeFaces } from './three-face.mjs';
import { checkScriptShells } from './script-shell-gate.mjs';

const selfDir = path.dirname(fileURLToPath(import.meta.url));
const rootArg = process.argv.indexOf('--root');
const root = rootArg >= 0 && process.argv[rootArg + 1]
  ? path.resolve(process.argv[rootArg + 1])
  : path.resolve(selfDir, '..');

// —— 扫描面：源码三处 + README；扩展名白名单外一律不看（.pyc/图片/锁文件都别浪费时间）——
const SCAN_DIRS = ['apps/backend/src', 'apps/frontend/src', 'engine/owlagent_engine'];
const SCAN_FILES = ['README.md'];
const EXTS = new Set(['.ts', '.tsx', '.vue', '.js', '.mjs', '.cjs', '.css', '.py', '.json', '.md', '.html']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '__pycache__', '.git', '.venv']);

const MARKDOWN_OWNER = 'apps/frontend/src/utils/markdown.ts';
const REGISTRY_OWNER = 'apps/backend/src/server/realtime-registry.ts';
const LOCALE_DIR = 'apps/frontend/src/i18n/locales';
const APP_VUE = 'apps/frontend/src/App.vue';

/** 违例收集：每条带项号，报文一眼看清是哪一项红了。 */
const violations = [];
const fail = (no, msg) => violations.push({ no, msg });
const say = (s) => console.log(s);

/** 递归列文件，返回仓库相对路径（正斜杠）。 */
function walk(rel, out) {
  const abs = path.join(root, rel);
  let st;
  try { st = fs.statSync(abs); } catch { return out; }
  if (st.isFile()) {
    if (EXTS.has(path.extname(rel).toLowerCase())) out.push(rel);
    return out;
  }
  if (!st.isDirectory()) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(`${rel}/${e.name}`, out);
    } else if (e.isFile() && EXTS.has(path.extname(e.name).toLowerCase())) {
      out.push(`${rel}/${e.name}`);
    }
  }
  return out;
}

function readIf(rel) {
  const abs = path.join(root, rel);
  try { return fs.readFileSync(abs, 'utf8'); } catch { return null; }
}

const sourceFiles = [];
for (const d of SCAN_DIRS) walk(d, sourceFiles);
const brandFiles = sourceFiles.slice();
for (const f of SCAN_FILES) if (fs.existsSync(path.join(root, f))) brandFiles.push(f);

// ——————————————————————— ① 品牌词 ———————————————————————
function gateBrandWords() {
  let words;
  try {
    words = loadBrandWords(root);
  } catch (e) {
    fail('①', `品牌词表读取失败：${e.message}`);
    return;
  }
  const { deny, allow, observe, exempt } = words;
  if (!deny.length) fail('①', '品牌词表里一个硬禁词都没有——门禁等于空转，请检查 docs/brand-words.txt。');

  const observeTally = new Map();
  for (const rel of brandFiles) {
    if (exempt.some((p) => rel === p || rel.startsWith(p.endsWith('/') ? p : `${p}/`))) continue;
    const text = readIf(rel);
    if (text === null) continue;
    for (const h of findBrandHits(text, deny, allow)) {
      fail('①', `第三方品牌名「${h.word}」：${rel}:${h.line}:${h.col} · ${h.lineText}`);
    }
    for (const h of findBrandHits(text, observe, allow)) {
      const cur = observeTally.get(h.word) || { hits: 0, files: new Set() };
      cur.hits += 1;
      cur.files.add(rel);
      observeTally.set(h.word, cur);
    }
  }
  for (const [w, t] of observeTally) {
    say(`[gates] 观察：「${w}」${t.hits} 处 / ${t.files.size} 个文件——功能性词汇，只提示不阻断（改动须用户明令）。`);
  }

  // 提交说明子项：取不到 git 就跳过，不计违例（无 git 环境照样能跑 verify）。
  const r = spawnSync('git', ['log', '-50', '--pretty=format:%H%n%s%n%b%n%x00'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    say('[gates] ① 提交说明子项跳过：本目录不是 git 工作副本或 git 不可用（其余门禁照跑，退出码不受影响）。');
    return;
  }
  let scanned = 0;
  // 按 %x00 切段：提交说明正文自带换行，只有 NUL 切得干净。
  for (const seg of r.stdout.split('\u0000')) {
    const body = seg.trim();
    if (!body) continue;
    scanned += 1;
    const nl = body.indexOf('\n');
    const sha = (nl < 0 ? body : body.slice(0, nl)).trim().slice(0, 8);
    const msg = nl < 0 ? '' : body.slice(nl + 1);
    for (const h of findBrandHits(msg, deny, allow)) {
      fail('①', `提交说明含第三方品牌名「${h.word}」：${sha} · ${h.lineText}`);
    }
    const sig = findAiSignature(msg);
    if (sig) fail('①', `提交说明含 AI 署名「${sig.snippet}」：${sha}——本项目绝不留 AI 署名。`);
  }
  say(`[gates] ① 提交说明已扫 ${scanned} 条。`);
}

// ——————————————————— ② MarkdownIt 单点 ———————————————————
function gateMarkdownSingleton() {
  const re = /\bnew\s+MarkdownIt\s*\(/g;
  let ownerHits = 0;
  for (const rel of sourceFiles) {
    const text = readIf(rel);
    if (text === null) continue;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (rel === MARKDOWN_OWNER) { ownerHits += 1; continue; }
      const line = text.slice(0, m.index).split('\n').length;
      fail('②', `Markdown 渲染器不许多点新建：${rel}:${line}——渲染器只许在 ${MARKDOWN_OWNER} 建一次（全局单例，别每条消息新建实例）。`);
    }
  }
  if (!fs.existsSync(path.join(root, MARKDOWN_OWNER))) {
    fail('②', `渲染器真源不见了：${MARKDOWN_OWNER}——文件被搬走会让本项门禁空转，搬家请同步改门禁。`);
  } else if (ownerHits === 0) {
    fail('②', `渲染器真源 ${MARKDOWN_OWNER} 里已无 new MarkdownIt(——本项门禁将空转，请同步更新门禁口径。`);
  }
}

// ——————————— ③ 服务端 upgrade 必经实时通道注册表 ———————————
function gateUpgradeRegistry() {
  const backend = sourceFiles.filter((f) => f.startsWith('apps/backend/src/'));
  // 出站 WebSocket 客户端（本产品去连别人，监听 https.request 的 upgrade）——按接收者变量名放行。
  const OUTBOUND = /^(req|request|clientReq|clientRequest)$/;
  const onRe = /(\w+)\s*\.on\(\s*['"]upgrade['"]/g;
  const handleRe = /\bhandleUpgrade\s*\(/g;
  for (const rel of backend) {
    const text = readIf(rel);
    if (text === null) continue;
    onRe.lastIndex = 0;
    let m;
    while ((m = onRe.exec(text)) !== null) {
      if (OUTBOUND.test(m[1])) continue; // 出站客户端握手，与服务端放行表无关
      if (rel === REGISTRY_OWNER) continue;
      const line = text.slice(0, m.index).split('\n').length;
      fail('③', `服务端 upgrade 未经注册表：${rel}:${line} · ${m[1]}.on('upgrade'…——新 WS 路径必须在 ${REGISTRY_OWNER} 登记，否则通道无声失效。`);
    }
    handleRe.lastIndex = 0;
    while ((m = handleRe.exec(text)) !== null) {
      if (rel === REGISTRY_OWNER) continue;
      const line = text.slice(0, m.index).split('\n').length;
      fail('③', `handleUpgrade 只许出现在注册表：${rel}:${line}——绕开登记就绕开了「未登记即拒绝」这道防呆。`);
    }
  }
  // 正向断言：注册表本身不许被掏空（否则门禁只剩形式）。
  const reg = readIf(REGISTRY_OWNER);
  if (reg === null) {
    fail('③', `实时通道注册表不见了：${REGISTRY_OWNER}。`);
  } else {
    if (!reg.includes("server.on('upgrade'")) fail('③', `注册表必须仍绑定 server.on('upgrade'）：${REGISTRY_OWNER}。`);
    if (!reg.includes('拒绝未登记的实时通道升级请求')) fail('③', `注册表必须保留「拒绝未登记的实时通道升级请求」的告警：${REGISTRY_OWNER}。`);
    if (!reg.includes('socket.destroy();')) fail('③', `注册表必须保留未登记路径的 socket.destroy() 拒绝分支：${REGISTRY_OWNER}。`);
  }
}

// ——————————————— ④ 三语 locale 键集合一致 ———————————————
function flattenKeys(obj, prefix, out) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenKeys(v, key, out);
    else out.add(key);
  }
  return out;
}

function gateLocaleParity() {
  const langs = ['en', 'zh-CN', 'zh-TW'];
  const sets = {};
  for (const lang of langs) {
    const rel = `${LOCALE_DIR}/${lang}.ts`;
    const text = readIf(rel);
    if (text === null) { fail('④', `文案文件缺失：${rel}。`); return; }
    const s = text.indexOf('{');
    const e = text.lastIndexOf('}');
    if (s < 0 || e <= s) { fail('④', `文案文件不是对象字面量：${rel}——门禁需升级解析方式（绝不静默跳过）。`); return; }
    try {
      // eslint-disable-next-line no-new-func
      const obj = new Function(`"use strict"; return (${text.slice(s, e + 1)});`)();
      sets[lang] = flattenKeys(obj, '', new Set());
    } catch (err) {
      fail('④', `文案文件已不是纯对象字面量、解析失败：${rel}（${err.message}）——门禁需升级解析方式，请勿绕过。`);
      return;
    }
  }
  const union = new Set();
  for (const lang of langs) for (const k of sets[lang]) union.add(k);
  for (const lang of langs) {
    for (const k of union) {
      if (!sets[lang].has(k)) fail('④', `三语文案键集合不一致——缺失：${lang} 少了 ${k}`);
    }
  }
}

// ————————————————— ⑤ reduce-motion 在场 —————————————————
function gateReduceMotion() {
  const text = readIf(APP_VUE);
  if (text === null) { fail('⑤', `${APP_VUE} 不存在，无法核对无障碍规则。`); return; }
  if (!text.includes('@media (prefers-reduced-motion: reduce)')) {
    fail('⑤', `${APP_VUE} 里缺 @media (prefers-reduced-motion: reduce)——晕动敏感用户会被动画硬冲，这条规则不许删。`);
  }
}


// ⑥ 源码里不许出现控制字符（2026-09-05 立·真踩过两次才立的）
//    病根：某些壳的 heredoc 会把 \\b 吃成一个字面的退格符（0x08）直接写进源码。
//    于是正则里本该是「单词边界」的地方变成一个不可见字符——filewrite.py 的「按类名定位」
//    因此从拆分那天起就没命中过，而肉眼、常规 diff、测试全都看不出来。
//    放行制表符/换行/回车，其余 C0 控制字符与删除符一律报红。
function gateControlChars() {
  const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  for (const rel of sourceFiles) {
    const text = readIf(rel);
    if (text === null || !CTRL.test(text)) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!CTRL.test(lines[i])) continue;
      const ch = lines[i].split('').find((c) => CTRL.test(c));
      const hex = ch.charCodeAt(0).toString(16).padStart(2, '0');
      fail('⑥', `${rel}:${i + 1} 混进控制字符 0x${hex}——多半是壳把 \\b 一类转义吃成了真字符，正则/字符串会静默失效且看不出来，改用 Write 工具重写该行。`);
    }
  }
}
// ⑦ 收口过的规则不许再出现第二份副本（C26·2026-09-07 第二轮返工立）
//    病根：收口的做法一直是**枚举式清点**（「原先有六份/五处，现在都改成调这里」），而枚举在写下的
//    当天就已经不全——实测同一工作区里还躺着三份逐字相同的引擎解释器解析，scripts/ 下还有四处
//    自己算「该不该经 shell 起」，其中一处就是同一张卡自己新写的文件。
//    判据与登记册在 scripts/single-source-gate.mjs（那份也能单独跑：node scripts/single-source-gate.mjs）。
//    扫描范围是 git 认识的源码，与本文件其余几项的 SCAN_DIRS 不同——副本恰恰爱躲在 test/ 与 scripts/ 里。
function gateSingleSource() {
  const r = checkSingleSource(root);
  for (const s of r.skipped) say(`[gates] ⑦ 跳过：${s}`);
  for (const v of r.violations) fail('⑦', v);
}

// ⑧ 三面清单：一件事在哪几面在场、哪几面刻意缺席，必须与代码对得上（P3·2026-09-07 立 / 09-08 返工）
//    病根：对话面消费十一类引擎事件（memory / schedule / skill / knowledge / todo / mcp_status /
//    kbtask_start / bigdata_call / coding_plan / memory_profile / memory_forget），定时任务面一类都不消费，
//    而没有任何一行代码或测试记下过「这是刻意的还是漏的」。判据与台账见 scripts/three-face.mjs
//    与 docs/three-face-manifest.json（那份也能单独跑：node scripts/three-face.mjs --explain）。
//    扫描面是 apps/backend/src 全域，与本文件其余几项的 SCAN_DIRS 不同——缺席要按**反向覆盖**判，
//    只看那一面自己的目录会被「本地包一层 / 搬去别处再调回来」绕过。
//    2026-09-08 返工（第二轮）：事件消费的判据从一条行级正则换成 TS AST，准许清单的条数与逐条能力的
//    在场面集合一并进了 docs/three-face-baseline.json 的棘轮。同轮补上的是「注释不算在场」——
//    在此之前，把 channels/engine-chat.ts 那处 `ev.type === 'status'` 原地改写成注释、台账一个字不改，
//    整道闸照样 exit 0（事件类占清单 45 条里的 37 条，等于这条招牌能力对八成清单无效）。
//    2026-09-08 返工（第三轮）：发现判据的两处兜底从「放行」翻成「从严 / 要个交代」——传播遇到没见过的
//    表达式继续带污点走，用法认不出时报规则 m 的红。反例语料 33 → 41 条（本轮实测 41/41 认出，
//    上一轮判据认不出其中 8 条），准许清单第七张 typeUseWaivers（规则 m 的例外）一并进棘轮。
//    这几个数字别在这里写死第二份——门禁自己每趟打印（下面 say 那行），要当下的账就跑一遍。
function gateThreeFaces() {
  const r = checkThreeFaces(root);
  for (const s of r.skipped) say(`[gates] ⑧ 跳过：${s}`);
  for (const v of r.violations) fail('⑧', v);
  say(`[gates] ⑧ 三面清单：${r.stats.faces} 个面 · 能力 ${r.stats.caps} 条（事件类 ${r.stats.events} 条）`
    // 刻意不写「全部有归属」：那是一句会在红的时候说假话的总断言（没归属的那几处就在下面的违例里）。
    + ` · 事件命中 ${r.stats.hits} 处 · 缺席待办 ${r.stats.todos} 条`
    + `（基线 ${r.stats.todoBaseline === null ? '未立' : r.stats.todoBaseline}，只许降）`
    + ` · 已署名缺席 ${r.stats.decided} 条 · 七张准许清单 `
    + `${Object.entries(r.stats.registries || {}).map(([k, v]) => `${k}=${v}`).join(' / ')}（都只许降）。`);
}

// ⑨ 脚本外壳的编码（P15・2026-09-10 立）
//    病根：「.ps1 带 BOM、.cmd 纯 ASCII 外壳」这条规矩踩过多次坑，却**只写在注释和记忆里，没一行代码在守**——
//    `双击看首屏.cmd` 自己的文件头就写着「ASCII + CRLF only, no BOM, no codepage-switch
//    plus label-jump mix」，而改坏它没有任何东西会叫。这类坑的后果特别坏：
//    **双击之后什么都不发生**，没报错、没日志、没窗口，人只会以为「这软件坏了」。
//    判据与理由见 scripts/script-shell-gate.mjs（那份也能单独跑）。
//    扫描面是 git 认识的全部壳，与本文件其余几项的 SCAN_DIRS 不同——两支启动器就在仓根上。
function gateScriptShells() {
  const r = checkScriptShells(root);
  for (const s of r.skipped) say(`[gates] ⑨ 跳过：${s}`);
  for (const v of r.violations) fail('⑨', v);
  say(`[gates] ⑨ 脚本外壳：.ps1 ${r.stats.ps1} 份 · .cmd/.bat ${r.stats.cmd} 份`);
}

// ————————————————————— 跑与汇报 —————————————————————
const ITEMS = [
  ['①', '品牌词', gateBrandWords],
  ['②', 'MarkdownIt 单点', gateMarkdownSingleton],
  ['③', 'upgrade 经注册表', gateUpgradeRegistry],
  ['④', '三语键集一致', gateLocaleParity],
  ['⑤', 'reduce-motion', gateReduceMotion],
  ['⑥', '无控制字符', gateControlChars],
  ['⑦', '唯一真源无副本', gateSingleSource],
  ['⑧', '三面清单', gateThreeFaces],
  ['⑨', '脚本外壳编码', gateScriptShells],
];

say(`[gates] 扫描根：${root}（源码 ${sourceFiles.length} 个文件）`);
for (const [, , fn] of ITEMS) {
  try {
    fn();
  } catch (e) {
    fail('!', `门禁自身出错：${e && e.stack ? e.stack : e}`);
  }
}

const badNos = new Set(violations.map((v) => v.no));
say(`[gates] ${ITEMS.map(([no, name]) => `${no}${name} ${badNos.has(no) ? '✖' : '✓'}`).join(' / ')}`);
if (violations.length) {
  for (const v of violations) say(`[gates] ${v.no} ${v.msg}`);
  say(`[gates] ✖ 源码门禁 ${violations.length} 条违例（第 ${[...badNos].join('、')} 项）——修好再来，绝不放行。`);
  process.exit(1);
}
say(`[gates] ✓ 源码门禁 ${ITEMS.length}/${ITEMS.length} 通过`);
