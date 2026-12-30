#!/usr/bin/env node
// 真备份目录绊线（2026-09-10）· 只读快照 + 判据 + 每关守卫 + 命令行（给打包验证脚本用）。
//
// 为什么要它：2026-09-10 查实，门禁 / 验收里临时起的 OwlAgent 实例过了凌晨 3:17 就到点往本机真备份目录
//   （~/OwlAgent备份）里打包，还按文件名把用户唯一的真备份轮转删掉。当时唯一的「泄漏检测」是 verify.mjs 的
//   T152「生产日志零新增」——它盯的是真实数据根的日志，而临时实例的日志写在它自己的临时目录里，
//   损失落在备份目录上，谁都没在看。这一支就是专门盯备份目录的那根绊线。
//
// 三条硬约束（逐处落成代码，不是口号）：
//  · **只读**：绝不建目录、绝不写文件、绝不改名。唯一一处写盘是命令行 --snapshot 把照片写进调用方点名的
//    那个文件（调用方自己的临时文件，不在任何被监视的目录里）。
//  · **只认「已知真实数据根」**：~/.owlagent/app 加上 OWL_REAL_DATA_ROOTS 点名的那几个。一处改动要么能落到
//    它们的台账 / 备份状态上，要么就是红。**这里刻意不判「某个数据根是不是临时的」**——那是产品侧 F1 的判据，
//    绊线要是也拿它来认领，F1 一回归两边一起瞎（设计稿 N11），绊线就成了陪绑。
//  · **旧格式判据一律冻结成字面量副本**；新格式只认「名字里带某个真实例的 12 位标识」这一种形状。
//    产品侧的正则怎么演进都不必来这里同步。唯一跟产品共用口径的是 canonKey（台账里 rootKey 的算法）：
//    两边按同一份规格各写一份，由单测 TW-10 端到端钉住「产品写进台账的 rootKey ＝ 这里算出来的」，谁漂了谁红。
//
// 用法：
//   模块：snapshotRealBackups() / judgeRealBackups(before, after) / createStageGuard({ snapshot0, onRed })
//         settleStageTripwire(守卫结果, 这一关, 动作) / formatTripwireSummary(计数)——verify.mjs 每一关之后的判定与收尾汇总
//   命令行：node scripts/real-backup-tripwire.mjs --snapshot <照片文件>
//           node scripts/real-backup-tripwire.mjs --check <照片文件> --label <这一关叫什么>
//           退出码 0＝没有说不清来路的改动；1＝红；2＝读不了（照片坏了 / 目录读不出 / 参数不对）——2 绝不算绿。
// 可调（只许加、不许减）：OWL_REAL_DATA_ROOTS（再点名几个真实数据根）、OWL_TRIPWIRE_EXTRA_DIRS（再多盯几个目录）；
//   两个都按 path.delimiter 分隔、只收绝对路径。**没有任何开关能把默认那个目录从监视里摘掉。**
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 旧残骸的年龄线（冻结副本：backup-scheduler.ts 的 STALE_BUNDLE_MS＝15 分钟）。 */
export const STALE_MS = 15 * 60_000;

/** 「亲手删」那笔记录比前一张照片早多少仍算这一关的（产品先记后删，拍照恰好卡在两步中间的那一瞬）。 */
const HAND_SLACK_MS = 5_000;

// —— 冻结的旧格式（backup-scheduler.ts 改造前 :194 / :198-200 / :456 的字面量副本，永不跟着产品改）——
const LEGACY_AUTO_RE = /^OwlAgent自动备份-\d{8}-\d{4}\.zip$/;
const LEGACY_BUNDLE_RE = /^repo-\d{8}\.bundle$/;
const LEGACY_PATCH_RE = /^repo-\d{8}-未提交\.patch$/;
const LEGACY_UNTRACKED_RE = /^repo-\d{8}-未跟踪清单\.txt$/;
const LEGACY_RESIDUE_RE = /^repo-\d{8}\.bundle(?:\.lock|\.tmp-[\w.-]+)$/;
const LEGACY_ROTATION_RES = [LEGACY_AUTO_RE, LEGACY_BUNDLE_RE, LEGACY_PATCH_RE, LEGACY_UNTRACKED_RE];

/** 台账：<目标目录>/.OwlAgent备份台账-<12 位标识>.json（设计稿 §3.4）。标识从文件名取，已校验只含 [0-9a-f]。 */
const LEDGER_RE = /^\.OwlAgent备份台账-([0-9a-f]{12})\.json$/;

const residueReCache = new Map();
/** 某个标识名下的临时件 / 残骸（设计稿 §3.9 那条正则的冻结副本，标识换成字面量；git 自己加的 .lock 也落在 \.tmp-[\w.-]+ 里）。 */
function ownResidueRe(tag) {
  let re = residueReCache.get(tag);
  if (!re) {
    re = new RegExp(
      `^(?:OwlAgent自动备份-\\d{8}-\\d{4}-${tag}(?:-\\d{1,2})?\\.zip`
      + `|repo-\\d{8}-${tag}(?:-\\d{1,2})?(?:\\.bundle|-未提交\\.patch|-未跟踪清单\\.txt)`
      + `|\\.OwlAgent备份台账-${tag}\\.json)\\.tmp-[\\w.-]+$`,
    );
    residueReCache.set(tag, re);
  }
  return re;
}
/** 台账自己的留证件：产品读到空 / 坏的台账时原样复制出来的 .empty-* / .corrupt-*（只有台账的主人会去读它）。 */
const ledgerSidecarRe = (tag) => new RegExp(`^\\.OwlAgent备份台账-${tag}\\.json\\.(?:empty|corrupt)-[\\w.-]+$`);

const errText = (e) => (e && (e.code || e.message)) || String(e);
/** 读 JSON 文本前去掉 UTF-8 BOM（记事本另存过的设置文件会带它；不去掉就整份当坏的，那一关白白拍不成）。 */
const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/**
 * 数据根的比对键（与产品 backup-scheduler.ts 的 canonKey **同一份规格**，TW-10 端到端钉住两边一致）：
 *   fs.realpathSync.native（连接点 / 8.3 短名 / 大小写一并归一）；路径不存在就取最近一个存在的上级、
 *   再把剩下的几段原样接回去；去掉结尾的分隔符（盘符根、/ 这种「根」本身除外）；win32 上一律小写。
 * 空串 / 非字符串返回 ''。只读：realpath 不建任何东西。
 */
export function canonKey(p) {
  if (typeof p !== 'string' || !p) return '';
  let cur = path.resolve(p);
  const rest = [];
  let base = cur;
  for (;;) {
    try {
      base = fs.realpathSync.native(cur);
      break;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) { base = cur; break; } // 一路到根都不存在：按原样用
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
  let key = rest.length ? path.join(base, ...rest) : base;
  const rootLen = path.parse(key).root.length;
  while (key.length > rootLen && (key.endsWith(path.sep) || key.endsWith('/'))) key = key.slice(0, -1);
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

/**
 * 本机默认备份目录——必须与产品 defaultTargetDir(<非临时数据根>) 逐字相同（TW-11 钉住）。
 * 家目录读不到时产品回落到程序根（PROGRAM_ROOT＝OWLAGENT_HOME 或仓库根），这里照抄同一条回落。
 */
export function machineDefaultBackupDir() {
  const programRoot = process.env.OWLAGENT_HOME ? path.resolve(process.env.OWLAGENT_HOME) : REPO_ROOT;
  return path.join(os.homedir() || programRoot, 'OwlAgent备份');
}

/** 按 path.delimiter 切开的绝对路径清单；相对路径认不准是哪儿，一律不收（并如实记进 notes）。 */
function splitAbsList(raw, notes, what) {
  const out = [];
  for (const s of String(raw || '').split(path.delimiter).map((x) => x.trim()).filter(Boolean)) {
    if (path.isAbsolute(s)) out.push(path.resolve(s));
    else notes.push(`${what} 里的「${s}」不是绝对路径，没收（认不准是哪儿）`);
  }
  return out;
}

/** 已知真实数据根：~/.owlagent/app（与 config/paths.ts 的默认同一条式子）＋ OWL_REAL_DATA_ROOTS。按比对键去重。 */
export function realDataRoots(env = process.env, notes = []) {
  const seen = new Set();
  const out = [];
  for (const root of [path.resolve(path.join(os.homedir(), '.owlagent', 'app')), ...splitAbsList(env.OWL_REAL_DATA_ROOTS, notes, 'OWL_REAL_DATA_ROOTS')]) {
    const key = canonKey(root);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ root, key });
  }
  return out;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * 一个真实数据根的事实：备份状态（lastAt / lastPackedAt / lastFile）＋ 它显式设置的备份目录。
 * 只用 readFileSync + JSON.parse——绝不走产品的 readJsonSafe（那个读到坏文件会在旁边复制一份留证＝写盘）。
 * 状态读不出只记一句（判据因此少一条「旧版本真实例」的认领路径＝只会更红、不会更绿）；
 * **设置读不出就抛**：不知道它把包放在哪，就不知道该盯哪个目录，那一关不能假装盯全了。
 */
function readRootFacts({ root, key }) {
  const facts = { root, key, state: null, stateNote: '', targetDir: '' };
  try {
    const raw = stripBom(fs.readFileSync(path.join(root, 'backup-state.json'), 'utf8'));
    const j = raw.trim() ? JSON.parse(raw) : {};
    const lastFile = typeof j.lastFile === 'string' ? j.lastFile : '';
    facts.state = {
      lastAt: num(j.lastAt),
      lastPackedAt: num(j.lastPackedAt),
      lastFile,
      lastFileDirKey: lastFile ? canonKey(path.dirname(lastFile)) : '',
      // 界面上亲手删的（名字 + 目录身份键 + 时刻）；形状不对的条目一律不认（只会更红）
      userDeleted: (Array.isArray(j.userDeleted) ? j.userDeleted : [])
        .filter((e) => e && typeof e.name === 'string' && typeof e.dirKey === 'string' && Number.isFinite(e.at))
        .map((e) => ({ name: e.name, dirKey: e.dirKey, at: e.at })),
    };
  } catch (e) {
    if (e && e.code === 'ENOENT') facts.state = { lastAt: 0, lastPackedAt: 0, lastFile: '', lastFileDirKey: '', userDeleted: [] };
    else facts.stateNote = `备份状态读不出（${errText(e)}）`;
  }
  let raw = '';
  try {
    raw = stripBom(fs.readFileSync(path.join(root, 'backup-settings.json'), 'utf8'));
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) throw new Error(`读不了真实数据根 ${root} 的备份设置（${errText(e)}）——不知道它把包放在哪，没法如实盯`);
  }
  if (raw.trim()) {
    let j;
    try { j = JSON.parse(raw); } catch (e) {
      throw new Error(`真实数据根 ${root} 的备份设置不是合法 JSON（${errText(e)}）——不知道它把包放在哪，没法如实盯`);
    }
    if (j && typeof j.targetDir === 'string' && j.targetDir.trim() && path.isAbsolute(j.targetDir.trim())) facts.targetDir = j.targetDir.trim();
  }
  return facts;
}

function statEntry(full) {
  const st = fs.lstatSync(full); // lstat：连接点 / 符号链接不跟进去，只记它自己
  const type = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'other';
  return { type, size: type === 'file' ? st.size : 0, mtimeMs: st.mtimeMs };
}

/** 列一层：不存在＝{exists:false}（**绝不顺手建出来**）；存在却读不了就抛（那一关不能假装看过）。 */
function listEntries(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, entries: {} };
    throw new Error(`读不了 ${dir}（${errText(e)}）`);
  }
  const entries = {};
  for (const n of names) {
    try {
      entries[n] = statEntry(path.join(dir, n));
    } catch (e) {
      if (e && e.code === 'ENOENT') continue; // 列完名字、还没来得及看它就被删了：按「不在」记
      throw new Error(`看不了 ${path.join(dir, n)}（${errText(e)}）`);
    }
  }
  return { exists: true, entries };
}

/**
 * 目录里的每一本台账：标识、写它的数据根（root / rootKey）、它认领的文件名与当时记下的字节数。读不出的台账记 error（不作任何认领的凭证）。
 * 条目与标识的认法照抄产品 readLedgerEntries（backup-scheduler.ts）——**绊线绝不比产品宽**（2026-09-11 核验 D8）：
 *   · 条目要名字是纯文件名、字节数是有限数，缺一条这一行就不算；
 *   · 台账里的 tag 只要写了（不管写成什么类型）且跟文件名里的标识不同，整本不认。
 */
function readLedgers(dir, entries) {
  const out = {};
  for (const [name, e] of Object.entries(entries)) {
    const m = LEDGER_RE.exec(name);
    if (!m || e.type !== 'file') continue;
    const tag = m[1];
    try {
      const j = JSON.parse(stripBom(fs.readFileSync(path.join(dir, name), 'utf8')));
      const files = (j && Array.isArray(j.files) ? j.files : [])
        .filter((f) => f && typeof f.name === 'string' && f.name && f.name === path.basename(f.name) && typeof f.size === 'number' && Number.isFinite(f.size));
      out[tag] = {
        file: name,
        tag,
        rootKey: j && typeof j.rootKey === 'string' ? j.rootKey : '',
        root: j && typeof j.root === 'string' ? j.root : '',
        names: files.map((f) => f.name),
        sizes: Object.fromEntries(files.map((f) => [f.name, f.size])),
        // 台账里写的标识跟文件名对不上：不认它是谁的（只会更红）
        mismatch: !!(j && typeof j === 'object' && j.tag !== undefined && j.tag !== tag),
      };
    } catch (err) {
      out[tag] = { file: name, tag, rootKey: '', root: '', names: [], sizes: {}, mismatch: false, error: errText(err) };
    }
  }
  return out;
}

function snapDir({ dir, key, why }) {
  const top = listEntries(dir);
  const subs = {};
  if (top.exists) {
    for (const [n, e] of Object.entries(top.entries)) {
      if (e.type !== 'dir') continue;
      const s = listEntries(path.join(dir, n)); // 往下只看一层（盖住 _保护副本-* 这种手动留的副本）
      if (s.exists) subs[n] = s.entries;
      else delete top.entries[n];
    }
  }
  return { dir, key, why, exists: top.exists, entries: top.entries, subs, ledgers: top.exists ? readLedgers(dir, top.entries) : {} };
}

/**
 * 监视目录：本机默认 ＋ 每个真实数据根显式设置的备份目录 ＋ OWL_TRIPWIRE_EXTRA_DIRS（只许加）＋ alsoWatch。按比对键去重。
 * alsoWatch＝上一张照片里盯过的目录（2026-09-11 核验 D5）：真实例这一关改了备份目录设置、旧目录从监视集里掉出去以后，
 *   原先是「这一关比不了记 WARN、之后再也不比」——旧目录里此后发生什么都没人看。现在一趟之内监视集**只增不减**。
 */
function watchDirsFor(roots, env, notes, alsoWatch = []) {
  const seen = new Set();
  const out = [];
  const add = (dir, why) => {
    const key = canonKey(dir);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ dir: path.resolve(dir), key, why });
  };
  add(machineDefaultBackupDir(), '本机默认备份目录');
  for (const r of roots) if (r.targetDir) add(r.targetDir, `真实数据根 ${r.root} 设置的备份目录`);
  for (const d of splitAbsList(env.OWL_TRIPWIRE_EXTRA_DIRS, notes, 'OWL_TRIPWIRE_EXTRA_DIRS')) add(d, 'OWL_TRIPWIRE_EXTRA_DIRS 点名的目录');
  for (const d of alsoWatch) if (typeof d === 'string' && path.isAbsolute(d)) add(d, '前一张照片里盯过的目录（一趟之内监视集只增不减）');
  return out;
}

/**
 * 给本机真备份目录拍一张照片（纯读）。任何一个该盯的目录存在却读不出、或真实数据根的备份设置读不出，就抛——
 * 调用方据此记「这一关没核成」，**绝不当绿**。
 * opts.env：只给单测换环境变量用（家目录一律取 os.homedir()，单测用假 USERPROFILE/HOME 并先断言它生效）。
 * opts.alsoWatch：再盯这几个目录（绝对路径）——守卫和 --check 拿上一张照片的目录清单传进来，见 watchDirsFor。
 */
export function snapshotRealBackups(opts = {}) {
  const env = opts.env || process.env;
  const takenAt = Date.now();
  const notes = [];
  const roots = realDataRoots(env, notes).map(readRootFacts);
  const dirs = watchDirsFor(roots, env, notes, Array.isArray(opts.alsoWatch) ? opts.alsoWatch : []).map(snapDir);
  return { v: 1, takenAt, home: os.homedir(), roots, dirs, notes };
}

/** 一张照片盯过的目录清单（传给下一张的 alsoWatch）。 */
const watchedDirsOf = (snap) => (snap && Array.isArray(snap.dirs) ? snap.dirs.map((d) => d && d.dir).filter((d) => typeof d === 'string') : []);

// —— 判据 ——

const ymdOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};
const sizeText = (e) => {
  if (!e || e.type !== 'file') return e && e.type === 'dir' ? '目录' : '';
  const b = e.size;
  return b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : b >= 1024 ? `${(b / 1024).toFixed(1)}KB` : `${b}B`;
};
const sameEntry = (a, b) => a.type === b.type && a.size === b.size && a.mtimeMs === b.mtimeMs;

/**
 * 判一对照片（before → after）。返回 { ok, red[], warnings[], explained[] }：red 每条都点名「哪个目录里的哪个文件、
 * 新增/删除/改动」，牵涉到非真实数据根的台账时再点那个数据根的名（那就是写进来的实例）。
 *
 * R 标识＝前后两张照片里、rootKey 落在已知真实数据根上的台账的标识。
 * 「主人这一关跑过」＝它的 lastAt 推进了；「主人这一关真落了包」＝它的 lastPackedAt 推进了（跳过的一轮只推 lastAt）。
 * 「主人正在干活」＝它名下的临时件此刻就躺在这个目录的后一张照片里。
 * 新增 / 改动的 N 放行，当且仅当：
 *   (a) N 是某个 R 标识的台账本身，且后一张照片里这本台账本身读得出、标识对得上、rootKey 是真实数据根
 *       （核验 D4：台账被写坏也曾算「主人自己的台账」放过去）；或是它的 .empty-* / .corrupt-* 留证件；
 *   (b) N 记在这个目录里某个 R 标识的**后一张**台账上，且字节数与台账记的一致——产品自己认领时也要求这一条
 *       （核验 D3：台账上的包被原地截断成 0 字节曾判绿，还记成「记在真实例台账上」）；主人正在干活时不比字节数；
 *   (c) N 是某个 R 标识的临时件 / 残骸（正在写的也算）；
 *   (d) 旧版本真实例：这个真实数据根在这个目录里一本台账都没有、它这一关**真落了包**，且 N 是它的
 *       lastFile 那份包（就在这个目录里）/ lastPackedAt 那天的旧格式三件套 / 旧格式残骸（放行但记 WARN）。
 * 删除的 N 放行，当且仅当：
 *   (a) N 记在某个 R 标识的**前一张**台账上，且：后一张台账本身合法、已经把它划掉、主人这一关跑过
 *       （主人只在一轮备份里轮转并划账，划完紧跟着写 lastAt）——或者那个主人正在这个目录里干活；
 *   (b) N 是某个 R 标识的临时件 / 残骸；
 *   (c) N 是旧格式 .lock / .tmp-* 残骸、到后一张照片那一刻已满 15 分钟，且有真实例这一关跑过备份
 *       （lastAt 推进了，或它正在这个目录里干活）——那是产品保留下来的残骸清扫（新代码每一轮都扫，跳过的那轮也扫）；
 *   (d) 旧版本真实例（条件同新增 (d)）按旧格式轮转删掉的包 / 三件套（放行但记 WARN）；
 *   (e) 主人在界面上亲手删的（2026-09-19 起产品有「删除」按钮和「唯一备份」）：后一张照片里某个真实数据根的备份状态
 *       userDeleted 记着这个目录里的这个名字，且记在这一关之内（前一张照片之前最多 HAND_SLACK_MS）。
 * 其余一律红。子目录里（往下一层）的任何改动一律红——产品从不往备份目录的子目录里写。
 *
 * 删除 (a) 比设计稿字面（「记在前一张 R 台账上即放行」）收紧了半步：只按前一张放行的话，
 *   任何脚本 / 进程直接删掉真实例的新格式包，绊线都会当它是「主人轮转」放过去（后一张台账还记着它、
 *   主人根本没动手）。收紧后只在「主人正在干活」那几十秒里留一条缝，其余情形照红。
 * 旧版本真实例那条 (d) 原先看 lastAt（2026-09-11 核验 D1，重要）：真实例只是「数据没变、跳过本轮」时 lastAt 也会前进，
 *   而旧代码跳过的那一轮直接返回、一个文件都不碰——于是同一关里别人截断 / 删掉用户唯一那份旧格式真备份，
 *   判的是绿、只多几行 WARN。现在要它这一关真落了包（旧代码落包后 lastAt 与 lastPackedAt 同一次写入），跳过的一轮不再给任何认领。
 */
export function judgeRealBackups(before, after) {
  const red = [];
  const warnings = [];
  const explained = [];
  const rootsOf = (s) => (s && Array.isArray(s.roots) ? s.roots : []);
  const dirsOf = (s) => (s && Array.isArray(s.dirs) ? s.dirs : []);
  const realKeys = new Set([...rootsOf(before), ...rootsOf(after)].map((r) => r.key).filter(Boolean));
  const rootIn = (s, key) => rootsOf(s).find((r) => r.key === key) || null;
  // 某个真实数据根这一关的动静：field='lastAt'＝跑过备份（跳过也算）；field='lastPackedAt'＝真落了包
  const moved = (key, field) => {
    const b = rootIn(before, key);
    const a = rootIn(after, key);
    return !!(b && a && b.state && a.state && a.state[field] > b.state[field]);
  };
  const advanced = (key) => moved(key, 'lastAt');
  const packed = (key) => moved(key, 'lastPackedAt');
  const isRealLedger = (L) => !!(L && !L.error && !L.mismatch && realKeys.has(L.rootKey));
  const rTags = new Map(); // 标识 → 它的数据根（报文用）
  const rTagKey = new Map(); // 标识 → 它的数据根比对键（判「主人这一关跑过没有」用）
  for (const s of [before, after]) for (const d of dirsOf(s)) for (const L of Object.values(d.ledgers || {})) {
    if (isRealLedger(L)) {
      rTags.set(L.tag, L.root || L.rootKey);
      rTagKey.set(L.tag, L.rootKey);
    }
  }
  const rTagList = [...rTags.keys()];
  const residueTag = (n) => rTagList.find((t) => ownResidueRe(t).test(n)) || null;
  const realInstanceSeen = [...rootsOf(before), ...rootsOf(after)].some((r) => r.state && r.state.lastAt > 0);

  const judgeDir = (bd, ad) => {
    const dir = ad.dir;
    const full = (n) => path.join(dir, n);
    if (!bd.exists && !ad.exists) return;
    if (bd.exists && !ad.exists) {
      red.push(`整个目录不见了：${dir}（原有 ${Object.keys(bd.entries).length} 项）`);
      return;
    }
    const bE = bd.exists ? bd.entries : {};
    const aE = ad.entries;
    const ledgersIn = [...Object.values(bd.ledgers || {}), ...Object.values(ad.ledgers || {})];
    const ledNames = (d, tag) => {
      const L = (d.ledgers || {})[tag];
      return new Set(isRealLedger(L) ? L.names : []);
    };
    const realLedgerAfter = (tag) => isRealLedger((ad.ledgers || {})[tag]);
    // 后一张台账记的这个名字的字节数；台账不合法或没记这个名字＝undefined
    const ledSizeAfter = (tag, n) => {
      const L = (ad.ledgers || {})[tag];
      return isRealLedger(L) && L.sizes && Object.prototype.hasOwnProperty.call(L.sizes, n) ? L.sizes[n] : undefined;
    };
    // 这个目录里「正在干活」的真实例：它名下的临时件此刻就躺在后一张照片里
    const busy = new Set(rTagList.filter((t) => Object.keys(aE).some((n) => ownResidueRe(t).test(n))));
    // 旧版本真实例：这个目录里一本它的台账都没有、且这一关它**真落了包**（只跳过的一轮不算，见上面 D1）
    const oldCode = [...realKeys].filter((k) => packed(k) && !ledgersIn.some((L) => L.rootKey === k));
    const anyAdvanced = [...realKeys].some(advanced);
    // 主人在界面上亲手删的（删除按钮 / 打开唯一备份时清旧包·2026-09-19）：后一张照片里某个真实数据根的备份状态记着
    //   「这个目录里的这个名字」，且是这一关里记的（产品先记后删；拍前一张照片那一刻恰好卡在「记了、还没删」中间也认：留 HAND_SLACK_MS）。
    //   只认真实数据根自己的记录、只认同一个目录、只认这一关——别处的记录、早先的记录、记的是别的名字，一律不算。
    const handDeletedBy = (n) => {
      for (const r of rootsOf(after)) {
        const list = r.state && Array.isArray(r.state.userDeleted) ? r.state.userDeleted : [];
        if (list.some((e) => e.name === n && e.dirKey === ad.key && e.at >= before.takenAt - HAND_SLACK_MS && e.at <= after.takenAt)) {
          return r.root;
        }
      }
      return null;
    };

    if (!bd.exists) {
      const ok = anyAdvanced || Object.values(ad.ledgers || {}).some((L) => isRealLedger(L));
      if (!ok) red.push(`目录被新建：${dir}（这一关没有哪个真实例跑过备份）`);
    }

    // 牵涉到非真实数据根台账的，点那个数据根的名（那就是写进来的实例）
    const blame = (n) => {
      const L = ledgersIn.find((x) => !isRealLedger(x) && (x.file === n || x.names.includes(n) || n.includes(`-${x.tag}`)));
      if (!L) return '';
      if (L.error) return `——牵涉一本读不出的台账 ${L.file}（${L.error}）`;
      if (L.mismatch) return `——牵涉一本标识对不上的台账 ${L.file}（写它的数据根：${L.root || L.rootKey || '台账里没写'}）`;
      return `——它记在非真实数据根 ${L.root || L.rootKey || '（台账里没写）'} 的台账上（就是这个实例写进来的）`;
    };

    // 不放行时给报文补一句「为什么真实例的名下也认不了它」（没有这句，人会以为是判据漏了这个真实例）
    const hints = new Map();
    const explainPresent = (n, a) => {
      for (const t of rTagList) {
        if (ledgerSidecarRe(t).test(n)) return `真实数据根 ${rTags.get(t)} 自己台账的留证件`;
        if (n === `.OwlAgent备份台账-${t}.json`) {
          if (realLedgerAfter(t)) return `真实数据根 ${rTags.get(t)} 自己的台账`;
          hints.set(n, '——它是真实数据根的台账，可改完之后读不出 / 标识对不上 / 已不是真实数据根写的，不能当主人记的账');
          return null;
        }
      }
      for (const t of rTagList) {
        if (!ledNames(ad, t).has(n)) continue;
        const want = ledSizeAfter(t, n);
        if (busy.has(t) || (a.type === 'file' && a.size === want)) return `记在真实数据根 ${rTags.get(t)} 的台账上`;
        hints.set(n, `——它记在真实数据根 ${rTags.get(t)} 的台账上，可台账记的是 ${want} 字节、盘上是 ${a.type === 'file' ? a.size : a.type}（主人从不原地改写落好的包）`);
      }
      if (hints.has(n)) return null;
      const rt = residueTag(n);
      if (rt) return `真实数据根 ${rTags.get(rt)} 的临时件`;
      for (const k of oldCode) {
        const st = rootIn(after, k).state;
        const trio = st.lastPackedAt > 0
          ? [`repo-${ymdOf(st.lastPackedAt)}.bundle`, `repo-${ymdOf(st.lastPackedAt)}-未提交.patch`, `repo-${ymdOf(st.lastPackedAt)}-未跟踪清单.txt`]
          : [];
        const isLastFile = !!st.lastFile && path.basename(st.lastFile) === n && st.lastFileDirKey === ad.key;
        if (isLastFile || trio.includes(n) || LEGACY_RESIDUE_RE.test(n)) {
          return { warn: `${rootIn(after, k).root} 这一关真落了包（lastPackedAt 推进了）、这个目录里没有它的台账` };
        }
      }
      return null;
    };

    const explainGone = (n, b) => {
      const hand = handDeletedBy(n);
      if (hand) return `真实数据根 ${hand} 的主人在界面上亲手删的`;
      for (const t of rTagList) {
        if (!ledNames(bd, t).has(n)) continue;
        if (busy.has(t)) return `真实数据根 ${rTags.get(t)} 轮转掉了自己台账上的包（它此刻正在这个目录里干活）`;
        if (realLedgerAfter(t) && !ledNames(ad, t).has(n) && advanced(rTagKey.get(t))) {
          return `真实数据根 ${rTags.get(t)} 轮转掉了自己台账上的包`;
        }
        hints.set(n, realLedgerAfter(t)
          ? (ledNames(ad, t).has(n)
            ? `——它还记在真实数据根 ${rTags.get(t)} 的台账上，主人没动手`
            : `——台账把它划掉了，可真实数据根 ${rTags.get(t)} 这一关根本没跑过备份（主人只在一轮备份里划账）`)
          : `——它记在真实数据根 ${rTags.get(t)} 的台账上，可那本台账改完之后读不出 / 不见了，划账不作数`);
      }
      if (hints.has(n)) return null;
      const rt = residueTag(n);
      if (rt) return `真实数据根 ${rTags.get(rt)} 收拾了自己的临时件`;
      if (LEGACY_RESIDUE_RE.test(n) && after.takenAt - b.mtimeMs >= STALE_MS && (anyAdvanced || busy.size > 0)) {
        return '满 15 分钟的旧格式残骸，真实例这一关顺手清掉了';
      }
      for (const k of oldCode) {
        if (LEGACY_ROTATION_RES.some((re) => re.test(n))) {
          return { warn: `${rootIn(after, k).root} 这一关真落了包（lastPackedAt 推进了）、这个目录里没有它的台账，按旧格式轮转删的` };
        }
      }
      return null;
    };

    // 子目录（往下一层）：产品从不往这里写，任何改动一律红
    const judgeSubdir = (n, b, a) => {
      const where = full(n);
      if (!b) { red.push(`新建了子目录 ${where}（${Object.keys(ad.subs[n] || {}).length} 项）`); return; }
      if (!a) { red.push(`子目录 ${where} 不见了（原有 ${Object.keys(bd.subs[n] || {}).length} 项）`); return; }
      if (b.type !== a.type) { red.push(`${where} 从${b.type === 'dir' ? '目录' : '文件'}变成了${a.type === 'dir' ? '目录' : '文件'}`); return; }
      const bs = bd.subs[n] || {};
      const as = ad.subs[n] || {};
      let found = false;
      for (const s of [...new Set([...Object.keys(bs), ...Object.keys(as)])].sort()) {
        const x = bs[s];
        const y = as[s];
        if (x && y && sameEntry(x, y)) continue;
        found = true;
        const verb = !x ? '新增' : !y ? '删除' : '改动';
        red.push(`子目录里${verb} ${path.join(where, s)}（${!x || !y ? sizeText(y || x) : `${sizeText(x)} → ${sizeText(y)}`}）——子目录里的东西谁都不该动`);
      }
      if (!found && b.mtimeMs !== a.mtimeMs) red.push(`子目录 ${where} 有改动（再往下一层，或加了又删）——子目录里的东西谁都不该动`);
    };

    for (const n of [...new Set([...Object.keys(bE), ...Object.keys(aE)])].sort()) {
      const b = bE[n];
      const a = aE[n];
      if (b && a && sameEntry(b, a) && a.type !== 'dir') continue;
      if ((b && b.type === 'dir') || (a && a.type === 'dir')) {
        judgeSubdir(n, b, a);
        continue;
      }
      const verb = !b ? '新增' : !a ? '删除' : '改动';
      const size = !b || !a ? `（${sizeText(a || b)}）` : `（${sizeText(b)} → ${sizeText(a)}）`;
      const why = a ? explainPresent(n, a) : explainGone(n, b);
      if (why && why.warn) {
        warnings.push(`按「旧版本真实例」认领：${verb} ${full(n)}${size}——${why.warn}；真实例换上新版本后就不该再出现这一条`);
      } else if (why) {
        explained.push(`${verb} ${full(n)}：${why}`);
      } else {
        red.push(`${verb} ${full(n)}${size}${blame(n) || hints.get(n) || ''}`);
      }
    }
  };

  const keys = [];
  for (const d of [...dirsOf(before), ...dirsOf(after)]) if (!keys.includes(d.key)) keys.push(d.key);
  for (const key of keys) {
    const bd = dirsOf(before).find((d) => d.key === key);
    const ad = dirsOf(after).find((d) => d.key === key);
    if (!bd || !ad) {
      warnings.push(`监视目录前后不一致：${(bd || ad).dir} 只在${bd ? '前' : '后'}一张照片里（多半是真实例改了备份目录设置）——这个目录这一关没法比对`);
      continue;
    }
    judgeDir(bd, ad);
  }
  return { ok: red.length === 0, red, warnings, explained, realInstanceSeen };
}

/** 红的时候给人看的整段话：点这一关的名、逐条列改动、再给实话实说的几种可能。 */
export function formatRedReport(label, verdict) {
  const lines = [`[真备份目录绊线] ✖ 「${label}」这一关之后，本机真备份目录里出现了说不清来路的改动（${verdict.red.length} 处）：`];
  for (const r of verdict.red) lines.push(`    · ${r}`);
  for (const w of verdict.warnings) lines.push(`    ⚠ ${w}`);
  lines.push('  可能的原因：');
  lines.push('    ① 有实例没隔离开或是旧版本代码在跑（上面点了哪个数据根的名，就是它写进来的）；');
  lines.push('    ② 若是你手动动了这个目录，忽略后重跑。');
  if (verdict.realInstanceSeen) lines.push('    ③ 若本机真实例恰好在这一刻到点打包、还没打完，等它打完重跑即可。');
  return lines;
}

/**
 * 每关守卫：开跑前拍一张（snapshot0），之后每一关跑完调一次 check(label)——拿「上一张绿的照片」跟现在比。
 *  · 红：onRed(label, 整段报文)，返回 { status:'red' }；底片不换（再核一次照样红）。
 *  · 绿：底片换成这一张（下一关只看下一关自己的改动，点名才准），onOk(label, verdict)。
 *  · 拍不成（这一刻读不了 / 开跑前那张就没拍成）：onSkip(label, 原因)，返回 { status:'skipped' }——**绝不当绿**。
 *    这一刻拍不成时底片不换：下一关再比，改动一条都漏不掉（只是点名粗一关）。
 * 每一张都连同底片上盯过的目录一起拍（alsoWatch）：一趟之内监视集只增不减，掉出去的目录照样比对（核验 D5）。
 * take：只给单测注入「拍照」用（收到的参数＝底片上盯过的目录清单）；默认就是 snapshotRealBackups({ alsoWatch })。
 */
export function createStageGuard({ snapshot0 = null, onRed, onSkip, onOk, take } = {}) {
  const shoot = typeof take === 'function' ? take : (alsoWatch) => snapshotRealBackups({ alsoWatch });
  let base = snapshot0 && typeof snapshot0 === 'object' && Array.isArray(snapshot0.dirs) ? snapshot0 : null;
  return {
    check(label) {
      let cur;
      try {
        cur = shoot(watchedDirsOf(base));
      } catch (e) {
        const reason = `这一刻拍不成照片（${e && e.message ? e.message : String(e)}）`;
        if (onSkip) onSkip(label, reason);
        return { status: 'skipped', reason };
      }
      if (!base) {
        base = cur;
        const reason = '开跑前那张照片没拍成，这一关没有可比的底（从这一关起补上）';
        if (onSkip) onSkip(label, reason);
        return { status: 'skipped', reason };
      }
      const verdict = judgeRealBackups(base, cur);
      if (!verdict.ok) {
        const lines = formatRedReport(label, verdict);
        if (onRed) onRed(label, lines);
        return { status: 'red', lines, verdict };
      }
      base = cur;
      if (onOk) onOk(label, verdict);
      return { status: 'ok', verdict };
    },
  };
}

/** verify.mjs 结果 json 里绊线那一行的名字（同一处真源：settle 写它、收尾汇总按它认）。 */
export const tripwireRowLabel = (label) => `真备份目录绊线（${label} 之后）`;

/**
 * verify.mjs 每一关之后「守卫结果 → 该做什么」的唯一判定处（2026-09-11 核验 D2 抽出来，行为级测试钉住）。
 *   原先这段写在 run() 里，只有两条正则证明「调用文本出现过」——红了不退出、跳过记成绿、整段挪进死代码，测试照样全绿。
 * 动作全由调用方注入（act.push 记一行 / act.error 打一行 / act.writeReport 落报告 / act.exit 退出），这里只决定做哪几件、按什么顺序：
 *  · red：先记这一关自己的红绿（绝不一红就失忆），再记绊线那一行 failed，打一句为什么停，落失败报告，以 1 退出；
 *  · skipped（以及认不出的任何状态——默认拒绝那一侧）：记一行 skipped，绝不当绿；不退出，这一关自己照常往下判；
 *  · ok：什么都不记。
 * act.tally（可选）按 ok / red / skipped 计数，给收尾汇总用。
 * 返回 'stopped' | 'continue'：act.exit 被注入成不真退出时（单测），调用方据此不再往下走。
 * stage：{ label, ms, exitCode（这一关子进程的退出码，可为 null）, retried }。
 */
export function settleStageTripwire(tw, stage, act) {
  const status = tw && (tw.status === 'ok' || tw.status === 'red' || tw.status === 'skipped') ? tw.status : 'skipped';
  if (act.tally) act.tally[status] = (act.tally[status] || 0) + 1;
  const row = tripwireRowLabel(stage.label);
  if (status === 'red') {
    act.push(stage.exitCode === 0
      ? { label: stage.label, ms: stage.ms, status: 'passed', ...(stage.retried ? { retried: true } : {}) }
      : { label: stage.label, ms: stage.ms, status: 'failed', exitCode: stage.exitCode ?? 1, retried: !!stage.retried });
    act.push({ label: row, ms: 0, status: 'failed', exitCode: 1 });
    act.error(`\n[verify] ✖ 真备份目录绊线在「${stage.label}」之后红了——根验证失败，后续任务不得继续（查上面点了名的数据根 / 文件）`);
    act.writeReport('failed');
    act.exit(1);
    return 'stopped';
  }
  if (status === 'skipped') act.push({ label: row, ms: 0, status: 'skipped' });
  return 'continue';
}

/**
 * 收尾汇总（核验 N-10）：每一关都「跳过」时整轮照样写 passed、打「全部通过」，而绊线其实一关都没核成——
 * 那种绿没人看得出来。这里给出一行汇总；一关都没核成时用 warn 级别并写明「这一轮没有盯住真备份目录」。
 * 返回 { level: 'info' | 'warn', line }；计数全为 0（这一档一关都没跑）返回 null。
 */
export function formatTripwireSummary(tally) {
  const ok = Number(tally && tally.ok) || 0;
  const skipped = Number(tally && tally.skipped) || 0;
  const red = Number(tally && tally.red) || 0;
  const total = ok + skipped + red;
  if (!total) return null;
  if (!ok && !red) {
    return { level: 'warn', line: `[verify] ⚠ 真备份目录绊线：${skipped} 关全都没核成（skipped）——这一轮没有盯住本机真备份目录，不能当成「备份目录没被动过」` };
  }
  const tail = skipped ? `，${skipped} 关没核成（skipped·不算绿）` : '';
  return { level: skipped || red ? 'warn' : 'info', line: `[verify] ${skipped || red ? '⚠' : 'ⓘ'} 真备份目录绊线：核了 ${ok + red} 关${red ? `，其中 ${red} 关红` : '，都没有说不清来路的改动'}${tail}` };
}

// —— 命令行（打包验证脚本用：开头 --snapshot，下结论前 --check --label）——

function argOf(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function cli(argv) {
  const snapFile = argOf(argv, '--snapshot');
  const checkFile = argOf(argv, '--check');
  if (snapFile) {
    let snap;
    try {
      snap = snapshotRealBackups();
    } catch (e) {
      console.error(`[真备份目录绊线] ✖ 拍不成照片：${e && e.message ? e.message : String(e)}——这一趟没法盯，不算绿`);
      return 2;
    }
    try {
      fs.writeFileSync(snapFile, JSON.stringify(snap, null, 2) + '\n', 'utf8');
    } catch (e) {
      console.error(`[真备份目录绊线] ✖ 照片写不进 ${snapFile}（${errText(e)}）——这一趟没法盯，不算绿`);
      return 2;
    }
    console.log(`[真备份目录绊线] 已拍照（只读）→ ${snapFile}`);
    for (const d of snap.dirs) console.log(`  · 盯着 ${d.dir}（${d.why}）：${d.exists ? `${Object.keys(d.entries).length} 项` : '目前不存在'}`);
    for (const r of snap.roots) console.log(`  · 认领依据：真实数据根 ${r.root}${r.stateNote ? `（${r.stateNote}）` : ''}`);
    for (const n of snap.notes) console.log(`  ⓘ ${n}`);
    return 0;
  }
  if (checkFile) {
    const label = argOf(argv, '--label') || '（没起名的一关）';
    let before;
    try {
      before = JSON.parse(fs.readFileSync(checkFile, 'utf8'));
      if (!before || before.v !== 1 || !Array.isArray(before.dirs) || !Array.isArray(before.roots)) throw new Error('不是本工具拍的照片');
    } catch (e) {
      console.error(`[真备份目录绊线] ✖ 读不了开头那张照片 ${checkFile}（${e && e.message ? e.message : String(e)}）——没法比对，不算绿`);
      return 2;
    }
    let after;
    try {
      after = snapshotRealBackups({ alsoWatch: watchedDirsOf(before) }); // 开头盯过的目录这一刻照样盯（核验 D5）
    } catch (e) {
      console.error(`[真备份目录绊线] ✖ 这一刻拍不成照片：${e && e.message ? e.message : String(e)}——没法比对，不算绿`);
      return 2;
    }
    const v = judgeRealBackups(before, after);
    if (!v.ok) {
      for (const l of formatRedReport(label, v)) console.error(l);
      return 1;
    }
    console.log(`[真备份目录绊线] ✓ 「${label}」：本机真备份目录没有说不清来路的改动（盯着 ${after.dirs.length} 个目录${v.explained.length ? `；${v.explained.length} 处改动都记在真实例名下` : ''}）`);
    for (const w of v.warnings) console.log(`  ⚠ ${w}`);
    return 0;
  }
  console.error('用法：node scripts/real-backup-tripwire.mjs --snapshot <照片文件>');
  console.error('      node scripts/real-backup-tripwire.mjs --check <照片文件> --label <这一关叫什么>');
  console.error('退出码：0 没有说不清来路的改动 · 1 红 · 2 读不了（不算绿）');
  return 2;
}

if (process.argv[1] && process.argv[1].endsWith('real-backup-tripwire.mjs')) {
  process.exitCode = cli(process.argv.slice(2));
}
