#!/usr/bin/env node
// macOS / Linux 安装包的文件清单：打包时写、升级和验证时核对，都用这一份。
// 解压没完、下载截断、丢了可执行权限、符号链接被改成普通文件，都能在动用户的安装之前查出来。
//
// 格式（UTF-8，一行一条，路径用正斜杠、相对清单所在目录，路径前用 TAB 分隔）：
//   # 注释
//   format=owlagent-package-manifest-v1
//   # entries=条目数（文件与符号链接之和，旧版可按注释忽略）
//   f <权限，八进制> <字节数> <SHA-256><TAB><路径>
//   l <链接目标><TAB><路径>
//
// 单独核对：node scripts/package-manifest.mjs <安装包目录> [--installed]
//   --installed 用于已经装好、用过的目录：多出来的文件（数据、证书、日志）不算问题。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_NAME = 'owlagent-manifest.txt';
const FORMAT = 'owlagent-package-manifest-v1';

/** 目录里的全部文件和符号链接，按路径排序。目录本身不记。 */
export function listTree(root, { skip = () => false } = {}) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (skip(rel)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(file, rel); continue; }
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) out.push({ rel, link: fs.readlinkSync(file) });
      else if (stat.isFile()) out.push({ rel, mode: stat.mode & 0o777, size: stat.size });
      else out.push({ rel, odd: true });
    }
  };
  walk(root, '');
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** 流式算摘要：运行时里有一百多 MB 的文件，不整份读进内存。 */
export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/** 符号链接只许指向包内：升级时照原样换进安装目录，指到外面就等于带进来一个别处的文件。 */
export function linkInside(rel, target) {
  if (!target || path.posix.isAbsolute(target)) return false;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target));
  return resolved !== '..' && !resolved.startsWith('../');
}

export function writeManifest(root) {
  const lines = ['# OwlAgent 安装包文件清单，升级和验证时逐个核对', `format=${FORMAT}`];
  let files = 0;
  let bytes = 0;
  for (const item of listTree(root, { skip: (rel) => rel === MANIFEST_NAME })) {
    if (/[\t\r\n]/.test(item.rel)) throw new Error(`文件名里有制表符或换行，清单记不了：${JSON.stringify(item.rel)}`);
    if (item.odd) throw new Error(`包里只能有普通文件和符号链接：${item.rel}`);
    if (item.link !== undefined) {
      if (!linkInside(item.rel, item.link)) throw new Error(`符号链接指到了包外：${item.rel} -> ${item.link}`);
      lines.push(`l ${item.link}\t${item.rel}`);
    } else {
      lines.push(`f ${item.mode.toString(8)} ${item.size} ${sha256File(path.join(root, item.rel))}\t${item.rel}`);
      files += 1;
      bytes += item.size;
    }
  }
  // 放在文件列表前面。若压缩包恰好截在完整的一行之后，已安装校验也能发现。
  lines.splice(2, 0, '# entries=' + (lines.length - 2));
  fs.writeFileSync(path.join(root, MANIFEST_NAME), lines.join('\n') + '\n');
  return { files, bytes };
}

export function readManifest(root) {
  const text = fs.readFileSync(path.join(root, MANIFEST_NAME), 'utf8');
  const items = new Map();
  let format;
  let expected;
  for (const line of text.split('\n')) {
    if (line.startsWith('# entries=')) {
      const count = line.slice('# entries='.length);
      if (expected !== undefined || !/^(0|[1-9]\d*)$/.test(count) || !Number.isSafeInteger(Number(count))) {
        throw new Error('文件清单的条目数量声明无效或重复');
      }
      expected = Number(count);
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('format=')) {
      if (format !== undefined) throw new Error('文件清单的格式声明重复');
      format = line.slice(7).trim();
      continue;
    }
    const tab = line.indexOf('\t');
    const rel = line.slice(tab + 1);
    const file = /^f ([0-7]{3}) (\d+) ([0-9a-f]{64})$/.exec(line.slice(0, tab));
    if (tab < 0 || !rel || path.posix.isAbsolute(rel) || rel.split('/').includes('..')) throw new Error('文件清单里有认不出的行');
    if (items.has(rel)) throw new Error('文件清单中的路径重复：' + rel);
    if (file) items.set(rel, { mode: parseInt(file[1], 8), size: Number(file[2]), sha256: file[3] });
    else if (line.startsWith('l ')) items.set(rel, { link: line.slice(2, tab) });
    else throw new Error('文件清单里有认不出的行');
  }
  if (format !== FORMAT || !items.size) throw new Error('文件清单格式不对');
  if (expected !== undefined && items.size !== expected) throw new Error('文件清单的条目数量不符，请重新解压安装包');
  return items;
}

/**
 * 逐个核对。返回问题清单，空数组表示完整。
 * @param {{ skip?: (rel: string) => boolean, extra?: boolean }} [opts]
 *   skip 返回 true 的路径不核对；extra=false 时不把「清单外多出来的文件」算作问题。
 */
export function verifyManifest(root, { skip = () => false, extra = true } = {}) {
  let items;
  try { items = readManifest(root); }
  catch (e) { return [e.code === 'ENOENT' ? `缺文件清单 ${MANIFEST_NAME}` : e.message]; }
  const problems = [];
  const seen = new Set();
  for (const item of listTree(root, { skip: (rel) => rel === MANIFEST_NAME || skip(rel) })) {
    const want = items.get(item.rel);
    if (!want) { if (extra) problems.push(`多出文件：${item.rel}`); continue; }
    seen.add(item.rel);
    if (want.link !== undefined || item.link !== undefined) {
      if (want.link !== item.link || !linkInside(item.rel, item.link)) problems.push(`符号链接不对：${item.rel}`);
    } else if (want.size !== item.size) problems.push(`大小不对：${item.rel}`);
    else if ((want.mode & 0o111) && !(item.mode & 0o100)) problems.push(`丢了可执行权限：${item.rel}`);
    else if (sha256File(path.join(root, item.rel)) !== want.sha256) problems.push(`内容不对：${item.rel}`);
  }
  for (const rel of items.keys()) if (!skip(rel) && !seen.has(rel)) problems.push(`缺文件：${rel}`);
  return problems;
}

// node --input-type=module - 从标准输入执行，argv[1] 的短横线不代表脚本路径。
if (process.argv[1] && process.argv[1] !== '-' && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const root = path.resolve(args.find((a) => !a.startsWith('--')) || '.');
  // 已安装目录里的数据和证书归用户所有。既不遍历，也不把用户改过的证书说明当成损坏。
  // 新包仍逐项核对，含随包证书说明和清单之外的文件。
  const installed = args.includes('--installed');
  const problems = verifyManifest(root, installed ? {
    extra: false,
    skip: (rel) => /^(?:data|cert)(?:\/|$)/.test(rel),
  } : {});
  for (const line of problems.slice(0, 20)) console.error(line);
  if (problems.length > 20) console.error(`另有 ${problems.length - 20} 处`);
  console.log(problems.length ? `文件不完整，共 ${problems.length} 处问题` : '文件完整');
  process.exitCode = problems.length ? 1 : 0;
}
