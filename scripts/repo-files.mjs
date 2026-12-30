#!/usr/bin/env node
// C26（2026-09-07 第二轮返工）· 「这个仓库有哪些源码文件、哪些是文本」的**唯一真源**。
//
// 病根（复核实测）：scripts/python-version-gate.mjs 自己拼了一句
// `git ls-files --cached --others --exclude-standard`，既没加 `-z`、也没设 `core.quotepath=false`
// （本机 `git config --get core.quotepath` 返回空＝默认 true）。于是所有**非 ASCII 路径**回来的是
// C 转义带引号的形态 `"docs/RPA/RPA\345\217\257….md"`，`path.extname()` 拿到的是 `.md"` / `.cmd"`，
// 一律不在扩展名清单里 → 整份文件**从扫描范围里消失**。本仓今天实测有 10 条这样的被跟踪路径：
// 两支启动器 `双击看首屏.cmd`、`停止.cmd`，4 份中文名 .md（docs/RPA 下 3 份 + docs 根 1 份），
// 4 份 .docx（二进制，本来就不该扫）。启动器恰恰是最容易写下「本机需要 Python 3.x」的地方。
// 端到端实测：同一句话写进 ASCII 名文件当场红并点名，一字不改写进中文名文件，闸一个字都没看见。
//
// 两个开关**各自都够**修好转义这一件事（实测：只加 -z、或只设 core.quotepath=false，
// 两支中文 .cmd 都原样回来）。两个一起用的理由分别是：
//   · `-z`：分隔符换成 NUL，路径里带**空格或换行**时按行切会切错，这一条只有 -z 能管；
//   · `core.quotepath=false`：万一日后有人把 -z 去掉（比如为了好读），转义不至于当场回潮。
// 别把这句读成「缺一件就不行」——那是一句没验过的话，实测不成立。
//
// 另一半病根是「文本文件」的判据是一份**扩展名名字清单**：.sh / .bash / .vbs / .lock 都不在里面，
// 而 engine/requirements.lock 就是 .lock。名字清单只挡得住已经想到的写法——所以这里改成**按形状认**：
// 读进来看有没有 NUL 字节（二进制的通用形状），有就跳过，没有就当文本。
// 代价与收益都写明：读全部文件比只读白名单扩展名慢——本仓这个量级（一千余份入库文件）实测在
// **几百毫秒**量级跑完「全列 + 全读一遍」，对一道门禁来说无所谓。换来的是「新加一种扩展名不必回来改清单」。
// 这里**不写死具体份数与毫秒数**：那种数在写下的当天就开始漂（这张卡刚被同一形状的枚举式清点咬过一次）。
// 要当下的实测数就跑：
//   node -e "(async()=>{const m=await import('./scripts/repo-files.mjs');const t=Date.now();
//     const {files}=m.listSourceFiles(process.cwd());let b=0;for(const f of files)if(m.readTextFile(process.cwd(),f)===null)b++;
//     console.log(files.length,'份 · 二进制',b,'份 ·',Date.now()-t,'ms')})()"
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** 二进制探测用的取样长度：只看开头这一截就够认出 NUL（zip/图片/pyc 的头部都带）。 */
const SNIFF_BYTES = 8192;

/**
 * git 认识的文件（已入库 + 未入库未被忽略），仓库相对路径、正斜杠。
 * 拿不到（本机没 git / 不是工作副本）返回 **null** —— null ≠ 空数组：
 * 前者是「这条腿没得跑，如实跳过」，后者是「真的一个文件都没有」。
 * @returns {string[]|null}
 */
export function gitFiles(root) {
  // `-z` ＋ `core.quotepath=false`：修转义这件事上**两个各自都够**（实测过），一起用的分工见文件头——
  // -z 顺带把分隔符换成 NUL（路径里带空格/换行也不会被切错），quotepath=false 是去掉 -z 时的保险。
  const r = spawnSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0 || r.error) return null;
  return (r.stdout || '').split('\0').map((s) => s.trim()).filter(Boolean);
}

const DEFAULT_SKIP_DIRS = new Set(['node_modules', 'dist', '__pycache__', '.git', '.venv', 'build', '.mypy_cache', '.pytest_cache']);

/**
 * 盘上递归列文件（git 不可用 / 夹具目录用的回落）。返回仓库相对路径、正斜杠。
 */
export function walkFiles(root, { skipDirs = DEFAULT_SKIP_DIRS, dirs = null } = {}) {
  const out = [];
  const walk = (abs, rel) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        walk(path.join(abs, e.name), rel ? `${rel}/${e.name}` : e.name);
        continue;
      }
      out.push(rel ? `${rel}/${e.name}` : e.name);
    }
  };
  for (const d of (dirs || [''])) {
    const abs = d ? path.join(root, d) : root;
    if (!fs.existsSync(abs)) continue;
    if (fs.statSync(abs).isFile()) { out.push(d); continue; }
    walk(abs, d);
  }
  return [...new Set(out)].sort();
}

/**
 * 源码文件清单：git 优先，git 不可用就回落盘上递归。
 * 返回 { files, from: 'git'|'walk' } —— **from 一定要报出去**：
 * 调用处得知道这一趟量的是哪一种范围，才谈得上「如实跳过」还是「照常判」。
 */
export function listSourceFiles(root, opts = {}) {
  const g = gitFiles(root);
  if (g) return { files: g, from: 'git' };
  return { files: walkFiles(root, opts), from: 'walk' };
}

/** 这段字节像不像二进制（判据是形状：开头一截里有没有 NUL）。 */
export function looksBinary(buf) {
  const n = Math.min(buf.length, SNIFF_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * 读一份文本文件；二进制 / 读不到 / 超过 maxBytes 都返回 null（如实读不到，不返回空串冒充「读到了但没内容」）。
 * @param {number} [maxBytes] 单份上限（默认 8MB——再大的入库文本本仓没有，真出现了如实跳过并可由调用处报出来）
 */
export function readTextFile(root, rel, maxBytes = 8 * 1024 * 1024) {
  let buf;
  try {
    const abs = path.join(root, rel);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > maxBytes) return null;
    buf = fs.readFileSync(abs);
  } catch { return null; }
  if (looksBinary(buf)) return null;
  return buf.toString('utf8');
}
