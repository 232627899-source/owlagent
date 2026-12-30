#!/usr/bin/env node
// macOS / Linux 的可选组件安装器。Windows 发行版使用「一键安装依赖.cmd」。
//
//   node scripts/install-optional.mjs --list            看有哪些组件、装没装、要下载多少
//   node scripts/install-optional.mjs media voice       安装这两个
//   node scripts/install-optional.mjs all               安装本机支持的全部
//   可选：--dry-run 只列出要做什么　--from <文件夹> 先用已下载的文件，缺件时仍可能联网　--target <组件目录>
//         --force 已装好的也重装　--json 与 --list 同用，给程序读　--yes 不问直接装
//   给不能上网的电脑准备：在能上网的电脑上（什么系统都行）
//     node scripts/install-optional.mjs voice --fetch <文件夹> --platform linux-x64
//   把文件夹拷过去，再 node scripts/install-optional.mjs voice --from <文件夹>
//
// 装在程序目录之外（OWLAGENT_COMPONENTS_DIR，缺省在应用数据目录旁边的 components）：不需要管理员权限，不改系统，
// 升级 OwlAgent 不受影响，整个文件夹删掉就是卸载。
// 每个文件都核对大小和 SHA-256；断了再跑一次会接着下；全部备齐、试运行通过后才换上去，中途失败原来的组件原样保留。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SafeWriter, extractDeb, extractTarFile, extractZip } from './archive-read.mjs';
import { holder, ownRecord } from './process-mark.mjs';
import { layoutEnv } from './supervisor-policy.mjs';

const PROGRAM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORDER = ['media', 'office', 'browser', 'voice', 'chat', 'animation', 'promo'];
const STALL_MS = 60_000;

export class InstallError extends Error {}
const fail = (message) => { throw new InstallError(message); };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const entry = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
export const loadSources = () => readJson(path.join(PROGRAM_ROOT, 'scripts', 'optional-sources.json'));
const moduleNames = () => readJson(path.join(PROGRAM_ROOT, 'engine', 'owlagent_engine', 'tool_locations.json')).modules;
const mb = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

// ── 这台机器 ────────────────────────────────────────────────────────────────

/** 平台键；不支持的直接说清楚。facts 只给测试用。 */
export function platformKey(facts = {}) {
  const platform = facts.platform ?? process.platform;
  const arch = facts.arch ?? process.arch;
  if (platform === 'win32') fail('Windows 请完整解压 OwlAgent-public-windows-dependencies.zip，运行「一键安装依赖.cmd」。源码中的同一入口为 scripts/windows-setup/Install-Dependencies.cmd。');
  if (!['darwin', 'linux'].includes(platform) || !['arm64', 'x64'].includes(arch)) fail(`没有适合这台机器的组件（${platform} ${arch}）。支持 macOS 和 Linux 的 arm64、x64。`);
  return `${platform}-${arch}`;
}

const older = (have, need) => {
  const [a, b] = [have, need].map((v) => String(v).split('.').map(Number));
  return a[0] < b[0] || (a[0] === b[0] && (a[1] || 0) < (b[1] || 0));
};

/** 系统版本够不够；不够返回说明，够返回空串。 */
export function systemProblem(need, facts = {}) {
  const platform = facts.platform ?? process.platform;
  if (platform === 'linux') {
    const glibc = 'glibc' in facts ? facts.glibc : process.report.getReport().header.glibcVersionRuntime;
    if (!glibc) return '这个 Linux 用的是 musl（例如 Alpine），官方组件都是给 glibc 系统做的，装上也运行不了。请换用 Debian、Ubuntu、Fedora 这类发行版，或自己安装系统里的对应软件。';
    if (older(glibc, need.glibc)) return `系统的 glibc 是 ${glibc}，这个组件至少要 ${need.glibc}。请升级系统，或自己安装系统里的对应软件。`;
  } else if (need.macos) {
    const version = 'macos' in facts ? facts.macos : spawnSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).stdout?.trim();
    if (version && older(version, need.macos)) return `系统是 macOS ${version}，至少要 ${need.macos}。`;
  }
  return '';
}

function componentTarget(value) {
  const home = value === '~' || value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'));
  return path.resolve(home ? os.homedir() + value.slice(1) : value);
}

/** 组件装到哪：与后端、引擎同一口径。手动在终端里跑时没有环境变量，按安装布局推出来。 */
export function componentsDir(env = process.env) {
  if (env.OWLAGENT_COMPONENTS_DIR?.trim()) return componentTarget(env.OWLAGENT_COMPONENTS_DIR.trim());
  const { env: defaults } = layoutEnv({
    root: PROGRAM_ROOT, home: os.homedir(), platform: process.platform, env,
    exists: fs.existsSync, stat: fs.statSync, join: path.join, dirname: path.dirname, basename: path.basename,
  });
  return path.join(path.dirname(path.resolve(env.OWLAGENT_APP_DATA || defaults.OWLAGENT_APP_DATA)), 'components');
}

function findPython() {
  const places = [process.env.OWLAGENT_PYTHON, path.join(PROGRAM_ROOT, '..', 'runtime', 'python', 'bin', 'python3'),
    path.join(PROGRAM_ROOT, 'engine', '.venv', 'bin', 'python'), '/usr/bin/python3', '/usr/local/bin/python3'];
  return places.find((file) => file && fs.existsSync(file)) || '';
}

// ── 组件清单 ────────────────────────────────────────────────────────────────

const forPlatform = (value, key) => (Array.isArray(value) ? value : value?.[key.split('-')[0]] ?? []);

/** 一个组件在这个平台上要做的事；不支持自动安装的返回 { unsupported: 原因 }。 */
export function planModule(sources, id, key, info = moduleNames()) {
  const name = info[id]?.name ?? id;
  const spec = sources.modules[id];
  const steps = spec?.steps[key];
  if (!steps) {
    const reason = spec?.unsupported?.[key] || info[id]?.manual || '没有可靠的官方来源';
    return { id, name, unsupported: reason.replaceAll('{components}', componentsDir()) };
  }
  const files = steps.filter((step) => step.file).map((step) => ({ id: step.file, ...sources.files[step.file] }));
  const pip = steps.filter((step) => step.pip).map((step) => sources.pip[step.pip]);
  const signature = crypto.createHash('sha256').update(JSON.stringify([steps, files.map((file) => file.sha256), pip.map((item) => item.requirements)])).digest('hex');
  return {
    id, name, version: spec.version, license: spec.license, steps, files, signature, places: spec.places,
    need: forPlatform(spec.need, key), checks: forPlatform(spec.try, key),
    downloadBytes: files.reduce((sum, file) => sum + file.bytes, 0) + pip.reduce((sum, item) => sum + item.downloadBytes, 0),
    unpackedBytes: spec.unpackedBytes, minimum: spec.minimum?.[key],
  };
}

const recordFile = (target) => path.join(target, 'installed.json');
function readRecord(target) {
  const file = recordFile(target);
  const info = entry(file);
  if (!info) return {};
  if (info.isFile() && info.nlink === 1) {
    try {
      const data = readJson(file);
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch { /* 不能把损坏的记录当成第一次安装，覆盖其他组件的信息 */ }
  }
  return fail('组件安装记录 installed.json 无法核对，请保留文件和组件目录并检查。');
}
const hasFile = (file) => { try { const stat = fs.statSync(file); return stat.isFile() && stat.size > 0; } catch { return false; } };

/** installed＝装好且是这一版；outdated＝装过但版本不同；broken＝记录在、文件缺；missing＝没装。 */
export function moduleState(plan, target) {
  const record = readRecord(target)[plan.id];
  const complete = plan.need.every((rel) => hasFile(path.join(target, rel)));
  if (!record) return complete ? 'manual' : 'missing';
  if (!complete) return 'broken';
  return record.signature === plan.signature ? 'installed' : 'outdated';
}

// ── 下载 ────────────────────────────────────────────────────────────────────

async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest('hex');
}

const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };

function addresses(spec, mirrors) {
  const extra = Object.entries(mirrors ?? {}).flatMap(([prefix, list]) =>
    spec.urls.filter((url) => url.startsWith(prefix)).flatMap((url) => list.map((mirror) => mirror + url.slice(prefix.length))));
  return [...spec.urls, ...extra];
}

// 等待网络时，分片可能被用户或另一次下载换掉。此时换地址重试仍会误写同一路径。
class PartChanged extends InstallError {
  constructor() { super('下载分片已经变化，请核对缓存目录。'); }
}
function partInfo(file) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n)) throw new PartChanged();
  return info;
}
function checkPart(expected, actual, written = false) {
  if (expected?.dev !== actual?.dev || expected?.ino !== actual?.ino || expected?.size !== actual?.size
      || (!written && (expected?.mtimeNs !== actual?.mtimeNs || expected?.ctimeNs !== actual?.ctimeNs))) throw new PartChanged();
}

/** 从一个地址下载到 part（接着已有的部分）。成功返回；换地址或重来由调用方决定。 */
async function downloadOnce(url, part, spec, tick) {
  let expected = partInfo(part);
  let written = false;
  const have = Number(expected?.size ?? 0n);
  const stop = new AbortController();
  let timer = setTimeout(() => stop.abort(), STALL_MS);
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), STALL_MS); };
  try {
    const response = await fetch(url, { signal: stop.signal, headers: { 'User-Agent': 'OwlAgent-Optional/1', ...(have ? { Range: `bytes=${have}-` } : {}) } });
    if (response.status === 416) { // 已有的部分比对方的文件还长，或对方换过文件：从头来
      await response.body?.cancel();
      checkPart(expected, partInfo(part));
      fs.rmSync(part, { force: true });
      expected = undefined;
      fail('接不上已下载的部分，改为重新下载');
    }
    const resumed = response.status === 206 && Number(/bytes (\d+)-/.exec(response.headers.get('content-range') || '')?.[1]) === have;
    if (response.status !== 200 && !resumed) {
      await response.body?.cancel();
      fail(`服务器返回 ${response.status}`);
    }
    const total = Number(response.headers.get('content-length')) + (resumed ? have : 0);
    if (total && total !== spec.bytes && !response.headers.get('content-encoding')) {
      await response.body?.cancel();
      fail(`文件大小与登记的不一样（登记 ${spec.bytes}，对方 ${total}）`);
    }
    // 等待响应时分片可能已被替换。先打开并核对，再决定是否截断。
    const flags = fs.constants;
    const create = expected ? 0 : flags.O_CREAT | flags.O_EXCL;
    const out = fs.openSync(part, flags.O_WRONLY | create | (flags.O_NOFOLLOW ?? 0) | (resumed ? flags.O_APPEND : 0));
    let got = resumed ? have : 0;
    try {
      const info = fs.fstatSync(out, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n) throw new PartChanged();
      if (expected) checkPart(expected, info);
      written = true;
      if (!resumed) fs.ftruncateSync(out);
      for await (const chunk of response.body) {
        alive();
        if (fs.writeSync(out, chunk) !== chunk.length) fail('下载分片未写完整');
        got += chunk.length;
        tick(got);
        if (got > spec.bytes) fail('收到的内容比登记的长');
      }
    } finally {
      try { if (written) expected = fs.fstatSync(out, { bigint: true }); } finally { fs.closeSync(out); }
    }
    if (got < spec.bytes) fail('连接中途断开');
  } catch (error) {
    if (error instanceof PartChanged) { stop.abort(); throw error; }
    if (stop.signal.aborted) fail(`${STALL_MS / 1000}秒没有收到数据`);
    stop.abort();
    const cause = error.cause?.code || error.cause?.message;
    fail(cause && error.message === 'fetch failed' ? `连不上（${cause}）` : error.message);
  } finally {
    clearTimeout(timer);
    checkPart(expected, partInfo(part), written);
  }
}

/**
 * 取到一个核对过的文件。先看离线文件夹，再看上次下好的和已经装着的，最后联网。
 * own＝在组件目录里（可以直接建硬链接，省一份空间）；离线文件夹里的是用户的，只复制、不动它。
 */
export async function obtain(spec, { cache, from, installed = '', mirrors, log, progress = () => {} }) {
  fs.mkdirSync(cache, { recursive: true });
  const ready = path.join(cache, `${spec.sha256.slice(0, 12)}-${spec.name}`);
  const part = `${ready}.part`;
  if (!entry(cache)?.isDirectory() || entry(ready)?.isFile() === false) fail('下载目录或缓存文件异常，请先检查。');
  const partial = partInfo(part);
  const good = async (file) => sizeOf(file) === spec.bytes && (await sha256(file)) === spec.sha256;
  const goodPart = async () => {
    const info = partInfo(part);
    if (!info || info.size !== BigInt(spec.bytes)) return false;
    const ok = (await sha256(part)) === spec.sha256;
    checkPart(info, partInfo(part));
    return ok;
  };
  if (from) {
    const names = [spec.name, ...spec.urls.map((url) => decodeURIComponent(path.posix.basename(new URL(url).pathname)))];
    for (const name of new Set(names)) {
      const local = path.join(from, name);
      if (!fs.existsSync(local)) continue;
      if (await good(local)) return { file: local, own: false };
      log(`  ${name} 与登记的大小或摘要不符，不使用`);
    }
  }
  for (const file of [ready, installed]) if (file && (await good(file))) return { file, own: true };
  checkPart(partial, partInfo(part));
  fs.rmSync(ready, { force: true });
  const reasons = [];
  const urls = addresses(spec, mirrors);
  for (let round = 0; round < 2; round += 1) {
    for (const url of urls) {
      if (sizeOf(part) >= spec.bytes && !(await goodPart())) fs.rmSync(part, { force: true });
      if (!(await goodPart())) {
        try {
          await downloadOnce(url, part, spec, (got) => progress(got, spec.bytes));
        } catch (error) {
          if (error instanceof PartChanged) throw error;
          reasons.push(`${new URL(url).host}：${error.message}`);
          continue;
        }
        if (!(await goodPart())) {
          fs.rmSync(part, { force: true });
          reasons.push(`${new URL(url).host}：内容的 SHA-256 与登记的不符，已丢弃`);
          continue;
        }
      }
      if (entry(ready)) fail('下载过程中出现同名缓存，请先备份并检查下载目录。');
      fs.renameSync(part, ready);
      return { file: ready, own: true };
    }
  }
  return fail(`${spec.name} 没有下载成功。\n    ${[...new Set(reasons)].join('\n    ')}\n  网络不通时：在别的电脑下载 ${spec.urls[0]}\n  放进一个文件夹，再加 --from <那个文件夹> 重新运行。已下载的部分会保留，重新运行会接着下。`);
}

// ── 解包到暂存目录 ──────────────────────────────────────────────────────────

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 900_000, maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.error) fail(`${path.basename(command)} 没有跑起来：${result.error.message}`);
  if (result.status !== 0) fail(`${path.basename(command)} 失败（退出码 ${result.status ?? result.signal}）：${String(result.stderr || result.stdout || '').trim().slice(-1500)}`);
  return result.stdout;
}

/** 只要某几个文件（pick：包内路径 → 新名字），或只要某一个文件夹（keep / root）。 */
function writerFor(step, to) {
  let map = null;
  if (step.pick) map = (rel, isDir) => (isDir ? '' : step.pick[rel] || '');
  if (step.keep) map = (rel) => (rel === step.keep || rel.startsWith(`${step.keep}/`) ? rel : '');
  if (step.root) map = (rel) => (rel.startsWith(`${step.root}/`) ? rel.slice(step.root.length + 1) : '');
  return new SafeWriter(to, { strip: step.strip || 0, map });
}

async function unpackDebs(file, step, to, { python, scratch }) {
  // 一个 tar.gz 里装着几十个 deb：逐个取出来解，不安装到系统。只要程序目录，桌面图标那些不要。
  const writer = writerFor(step, to);
  await extractTarFile(file, null, {
    kind: 'gz',
    onEntry: async ({ name, body }) => {
      if (!name.endsWith('.deb')) { for await (const chunk of body) void chunk; return; }
      const deb = path.join(scratch, 'one.deb');
      const out = await fs.promises.open(deb, 'w');
      try { for await (const chunk of body) await out.writeFile(chunk); } finally { await out.close(); }
      await extractDeb(deb, writer, { python });
      fs.rmSync(deb);
    },
  });
  if (!writer.files) fail(`${path.basename(file)} 里没有找到 ${step.root}`);
}

function unpackDmg(file, step, to, { scratch }) {
  const mount = path.join(scratch, 'dmg');
  fs.mkdirSync(mount, { recursive: true });
  run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, file], { input: 'Y\n' });
  try {
    if (!fs.existsSync(path.join(mount, step.app))) fail(`安装镜像里没有 ${step.app}`);
    fs.mkdirSync(to, { recursive: true });
    run('/usr/bin/ditto', [path.join(mount, step.app), path.join(to, step.app)]); // ditto 会保留签名，普通复制不一定
  } finally {
    spawnSync('/usr/bin/hdiutil', ['detach', mount, '-force'], { timeout: 60_000 });
  }
}

function installPip(step, to, sources, { from, scratch }) {
  const python = path.join(to, 'bin', 'python3');
  const list = path.join(scratch, 'requirements.txt');
  fs.writeFileSync(list, `${sources.pip[step.pip].requirements.join('\n')}\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PYTHON|VIRTUAL_ENV|CONDA)/i.test(name)));
  const wheels = from && fs.readdirSync(from).some((name) => name.endsWith('.whl')) ? ['--no-index', '--find-links', path.resolve(from)] : [];
  run(python, ['-I', '-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '--no-input', '--no-deps', '--no-compile',
    '--only-binary', ':all:', '--require-hashes', '--cache-dir', path.join(scratch, 'pip'), ...wheels, '-r', list], { env });
}

async function stageModule(plan, stage, sources, context) {
  const { log } = context;
  for (const step of plan.steps) {
    const to = path.join(stage, step.to);
    if (step.program) {
      const from = path.join(PROGRAM_ROOT, step.program);
      if (!fs.existsSync(from)) { log(`  程序目录里没有 ${step.program}，跳过`); continue; }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      continue;
    }
    if (step.pip) {
      log('  安装依赖库…');
      installPip(step, to, sources, context);
      continue;
    }
    const { file, own } = context.obtained.get(step.file);
    if (!step.unpack) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (own) fs.linkSync(file, to);
      else fs.copyFileSync(file, to);
      continue;
    }
    log(`  解开 ${path.basename(file)}`);
    if (step.unpack === 'zip') await extractZip(file, writerFor(step, to));
    else if (step.unpack.startsWith('tar.')) await extractTarFile(file, writerFor(step, to), { kind: step.unpack.slice(4), python: context.python });
    else if (step.unpack === 'debs') await unpackDebs(file, step, to, context);
    else if (step.unpack === 'dmg') unpackDmg(file, step, to, context);
    else fail(`不认识的安装包格式：${step.unpack}`);
  }
}

/** Linux 上缺系统库是最常见的失败：把缺的那几个名字找出来。 */
function missingLibraries(file) {
  if (process.platform !== 'linux') return [];
  const folder = path.dirname(file);
  const binaries = [file, ...['soffice.bin', 'oosplash'].map((name) => path.join(folder, name))].filter((item) => fs.existsSync(item));
  const text = binaries.map((item) => spawnSync('ldd', [item], { encoding: 'utf8', timeout: 20_000 }).stdout || '').join('\n');
  return [...new Set([...text.matchAll(/^\s*(\S+) => not found/gm)].map((row) => row[1]))];
}

/**
 * 一条能照抄的装库命令，浏览器和文档转换都够用。包名在 Debian 13、Ubuntu 20.04、Rocky 8 上真装过。
 * 不按缺的文件逐个报包名：同一个库在各版本里包名不一样（libasound2 后来叫 libasound2t64），这几个包会带上对的那个。
 */
export function libraryCommand(has = (name) => ['/usr/bin', '/bin'].some((dir) => fs.existsSync(path.join(dir, name)))) {
  if (has('apt-get')) return 'sudo apt-get install libnss3 libgtk-3-0 libgbm1 libasound2-plugins';
  if (has('dnf')) return 'sudo dnf install nss gtk3 mesa-libgbm alsa-lib';
  return '';
}

function verifyStage(plan, stage) {
  for (const rel of plan.need) if (!hasFile(path.join(stage, rel))) fail(`解包后缺少 ${rel}，安装包的内容和登记的不一样`);
  for (const [exe, ...args] of plan.checks) {
    const file = path.join(stage, exe);
    const result = spawnSync(file, args, { encoding: 'utf8', timeout: 120_000, cwd: path.dirname(file), env: { ...process.env, SAL_USE_VCLPLUGIN: 'svp' } });
    if (result.status === 0) continue;
    const libraries = missingLibraries(file);
    const why = libraries.length
      ? `这台 Linux 缺少系统库：${libraries.join('、')}。${libraryCommand() ? `请先在终端运行这条命令，再重试：${libraryCommand()}` : '请先用系统的软件管理工具装上，再重试'}`
      : String(result.error?.message || result.stderr || result.stdout || `退出码 ${result.status ?? result.signal}`).trim().slice(-600);
    fail(`${plan.name}装好后试运行没有通过：${why}`);
  }
}

// ── 换上去：要么全换，要么都不换 ─────────────────────────────────────────────

const journalFile = (target) => path.join(target, '.install-journal.json');
export const INSTALL_JOURNAL_FORMAT = 2;

// 改名保留文件编号。启动恢复时借此区分本次换入的目录和用户另行放入的同名目录。
function identity(file, record = false) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.ino === 0n || (record ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory())) {
    fail('安装恢复记录涉及无法核对的文件或目录，请先备份并检查。');
  }
  const id = stat.dev + ':' + stat.ino;
  return record ? id + ':' + crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : id;
}

// 组件路径中的任意一级都不能经由链接指向另一个目录。
function ordinaryPlace(root, rel) {
  let dir = root;
  if (!entry(dir)?.isDirectory()) return false;
  for (const name of rel.split('/')) {
    if (!name || name === '.' || name === '..' || name.includes('\\')) return false;
    dir = path.join(dir, name);
    if (entry(dir)?.isDirectory() === false) return false;
  }
  return true;
}

// 只认上次安装锁或恢复记录指明的暂存，不按文件名前缀批量删除。
function pendingStage(target, pid, places) {
  if (!pid) return;
  const stage = path.join(target, `.staging-${pid}`);
  const root = entry(stage);
  if (!root) return;
  const bad = () => fail('上次安装的暂存目录中有无法核对的内容，请先备份并检查。');
  if (!root.isDirectory()) bad();
  for (const name of fs.readdirSync(stage)) {
    const file = path.join(stage, name);
    if (name === 'installed.json') { readRecord(stage); continue; }
    if (!entry(file)?.isDirectory()) bad();
    if (name === '.tmp') {
      for (const item of fs.readdirSync(file)) {
        const sub = path.join(file, item);
        const info = entry(sub);
        if (item === 'pip' && info?.isDirectory()) continue;
        if (item === 'dmg' && info?.isDirectory() && !fs.readdirSync(sub).length) continue;
        if (['one.deb', 'requirements.txt'].includes(item) && info?.isFile() && info.nlink === 1) continue;
        bad();
      }
    } else if (!places.includes(name)) {
      if (!places.some((rel) => rel.startsWith(name + '/'))) bad();
      for (const child of fs.readdirSync(file)) {
        if (!places.includes(name + '/' + child) || !entry(path.join(file, child))?.isDirectory()) bad();
      }
    }
  }
  return stage;
}

function pendingInstall(target, sources, previousPid, recoveryPid) {
  const file = journalFile(target);
  const info = entry(file);
  const groups = Object.values(sources.modules).map((m) => m.places ?? []);
  for (const id of [previousPid, recoveryPid]) {
    if (id !== undefined && (!Number.isInteger(id) || id <= 0 || id > 0x7fffffff)) fail('安装锁中的恢复记录不完整，请先核对。');
  }
  let pid = previousPid;
  let moves = [];
  let committed = false;
  if (info) {
    const bad = () => fail('安装恢复记录无法核对，请保留备份和组件目录并检查。');
    if (!info.isFile() || info.nlink !== 1) bad();
    let state;
    try { state = readJson(file); moves = state.moves; } catch { bad(); }
    if (!Array.isArray(moves) || !moves.length || typeof moves[0]?.backup !== 'string') bad();
    const places = groups.find((rels) => rels.length === moves.length && rels.every((rel, i) => moves[i]?.place === path.join(target, rel)));
    pid = Number(/^\.old-([1-9]\d*)-0$/.exec(path.basename(moves[0].backup))?.[1]);
    if (!places || !Number.isSafeInteger(pid) || pid > 0x7fffffff || (previousPid && previousPid !== pid && recoveryPid !== pid)) bad();
    const stage = path.join(target, `.staging-${pid}`);
    if (entry(stage)?.isDirectory() === false) bad();
    if (state.format === INSTALL_JOURNAL_FORMAT) {
      // installed.json 最后一次改名是提交点。提交后只收尾，绝不能用旧目录搭配新记录。
      const valid = (value) => value === null || (typeof value === 'string' && /^\d+:\d+:[a-f0-9]{64}$/.test(value));
      if (!valid(state.before) || !valid(state.after) || (state.after && state.after === state.before)) bad();
      const current = identity(recordFile(target), true);
      const next = identity(recordFile(stage), true);
      committed = !!state.after && current === state.after;
      if (committed && next) bad();
      if (!committed && (current !== state.before || (next && next !== state.after))) bad();
    } else if (Object.keys(state).some((key) => key !== 'moves')
      || moves.some((m) => Object.keys(m).some((key) => !['place', 'staged', 'backup'].includes(key)))) bad();
    for (const [i, rel] of places.entries()) {
      const { place, staged, backup, original, incoming } = moves[i];
      if (backup !== path.join(target, `.old-${pid}-${i}`) || staged !== path.join(stage, rel) || !ordinaryPlace(target, rel)) bad();
      const old = entry(backup);
      if (old && (!old.isDirectory() || !entry(path.dirname(place))?.isDirectory())) bad();
      if (state.format !== INSTALL_JOURNAL_FORMAT) continue;
      if (entry(stage) && !ordinaryPlace(stage, rel)) bad();
      const at = identity(place);
      const waiting = identity(staged);
      if (!incoming || incoming === original || (waiting && waiting !== incoming) || (old && identity(backup) !== original)) bad();
      if (committed) {
        if (at !== incoming || waiting) bad();
      } else if (old || original === null) {
        if (at && (at !== incoming || waiting)) bad();
      } else if (at !== original) bad();
    }
  } else if (recoveryPid && entry(path.join(target, `.staging-${recoveryPid}`))) {
    if (previousPid !== recoveryPid && previousPid && entry(path.join(target, `.staging-${previousPid}`))) fail('发现两份未清理的安装暂存，请先备份并核对。');
    pid = recoveryPid;
  }
  const stage = pendingStage(target, pid, groups.flat());
  return { file, info, stage, moves, committed, pid };
}

/** 给一键安装入口做只读预检。真正恢复仍由 install 在取得锁后重新校验。 */
export function inspectRecovery(target, sources = loadSources(), previousPid, recoveryPid) {
  if (!entry(target)?.isDirectory()) fail('请先核对组件目录。');
  if (entry(`${recordFile(target)}.new`)) fail('组件目录中有尚未提交的 installed.json.new，请先备份并检查。');
  readRecord(target);
  const { info, stage, committed, pid } = pendingInstall(target, sources, previousPid, recoveryPid);
  return { journal: !!info, staged: !!stage, committed, pid };
}

/** 先核对全部条目，再恢复。记录损坏、移位或与本次清单不符时，保留现场。 */
export function recover(target, log = () => {}, sources = loadSources(), previousPid) {
  const { file, info, stage, moves, committed } = pendingInstall(target, sources, previousPid);
  for (const { place, backup, original } of moves) {
    if (committed) { fs.rmSync(backup, { recursive: true, force: true }); continue; }
    if (original === null) { fs.rmSync(place, { recursive: true, force: true }); continue; }
    if (!entry(backup)) continue;
    fs.rmSync(place, { recursive: true, force: true });
    fs.renameSync(backup, place);
  }
  if (stage) fs.rmSync(stage, { recursive: true, force: true });
  if (info) {
    fs.rmSync(file);
    log(committed ? '上次安装已完成，已清理该次安装的暂存。' : '上次安装在最后一步被打断，已恢复成安装前的样子。');
  }
}

export function swapIn(places, stage, target, commit = () => {}) {
  const moves = places.map((rel, i) => ({ place: path.join(target, rel), staged: path.join(stage, rel), backup: path.join(target, `.old-${process.pid}-${i}`) }));
  if (moves.some(({ backup }) => entry(backup))) fail('同名安装备份已存在，请先备份并检查组件目录。');
  if (places.some((rel) => !ordinaryPlace(target, rel) || !ordinaryPlace(stage, rel))) fail('组件路径包含链接或非目录，未执行替换。');
  for (const move of moves) {
    move.original = identity(move.place);
    move.incoming = identity(move.staged);
    if (!move.incoming) fail('没有找到完整的待安装目录。');
  }
  const before = identity(recordFile(target), true);
  const after = identity(recordFile(stage), true);
  fs.writeFileSync(journalFile(target), JSON.stringify({ format: INSTALL_JOURNAL_FORMAT, before, after, moves }), { flag: 'wx', flush: true });
  const done = [];
  try {
    for (const move of moves) {
      fs.mkdirSync(path.dirname(move.place), { recursive: true });
      if (fs.existsSync(move.place)) fs.renameSync(move.place, move.backup);
      done.push(move);
      fs.renameSync(move.staged, move.place);
    }
    commit();
  } catch (error) {
    for (const move of done.reverse()) {
      fs.rmSync(move.place, { recursive: true, force: true });
      if (fs.existsSync(move.backup)) fs.renameSync(move.backup, move.place);
    }
    fs.rmSync(journalFile(target), { force: true });
    throw error;
  }
  for (const move of moves) fs.rmSync(move.backup, { recursive: true, force: true });
  fs.rmSync(journalFile(target), { force: true });
}

/** 同一个组件目录同一时间只许一个安装程序。持锁的进程不在了、或者它的号码已经被别的程序用上，就接管。 */
function lock(target, sources) {
  const file = path.join(target, '.install.lock');
  let previousPid;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = ownRecord(previousPid ? { recovering: previousPid } : {});
    try {
      fs.writeFileSync(file, token, { flag: 'wx' });
      return { previousPid, unlock: () => {
        if (entry(file)?.isFile() && fs.readFileSync(file, 'utf8') === token) fs.rmSync(file, { force: true });
      } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = entry(file);
      if (!info?.isFile() || info.nlink !== 1) fail('安装锁不是独立的普通文件，请先检查。');
      const raw = fs.readFileSync(file, 'utf8');
      let record;
      try { record = JSON.parse(raw); } catch { fail('安装锁格式异常，请先检查。'); }
      const pid = typeof record === 'number' ? record : record?.pid;
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || (typeof record === 'object' && typeof record.mark !== 'string')) fail('安装锁格式异常，请先检查。');
      const same = pid === process.pid && record?.mark === JSON.parse(token).mark;
      const owner = same ? process.pid : holder(raw, /(?:install-optional|posix-launcher)\.mjs/);
      if (owner) fail(`另一个安装程序正在运行（进程 ${owner}），请等它结束。`);
      // 记录有疑点时，连旧锁也要保留，避免下次失去核对暂存所需的进程号。
      previousPid = pendingInstall(target, sources, pid, record?.recovering).pid;
      fs.rmSync(file, { force: true });
    }
  }
  return fail('拿不到安装锁，请稍后再试。');
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

function sourceProblem(from, target) {
  if (!from) return '';
  try {
    const source = fs.realpathSync.native(from);
    if (fs.statSync(source).isDirectory()) {
      fs.accessSync(source, fs.constants.R_OK | fs.constants.X_OK);
      if (!entry(target)) return '';
      const rel = path.relative(fs.realpathSync.native(target), source);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return '';
      return '请将下载资源放在组件目录之外，再指定 --from。';
    }
  } catch { /* 无法核实目录时，不要把本地安装误变成联网下载。 */ }
  return '资源目录不可读，请在 --from 后指定一个可读的文件夹。';
}

// 换入时会替换整个目录。调用者可能绕过菜单，下载期间也可能有新文件加入。
function checkReplacement(plan, target) {
  const records = readRecord(target);
  const registered = Object.hasOwn(records, plan.id);
  const signature = records[plan.id]?.signature;
  if (registered && (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature))) {
    fail('组件安装记录 installed.json 中的条目无法核对，请先备份并检查。');
  }
  for (const rel of plan.places) {
    if (!ordinaryPlace(target, rel)) fail('组件路径包含链接或非目录，未执行替换。');
    const dir = path.join(target, rel);
    if (!registered && entry(dir) && fs.readdirSync(dir).length) {
      fail(`未登记的组件目录中已有文件，请先备份并移出：${dir}`);
    }
  }
}

/** 安装若干组件。一个失败不影响其余的；返回每个的结果。 */
export async function install(ids, { target, from = '', force = false, sources = loadSources(), key = platformKey(), info, log = console.log, progress } = {}) {
  const issue = sourceProblem(from, target);
  if (issue) fail(issue);
  fs.mkdirSync(target, { recursive: true });
  if (!entry(target)?.isDirectory()) fail('组件目录不能是链接或普通文件。');
  if (entry(`${recordFile(target)}.new`)) fail('组件目录中有尚未提交的 installed.json.new，请先备份并检查。');
  readRecord(target);
  const { unlock, previousPid } = lock(target, sources);
  const results = [];
  const cache = path.join(target, '.downloads');
  try {
    recover(target, log, sources, previousPid);
    for (const id of ids) {
      const plan = planModule(sources, id, key, info);
      if (plan.unsupported) { results.push({ id, ok: false, message: plan.unsupported }); log(`\n【${plan.name}】不支持自动安装：${plan.unsupported}`); continue; }
      const state = moduleState(plan, target);
      if (state === 'installed' && !force) { results.push({ id, ok: true, message: '已是这一版' }); log(`\n【${plan.name}】已经装好（${plan.version}）`); continue; }
      log(`\n【${plan.name}】${plan.version}`);
      const stage = path.join(target, `.staging-${process.pid}`);
      const scratch = path.join(stage, '.tmp');
      if (entry(stage)) fail('同名暂存目录已存在，请先备份并检查组件目录。');
      let created = false;
      try {
        checkReplacement(plan, target);
        const problem = systemProblem({ ...sources.minimum, ...plan.minimum });
        if (problem) fail(problem);
        const { bavail, bsize } = fs.statfsSync(target);
        const need = plan.downloadBytes + plan.unpackedBytes;
        if (bavail * bsize < need) fail(`磁盘空间不够：需要约 ${mb(need)}，${target} 所在的盘只剩 ${mb(bavail * bsize)}。`);
        fs.mkdirSync(stage);
        created = true;
        fs.mkdirSync(scratch);
        const obtained = new Map();
        for (const [i, file] of plan.files.entries()) {
          log(`  下载 ${i + 1}/${plan.files.length}　${file.name}（${mb(file.bytes)}）`);
          const raw = plan.steps.find((step) => step.file === file.id && !step.unpack);
          obtained.set(file.id, await obtain(file, { cache, from, installed: raw && path.join(target, raw.to), mirrors: sources.mirrors, log, progress }));
        }
        await stageModule(plan, stage, sources, { log, from, scratch, obtained, python: findPython() });
        log('  试运行…');
        verifyStage(plan, stage);
        fs.rmSync(scratch, { recursive: true, force: true });
        checkReplacement(plan, target);
        const record = { ...readRecord(target), [id]: { version: plan.version, signature: plan.signature, installedAt: new Date().toISOString() } };
        fs.writeFileSync(recordFile(stage), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', flush: true });
        swapIn(plan.places, stage, target, () => fs.renameSync(recordFile(stage), recordFile(target)));
        // 装好了才删下载的安装包：没装上时留着，解决问题后重试不用再下一遍
        for (const { file, own } of obtained.values()) if (own && path.dirname(file) === cache) fs.rmSync(file, { force: true });
        log('  完成');
        results.push({ id, ok: true, message: '安装完成' });
      } catch (error) {
        if (entry(journalFile(target))) fail('安装尚未完成收尾，请保留当前文件和备份，排除问题后重新运行。' + error.message);
        if (!(error instanceof InstallError) && !['ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes(error.code) && !/^安装包|^解压|^deb |^不是有效|^zip |xz/.test(error.message)) throw error;
        const message = error.code === 'ENOSPC' ? '磁盘写满了' : ['EACCES', 'EPERM', 'EROFS'].includes(error.code) ? `没有写入权限：${error.path || target}` : error.message;
        log(`  没有装上：${message}`);
        if (state === 'installed' || state === 'outdated') log('  原来装的那一份没有动。');
        results.push({ id, ok: false, message });
      } finally {
        if (created && !entry(journalFile(target))) fs.rmSync(stage, { recursive: true, force: true });
      }
    }
    if (fs.existsSync(cache) && !fs.readdirSync(cache).length) fs.rmdirSync(cache);
  } finally {
    unlock();
  }
  return results;
}

const WHEEL_TAGS = {
  'darwin-arm64': ['macosx_14_0_arm64'],
  'darwin-x64': ['macosx_14_0_x86_64'],
  'linux-x64': ['manylinux_2_28_x86_64', 'manylinux_2_27_x86_64', 'manylinux_2_17_x86_64', 'manylinux2014_x86_64'],
  'linux-arm64': ['manylinux_2_28_aarch64', 'manylinux_2_27_aarch64', 'manylinux_2_17_aarch64', 'manylinux2014_aarch64'],
};

// rename 在同名文件已存在时会覆盖它。优先使用硬链接，文件系统不支持时独占复制。
function saveDownload(ready, destination) {
  try {
    try { fs.linkSync(ready, destination); } catch (error) {
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV', 'EMLINK', 'EINVAL'].includes(error.code)) throw error;
      fs.copyFileSync(ready, destination, fs.constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if (entry(destination)) fail(`下载目录中出现同名文件，请先备份并检查：${destination}`);
    throw error;
  }
  fs.unlinkSync(ready);
}

/** 只下载、不安装：给不能上网的电脑准备一个文件夹，目标系统可以和这台不同。 */
export async function fetchOnly(ids, { dir, key, sources = loadSources(), info, log = console.log, progress } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (!entry(dir)?.isDirectory()) fail('下载目录不能是链接或普通文件。');
  for (const id of ids) {
    const plan = planModule(sources, id, key, info);
    if (plan.unsupported) fail(`【${plan.name}】不支持自动安装：${plan.unsupported}`);
    log(`\n【${plan.name}】${plan.version}（${key}）`);
    for (const file of plan.files) {
      log(`  下载 ${file.name}（${mb(file.bytes)}）`);
      const destination = path.join(dir, file.name);
      const existing = entry(destination);
      if (existing) {
        if (existing.isFile() && existing.size === file.bytes && (await sha256(destination)) === file.sha256) continue;
        fail(`下载目录中已有同名文件，内容或类型不符，请先备份并检查：${destination}`);
      }
      const got = await obtain(file, { cache: dir, from: dir, mirrors: sources.mirrors, log, progress });
      if (got.own) saveDownload(got.file, destination);
    }
    for (const step of plan.steps.filter((item) => item.pip)) {
      const python = findPython();
      if (!python || spawnSync(python, ['-m', 'pip', '--version']).status !== 0) fail('下载依赖库要用到带 pip 的 Python，这台电脑没有找到。请先安装 Python 3。');
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-pip-'));
      try {
        const list = path.join(temp, 'requirements.txt');
        fs.writeFileSync(list, `${sources.pip[step.pip].requirements.join('\n')}\n`, { flag: 'wx' });
        log('  下载依赖库…');
        run(python, ['-m', 'pip', 'download', '--quiet', '--disable-pip-version-check', '--no-deps', '--only-binary', ':all:', '--require-hashes', '--dest', dir,
          '--python-version', '3.12', '--implementation', 'cp', ...['cp312', 'abi3', 'none'].flatMap((abi) => ['--abi', abi]),
          ...WHEEL_TAGS[key].flatMap((tag) => ['--platform', tag]), '-r', list]);
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
  }
}

const STATE_TEXT = { installed: '已安装', outdated: '已安装，有新版', broken: '不完整，请重新安装', manual: '已有自己放的文件', missing: '未安装' };

/** 系统里已经有、程序会直接拿来用的那一份（取后端编译产物里的查找函数，没有编译产物就不显示）。 */
async function systemCopies() {
  const file = path.join(PROGRAM_ROOT, 'apps', 'backend', 'dist', 'media', 'tool-paths.js');
  if (!fs.existsSync(file)) return {};
  try {
    const { findTool } = await import(pathToFileURL(file).href);
    return { media: findTool('ffmpeg'), office: findTool('soffice'), chat: findTool('llama-server') };
  } catch {
    return {};
  }
}

export async function list({ target, sources = loadSources(), key = platformKey(), info = moduleNames() }) {
  const copies = await systemCopies();
  return ORDER.map((id) => {
    const plan = planModule(sources, id, key, info);
    if (plan.unsupported) return { id, name: plan.name, supported: false, reason: plan.unsupported };
    const state = moduleState(plan, target);
    return { id, name: plan.name, supported: true, state, version: plan.version, downloadBytes: plan.downloadBytes, license: plan.license,
      inUse: state === 'missing' && copies[id] ? copies[id] : undefined };
  });
}

function printPlan(plans, target) {
  console.log(`组件目录：${target}`);
  for (const plan of plans) {
    if (plan.unsupported) { console.log(`\n【${plan.name}】不支持自动安装：${plan.unsupported}`); continue; }
    console.log(`\n【${plan.name}】${plan.version}　下载约 ${mb(plan.downloadBytes)}，装好约 ${mb(plan.unpackedBytes)}　许可：${plan.license}`);
    for (const file of plan.files) console.log(`  ${file.name}　${mb(file.bytes)}\n    ${file.urls[0]}\n    SHA-256 ${file.sha256}（${file.digest}）`);
    if (plan.steps.some((step) => step.pip)) console.log('  Python 依赖库：按版本和摘要锁定，从 PyPI 下载');
    console.log(`  装到：${plan.places.map((place) => path.join(target, place)).join('、')}`);
  }
}

function progressBar() {
  let shown = 0;
  const step = process.stdout.isTTY ? 1 : 25; // 输出到日志里时少写几行
  return (got, total) => {
    const percent = Math.floor((got / total) * (100 / step)) * step;
    if (percent === shown) return;
    const next = percent > shown;
    shown = percent;
    if (!next) return; // 换了下一个文件，从头数
    if (process.stdout.isTTY) process.stdout.write(`\r    ${percent}%　${mb(got)} / ${mb(total)}   ${percent === 100 ? '\n' : ''}`);
    else console.log(`    ${percent}%`);
  };
}

const USAGE = `用法：install-optional.mjs [组件…] [选项]
  组件：media 音视频处理　office 文档转换　browser 浏览器　voice 语音合成与识别　chat 离线对话　all 本机支持的全部
  --list [--json]   看有哪些组件、装没装
  --where           只打印组件目录在哪
  --dry-run         只列出要下载什么、装到哪，不动手
  --from <文件夹>   优先使用组件目录之外的本地资源，缺件或校验失败时仍可能联网
  --target <目录>   组件目录，缺省跟着 OwlAgent 的数据目录走
  --force           已登记的也重装，保留未登记的非空目录
  --yes             不问，直接装
  --fetch <文件夹>  只下载不安装，给不能上网的电脑用；加 --platform linux-x64 可以指定目标系统
                    （darwin-arm64、darwin-x64、linux-x64、linux-arm64）
                    不能与 --list、--json、--dry-run 或 --from 同用`;

export async function main(argv) {
  const options = { from: '', target: '', fetch: '', platform: '' };
  const flags = new Set();
  const ids = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--') && Object.hasOwn(options, arg.slice(2))) {
      options[arg.slice(2)] = argv[i += 1] || '';
      if (!options[arg.slice(2)] || options[arg.slice(2)].startsWith('--')) { console.error(`${arg} 后面缺少内容\n\n${USAGE}`); return 2; }
    } else if (['--list', '--json', '--where', '--dry-run', '--force', '--yes', '--help'].includes(arg)) flags.add(arg);
    else if (arg === 'all' || ORDER.includes(arg)) ids.push(arg);
    else { console.error(`不认识的参数：${arg}\n\n${USAGE}`); return 2; }
  }
  if (flags.has('--help')) { console.log(USAGE); return 0; }
  if (flags.has('--where')) { console.log(options.target ? componentTarget(options.target) : componentsDir()); return 0; }
  if (options.fetch && (options.from || ['--dry-run', '--list', '--json'].some((flag) => flags.has(flag)))) {
    console.error('--fetch 不能与 --list、--json、--dry-run 或 --from 同用。未下载任何文件。');
    return 2;
  }
  if (flags.has('--json') && ids.length && !flags.has('--list')) {
    console.error('--json 用于查看状态，请使用 --list --json。');
    return 2;
  }
  if (options.platform && (!options.fetch || !Object.hasOwn(WHEEL_TAGS, options.platform))) {
    console.error(`--platform 只和 --fetch 一起用，可以写：${Object.keys(WHEEL_TAGS).join('、')}\n\n${USAGE}`);
    return 2;
  }
  http.setGlobalProxyFromEnv?.(); // 设了 HTTP_PROXY / HTTPS_PROXY 的照着走
  if (options.fetch) {
    if (!ids.length) { console.error(`要下载哪些组件？\n\n${USAGE}`); return 2; }
    const key = options.platform || platformKey();
    const sources = loadSources();
    const wanted = ORDER.filter((id) => (ids.includes('all') ? !planModule(sources, id, key).unsupported : ids.includes(id)));
    const dir = componentTarget(options.fetch);
    await fetchOnly(wanted, { dir, key, sources, progress: progressBar() });
    console.log(`\n下载好了。把 ${dir} 拷到那台电脑，再运行 install-optional.mjs ${wanted.join(' ')} --from <文件夹>`);
    return 0;
  }
  const key = platformKey();
  const target = options.target ? componentTarget(options.target) : componentsDir();
  if (/\.app\/Contents(?:\/|$)/.test(`${target}/`)) { console.error('组件不能装进应用程序包里（会破坏签名，更新时也会丢）。请换一个文件夹。'); return 2; }
  if (options.from) options.from = componentTarget(options.from);
  const issue = sourceProblem(options.from, target);
  if (issue) { console.error(issue); return 2; }
  if (flags.has('--list') || !ids.length) {
    const rows = await list({ target, key });
    if (flags.has('--json')) { console.log(JSON.stringify({ platform: key, target, modules: rows }, null, 2)); return 0; }
    console.log(`组件目录：${target}\n`);
    for (const row of rows) {
      console.log(row.supported
        ? `  ${row.id.padEnd(10)}${row.name}　${STATE_TEXT[row.state]}（${row.version}，下载约 ${mb(row.downloadBytes)}）${row.inUse ? `　正在用系统里的 ${row.inUse}` : ''}`
        : `  ${row.id.padEnd(10)}${row.name}　暂不支持自动安装：${row.reason}`);
    }
    if (!flags.has('--list')) console.log(`\n${USAGE}`);
    return 0;
  }
  const sources = loadSources();
  const chosen = ids.includes('all') ? ORDER.filter((id) => !planModule(sources, id, key).unsupported) : ORDER.filter((id) => ids.includes(id));
  const plans = chosen.map((id) => planModule(sources, id, key));
  if (flags.has('--dry-run')) { printPlan(plans, target); return 0; }
  const todo = plans.filter((plan) => !plan.unsupported && (flags.has('--force') || moduleState(plan, target) !== 'installed'));
  if (todo.length && !flags.has('--yes') && process.stdin.isTTY && process.stdout.isTTY) {
    console.log(`将安装：${todo.map((plan) => `${plan.name}（下载约 ${mb(plan.downloadBytes)}）`).join('、')}\n装到：${target}`);
    const ask = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await ask.question('继续吗？[Y/n] ')).trim().toLowerCase();
    ask.close();
    if (answer && !['y', 'yes', '是'].includes(answer)) { console.log('没有安装。'); return 0; }
  }
  const results = await install(chosen, { target, from: options.from, force: flags.has('--force'), sources, key, progress: progressBar() });
  const bad = results.filter((row) => !row.ok);
  console.log(bad.length ? `\n${results.length - bad.length} 个装好，${bad.length} 个没有装上。解决后重新运行同一条命令即可，已下载的部分会接着用。` : '\n全部完成。OwlAgent 不用重启，下次用到时会自动找到。');
  return bad.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof InstallError ? error.message : `安装程序出错：${error.stack || error}`);
    process.exitCode = 1;
  });
}
