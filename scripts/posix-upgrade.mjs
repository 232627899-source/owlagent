#!/usr/bin/env node
// Linux 就地升级：校验新包 → 停止 → 同一磁盘上改名换掉程序 → 启动并确认能访问 → 不行就换回旧版。
// 只动程序（app、runtime 和根目录的几个程序文件）。data、cert 和可选组件不在处理范围内，任何一步都不会碰。
//
// 用法：owlagent.sh upgrade <新安装包或解压好的目录> [选项]    云服务器：sudo owlagentctl upgrade <新安装包>
//   --root <安装目录>     缺省是本脚本所在的安装
//   --allow-downgrade     允许装更旧的版本
//   --no-start            换好后不启动，也不检查能不能访问
//   --rollback            换回上一次升级前的程序
//   --recover             上次升级换到一半断了电：只把程序恢复完整，不装新版（owlagent.sh 见到没换完的账本会自己调）
//   --recover-app-data <绝对路径>    从原包恢复别处的桌面安装时，明确指定该安装使用的数据目录
//   --starting            系统服务启动前的恢复（owlagent.service 的 ExecStartPre 用）：和 --recover 一样，但不去停服务
// 退出码：0 成功；1 失败（已换回旧版或没有改动，原因会说明）；2 用法错误；3 安装包不完整或不适合这台机器。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MANIFEST_NAME, readManifest, sha256File, verifyManifest } from './package-manifest.mjs';
import { holder, ownRecord } from './process-mark.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREV = '_upgrade-prev';
const WORK = '.owlagent-upgrade';
const VERSION_FILE = 'owlagent-version.json';
/** 云服务器安装的标记，install-server.sh 放在安装根目录。后端也认它，见 apps/backend/src/runtime/install-guard.ts。 */
export const SERVER_MARK = 'owlagent-server-install';
/** 启动入口。断电之后要靠它来恢复，所以换程序时它一刻都不能缺。 */
const ENTRY = 'owlagent.sh';
/** 升级由这两个脚本来跑，用来认锁文件里记的进程。 */
const RUNNERS = /posix-(?:upgrade|launcher)\.mjs/;
/** 永远不动的目录。新包里就算带了同名目录也不会拿来替换。 */
const KEEP = new Set(['data', 'cert', PREV, WORK, SERVER_MARK]);
const kept = (rel) => KEEP.has(rel.split('/')[0]);
const UNIT = '/etc/systemd/system/owlagent.service';
const SERVER_ENV = '/etc/owlagent/server.env';
const has = (file) => !!fs.lstatSync(file, { throwIfNoEntry: false });

export class UpgradeError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

const say = (text) => console.log(text);
const readVersion = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, VERSION_FILE), 'utf8')); } catch { return null; } };
const label = (v) => (v ? `${String(v.builtAt || '').slice(0, 10)}${v.commit ? `（${v.commit}）` : ''}` : '未知版本');

// Date.parse 会把 2 月 30 日顺延到 3 月，还会用本机时区补全缺失的时区。
// 校验本地日历之后再应用偏移。小数单独换算成 100 纳秒，和 Windows 的精度一致。
function timestamp(value) {
  if (typeof value !== 'string' || value.length < 20 || value.length > 33) return null;
  const parts = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,7}))?(?:Z|([+-])(\d\d):(\d\d))$/i.exec(value);
  if (!parts) return null;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  const [fraction = '', sign, hours = '0', minutes = '0'] = parts.slice(7);
  const offset = Number(hours) * 60 + Number(minutes);
  if (!year || hour > 23 || minute > 59 || second > 59 || Number(minutes) > 59 || offset > 840) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  date.setUTCHours(hour, minute - (sign === '-' ? -offset : offset), second, 0);
  if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  return BigInt(date.getTime()) * 10000n + BigInt(fraction.padEnd(7, '0'));
}

/** 版本记录不可信时不能靠 --allow-downgrade 猜测顺序，也不能轮换仅存的旧版。 */
function checkedVersion(dir, role) {
  const hint = role === '新安装包' ? '请重新下载完整的安装包。' : '请保留程序和备份，用对应版本的原包核对文件。';
  const fail = (reason) => { throw new UpgradeError(`${role}的 ${VERSION_FILE} ${reason}。${hint}`, 3); };
  const file = path.join(dir, VERSION_FILE);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const version = stat?.isFile() && readVersion(dir);
  if (version?.product !== 'OwlAgent') fail('缺失、损坏或产品不符');
  for (const key of ['builtAt', 'commitTime']) {
    // 旧包可能没有提交时间，导出源码打包时该字段可能是空字符串。
    if (key === 'commitTime' && (!Object.hasOwn(version, key) || version[key] === '')) continue;
    if (timestamp(version[key]) === null) fail(`中的 ${key} 无效，日期和时分秒必须正确且带时区`);
  }
  // 旧安装可能没有清单。有清单时，格式完全合法但已被改写的时间也不能参与比较。
  const manifest = fs.lstatSync(path.join(dir, MANIFEST_NAME), { throwIfNoEntry: false });
  if (manifest) {
    let item;
    try { if (manifest.isFile()) item = readManifest(dir).get(VERSION_FILE); }
    catch { fail('无法与原文件清单核对'); }
    if (item?.size !== stat.size || item.sha256 !== sha256File(file)) fail('与原文件清单不符');
  }
  return version;
}

/** 只比较双方都有的同类时间。旧包可能只有打包时间，不能拿它和新包的提交时间比较。 */
export function isDowngrade(current, next) {
  for (const key of ['commitTime', 'builtAt']) {
    const a = timestamp(current?.[key]);
    const b = timestamp(next?.[key]);
    if (a !== null && b !== null && a !== b) return b < a;
  }
  return false;
}

/** 当前系统的 glibc 版本；不是 glibc 系统返回空。 */
export function hostGlibc() {
  try {
    process.report.excludeNetwork = true; // 只要版本号，别去反查网络地址
    return process.report.getReport().header.glibcVersionRuntime || '';
  } catch { return ''; }
}

const above = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
  return x[0] !== y[0] ? x[0] > y[0] : (x[1] || 0) > (y[1] || 0);
};

/** 新包能不能装在这台机器上。返回不能装的原因，可以装返回空串。 */
export function unfit(version, host = { os: process.platform, arch: process.arch, glibc: hostGlibc() }) {
  if (!version || version.product !== 'OwlAgent') return '这不是 OwlAgent 的安装包。';
  if (version.os !== host.os) return `这个安装包是给 ${version.os === 'darwin' ? 'macOS' : version.os} 用的，不能装在这台机器上。`;
  if (version.arch !== host.arch) return `这个安装包是给 ${version.arch} 芯片用的，这台机器是 ${host.arch}。请下载对应的安装包。`;
  if (version.minGlibc && host.glibc && above(version.minGlibc, host.glibc)) return `新版本需要 glibc ${version.minGlibc} 以上，这台机器是 ${host.glibc}。请先升级系统。`;
  return '';
}

/** 归档里的条目名必须都在 OwlAgent/ 下面，不许有绝对路径和上级目录。 */
export function unsafeEntry(names) {
  return names.find((name) => name && (path.posix.isAbsolute(name) || name.split('/').includes('..') || !(name === 'OwlAgent' || name.startsWith('OwlAgent/')))) || '';
}

function tar(args) {
  // detached：不和终端共用进程组，按 Ctrl+C 不会把解压打断成「安装包解不开」。
  const result = spawnSync('tar', args, { detached: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' } });
  if (result.error) throw new UpgradeError(`系统里没有 tar 命令，解不开安装包：${result.error.message}`);
  if (result.status !== 0) throw new UpgradeError(`安装包解不开，请重新下载：${String(result.stderr).trim().slice(-400)}`, 3);
  return result.stdout;
}

/** 把新包解到安装目录同一个磁盘上，后面换程序只是改名。 */
function unpack(source, root, work) {
  const stat = fs.statSync(source, { throwIfNoEntry: false });
  if (!stat) throw new UpgradeError(`找不到安装包：${source}`, 2);
  const free = () => { const s = fs.statfsSync(root); return s.bavail * s.bsize; };
  const need = (bytes) => { if (free() < bytes) throw new UpgradeError(`磁盘空间不够。升级需要约 ${Math.ceil(bytes / 1048576)} MB，现在剩 ${Math.floor(free() / 1048576)} MB。请腾出空间再试，没有做任何改动。`); };
  const target = path.join(work, 'new');
  if (stat.isDirectory()) {
    const inner = fs.existsSync(path.join(source, VERSION_FILE)) ? source : path.join(source, 'OwlAgent');
    if (!fs.existsSync(path.join(inner, VERSION_FILE))) throw new UpgradeError(`${source} 里没有 OwlAgent 安装包。`, 2);
    need(800 * 1048576);
    fs.mkdirSync(target, { recursive: true });
    // 只取清单上的程序文件：这个目录可能已经启动过，里面的数据和日志不能带过来。
    let items;
    try { items = readManifest(inner); } catch (e) { throw new UpgradeError(`安装包不完整：${e.message}`, 3); }
    for (const rel of [MANIFEST_NAME, ...items.keys()]) {
      if (kept(rel) || !fs.lstatSync(path.join(inner, rel), { throwIfNoEntry: false })) continue; // 缺的由后面的核对报出来
      const to = path.join(target, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (items.get(rel)?.link !== undefined) fs.symlinkSync(fs.readlinkSync(path.join(inner, rel)), to);
      else fs.copyFileSync(path.join(inner, rel), to);
    }
    return target;
  }
  need(stat.size * 4);
  const bad = unsafeEntry(tar(['-tzf', source]).split('\n'));
  if (bad) throw new UpgradeError(`安装包里有不该出现的路径，已停下：${bad}`, 3);
  fs.mkdirSync(work, { recursive: true });
  tar(['-xpzf', source, '-C', work, '--no-same-owner']);
  fs.renameSync(path.join(work, 'OwlAgent'), target);
  return target;
}

/** 目录和程序统一成「自己能写，别人能读」。来源目录的权限受解压时的 umask 影响，照搬过来服务账号可能读不了。 */
export function openToRead(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return;
  fs.chmodSync(file, stat.isDirectory() || (stat.mode & 0o100) ? 0o755 : 0o644);
  if (stat.isDirectory()) for (const name of fs.readdirSync(file)) openToRead(path.join(file, name));
}

/** 用管理员身份升级（云服务器）时：新程序的属主跟着旧的走，服务账号只读。 */
function matchOwner(dir, uid, gid) {
  if (process.getuid() !== 0) return;
  const walk = (file) => {
    fs.lchownSync(file, uid, gid);
    if (fs.lstatSync(file).isDirectory()) for (const name of fs.readdirSync(file)) walk(path.join(file, name));
  };
  walk(dir);
  openToRead(dir);
}

/**
 * 换程序的账本。阶段写在文件名里（journal-<阶段>.json），换阶段只是改名：断电时不会留下写了一半的账本，磁盘满了也换得动。
 *   swapping 正在换；swapped 全换好了，还没确认能不能用；undo 要换回旧版但还没换成；
 *   settle 程序已经恢复，只差把 _upgrade-prev 归位；moving 换回上一版之前，正在挪动 _upgrade-prev。
 * 查找有先后：moving 和 swapping 会短暂同时存在，以 swapping 为准，所以 moving 排在最后。
 */
const PHASES = ['settle', 'undo', 'swapped', 'swapping', 'moving'];
const journalFile = (root, phase) => path.join(root, WORK, `journal-${phase}.json`);
const WORK_DIRS = ['new', 'OwlAgent', 'retired', 'stale', 'failed'];
const WORK_FILES = new Set(['pid', ...PHASES.map((phase) => `journal-${phase}.json`)].flatMap((name) => [name, name + '.tmp']));

// 只在能认出全部条目时清理。用户另存的文件、指向别处的链接都留在原处。
function checkWork(work) {
  const stat = fs.lstatSync(work, { throwIfNoEntry: false });
  if (!stat) return;
  const fail = () => { throw new UpgradeError(`升级暂存目录中有无法核对的内容，请先备份并检查 ${work}。`); };
  if (!stat.isDirectory()) fail();
  for (const item of fs.readdirSync(work, { withFileTypes: true })) {
    if (item.isDirectory() && WORK_DIRS.includes(item.name)) continue;
    if (item.isFile() && WORK_FILES.has(item.name)) continue;
    fail();
  }
}

/** 让改名这类改动真正落到盘上。有的文件系统不支持对目录这么做，那就算了。 */
function syncDir(dir) {
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* 不支持 */ }
}

/** 文件内容落盘。文件系统不支持这个操作就算了，真写坏了要抛出来。 */
function syncContent(fd) {
  try { fs.fsyncSync(fd); } catch (e) { if (!['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) throw e; }
}

function syncFile(file) {
  const fd = fs.openSync(file, 'r');
  try { syncContent(fd); } finally { fs.closeSync(fd); }
}

/**
 * 把一个目录里的内容真正写到盘上。改名很快就落盘，文件内容却可能还在内存里：这时断电，换上去的就是一批空文件。
 * Linux 上先用 sync -f，它只刷这个目录所在的磁盘；用不了再逐个文件来。写不下去会抛错。
 */
export function flushTree(dir, { platform = process.platform } = {}) {
  if (platform === 'linux' && spawnSync('sync', ['-f', dir], { detached: true, stdio: 'ignore' }).status === 0) return;
  const walk = (file) => {
    const stat = fs.lstatSync(file);
    if (stat.isFile()) syncFile(file);
    if (!stat.isDirectory()) return; // 符号链接跟着所在的目录一起落盘
    for (const name of fs.readdirSync(file)) walk(path.join(file, name));
    syncDir(file);
  };
  walk(dir);
  syncDir(path.dirname(dir));
}

/** 写一个小文件，断电后要么是旧内容要么是新内容，不会是空的。 */
function writeDurable(file, text) {
  const fd = fs.openSync(`${file}.tmp`, 'w');
  try { fs.writeSync(fd, text); syncContent(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(`${file}.tmp`, file);
  syncDir(path.dirname(file));
}

/** 恢复前一次核对整个记录。账本只记录程序顶层的名字，不能指向目录内的其他位置。 */
function validJournal(state, phase) {
  if (!state || typeof state.rollback !== 'boolean') return false;
  if (phase === 'moving') return state.rollback;
  const { names, had, hadPrev, manifestSHA256 } = state;
  if (!Array.isArray(names) || !Array.isArray(had) || typeof hadPrev !== 'boolean') return false;
  const all = new Set(names);
  if (Object.hasOwn(state, 'manifestSHA256') && (!all.has(MANIFEST_NAME)
    || typeof manifestSHA256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifestSHA256))) return false;
  if (all.size !== names.length || new Set(had).size !== had.length || !all.has('app') || !all.has('runtime')) return false;
  return names.every((name) => typeof name === 'string' && name && name !== '.' && name !== '..'
    && !name.includes('/') && !name.includes('\0') && !KEEP.has(name)) && had.every((name) => all.has(name));
}

export function readJournal(root) {
  checkWork(path.join(root, WORK));
  for (const phase of PHASES) {
    let text;
    try { text = fs.readFileSync(journalFile(root, phase), 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue; throw e; }
    let state;
    try { state = JSON.parse(text); } catch { /* 与不完整的记录一并处理 */ }
    if (!validJournal(state, phase)) throw new UpgradeError(`上次升级的记录读不出来或不完整。请保留程序和备份，核对 ${journalFile(root, phase)}。`);
    return { ...state, phase };
  }
  return null;
}

const openJournal = (root, phase, value) => writeDurable(journalFile(root, phase), JSON.stringify(value));

function setPhase(root, from, to) {
  if (from === to) return;
  syncDir(root); // 前一阶段的改名先落盘，账本才能往前翻
  fs.renameSync(journalFile(root, from), journalFile(root, to));
  syncDir(path.join(root, WORK));
}

function closeJournal(root) {
  syncDir(root);
  for (const phase of [...PHASES].reverse()) fs.rmSync(journalFile(root, phase), { force: true });
}

/** 给文件在 to 再留一份，原来的那份不离开原处。同一磁盘上用硬链接，不支持时才真的复制。 */
function keepCopy(from, to) {
  fs.rmSync(to, { force: true });
  try { fs.linkSync(from, to); return; } catch { /* 这个磁盘不支持硬链接 */ }
  fs.copyFileSync(from, `${to}.tmp`);
  syncFile(`${to}.tmp`);
  fs.renameSync(`${to}.tmp`, to);
}

// 上一版独有的根文件也要随它一起退到 _upgrade-prev，否则回滚一遍后备份就缺文件。
// 只认清单内、内容未改的普通文件。目录、链接、入口脚本和用户另存的文件一律留在原处。
function previousOnly(root, incoming) {
  if (!fs.lstatSync(path.join(root, MANIFEST_NAME), { throwIfNoEntry: false })?.isFile()) return [];
  let listed;
  try { listed = readManifest(root); } catch { return []; }
  const result = incoming.has(MANIFEST_NAME) ? [] : [MANIFEST_NAME];
  for (const [name, item] of listed) {
    if (name.includes('/') || name.includes('\\') || name === ENTRY || name === MANIFEST_NAME
      || KEEP.has(name) || incoming.has(name) || item.link !== undefined) continue;
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size === item.size && sha256File(file) === item.sha256) result.push(name);
  }
  return result;
}

// 便携启动把数据放在 app/data，换掉整个 app 会把它带进备份，下次轮换时就会丢失。
// 旧版可能已经将它挪到了上一版或暂存目录。只提示用户备份整理，不替用户移动或合并数据。
function checkProgramDirs(...copies) {
  for (const copy of copies) {
    const app = path.join(copy, 'app');
    if (has(path.join(app, 'portable.flag')) || has(path.join(app, 'data'))) {
      throw new UpgradeError('发现便携标记或程序内的数据目录：' + app + '。请先单独备份并核对数据位置，再继续升级或换回。');
    }
  }
}

function checkInstalledData(root) {
  const work = path.join(root, WORK);
  checkWork(work);
  const prev = path.join(root, PREV);
  if (has(prev) && !fs.lstatSync(prev).isDirectory()) throw new UpgradeError(`上一版的目录异常，请先检查 ${prev}。`);
  checkProgramDirs(root, prev, ...WORK_DIRS.map((name) => path.join(work, name)));
}

/** 用改名换程序，先记账再动手。中途失败或断电，按账本改回去。 */
export function swapIn(root, fresh, { rename = fs.renameSync, rollback = false } = {}) {
  checkProgramDirs(root, path.join(root, PREV), fresh);
  const prev = path.join(root, PREV);
  const incoming = new Set(fs.readdirSync(fresh).filter((name) => !KEEP.has(name)));
  if (!incoming.has('app') || !incoming.has('runtime')) throw new UpgradeError('安装包里没有程序，已停下。', 3);
  const names = [...incoming, ...previousOnly(root, incoming)].sort();
  // had：旧版本来就有的那几件；hadPrev：换之前有没有上上版。恢复时靠这两条分清「还没换到」和「已经放回来」。
  const hadPrev = has(prev);
  const state = { names, had: names.filter((name) => has(path.join(root, name))), hadPrev, rollback };
  if (incoming.has(MANIFEST_NAME)) {
    const manifest = path.join(fresh, MANIFEST_NAME);
    if (!fs.lstatSync(manifest).isFile()) throw new UpgradeError('安装包的文件清单不是普通文件，已停下。', 3);
    state.manifestSHA256 = sha256File(manifest);
  }
  openJournal(root, 'swapping', state);
  try {
    if (rollback) {
      // 交换记录已落盘，可以移除移动记录。旧启动器看到 moving 就会尝试恢复，
      // 即使已经换好，试启动时也会让只读的服务账号去改程序目录。
      fs.rmSync(journalFile(root, 'moving'), { force: true });
      syncDir(path.join(root, WORK));
    }
    if (hadPrev) rename(prev, path.join(root, WORK, 'retired')); // 上上版先挪开，换成了才删
    fs.mkdirSync(prev);
    for (const name of names) {
      const at = path.join(root, name);
      if (name === ENTRY && has(at)) keepCopy(at, path.join(prev, name)); // 新的直接盖上去，中间没有空档
      else if (has(at)) rename(at, path.join(prev, name));
      if (incoming.has(name)) rename(path.join(fresh, name), at);
    }
    syncDir(prev);
    setPhase(root, 'swapping', 'swapped');
  } catch (e) {
    restore(root);
    throw new UpgradeError(`换程序时出错，已恢复原样：${e.message}`);
  }
}

// 早期版本只交换 app 和 runtime。换完 app 就中断时，旧 runtime 仍在原位，新的一份还在暂存。
function legacyPartialUndo(root, journal) {
  if (journal.phase !== 'undo' || journal.rollback || journal.hadPrev) return false;
  if (![journal.names, journal.had].every((names) => names.length === 2 && names[0] === 'app' && names[1] === 'runtime')) return false;
  const prev = path.join(root, PREV);
  const fresh = path.join(root, WORK, 'new');
  const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
  const only = (dir, name) => stat(dir)?.isDirectory() && fs.readdirSync(dir).length === 1 && has(path.join(dir, name));
  if (!only(prev, 'app') || !only(fresh, 'runtime') || has(path.join(root, MANIFEST_NAME)) || has(path.join(root, WORK, 'retired'))) return false;
  // 没有清单可以核对，逐层确认两份程序的入口都是普通文件，不经过目录链接。
  const entry = (dir, ...parts) => {
    const file = parts.pop();
    for (const name of parts) {
      dir = path.join(dir, name);
      if (!stat(dir)?.isDirectory()) return false;
    }
    const info = stat(path.join(dir, file));
    return info?.isFile() && info.size > 0;
  };
  return [prev, root].every((dir) => entry(dir, 'app', 'scripts', 'posix-launcher.mjs'))
    && [root, fresh].every((dir) => entry(dir, 'runtime', 'node', 'bin', 'node'));
}

/** 准备恢复时先分清各份备份。有冲突就保留现场，不能把没认出来的旧版当作暂存文件删掉。 */
function checkRecovery(root, journal) {
  const work = path.join(root, WORK);
  const prev = path.join(root, PREV);
  const saved = has(prev);
  const retired = has(path.join(work, 'retired'));
  const failed = has(path.join(work, 'failed'));
  const fail = () => { throw new UpgradeError('上次升级的记录与备份位置不符，请保留程序，先检查 _upgrade-prev 和 .owlagent-upgrade。'); };
  if (journal.phase === 'moving' && saved === has(path.join(work, 'new'))) fail();
  if (journal.phase === 'swapping' && journal.hadPrev && !saved && !retired) fail();
  if (journal.phase === 'swapped' || journal.phase === 'undo') {
    if (!saved || (journal.hadPrev && !retired)) fail();
    // 已着手恢复时，一部分旧文件可能已经归位。开始恢复前，旧版应全部在备份里。
    if (!failed && journal.had.some((name) => !has(path.join(prev, name))) && !legacyPartialUndo(root, journal)) fail();
  }
  if (journal.phase === 'settle' && !saved && (journal.rollback ? !failed : journal.hadPrev && !retired)) fail();
}

/** 旧版仍整份留在备份里时，先确认它能换回。已有一部分归位时只能按账本接着恢复。 */
function checkFallback(root, journal) {
  if (!['swapped', 'undo'].includes(journal.phase) || has(path.join(root, WORK, 'failed'))) return;
  if (!journal.had.includes(MANIFEST_NAME)) return; // 早期版本没有清单
  const prev = path.join(root, PREV);
  if (!matchesProgram(prev, journal.had)) {
    throw new UpgradeError('升级前的程序备份与清单不符，未继续恢复。请保留程序和升级记录，先核对 _upgrade-prev。');
  }
}

/** 按账本恢复旧程序。恢复到一半又断了电，再执行一次会接着做完；没有账本就什么都不做。 */
export function restore(root) {
  checkInstalledData(root);
  const journal = readJournal(root);
  if (!journal) return false;
  checkRecovery(root, journal);
  checkFallback(root, journal);
  const work = path.join(root, WORK);
  const prev = path.join(root, PREV);
  const fresh = path.join(work, 'new');
  const failed = path.join(work, 'failed');
  const retired = path.join(work, 'retired');
  if (journal.phase === 'moving') {
    if (!has(prev) && has(fresh)) fs.renameSync(fresh, prev);
    closeJournal(root);
    return true;
  }
  if (journal.phase !== 'settle') {
    // 有上上版却还没挪开：一个文件都没换。这时 _upgrade-prev 里是上上版，绝不能拿来当「刚挪出去的那一版」。
    if (journal.hadPrev && !has(retired)) { closeJournal(root); return true; }
    fs.mkdirSync(failed, { recursive: true });
    const aside = (name) => {
      fs.rmSync(path.join(failed, name), { recursive: true, force: true });
      fs.renameSync(path.join(root, name), path.join(failed, name));
    };
    for (const name of [...journal.names].reverse()) {
      const at = path.join(root, name);
      const old = path.join(prev, name);
      if (journal.had.includes(name)) {
        if (!has(old)) continue; // 还没换到它，或者已经放回来了
        if (name === ENTRY && has(at)) keepCopy(at, path.join(failed, name));
        else if (has(at)) aside(name);
        fs.renameSync(old, at);
        fs.rmSync(old, { force: true }); // 两边是同一个文件的硬链接时，改名什么都不做，旧的还在
      } else if (has(at) && !has(path.join(fresh, name))) aside(name); // 旧版没有、这次新带来的
    }
    // 换回上一版没换成：换上去过的那几件在 failed，没轮到的还在 new，合到一起才是完整的一版。
    if (journal.rollback && has(fresh)) for (const name of fs.readdirSync(fresh)) fs.renameSync(path.join(fresh, name), path.join(failed, name));
    setPhase(root, journal.phase, 'settle');
  }
  const back = journal.rollback ? failed : retired;
  if (has(back)) {
    fs.rmSync(prev, { recursive: true, force: true });
    fs.renameSync(back, prev);
  } else if (!journal.rollback && !journal.hadPrev) fs.rmSync(prev, { recursive: true, force: true });
  closeJournal(root);
  return true;
}

/** 两份程序是不是同一个安装包装出来的：清单里有每个文件的摘要，逐字相同才算。只比版本号不行，同一次编译可以打出不同的包。 */
function samePackage(a, b) {
  try { return readManifest(a).size > 0 && fs.readFileSync(path.join(a, MANIFEST_NAME)).equals(fs.readFileSync(path.join(b, MANIFEST_NAME))); } catch { return false; }
}

/**
 * 新程序已经能用，收起账本。同一个安装包又装了一遍时，刚换下来的和正在用的一模一样，留着没用：
 * 换成之前留着的那一版，否则再也换不回去。返回 true＝换了。
 * 先收账本再改名：账本停在 swapped 时，启动脚本认定 _upgrade-prev 里是完整的、刚换下来的那版，这一点不能破。
 * 收了账本以后断电，照常用新程序启动，再靠 stale 和 retired 接着做完。这时 OwlAgent 在运行，只改名、不删东西。
 */
function finish(root) {
  checkInstalledData(root);
  const work = path.join(root, WORK);
  const prev = path.join(root, PREV);
  const [retired, stale] = ['retired', 'stale'].map((name) => path.join(work, name));
  closeJournal(root);
  syncDir(work);
  if (!has(path.join(retired, 'app'))) return false;
  if (samePackage(root, prev) && !samePackage(root, retired)) fs.renameSync(prev, stale);
  if (has(prev) || !has(stale)) return false;
  fs.renameSync(retired, prev);
  return true;
}

/** 删掉工作目录。先删里面的升级记录：目录万一删不掉，以后每次启动不能再照着旧记录去改停止标记。 */
function dropWork(work) {
  checkWork(work);
  fs.rmSync(path.join(work, 'pid'), { force: true });
  fs.rmSync(work, { recursive: true, force: true });
}

// ---------- 上次升级半路断了 ----------

// 只核对随版本轮换的程序。用户额外存放的目录、数据、证书都不遍历。
function matchesProgram(dir, names, digest) {
  const manifest = path.join(dir, MANIFEST_NAME);
  if (!fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) return false;
  if (digest && sha256File(manifest) !== digest) return false;
  const program = new Set(names);
  const skip = (rel) => kept(rel) || !program.has(rel.split('/')[0]);
  return verifyManifest(dir, { skip, extra: false }).length === 0;
}

/** 仅在换好后意外中断时核对文件、权限和链接。平时启动不做整包校验。 */
function intact(root, journal) {
  for (const rel of ['app/scripts/posix-launcher.mjs', 'runtime/node/bin/node']) {
    try { if (!fs.statSync(path.join(root, rel)).size) return false; }
    catch (e) { if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(e.code)) return false; throw e; }
  }
  // 旧账本没有摘要。换回没有清单的早期版本时，names 可能仍含换下来的那份清单。
  if (!has(path.join(root, MANIFEST_NAME))) {
    return !journal.manifestSHA256 && (journal.rollback || !journal.names.includes(MANIFEST_NAME));
  }
  return matchesProgram(root, journal.names, journal.manifestSHA256);
}

/** 停在这个阶段的程序要不要换回旧版：没换完的都要；全换好了的，文件完整就留着用。 */
function halfway(root, journal) {
  if (!journal) return false;
  checkRecovery(root, journal);
  const undo = journal.phase !== 'swapped' || has(path.join(root, WORK, 'failed')) || !intact(root, journal);
  if (undo) checkFallback(root, journal);
  return undo;
}

/** 供原包菜单只读预检。实际恢复前会重新查进程、账本和文件。 */
export function inspectRecovery(root) {
  const left = leftover(root);
  if (!left) return null;
  if (left.busy) throw new UpgradeError('另一个升级正在进行，请等它结束。');
  checkInstalledData(root);
  const journal = readJournal(root);
  return journal ? { ...journal, undo: halfway(root, journal) } : null;
}

/** 上次升级留下的东西，没有就返回 null。busy：升级其实还在进行，这是它的进程号。last：升级前是什么样子。 */
function leftover(root) {
  const work = path.join(root, WORK);
  if (!has(work)) return null;
  let text = '';
  let last = {};
  try { text = fs.readFileSync(path.join(work, 'pid'), 'utf8'); } catch { /* 上次还没写就断了 */ }
  try { last = { ...JSON.parse(text) }; } catch { /* 没有别的线索，只恢复程序 */ }
  return { work, busy: holder(text, RUNNERS), last };
}

/** 这一份有没有在运行，端口有没有被占着。判据在 launcher-state.mjs；它给不出结果时返回 null。 */
function occupied(root, data, port) {
  const r = spawnSync(process.execPath, [path.join(root, 'app/scripts/launcher-state.mjs')], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, OWLAGENT_APP_DATA: data, OWLAGENT_PORT: String(port) } });
  if (r.error) return true; // 超时：不确定就当成在运行，不动它
  const state = /^(HOT|STARTING|COLD) (-?\d+) /m.exec(r.stdout);
  return state ? `${state[1]} ${state[2]}` !== 'COLD 0' : null;
}

/**
 * 启动之前，收拾上次升级半路断电（或被强行结束）留下的样子：
 *   · 程序没换完、或者换上去的文件是空的：换回旧版；
 *   · 停止标记恢复成升级前的样子。升级自己写的那个不收走，无人值守的机器重启后就一直不起来。
 * 启动器和监督器都要调它：登录项、crontab 和用户服务直接起它们，不经过 owlagent.sh。
 * 升级还在进行、或者这一份正在运行时，什么都不动。
 * starting：systemd 正要启动服务。这时它一定没在运行，也不能在这里停它；停止标记归服务账号管，不碰。
 * 返回 true＝程序换回了旧版。调用方自己还是换掉的那一版，要用安装目录里现在的程序重新来过。
 */
export function settleInterrupted(root, { data = '', port = 0, starting = false } = {}) {
  const left = leftover(root);
  if (!left || left.busy || (!starting && serverMarked(root))) return false;
  checkInstalledData(root);
  const undo = halfway(root, readJournal(root));
  // 判断程序自己都跑不出结果，又确实有文件坏了：断过电，没有东西在运行。
  if (!starting && (occupied(root, data, port) ?? !undo)) return false;
  let done = true;
  if (undo) restore(root);
  else try { finish(root); } catch { done = false; } // 旧版没归位不耽误启动，东西都留着，下次再做
  const { flagged } = left.last;
  const flag = path.join(data, 'backend.stop');
  if (!starting && flagged === false) fs.rmSync(flag, { force: true });
  if (!starting && flagged === true && !has(flag)) { fs.mkdirSync(data, { recursive: true }); fs.writeFileSync(flag, 'stop'); }
  try { if (done) dropWork(left.work); else fs.rmSync(path.join(left.work, 'pid'), { force: true }); } catch { /* 清不掉不耽误启动，下次升级时再清 */ }
  return undo;
}

/** 用户自己下了启动或停止的命令：从这时起以他说的为准，升级前有没有停止标记不再作数。 */
export function forgetInterruption(root) {
  const left = leftover(root);
  if (!left || left.busy) return;
  try { fs.rmSync(path.join(left.work, 'pid'), { force: true }); } catch { /* 没有权限动安装目录 */ }
}

// ---------- 停止、启动、确认 ----------

/** 系统里的 owlagent 服务是不是从这个目录启动的。 */
function unitLauncher(root, unitFile) {
  let lines;
  try { lines = fs.readFileSync(unitFile, 'utf8').split('\n'); } catch (e) { return e.code === 'ENOENT' ? false : null; }
  const entry = root + '/owlagent.sh';
  const escaped = entry.replace(/[\\%$]/g, (c) => c + c);
  const choices = [entry, escaped, '"' + escaped.replace(/"/g, '\\"') + '"', "'" + escaped.replace(/'/g, "\\'") + "'"];
  let uncertain = false;
  for (const line of lines) {
    const command = /^\s*ExecStart\s*=\s*(.+)$/.exec(line)?.[1].replace(/^[-+!:@]+/, '');
    if (!command) continue;
    // 兼容旧单元中没有加引号的安装路径。其他写法按参数整体比较，不能只看路径结尾。
    if (choices.some((file) => command === file || (command.startsWith(file) && /\s/.test(command[file.length])))) return true;
    const args = command.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+/g);
    const at = args?.findIndex((arg) => choices.includes(arg)) ?? -1;
    if (at < 0) continue;
    // 脚本可以交给 shell 或 env、nice 等执行。陌生命令仅把它当作参数时，不能贸然停服务或覆盖程序。
    const wrapper = (arg) => /^(?:(?:ba|da|z|k)?sh|env|nice|ionice|nohup|setsid|stdbuf|taskset)$/.test(path.posix.basename(unquote(arg)));
    if (wrapper(args[0]) && args.slice(1, at).every((arg) => /^(?:-|[A-Za-z_]\w*=|\d+$)/.test(arg) || wrapper(arg))) return true;
    uncertain = true;
  }
  return uncertain ? null : false;
}

export function managedBySystemd(root, unitFile = UNIT) {
  return unitLauncher(root, unitFile) === true;
}

/** 有没有云服务器安装的标记。有它才有 owlagentctl 可用；用户自己写的服务单元没有这个标记，照常用 owlagent.sh。 */
export const serverMarked = (root) => has(path.join(root, SERVER_MARK));

/** 升级时的启动和停止要不要交给 systemd：云服务器安装，或者用户自己写了从这里启动的 owlagent 服务。 */
export const serverInstall = (root, unitFile = UNIT) => serverMarked(root) || managedBySystemd(root, unitFile);

/** 运行服务的账号。 */
export function serviceAccount(unitFile = UNIT) {
  try { return /^[ \t]*User[ \t]*=[ \t]*(\S+)/m.exec(fs.readFileSync(unitFile, 'utf8'))?.[1] || ''; } catch { return ''; }
}

// 设置文件路径和文件中的值都可能用引号包住空格。只去掉成对的外层引号。
const unquote = (text) => text.replace(/^(["'])(.*)\1$/, '$2');

function readServerEnv(file) {
  const env = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
      if (m) env[m[1]] = unquote(m[2].trim());
    }
  } catch { /* 用缺省值 */ }
  return env;
}

/** 服务单元里直接写的设置，和它指的设置文件。用户自己写的单元，端口和数据目录多半只写在这里。 */
function readUnitEnv(unitFile) {
  let text = '';
  try { text = fs.readFileSync(unitFile, 'utf8'); } catch { return {}; }
  const env = {};
  for (const [, line] of text.matchAll(/^[ \t]*Environment[ \t]*=[ \t]*(.*)$/gm)) {
    for (const [, , key, value, bare, rest] of line.matchAll(/(["'])([A-Z_]+)=(.*?)\1|([A-Z_]+)=(\S*)/g)) env[key || bare] = key ? value : rest;
  }
  for (const [, file] of text.matchAll(/^[ \t]*EnvironmentFile[ \t]*=[ \t]*-?(.+)$/gm)) Object.assign(env, readServerEnv(unquote(file.trim())));
  return env;
}

/** 停止命令自己最多等 10 分钟让任务写完，再加上强制结束和收尾的时间。 */
const STOP_WAIT_MS = 13 * 60_000;

/** 起一个命令并等它结束。detached：不和终端共用进程组，按 Ctrl+C 不会把它半路打断。show：输出直接给用户看。 */
export function call(command, args, { cwd, env = process.env, timeout = 180_000, show = false } = {}) {
  return new Promise((resolve) => {
    const out = show ? 'inherit' : 'pipe';
    let child;
    // 程序文件是空的这类情形，spawn 会当场抛错，不走 error 事件。
    try { child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', out, out] }); } catch (e) { resolve({ ok: false, text: e.message }); return; }
    let text = '';
    let late = '';
    const timer = setTimeout(() => { late = `等了 ${Math.round(timeout / 60_000)} 分钟还没有结束`; child.kill('SIGKILL'); }, timeout);
    for (const stream of [child.stdout, child.stderr]) stream?.setEncoding('utf8').on('data', (part) => { text += part; });
    const done = (ok, extra = '') => { clearTimeout(timer); resolve({ ok, text: [text.trim(), extra || late].filter(Boolean).join('\n') }); };
    child.on('error', (e) => done(false, e.message));
    child.on('close', (code) => done(code === 0 && !late));
  });
}

/**
 * 停止、启动、停止标记，桌面版和系统服务两套做法。
 * 停止标记（backend.stop）＝「上次是人工停止的」：看护、开机自启和系统服务见到它都不会启动。
 * unit、serverEnv 供测试传入。
 */
export function serviceControl(root, { unit = UNIT, serverEnv = SERVER_ENV, recoveryData } = {}) {
  const env = { ...process.env };
  // 升级别处的安装时，不能带着自己这份的位置去调它的启动器。
  if (root !== SELF_ROOT) for (const key of ['OWLAGENT_HOME', 'OWLAGENT_APP_DATA', 'OWLAGENT_AGENT_DATA', 'OWLAGENT_FRONTEND_DIST', 'OWLAGENT_PYTHON']) delete env[key];
  const run = (command, args, options) => call(command, args, { cwd: root, env, ...options });
  const managed = unitLauncher(root, unit);
  if (managed === null) throw new UpgradeError('无法确认系统服务是否使用这份程序，请检查 owlagent.service 的权限和启动命令。');
  const server = (managed || serverMarked(root)) ? { ...readUnitEnv(unit), ...readServerEnv(serverEnv) } : null;
  if (recoveryData !== undefined) {
    if (server || !path.isAbsolute(recoveryData)) throw new UpgradeError('请只为桌面版恢复指定数据目录的绝对路径。', 2);
    const target = fs.realpathSync(recoveryData);
    const relative = path.relative(fs.realpathSync(root), target);
    if (!fs.statSync(target).isDirectory() || !relative ||
        (!path.isAbsolute(relative) && !['..', 'data'].includes(relative.split(path.sep)[0]))) {
      throw new UpgradeError('恢复使用的数据目录必须位于顶层 data 内或安装目录之外。', 2);
    }
    env.OWLAGENT_APP_DATA = target;
  }
  const port = Number((server || env).OWLAGENT_PORT) || 8787;
  const data = (server || env).OWLAGENT_APP_DATA || path.join(root, 'data', 'app');
  const flag = path.join(data, 'backend.stop');
  const node = path.join(root, 'runtime/node/bin/node');
  /** 端口上应答的是不是这一份安装（判据在 launcher-state.mjs）。 */
  const mine = async () => /^HOT /m.test((await run(node, [path.join(root, 'app/scripts/launcher-state.mjs')], { env: { ...env, OWLAGENT_APP_DATA: data, OWLAGENT_PORT: String(port) }, timeout: 20_000 })).text);
  const common = { ready: (version, ms) => waitReady(port, version, ms, mine), flagged: () => has(flag), health: () => requestLocalJson(port, '/api/health') };
  if (server) {
    if (!managed) throw new UpgradeError(`这里装的是系统服务，但系统里没有指向 ${root} 的 owlagent 服务。请先运行 sudo ${root}/app/deploy/linux/uninstall-server.sh（数据会保留），再用新安装包重新安装。`, 2);
    // 数据目录归服务账号，动里面的文件一律换成它的身份，不用管理员身份去写。
    const account = serviceAccount(unit); // 用户自己写的单元可能没写账号，那就是用管理员身份运行的
    const setFlag = (on) => {
      const [command, ...args] = [...(account ? ['runuser', '-u', account, '--'] : []), ...(on ? ['touch'] : ['rm', '-f']), flag];
      return run(command, args);
    };
    const start = async () => {
      if (has(flag)) await setFlag(false); // 标记还在时 systemd 会跳过启动，命令却照样返回成功
      await run('systemctl', ['reset-failed', 'owlagent.service', 'owlagent-https.service']);
      const result = await run('systemctl', ['start', 'owlagent.service']);
      if (!result.ok) return result;
      if ((await run('systemctl', ['is-active', 'owlagent.service'])).text === 'inactive') return { ok: false, text: 'systemd 没有启动 owlagent 服务，原因请看 systemctl status owlagent.service' };
      if ((await run('systemctl', ['is-enabled', '--quiet', 'owlagent-https.service'])).ok) await run('systemctl', ['start', 'owlagent-https.service']);
      return result;
    };
    return {
      ...common, setFlag, start,
      waits: false,
      startHint: `重启这台机器后它会自动启动，现在就要启动请运行：sudo ${serverMarked(root) ? 'owlagentctl start' : 'systemctl start owlagent.service'}`,
      running: async () => (await run('systemctl', ['is-active', '--quiet', 'owlagent.service'])).ok,
      stop: () => run('systemctl', ['stop', 'owlagent.service']),
      resume: start, // 停到一半没停成：请 systemd 把它拉回来
    };
  }
  // 每次都用安装目录里当下的启动器：换过程序之后就是新版的。
  const launcher = (args, options) => run(node, [path.join(root, 'app/scripts/posix-launcher.mjs'), ...args], options);
  return {
    ...common,
    startHint: `开机自启也不会启动它，直到你运行："${root}/owlagent.sh" start`,
    setFlag: (on) => (on ? fs.writeFileSync(flag, 'stop') : fs.rmSync(flag, { force: true })),
    running: async () => /"state"\s*:\s*"(?:HOT|STARTING)"/.test((await launcher(['status', '--json'])).text),
    stop: () => launcher(['stop'], { timeout: STOP_WAIT_MS, show: true }),
    start: () => launcher(['start', '--no-open']),
  };
}

/** 启动、关停、升级共用本机 JSON 接口。只收 HTTP 200，限制整个请求的时间和大小，不跟随重定向。 */
export function requestLocalJson(port, route, { timeout = 3000, payload, token } = {}) {
  return new Promise((resolve) => {
    const request = http.request({ host: '127.0.0.1', port, path: route, agent: false,
      ...(payload ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Guard-Token': token } } : {}),
    }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        // 明确拒绝关停时不能当成没有响应，再改用强制停止。
        return resolve(payload && [401, 403].includes(response.statusCode) ? { ok: false } : null);
      }
      let body = '', bytes = 0;
      response.setEncoding('utf8');
      response.on('data', (part) => {
        bytes += Buffer.byteLength(part);
        if (bytes > 1_048_576) { request.destroy(); resolve(null); return; }
        body += part;
      });
      response.on('error', () => resolve(null));
      response.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    const timer = setTimeout(() => request.destroy(), timeout);
    request.on('close', () => { clearTimeout(timer); resolve(null); });
    request.on('error', () => resolve(null));
    request.end(payload);
  });
}

/** 等到服务可用，并且确认应答的是这一份安装（mine）、跑的就是指定那一版。 */
export async function waitReady(port, version, timeoutMs = 120_000, mine = async () => true) {
  const deadline = Date.now() + timeoutMs;
  const expected = timestamp(version?.builtAt);
  let seen = '';
  while (Date.now() < deadline) {
    const health = await requestLocalJson(port, '/api/health');
    if (health?.product === 'OwlAgent' && health.ready === true) {
      // 同一提交可能反复构建，导出源码也可能没有提交号。安装包写了的字段都要核对。
      const running = await requestLocalJson(port, '/api/version');
      if ((version?.commit && !running?.commit) || (version?.builtAt && !running?.buildAt)) seen = `没能核实端口 ${port} 上的版本`;
      else if (version?.commit && running.commit !== version.commit) seen = `端口 ${port} 上运行的是另一个版本（${running.commit}）`;
      else if (version?.builtAt && (expected === null || timestamp(running.buildAt) !== expected)) seen = `端口 ${port} 上运行的是另一次构建（${running.buildAt}）`;
      else if (await mine()) return '';
      else seen = `端口 ${port} 上应答的是另一份 OwlAgent，不是这里装的这一份`;
    } else if (health) seen = `端口 ${port} 上的服务还没准备好`;
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(1000, remaining)));
  }
  return seen || `${Math.round(timeoutMs / 1000)} 秒内没有启动成功`;
}

/**
 * 现在停下会打断哪些活。对话、流程、定时任务（busy）启动器会等它们写完，系统服务等不了那么久（waits 为 false）；
 * 导出、整理、恢复（background）两边都不等。旧版后台不报 background，不能当成没有，只提醒一句。
 * @returns {{ cuts: string, unsure: string }}
 */
export function pendingWork(health, waits = true) {
  if (health?.product !== 'OwlAgent') return { cuts: '', unsure: '' };
  const cuts = [
    !waits && health.busy > 0 && `手上有 ${health.busy} 个任务在做`,
    health.background > 0 && '后台还有导出、整理或恢复在做',
  ].filter(Boolean).join('，');
  return { cuts, unsure: health.background === undefined ? '正在用的这一版说不清后台有没有导出、整理或恢复在做，如果有，停下时会被中断。' : '' };
}

/** 在终端里问一句，答 y 才算同意；按 Ctrl+C 算不同意。不是终端（脚本、定时任务）就没人可问，照旧往下做。 */
function agreed(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return true;
  return new Promise((resolve) => {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    terminal.on('close', () => resolve(false));
    terminal.question(question, (answer) => { resolve(/^y(es)?$/i.test(answer.trim())); terminal.close(); });
  });
}

// ---------- 主流程 ----------

/** 把停止标记恢复成升级前的样子。写不了只提醒，不影响升级的结论。 */
async function alignFlag(service, flagged) {
  try {
    if (typeof flagged !== 'boolean' || service.flagged() === flagged) return;
    const done = await service.setFlag(flagged);
    if (done && !done.ok) throw new Error(done.text);
  } catch (e) { say(`没能恢复停止标记：${e.message}`); }
}

/**
 * 占住安装目录。上次升级中途断了的，先把程序和停止标记恢复好。
 * 返回值的 wasRunning 表示上次升级之前 OwlAgent 在运行，现在却是停着的，收尾时要记得启动回来。
 */
async function lock(root, service) {
  const work = path.join(root, WORK);
  const left = leftover(root);
  if (left) {
    if (left.busy) throw new UpgradeError(`另一个升级正在进行（进程 ${left.busy}），请等它结束。`);
    const journal = readJournal(root);
    if (halfway(root, journal)) {
      if (journal.phase === 'undo' || await service.running()) {
        const halted = await service.stop();
        if (!halted.ok) throw new UpgradeError(`上次升级要换回旧版，但 OwlAgent 还是停不下来：${halted.text.slice(-400) || '原因见上面的提示'}`);
      }
      restore(root);
      say('上次升级没有完成，已经恢复成升级前的程序。');
    } else {
      try { finish(root); }
      catch (e) { throw new UpgradeError(`上次留下的旧版没能放回 ${path.join(root, PREV)}：${e.message}。正在用的程序没有改动，请用安装时的账号重新运行。`); }
    }
    await alignFlag(service, left.last.flagged);
    try { dropWork(work); }
    catch (e) { throw new UpgradeError(`上次升级留下的 ${work} 删不掉：${e.message}。正在用的程序没有改动。请先手动删掉这个目录再升级，里面有别的账号的文件时要加 sudo。`); }
  }
  fs.mkdirSync(work);
  writeDurable(path.join(work, 'pid'), ownRecord());
  return { work, wasRunning: left?.last.wasRunning === true };
}

/**
 * @param {{ source?: string, root?: string, allowDowngrade?: boolean, start?: boolean, rollback?: boolean, recover?: boolean, recoveryData?: string, starting?: boolean, control?: object, readyTimeoutMs?: number, host?: object, ask?: (question: string) => boolean | Promise<boolean> }} opts
 *   control、host、readyTimeoutMs、ask 供测试传入。
 */
export async function upgrade({ source, root = SELF_ROOT, allowDowngrade = false, start = true, rollback = false, recover = false, recoveryData, starting = false, control, readyTimeoutMs, host, ask = agreed }) {
  root = fs.realpathSync(root);
  if (/\.app\/Contents\/Resources$/.test(root)) {
    throw new UpgradeError('macOS 上请先点菜单栏图标选「退出」，再打开新的安装包，把 OwlAgent 拖进「应用程序」文件夹替换。数据会保留。', 2);
  }
  // 上次换到一半断了电时，程序可能缺一块：有账本就算是安装目录，先恢复再说。
  const interrupted = readJournal(root);
  if (!interrupted && !(has(path.join(root, 'app', 'scripts')) && has(path.join(root, 'runtime', 'node', 'bin', 'node')))) {
    throw new UpgradeError(`${root} 不是 OwlAgent 的安装目录。在源码目录里请直接更新源码。`, 2);
  }
  if (!control && !recover && process.getuid() !== 0 && serverInstall(root)) {
    throw new UpgradeError(`这里装的是系统服务，请用 sudo ${serverMarked(root) ? 'owlagentctl' : `"${path.join(root, ENTRY)}"`} upgrade <新安装包>。`, 2);
  }
  try { fs.accessSync(root, fs.constants.W_OK); } catch { throw new UpgradeError(`对 ${root} 没有写权限，请用安装时的账号运行。`); }
  if (process.getuid() === 0 && !serverInstall(root) && fs.statSync(has(path.join(root, 'app')) ? path.join(root, 'app') : root).uid !== 0) {
    throw new UpgradeError('这是桌面版，请用安装时的账号运行，不要加 sudo。', 2);
  }
  if (starting) {
    if (settleInterrupted(root, { starting })) say('上次升级没有完成，已经恢复成升级前的程序。');
    return null;
  }
  if (!recover || has(path.join(root, WORK))) checkInstalledData(root);
  const service = control || serviceControl(root, { recoveryData });
  const { work, wasRunning: owed } = await lock(root, service);
  let flagged; // 升级前有没有停止标记。没走到停止那一步就不用管
  let wasRunning = owed;
  let stopped = false;
  let swapped = false;
  let keepFlag = false;
  let unplaced = false; // 升级成了，只是之前留着的那版还没归位：它还在工作目录里，不能清
  try {
    if (recover) { say(interrupted ? '程序已经恢复完整。' : '没有需要恢复的升级。'); return null; }
    // 上次也可能在停止之前或启动之后断开。只有现在确实停着，才需要在检查失败时补启动。
    if (owed) stopped = !await service.running();
    const prev = path.join(root, PREV);
    if (rollback && !has(path.join(prev, 'app'))) throw new UpgradeError('没有可以换回的旧版本。', 2);
    const current = checkedVersion(root, '当前版本');
    if (!rollback) say('正在检查新安装包……');
    // 换回上一版时先只看它的版本，等 OwlAgent 停下来再挪动它：那是唯一的一份旧版。
    let fresh = rollback ? prev : unpack(path.resolve(source), root, work);
    const next = checkedVersion(fresh, rollback ? '上一版' : '新安装包');
    checkProgramDirs(fresh);
    const reason = unfit(next, host);
    if (reason) throw new UpgradeError(`${reason}没有做任何改动。`, 3);
    if (rollback && has(path.join(fresh, MANIFEST_NAME))) {
      const problems = verifyManifest(fresh, { skip: kept, extra: false });
      if (problems.length) throw new UpgradeError(`上一版与文件清单不符，共 ${problems.length} 处问题，未换回。\n  ${problems.slice(0, 8).join('\n  ')}\n请保留现有程序和备份，核对原包。`, 3);
    }
    if (!rollback) {
      const problems = verifyManifest(fresh, { skip: kept });
      if (problems.length) throw new UpgradeError(`安装包不完整，共 ${problems.length} 处问题，没有做任何改动：\n  ${problems.slice(0, 8).join('\n  ')}\n请重新下载后再试。`, 3);
      if (!allowDowngrade && isDowngrade(current, next)) {
        throw new UpgradeError(`这个安装包是 ${label(next)}，比正在用的 ${label(current)} 旧。没有做任何改动。确实要装旧版，请加 --allow-downgrade。`);
      }
      const owner = fs.statSync(path.join(root, 'app'));
      matchOwner(fresh, owner.uid, owner.gid);
      // 趁 OwlAgent 还在运行就把新程序落到盘上：改名换上去之后再断电，就不会剩下一批空文件。
      try { flushTree(fresh); } catch (e) { throw new UpgradeError(`新程序没能写到磁盘上：${e.message}。没有做任何改动，请检查磁盘后再试。`); }
    }

    wasRunning = await service.running() || owed;
    flagged = service.flagged();
    // 先记下升级前的样子再停：中途断电的话，下次照这份记录恢复。
    writeDurable(path.join(work, 'pid'), ownRecord({ wasRunning, flagged }));
    const { cuts, unsure } = pendingWork(wasRunning ? await service.health?.() : null, service.waits);
    if (unsure) say(unsure);
    if (cuts) {
      say(`${cuts}，现在停下会中断它们，建议做完再来。`);
      if (!await ask('输入 y 继续，直接回车就先不动：')) throw new UpgradeError('已取消，没有做任何改动。');
    }
    say('正在停止 OwlAgent……');
    const halted = await service.stop();
    if (!halted.ok) {
      // 关停请求多半已经送到了，它做完手上的任务照样会退出。撤掉停止标记，看护会再把它拉起来。
      await alignFlag(service, flagged);
      if (wasRunning) await service.resume?.();
      throw new UpgradeError(`OwlAgent 没有停下来，这次没有升级，程序没有改动。${halted.text.slice(-600) || '原因见上面的提示。'}${wasRunning ? '\n它可能会在手上的任务结束后自己重新启动一次；过后没有起来的话，请手动启动。' : ''}`);
    }
    stopped = true;
    checkInstalledData(root);
    if (rollback) {
      openJournal(root, 'moving', { rollback });
      fresh = path.join(work, 'new');
      fs.renameSync(prev, fresh);
    }
    say(`正在换上 ${label(next)}……`);
    swapIn(root, fresh, { rollback });
    swapped = true;
    let stopError = '';
    if (start) {
      say('正在启动并检查……');
      const begun = await service.start();
      const trouble = begun.ok ? await service.ready(next, readyTimeoutMs) : begun.text.trim().slice(-600) || '启动命令执行失败，没有返回错误信息。';
      if (trouble) throw new UpgradeError(`新版本没有启动成功：${trouble}`);
      if (!wasRunning) {
        const again = await service.stop();
        if (!again.ok) stopError = again.text.trim().slice(-400) || '原因见上面的提示';
      }
    }
    swapped = false;
    stopped = false;
    let same = false;
    try { same = finish(root); } catch (e) { unplaced = true; say(`之前留着的那版没能放回 ${prev}：${e.message}。不影响使用，下次启动或升级时会接着做。`); }
    keepFlag = !start && wasRunning; // 用户要求换好后别启动：桌面版的停止标记留着，免得几分钟后又被自启拉起来
    // 验收通过后程序已换好。没能恢复原来的停止状态要报错，但不能趁服务仍在运行换文件。
    if (stopError) throw new UpgradeError(`程序已更新，但未能恢复升级前的停止状态：${stopError}。请检查服务状态，必要时手动停止。`);
    say(`升级完成：${label(current)} → ${label(next)}。`);
    if (!wasRunning) say('升级前 OwlAgent 没有在运行，现在保持停止。');
    else if (!start) say(`已按要求没有启动，OwlAgent 现在是停止的。${service.startHint}`);
    if (!unplaced) say(`${same ? `装的还是同一版。之前留着的 ${label(readVersion(prev))} 还` : '旧程序留'}在 ${prev}，确认没问题后可以删掉。数据没有改动。`);
    return { from: current, to: next };
  } catch (error) {
    if (swapped) {
      say('正在换回旧版……');
      const halted = await service.stop();
      if (!halted.ok) {
        setPhase(root, 'swapped', 'undo'); // 账本留着，下次运行会先接着恢复
        throw new UpgradeError(`${error.message}\n新版本停不下来，还没能换回旧版。请停止 OwlAgent 后重新运行一次升级命令，它会先恢复旧版。数据没有改动。`);
      }
    }
    // 验收通过但清账失败时服务可能还在运行，保留账本，不能再回滚。
    if (!unplaced && readJournal(root)) {
      try { restore(root); }
      catch (e) {
        stopped = false;
        throw new UpgradeError(`${error.message}\n旧版还没有恢复完整：${e.message}\n处理好之后重新运行一次升级命令，它会先接着恢复。数据没有改动。`);
      }
      if (swapped) error.message += '\n已经换回升级前的版本，数据没有改动。';
    }
    if (stopped && wasRunning) {
      const back = await service.start();
      const trouble = back.ok ? await service.ready(readVersion(root), readyTimeoutMs) : back.text.trim().slice(-400) || '启动命令执行失败，没有返回错误信息。';
      error.message += trouble ? `\n旧版没有自动启动成功，请手动启动：${trouble}` : '\n旧版已经重新启动。';
    }
    throw error;
  } finally {
    if (!keepFlag) await alignFlag(service, flagged);
    // 账本还在，说明没恢复完：整个工作目录留着，里面有旧版程序。
    try { if (unplaced) fs.rmSync(path.join(work, 'pid'), { force: true }); else if (!readJournal(root)) dropWork(work); } catch { /* 清不掉的临时文件下次升级时再清 */ }
  }
}

export function parseArgs(argv) {
  const opts = {};
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      if (seen.has(arg)) throw new UpgradeError('参数只能指定一次：' + arg, 2);
      seen.add(arg);
    }
    if (arg === '--root') {
      opts.root = argv[++i];
      if (!opts.root || opts.root.startsWith('-')) throw new UpgradeError('--root 后面缺安装目录。', 2);
    }
    else if (arg === '--allow-downgrade') opts.allowDowngrade = true;
    else if (arg === '--no-start') opts.start = false;
    else if (arg === '--rollback') opts.rollback = true;
    else if (arg === '--recover') opts.recover = true;
    else if (arg === '--recover-app-data') {
      opts.recoveryData = argv[++i];
      if (!opts.recoveryData || !path.isAbsolute(opts.recoveryData)) throw new UpgradeError('--recover-app-data 后面需要数据目录的绝对路径。', 2);
    }
    else if (arg === '--starting') opts.recover = opts.starting = true;
    else if (arg.startsWith('-') || opts.source) throw new UpgradeError(`认不出的参数：${arg}`, 2);
    else opts.source = arg;
  }
  // 只允许一个操作，避免把本来要安装的新包默默忽略，转而执行换回或恢复。
  const actions = [opts.source, opts.rollback, seen.has('--recover'), opts.starting];
  if (actions.filter(Boolean).length > 1) throw new UpgradeError('安装新包、换回旧版和恢复中断只能选一个操作。', 2);
  if (opts.recoveryData && (!opts.root || !seen.has('--recover'))) throw new UpgradeError('--recover-app-data 只可与 --recover 和 --root 一起使用。', 2);
  if (!opts.source && !opts.rollback && !opts.recover) throw new UpgradeError('请写上新安装包的位置，例如：upgrade ~/Downloads/OwlAgent-public-linux-x64.tar.gz', 2);
  return opts;
}

/** 供启动器的 upgrade 子命令调用。返回退出码。 */
export async function main(argv) {
  // 换程序时不许被 Ctrl+C 或关终端打断。登记了处理函数，信号就不会直接结束进程。
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => console.error('正在升级，请等它做完。'));
  try { await upgrade(parseArgs(argv)); return 0; }
  catch (e) { console.error(e.message); return e instanceof UpgradeError ? e.code : 1; }
}

if (process.argv[1] && process.argv[1] !== '-' && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
