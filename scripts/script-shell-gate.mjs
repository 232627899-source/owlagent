#!/usr/bin/env node
// P15 · 脚本外壳的编码闸（2026-09-10 立）。
//
// 病根：本仓关于「脚本壳该长什么样」的规矩，此前**只写在注释和记忆里，没有一行代码在守**。
//   `双击看首屏.cmd` 自己的文件头写着：
//     「ASCII + CRLF only, no BOM, no codepage-switch plus label-jump mix - that combination
//       is the old silent-exit bug, so this file has no labels and no jumps at all.」
//   规矩写在注释里就会被绕过——这一批已经撞过三次「注释写着别这么干、实现里正好这么干」。
//   这类坑的后果还特别坏：**双击之后什么都不发生**，没有报错、没有日志、没有窗口，
//   人只会以为「这软件坏了」；改坏它的人自己也看不见，因为开发机上 `node` 直跑没事。
//
// 判据（每条都写清「违了会怎样」，因为将来红的时候人要靠这句话判断该怎么修）：
//   A. `.ps1`            A1 必须带 UTF-8 BOM · A2 必须是合法 UTF-8
//   B. `.cmd` / `.bat`   B1 必须纯 ASCII · B2 不许带 BOM
//                        B3 切码页与标签跳转不许同时出现
//   C. 两类共有：不许混进除 TAB/CR/LF 之外的控制字节
//   D. 每一份壳，**git 自己**解析出来的 `eol` 属性必须是 `crlf`
//   E. 凡自己拼 `git ls-files` 的地方，都必须带上 `core.quotepath=false`
//   F. `.sh` / `.command`（含没有扩展名、第一行写着 sh 的）：变量后面紧跟中文时必须写成 `${名字}`
//
// —— 为什么判据 D 问的是 git 属性，而不是盘上那几个字节（2026-09-10 实测之后改的）——
//   第一版判据是「盘上必须是纯 CRLF」，头一趟就红了两条：`_stop.ps1` 与
//   `scripts/test-windows-native.ps1` 在工作树里是纯 LF。查下去发现这条红**不该存在**：
//     · `git diff` 对这两份**一个字都没有**——`text eol=crlf` 在索引里存的本来就是 LF，
//       盘上是 CRLF 还是 LF，提交出来完全一样；
//     · `git checkout -- _stop.ps1` 之后它当场变回 CRLF，说明任何一次新 checkout 都是 CRLF。
//   也就是说：那是**本地写盘工具留下的漂移**，既传不到别人机器上，也**没法靠一次提交修好**。
//   一道「红了但提交不掉」的闸，就是这一批一直在治的假红——它消耗的是人对门禁的信任。
//   真正committed、真正管事的那件事是**声明**：`.gitattributes` 里 `*.cmd/*.bat/*.ps1 … eol=crlf`。
//   所以这里改成问 `git check-attr eol`——按**每一份文件**问 git 自己，
//   比拿正则去扫 `.gitattributes` 强：子目录里再放一份 `.gitattributes` 覆盖掉、
//   或者新加一种壳的扩展名没人补声明，正则版都看不见，问 git 就看得见。
//
// 扫描面走 scripts/repo-files.mjs 那份唯一真源（`-z` + `core.quotepath=false`）——
//   这不是顺手：本仓两支启动器的文件名就是中文（`双击看首屏.cmd` / `停止.cmd`），
//   自己拼一句 `git ls-files` 的话它们回来的是 C 转义带引号的形态，扩展名变成 `.cmd"`，
//   **整份文件从扫描范围里消失**，闸看着全绿却一个壳都没检查。C26 已经栽过这一次。
//
// 单独跑：node scripts/script-shell-gate.mjs [--root <目录>]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gitFiles, walkFiles, readTextFile } from './repo-files.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BOM = [0xef, 0xbb, 0xbf];
const PS1 = /\.ps1$/i;
const CMD = /\.(cmd|bat)$/i;
const SH = /\.(sh|command)$/i;
/** `$名字` 后面紧跟非 ASCII 字符。 */
const BARE_VAR = /\$([A-Za-z_][A-Za-z0-9_]*)(?=[^ -~\t])/g;

/** 这一行是不是**真标签**（`:start`），而不是 `::` 那种注释。 */
const LABEL_LINE = /^[ \t]*:[A-Za-z_][A-Za-z0-9_.$-]*[ \t]*$/;
/** 切码页：cmd 里改控制台代码页的那句。 */
const CHCP = /(^|[\s&(])chcp(\s|$)/i;
/** 跳转。`goto :eof` 也算——判据拦的是「切码页 + 跳转」这个组合，不是跳转本身。 */
const GOTO = /(^|[\s&(])goto(\s|$)/i;

const hasBom = (buf) => buf.length >= 3 && buf[0] === BOM[0] && buf[1] === BOM[1] && buf[2] === BOM[2];

/** 合法 UTF-8？用 fatal 解码器判，别自己写一套 UTF-8 状态机——那是第二份真源。 */
function isValidUtf8(buf) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/** 第一个非 ASCII 字节 [行, 列, 字节]；没有返回 null。 */
function firstNonAscii(buf) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0a) { line += 1; col = 1; continue; }
    if (b >= 0x80) return [line, col, b];
    col += 1;
  }
  return null;
}

/** 第一个不该出现的控制字节 [行, 字节]；TAB/CR/LF 放行。没有返回 null。 */
function firstBadCtrl(buf) {
  let line = 1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0a) { line += 1; continue; }
    if (b === 0x09 || b === 0x0d) continue;
    if (b < 0x20 || b === 0x7f) return [line, b];
  }
  return null;
}

const hex = (b) => `0x${b.toString(16).padStart(2, '0')}`;

/**
 * 问 git：这些路径各自的 `eol` 属性是什么。
 * 返回 Map<路径, 值>；git 用不了（没装 / 不是工作副本）返回 **null**——
 * null ≠ 空 Map：前者是「这条腿没得跑，如实跳过」，后者是「真的一条都没解析出来」。
 */
export function eolAttrs(root, rels) {
  if (!rels.length) return new Map();
  const r = spawnSync('git', ['check-attr', '--stdin', '-z', 'eol'], {
    cwd: root, input: rels.map((s) => `${s}\0`).join(''), encoding: 'utf8', timeout: 60_000,
  });
  if (r.status !== 0 || r.error) return null;
  // 输出是 <路径>\0<属性名>\0<值>\0 三个一组
  const parts = (r.stdout || '').split('\0');
  const out = new Map();
  for (let i = 0; i + 2 < parts.length; i += 3) out.set(parts[i], parts[i + 2]);
  return out;
}

/**
 * 跑一遍判据。返回 { violations, skipped, stats }。
 * 与仓里别的闸一致：**拿不到就是 skipped，不是 violations**——干净导出副本/打包验证目录里
 * 没有 git，那里如实跳过，既不假红也不假绿。
 */
export function checkScriptShells(root = SELF_ROOT) {
  const violations = [];
  const skipped = [];

  let files = gitFiles(root);
  let haveGit = true;
  if (files === null) {
    haveGit = false;
    files = walkFiles(root);
    skipped.push('本环境拿不到 git 文件清单，改按盘上递归列文件（忽略规则失效，范围可能比入库的大）');
  }

  const shells = files.filter((f) => PS1.test(f) || CMD.test(f)).sort();
  const stats = { ps1: 0, cmd: 0 };

  for (const rel of shells) {
    let buf;
    try {
      buf = fs.readFileSync(path.join(root, rel));
    } catch {
      continue; // 列出来了却读不到（刚被删 / 是目录）：不是本闸的题目
    }
    const isPs1 = PS1.test(rel);
    if (isPs1) stats.ps1 += 1; else stats.cmd += 1;

    // C：两类共有——除 TAB/CR/LF 外的控制字节
    const ctrl = firstBadCtrl(buf);
    if (ctrl) {
      violations.push(`${rel}:${ctrl[0]} 混进控制字节 ${hex(ctrl[1])}——多半是壳把转义吃成了真字符。`
        + '脚本壳里的控制字节看不见摸不着，解析器的表现全凭运气，改用 Write 工具重写该行。');
    }

    if (isPs1) {
      // A1：没 BOM 的 UTF-8，Windows PowerShell 5.1 按本机 ANSI 码页读它，中文当场变乱码——
      //     而乱码的提示文字照样能跑，人看到的是「界面在说火星文」，不是「脚本报错」。
      if (!hasBom(buf)) {
        violations.push(`${rel} 缺 UTF-8 BOM——Windows PowerShell 5.1 会按本机 ANSI 码页读它，`
          + '文件里的中文当场变乱码（脚本照跑不误，只是说的话没人看得懂）。存盘时选「UTF-8 带 BOM」。');
      }
      // A2：BOM 骗不了人——存成 GBK 再补个 BOM，解码照样炸
      if (!isValidUtf8(buf)) {
        violations.push(`${rel} 不是合法 UTF-8（多半存成了本机 ANSI/GBK）——`
          + '补个 BOM 也救不回来，得真按 UTF-8 重新存一次。');
      }
    } else {
      // B1：cmd.exe 按控制台代码页解释字节，非 ASCII 在别人机器上是另一个字——
      //     最常见的后果不是报错，是那一行**静默地不执行**。
      const na = firstNonAscii(buf);
      if (na) {
        violations.push(`${rel}:${na[0]}:${na[1]} 出现非 ASCII 字节 ${hex(na[2])}——`
          + 'cmd.exe 按控制台代码页解释它，换台机器就是另一个字，那一行多半静默不执行。'
          + '给用户看的中文放进 starting.html 一类的页面里，壳本身保持纯 ASCII。');
      }
      // B2：BOM 会被 cmd.exe 当成第一条命令的一部分，开头那句直接失败
      if (hasBom(buf)) {
        violations.push(`${rel} 带了 UTF-8 BOM——cmd.exe 会把那三个字节当成第一条命令的一部分，`
          + '开头那句直接失败。存盘时选「UTF-8 无 BOM」（或 ANSI，反正只许有 ASCII）。');
      }
      // B3：这条是本仓真踩过的那个坑，写在 双击看首屏.cmd 的文件头里，此前没人守
      const text = buf.toString('latin1'); // 用 latin1：非法字节也不会抛，B1 已经单独判过纯 ASCII
      const lines = text.split('\n');
      const hasChcp = lines.some((l) => CHCP.test(l));
      const jumpLine = lines.findIndex((l) => LABEL_LINE.test(l.replace(/\r$/, '')) || GOTO.test(l));
      if (hasChcp && jumpLine >= 0) {
        violations.push(`${rel}:${jumpLine + 1} 同时出现了「切码页（chcp）」与「标签/跳转（label 或 goto）」——`
          + '本仓真踩过这个组合：双击之后什么都不发生，没有报错、没有日志、没有窗口，'
          + '人只会以为软件坏了。两者取其一：要么不切码页（壳保持纯 ASCII 就不需要切），'
          + '要么把跳转拆成顺序执行的条件行（`双击看首屏.cmd` 就是这么写的，全文没有一个标签）。');
      }
    }
  }

  // D：行尾靠**声明**管，不靠盘上那几个字节（理由见文件头那段实测）
  if (!haveGit) {
    skipped.push('本环境没有 git，行尾声明这一条（git check-attr eol）如实跳过');
  } else if (shells.length) {
    const attrs = eolAttrs(root, shells);
    if (attrs === null) {
      skipped.push('git check-attr 跑不起来，行尾声明这一条如实跳过');
    } else {
      for (const rel of shells) {
        const v = attrs.get(rel);
        if (v === 'crlf') continue;
        violations.push(`${rel} 的 eol 属性是 ${v || '（没有声明）'}，不是 crlf——`
          + '这类壳在 Windows 上按行读，行尾必须由 .gitattributes 钉死。'
          + '少了声明，`* text=auto eol=lf` 立刻接管，下一个 checkout 就把它转成 LF，'
          + '而仓库里一个字节都没变、没有任何 diff 会显示这件事。请在 .gitattributes 里补上。');
      }
    }
  }

  // F：macOS 自带的 sh 是 bash 3.2，在 UTF-8 语言环境下会把紧跟在后面的中文首字节当成变量名的一部分。
  //    开着 set -u 时脚本当场以「unbound variable」退出：用户看不到那句中文提示，约定好的退出码也变了。
  for (const rel of files) {
    if (!SH.test(rel) && path.extname(rel)) continue;
    const text = readTextFile(root, rel);
    if (text == null || !(SH.test(rel) || /^#!.*\bsh\b/.test(text))) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      for (const m of line.matchAll(BARE_VAR)) {
        violations.push(`${rel}:${i + 1} 变量 $${m[1]} 后面紧跟中文——macOS 自带的 sh 会把中文的首字节当成变量名的一部分，`
          + `脚本报 unbound variable 退出，用户看不到提示。写成 \${${m[1]}}。`);
      }
    });
  }

  // E：凡自己拼 `git ls-files`，必须带 core.quotepath=false（P15 的另一半）
  //   病根实测（2026-09-10）：本仓有 **10 条**被跟踪的路径含非 ASCII，不带这个开关时 git 回来的是
  //   C 转义带引号的形态 `"docs/RPA/OwlAgent_RPA\346\217\222….docx"`。后果按调用方各不相同，
  //   但都是真的——当天就查到两处：
  //     · 备份快照写给用户看的「未跟踪清单.txt」，中文名整片变成八进制串，那份清单等于白落；
  //     · 打包回归里「验收散图不许入库」那道闸按 `/_[^/]*\.png$/` 过滤，转义形态结尾多一个引号，
  //       正则当场匹配不上 ⇒ **一张中文名的 `_*.png` 入了库，闸一个字都看不见**（假绿）。
  //   判据拦的是**缺陷本身**，不是拦「你不许自己调 git」：那三处各有各的参数
  //   （`--others` / 点名单个路径 / 全量），强行都改调 repo-files.mjs 是把三件事拧成一件。
  //   只认**带引号的** 'ls-files'：文档和注释里写的是裸的 `git ls-files`，那是说明不是调用。
  const LSF = /['"]ls-files['"]/g;
  // 只排除判据本身和刻意构造错误调用的测试文件。
  const SELF = new Set(['scripts/script-shell-gate.mjs', 'apps/backend/test/unit/script-shell-gate.test.ts']);
  // Python 命令分析会比较程序名和子命令。只识别独占一行的字面量判断，
  // 同一个模块里实际调用 git 的地方仍要核对参数。
  const comparesSubcommand = /^\s*(?:if|elif)\s+\w+\s*==\s*(['"])git\1\s+and\s+\w+\[\s*:1\s*\]\s*==\s*\[\s*(['"])ls-files\2\s*\]\s*:\s*$/;
  for (const rel of files) {
    if (SELF.has(rel)) continue;
    const txt = readTextFile(root, rel);
    if (txt == null || !txt.includes('ls-files')) continue;
    LSF.lastIndex = 0;
    let m;
    while ((m = LSF.exec(txt)) !== null) {
      // 取包住它的那对方括号当窗口（参数数组）；取不到就退回前后各 300 字符
      const lb = txt.lastIndexOf('[', m.index);
      const rb = txt.indexOf(']', m.index);
      const win = lb >= 0 && rb > m.index ? txt.slice(lb, rb + 1) : txt.slice(Math.max(0, m.index - 300), m.index + 300);
      if (win.includes('core.quotepath=false')) continue;
      const all = txt.split('\n');
      const line = txt.slice(0, m.index).split('\n').length;
      if (rel.endsWith('.py') && comparesSubcommand.test(all[line - 1])) continue;
      // 收窄②：前后三行里得有 `git` 这个词才算一次调用（否则多半是某张名单里的成员）
      if (!/\bgit\b/i.test(all.slice(Math.max(0, line - 2), line + 1).join('\n'))) continue;
      violations.push(`${rel}:${line} 自己拼了 git ls-files，却没带 core.quotepath=false——`
        + '含非 ASCII 的路径回来会是 C 转义带引号的形态（本仓实测有 10 条这样的被跟踪路径），'
        + '扩展名会变成 `.md"`/`.cmd"` 之类，按扩展名或按后缀正则过滤时**整份文件从范围里消失**，'
        + '于是闸看着全绿却漏掉了它们。写法：git 参数最前面加 `-c`, `core.quotepath=false`；'
        + '若还要按行切，再加 `-z` 改按 NUL 切（路径里带空格/换行时只有 -z 管得住）。');
    }
  }

  return { violations, skipped, stats };
}

// 单独跑
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  const r = checkScriptShells(root);
  for (const s of r.skipped) console.log(`[script-shell] 跳过：${s}`);
  console.log(`[script-shell] 扫到 .ps1 ${r.stats.ps1} 份 · .cmd/.bat ${r.stats.cmd} 份`);
  if (r.violations.length) {
    for (const v of r.violations) console.error(`[script-shell] ✖ ${v}`);
    process.exit(1);
  }
  console.log('[script-shell] ✓ 脚本外壳的编码合规，行尾声明也都在');
}
