#!/usr/bin/env node
// OwlAgent macOS / Linux 安装包打包。只用 Node 内置模块和系统自带的 tar、npm；macOS 包另外用到 clang、codesign、hdiutil、iconutil。
// 在一台 Apple 芯片的 Mac 上可以把四个目标都组装出来；在 Linux 上只能打 Linux 包。
//
// 用法：node 发行工具/build-unix.mjs --target <目标|all> [选项]
//   目标：darwin-arm64  darwin-x64  linux-x64  linux-arm64
//   --out <目录>        成品放哪里，缺省 qa_artifacts/unix-release
//   --cache <目录>      下载件和依赖缓存，缺省 qa_artifacts/unix-cache
//   --skip-build        沿用已经编译好的前后端
//   --offline           只用缓存，不联网
//   --keep-stage        留下组装目录（排查用）
//   --stage-only        只组装和自检，不压成安装包
//   --allow-incomplete  缺启动入口（scripts/posix-launcher.mjs、owlagent.sh）时仍然组装，只供开发中试包
//   --portable          在 Linux 或 macOS 上组装 macOS 便携包。原生应用和公证仍需使用 Mac。
//   --notarize <名字>   macOS：用 notarytool 里存好的凭据公证并装订（要先设 OWLAGENT_SIGN_IDENTITY）
//   --lock-wheels       依赖锁变了以后，重新选定各平台的 Python 轮子，写回 发行工具/unix-wheels.json
// 环境变量 OWLAGENT_SIGN_IDENTITY：开发者证书名（Developer ID Application: ...）。不设就用本机临时签名。
//
// 成品只含程序，绝不含账号、密钥、对话和证书。没有在目标系统上跑过 发行工具/verify-unix.mjs 的包，不能当作已验证。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeBuildRecord } from '../scripts/build-record.mjs';
import { writeProdLock } from '../scripts/derive-prod-lock.mjs';
import { listTree, sha256File, verifyManifest, writeManifest } from '../scripts/package-manifest.mjs';
import {
  MIN_GLIBC, MIN_MACOS, OPTIONAL_SCRIPTS, RUNTIME_SCRIPTS, SPEECH_FILES, TARGETS, assetName, backendFacts, binaryInfo, copyFile, copyTree,
  inspectPackage, macAppProblems, repoTree, scriptClosure, sharedPackages, skipBackendModule, skipDeck, skipEngine, skipPython, skipSitePackage,
} from './unix-lib.mjs';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TOOLS, '..');
const HOST = `${process.platform}-${process.arch}`;
const RUNTIMES = JSON.parse(fs.readFileSync(path.join(TOOLS, 'unix-runtimes.json'), 'utf8'));
const WHEELS_FILE = path.join(TOOLS, 'unix-wheels.json');
const PY_SERIES = RUNTIMES.python.version.split('.').slice(0, 2).join('.');

const step = (text) => console.log(`\n== ${text}`);
const mb = (bytes) => `${Math.round(bytes / 1048576)} MB`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', maxBuffer: 256 * 1024 * 1024, ...options });
  if (result.error) throw new Error(`${command} 没跑起来：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0] || ''} 退出码 ${result.status}${result.stderr ? `：${String(result.stderr).trim().slice(-1500)}` : ''}`);
  }
  return result.stdout ? String(result.stdout) : '';
}
const capture = (command, args, options = {}) => run(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });

function parseArgs(argv) {
  const opts = { targets: [], out: path.join(REPO, 'qa_artifacts', 'unix-release'), cache: path.join(REPO, 'qa_artifacts', 'unix-cache') };
  const flags = { '--portable': 'portable', '--skip-build': 'skipBuild', '--offline': 'offline', '--keep-stage': 'keepStage', '--stage-only': 'stageOnly', '--allow-incomplete': 'allowIncomplete', '--lock-wheels': 'lockWheels' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (flags[arg]) { opts[flags[arg]] = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`${arg} 后面缺内容`);
    if (arg === '--target') opts.targets.push(...(value === 'all' ? Object.keys(TARGETS) : value.split(',')));
    else if (arg === '--out') opts.out = path.resolve(value);
    else if (arg === '--cache') opts.cache = path.resolve(value);
    else if (arg === '--notarize') opts.notarize = value;
    else throw new Error(`认不出的参数：${arg}`);
  }
  for (const t of opts.targets) if (!TARGETS[t]) throw new Error(`没有这个目标：${t}（可选 ${Object.keys(TARGETS).join('、')}、all）`);
  if (!opts.targets.length && !opts.lockWheels) throw new Error('请用 --target 指定目标，例如 --target darwin-arm64');
  if (opts.portable && (!['linux', 'darwin'].includes(process.platform) || opts.notarize || opts.allowIncomplete ||
    !opts.targets.length || opts.targets.some((t) => TARGETS[t].os !== 'darwin'))) {
    throw new Error('--portable 仅支持在 Linux 或 macOS 上打完整的 Mac 便携包，不能配合 --notarize 或 --allow-incomplete。');
  }
  if (!opts.portable && process.platform !== 'darwin' && opts.targets.some((t) => t.startsWith('darwin'))) throw new Error('macOS 包要在 Mac 上打（需要系统自带的签名和磁盘映像工具）');
  if (opts.notarize && !process.env.OWLAGENT_SIGN_IDENTITY) throw new Error('公证需要开发者证书，请先设 OWLAGENT_SIGN_IDENTITY');
  return opts;
}

/** 取一个锁定的下载件：大小和 SHA-256 都对上才算数。缓存里坏掉的会删掉重下。 */
async function fetchLocked(spec, dir, { offline }) {
  const file = path.join(dir, spec.file);
  const good = () => fs.existsSync(file) && fs.statSync(file).size === spec.size && sha256File(file) === spec.sha256;
  if (good()) return file;
  if (offline) throw new Error(`离线模式下缓存里没有（或已损坏）：${file}`);
  fs.mkdirSync(dir, { recursive: true });
  const part = `${file}.${process.pid}.part`;
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log(`下载 ${spec.file}（${mb(spec.size)}）`);
      const response = await fetch(spec.url, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60_000) });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(part));
      const size = fs.statSync(part).size;
      if (size !== spec.size) throw new Error(`大小 ${size}，应为 ${spec.size}`);
      const sum = sha256File(part);
      if (sum !== spec.sha256) throw new Error(`SHA-256 ${sum}，应为 ${spec.sha256}`);
      fs.renameSync(part, file);
      return file;
    } catch (e) {
      last = e;
      fs.rmSync(part, { force: true });
    }
  }
  throw new Error(`下载 ${spec.url} 没成：${last.message}`);
}

const runtimeArchive = (kind, target, opts) => fetchLocked(RUNTIMES[kind].targets[target], path.join(opts.cache, 'downloads'), opts);

/** 打包机自己用的 Python：和随包的同一版本，只用来装轮子和预编译，不进包。 */
async function hostPython(opts) {
  if (!RUNTIMES.python.targets[HOST]) throw new Error(`打包机系统 ${HOST} 没有可用的 Python 运行时`);
  const archive = await runtimeArchive('python', HOST, opts);
  const dir = path.join(opts.cache, `host-python-${RUNTIMES.python.targets[HOST].sha256.slice(0, 12)}`);
  const exe = path.join(dir, 'python', 'bin', 'python3');
  if (!fs.existsSync(exe)) unpackTo(archive, dir);
  return exe;
}

/** 解到旁边再改名：中途断了不会留下半套被当成好的。 */
function unpackTo(archive, dir) {
  const tmp = `${dir}.${process.pid}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  run('tar', ['-xf', archive, '-C', tmp]);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
}

const pyEnv = () => ({ ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_CONFIG_FILE: os.devNull });

/** 引擎运行时要的库：requirements.lock 里没标 dev-only 的。 */
export function runtimeRequirements(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() && !/^\s*#/.test(line) && !/#.*\bdev-only\b/.test(line)).map((line) => line.replace(/\s+#.*$/, '').trim());
}
const requirementsHash = () => crypto.createHash('sha256').update(runtimeRequirements(fs.readFileSync(path.join(REPO, 'engine', 'requirements.lock'), 'utf8')).join('\n')).digest('hex');

const wheelTags = (target) => [...TARGETS[target].wheels.flatMap((p) => ['--platform', p]), '--python-version', PY_SERIES, '--implementation', 'cp', '--abi', `cp${PY_SERIES.replace('.', '')}`, '--abi', 'abi3', '--only-binary=:all:'];

async function lockWheels(opts) {
  step('选定各平台的 Python 轮子');
  const python = await hostPython(opts);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-wheels-'));
  const lock = { note: '由 build-unix.mjs --lock-wheels 生成，不要手改。', requirementsSha256: requirementsHash(), targets: {} };
  try {
    const req = path.join(work, 'requirements.txt');
    fs.writeFileSync(req, runtimeRequirements(fs.readFileSync(path.join(REPO, 'engine', 'requirements.lock'), 'utf8')).join('\n') + '\n');
    for (const target of Object.keys(TARGETS)) {
      const report = path.join(work, `${target}.json`);
      run(python, ['-I', '-m', 'pip', 'install', '--dry-run', '--ignore-installed', '--quiet', '--report', report, '--target', path.join(work, 'none'), ...wheelTags(target), '-r', req], { env: pyEnv() });
      const items = JSON.parse(fs.readFileSync(report, 'utf8')).install.map((item) => ({
        name: item.metadata.name, version: item.metadata.version,
        file: decodeURIComponent(item.download_info.url.split('/').pop()), url: item.download_info.url, size: 0,
        sha256: item.download_info.archive_info.hashes.sha256,
      }));
      for (const item of items) {
        const response = await fetch(item.url, { method: 'HEAD', signal: AbortSignal.timeout(60_000) });
        item.size = Number(response.headers.get('content-length'));
        if (!response.ok || !item.size) throw new Error(`问不到大小：${item.url}`);
      }
      lock.targets[target] = items.sort((a, b) => a.name.localeCompare(b.name));
      console.log(`${target}：${items.length} 个`);
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
  fs.writeFileSync(WHEELS_FILE, JSON.stringify(lock, null, 2) + '\n');
}

/** 按目标平台装好的生产依赖。版本来自仓库的锁，缓存按「锁的内容 + 目标」分开放。 */
function installModules(target, opts) {
  const { os: tos, cpu } = TARGETS[target];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-modules-'));
  try {
    const backend = path.join(work, 'backend');
    const derived = writeProdLock(path.join(REPO, 'package-lock.json'), path.join(REPO, 'apps', 'backend', 'package.json'), backend);
    const deck = path.join(work, 'deck');
    fs.mkdirSync(deck);
    for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(REPO, 'tools', 'training-deck', f), path.join(deck, f));
    const key = crypto.createHash('sha256').update('v1');
    for (const dir of [backend, deck]) key.update(fs.readFileSync(path.join(dir, 'package-lock.json')));
    const dest = path.join(opts.cache, `modules-${target}-${key.digest('hex').slice(0, 12)}`);
    if (!fs.existsSync(dest)) {
      for (const dir of [backend, deck]) {
        // 不跑安装脚本：Linux x64 上推理库的脚本会去下显卡加速包，这里用不到。
        run('npm', ['--prefix', dir, '--workspaces=false', 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', `--os=${tos}`, `--cpu=${cpu}`, '--libc=glibc', ...(opts.offline ? ['--offline'] : ['--prefer-offline'])],
          { cwd: dir, env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', NODE_ENV: '' } });
      }
      const versionOf = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version;
      for (const [name, version] of Object.entries(derived.pins)) {
        if (versionOf(backend, name) !== version) throw new Error(`${name} 装上的不是锁定的 ${version}`);
      }
      for (const name of sharedPackages(TARGETS[target])) {
        if (versionOf(backend, name) !== versionOf(deck, name)) throw new Error(`前后端两处的 ${name} 版本不一致，不能只放一份`);
      }
      for (const old of fs.readdirSync(opts.cache)) if (old.startsWith(`modules-${target}-`)) fs.rmSync(path.join(opts.cache, old), { recursive: true, force: true });
      fs.cpSync(work, dest, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
    }
    return dest;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

function assertBuilt() {
  for (const f of ['apps/backend/dist/index.js', 'apps/backend/dist/build-info.json', 'apps/frontend/dist/index.html']) {
    if (!fs.existsSync(path.join(REPO, f))) throw new Error(`没编译出 ${f}`);
  }
}

/** 随包 Python 的查找路径：引擎目录写相对位置，整个安装目录搬到哪里都能用。 */
export const PTH = `../../../../../app/engine
import sys; sys.dont_write_bytecode = sys.dont_write_bytecode or ".app/Contents/Resources/" in sys.prefix
import os, site; _d = os.environ.get("OWLAGENT_COMPONENTS_DIR", "").strip(); _data = os.environ.get("OWLAGENT_APP_DATA", "").strip(); _d = os.path.expanduser(_d) if _d else _data and os.path.join(os.path.dirname(os.path.abspath(_data)), "components"); _d = _d and os.path.join(_d, "engines", "python${PY_SERIES.replace('.', '')}-plugins"); _d and os.path.isdir(_d) and site.addsitedir(_d)
`;

async function stageRuntime(root, target, opts, python) {
  const node = await runtimeArchive('node', target, opts);
  const py = await runtimeArchive('python', target, opts);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-runtime-'));
  try {
    run('tar', ['-xf', node, '-C', tmp]);
    const nodeDir = path.join(tmp, `node-v${RUNTIMES.node.version}-${target}`);
    for (const rel of ['bin/node', 'LICENSE']) copyFile(path.join(nodeDir, rel), path.join(root, 'runtime', 'node', rel));
    run('tar', ['-xf', py, '-C', tmp]);
    copyTree(path.join(tmp, 'python'), path.join(root, 'runtime', 'python'), skipPython);
    const lock = JSON.parse(fs.readFileSync(WHEELS_FILE, 'utf8'));
    if (lock.requirementsSha256 !== requirementsHash()) throw new Error('engine/requirements.lock 变过，请先跑 node 发行工具/build-unix.mjs --lock-wheels');
    const files = [];
    for (const item of lock.targets[target]) files.push(await fetchLocked(item, path.join(opts.cache, 'wheels'), opts));
    const site = path.join(tmp, 'site');
    run(python, ['-I', '-m', 'pip', 'install', '--quiet', '--no-index', '--no-deps', '--no-compile', '--target', site, ...wheelTags(target), ...files], { env: pyEnv() });
    const dest = path.join(root, 'runtime', 'python', 'lib', `python${PY_SERIES}`, 'site-packages');
    copyTree(site, dest, skipSitePackage);
    for (const entry of listTree(dest)) if (skipSitePackage(entry.rel)) fs.rmSync(path.join(dest, entry.rel)); // pip 自带的 Windows 启动器之类
    fs.writeFileSync(path.join(dest, 'owlagent.pth'), PTH);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function stageApp(root, target, opts) {
  const app = path.join(root, 'app');
  const spec = TARGETS[target];
  const copyRepo = (dir, skip, to = dir) => { for (const rel of repoTree(REPO, dir, skip)) copyFile(path.join(REPO, dir, rel), path.join(app, to, rel)); };

  const dist = path.join(REPO, 'apps', 'backend', 'dist');
  copyTree(dist, path.join(app, 'apps/backend/dist'), (rel) => rel.endsWith('.map'));
  for (const { rel } of listTree(path.join(app, 'apps/backend/dist'))) {
    // 源码映射不随包，指向它的那一行也去掉。
    if (!rel.endsWith('.js')) continue;
    const file = path.join(app, 'apps/backend/dist', rel);
    const text = fs.readFileSync(file, 'utf8');
    const clean = text.replace(/\n\/\/# sourceMappingURL=[^\n]*\.map\s*$/, '\n');
    if (clean !== text) fs.writeFileSync(file, clean);
  }
  copyFile(path.join(REPO, 'apps/backend/package.json'), path.join(app, 'apps/backend/package.json'));
  if (fs.existsSync(path.join(REPO, 'apps/backend/models'))) copyRepo('apps/backend/models');
  copyRepo('apps/backend/seed', (rel) => rel === '_source' || rel.startsWith('_source/'));
  copyTree(path.join(REPO, 'apps/frontend/dist'), path.join(app, 'apps/frontend/dist'), (rel) => rel.endsWith('.map') || rel.endsWith('.DS_Store'));
  copyRepo('engine', skipEngine);
  for (const f of ['NotoSansSC-Light.ttf', 'NotoSansSC-Regular.otf']) copyFile(path.join(REPO, '本地多模态/engines/fonts', f), path.join(app, '本地多模态/engines/fonts', f));
  copyFile(path.join(REPO, '本地多模态/engines/fonts/OFL.txt'), path.join(app, '本地多模态/engines/fonts/OFL.txt'));
  for (const f of SPEECH_FILES) copyFile(path.join(REPO, '本地多模态/engines', f), path.join(app, '本地多模态/engines', f));
  copyFile(path.join(REPO, 'LICENSE'), path.join(app, 'LICENSE'));
  if (fs.existsSync(path.join(REPO, 'THIRD_PARTY_ASSETS.md'))) {
    copyFile(path.join(REPO, 'THIRD_PARTY_ASSETS.md'), path.join(app, 'THIRD_PARTY_ASSETS.md'));
  }
  if (fs.existsSync(path.join(REPO, 'notices'))) copyRepo('notices');

  const modules = installModules(target, opts);
  const backend = path.join(modules, 'backend', 'node_modules');
  const deck = path.join(modules, 'deck', 'node_modules');
  const facts = backendFacts(backend);
  copyTree(backend, path.join(app, 'apps/backend/node_modules'), (rel) => skipBackendModule(rel, spec, facts));
  for (const name of sharedPackages(spec)) copyTree(path.join(backend, name), path.join(app, 'node_modules', name), (rel) => /(?:\.d\.[cm]?ts|\.map)$/.test(rel));
  copyRepo('tools/training-deck', (rel) => rel === 'node_modules' || rel.startsWith('node_modules/') || skipDeck(rel, spec));
  copyTree(deck, path.join(app, 'tools/training-deck/node_modules'), (rel) => skipDeck(`node_modules/${rel}`, spec));

  const scripts = path.join(REPO, 'scripts');
  const optional = OPTIONAL_SCRIPTS.filter((f) => fs.existsSync(path.join(scripts, f)));
  const closure = scriptClosure(scripts, [...RUNTIME_SCRIPTS, ...optional, 'components-v2.json']);
  if (closure.missing.length) throw new Error(`随包脚本缺依赖：${closure.missing.join('、')}`);
  for (const rel of closure.files) copyFile(path.join(scripts, rel), path.join(app, 'scripts', rel));
  if (scriptClosure(path.join(app, 'scripts'), RUNTIME_SCRIPTS).missing.length) throw new Error('包里的脚本依赖不全');
  console.log(`随包脚本 ${closure.files.length} 件：${closure.files.join('、')}`);
}

/** 预编译字节码：首次启动不用现编，装在只读位置也不会往里写。按内容校验，不看文件时间。 */
function compilePython(root, python) {
  const site = path.join(root, 'runtime', 'python', 'lib', `python${PY_SERIES}`);
  // 引擎允许在授权后改自己的代码，所以引擎目录每次核对源码摘要；标准库和三方库不会变，不用核对。
  for (const [dir, mode] of [[path.join(root, 'app', 'engine'), 'checked-hash'], [site, 'unchecked-hash']]) {
    run(python, ['-I', '-m', 'compileall', '-q', '-j', '4', '--invalidation-mode', mode, '-s', root, dir], { env: pyEnv() });
  }
}

function versionInfo(target) {
  const info = JSON.parse(fs.readFileSync(path.join(REPO, 'apps/backend/dist/build-info.json'), 'utf8'));
  let commitTime = '';
  try { commitTime = execFileSync('git', ['log', '-1', '--format=%cI'], { cwd: REPO, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* 没有提交记录就靠构建时间比新旧 */ }
  const { os: tos, cpu } = TARGETS[target];
  return {
    product: 'OwlAgent', version: JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version,
    commit: info.commit || '', commitTime, builtAt: info.builtAt, os: tos, arch: cpu,
    ...(tos === 'linux' ? { minGlibc: MIN_GLIBC } : { minMacOS: MIN_MACOS }),
    node: RUNTIMES.node.version, python: RUNTIMES.python.version,
  };
}

async function buildTarget(target, opts, python) {
  const spec = TARGETS[target];
  const mac = spec.os === 'darwin';
  const nativeApp = mac && !opts.portable;
  const work = path.join(opts.out, `.stage-${target}`);
  fs.rmSync(work, { recursive: true, force: true });
  const bundle = path.join(work, nativeApp ? 'OwlAgent.app' : 'OwlAgent');
  const root = nativeApp ? path.join(bundle, 'Contents', 'Resources') : bundle;
  fs.mkdirSync(root, { recursive: true });
  const version = versionInfo(target);

  step(`${target}：运行时和 Python 库`);
  await stageRuntime(root, target, opts, python);
  step(`${target}：程序和依赖`);
  stageApp(root, target, opts);
  copyFile(path.join(REPO, 'starting.html'), path.join(root, 'starting.html'));
  fs.writeFileSync(path.join(root, 'owlagent-version.json'), JSON.stringify(version, null, 2) + '\n');
  const launcher = fs.existsSync(path.join(root, 'app/scripts/posix-launcher.mjs')) && (mac || fs.existsSync(path.join(REPO, 'owlagent.sh')));
  if (!launcher && !opts.allowIncomplete) throw new Error('缺启动入口 scripts/posix-launcher.mjs 或 owlagent.sh，包装好了也启动不了，已停下');
  if (nativeApp) await stageMacApp(bundle, root, version);
  else if (mac) stagePortableMac(root);
  else stageLinux(root);
  step(`${target}：预编译字节码`);
  compilePython(root, python);
  if (nativeApp) { step(`${target}：签名`); signInner(root, spec); }
  const manifest = writeManifest(root);
  if (nativeApp) signOuter(bundle);

  step(`${target}：自检`);
  const traces = [REPO, os.homedir(), work].filter((p) => p.length > 5);
  const { problems, stats } = inspectPackage(root, spec, { launcher, portable: opts.portable, traces });
  problems.push(...verifyManifest(root), ...(nativeApp ? macAppProblems(bundle) : []));
  if (problems.length) throw new Error(`自检没过，共 ${problems.length} 处：\n  ${problems.slice(0, 30).join('\n  ')}`);
  console.log(`${stats.files} 个文件，${mb(stats.bytes)}，原生文件 ${stats.binaries} 个全部是 ${target}；`
    + (mac ? `最低系统 macOS ${stats.minOS}` : `最高用到 glibc ${stats.glibc}`) + `；清单 ${manifest.files} 条`);
  if (opts.stageOnly) return { target, stage: bundle };

  step(`${target}：压成安装包`);
  const file = path.join(opts.out, assetName(target, opts));
  const part = path.join(opts.out, `.part-${assetName(target, opts)}`);
  fs.rmSync(part, { force: true });
  if (nativeApp) makeDmg(bundle, part, work);
  else makeTar(work, part);
  if (mac && opts.notarize) notarize(part, opts.notarize);
  fs.renameSync(part, file);
  if (!opts.keepStage) fs.rmSync(work, { recursive: true, force: true });
  const size = fs.statSync(file).size;
  console.log(`${path.basename(file)}  ${mb(size)}`);
  return { target, file, size, sha256: sha256File(file), version, installedBytes: stats.bytes, launcher };
}

// ---------- Linux ----------

function stageLinux(root) {
  const src = path.join(TOOLS, 'linux');
  for (const f of ['install.sh', 'uninstall.sh']) copyFile(path.join(src, f), path.join(root, f));
  copyFile(path.join(src, '使用说明.txt'), path.join(root, '使用说明.txt'));
  copyFile(path.join(src, 'cert-README.txt'), path.join(root, 'cert', 'README.txt'));
  for (const rel of fs.readdirSync(path.join(src, 'server')).sort()) copyFile(path.join(src, 'server', rel), path.join(root, 'app', 'deploy', 'linux', rel));
  copyFile(path.join(TOOLS, '品牌源图', 'OwlAgent-浏览器图标.svg'), path.join(root, 'app', 'deploy', 'linux', 'owlagent.svg'));
  const shell = path.join(REPO, 'owlagent.sh');
  if (fs.existsSync(shell)) copyFile(shell, path.join(root, 'owlagent.sh'));
  for (const rel of ['install.sh', 'uninstall.sh', 'owlagent.sh', 'app/deploy/linux/install-server.sh', 'app/deploy/linux/uninstall-server.sh']) {
    if (fs.existsSync(path.join(root, rel))) fs.chmodSync(path.join(root, rel), 0o755);
  }
}

function makeTar(work, file) {
  const gnu = /GNU tar/.test(capture('tar', ['--version']));
  const owner = gnu ? ['--owner=0', '--group=0', '--numeric-owner'] : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root', '--no-xattrs', '--no-mac-metadata'];
  // 归档里的中文名要按 UTF-8 记，区域设置不对时会写成乱码。
  run('tar', [...owner, '-czf', file, '-C', work, 'OwlAgent'], { env: { ...process.env, COPYFILE_DISABLE: '1', LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' } });
}

// ---------- macOS ----------

// Finder executes a .command file directly. A BOM or CR in its first line
// changes the interpreter path, even when an explicit bash -n succeeds.
export function stagePortableCommand(source, target) {
  const body = fs.readFileSync(source);
  const header = Buffer.from('#!/bin/bash\n');
  if (!body.subarray(0, header.length).equals(header) || body.length <= header.length ||
      body.includes(0x0d) || body.includes(0)) {
    throw new Error('Invalid portable launcher header or line endings');
  }
  fs.writeFileSync(target, body, { flag: 'wx', mode: 0o755 });
  fs.chmodSync(target, 0o755);
}

function stagePortableMac(root) {
  const src = path.join(TOOLS, 'macos', 'portable');
  for (const name of ['OwlAgent.command', 'OwlAgent-server.command', 'Install-components.command', 'Verify-on-macOS.command']) {
    const script = path.join(root, name);
    stagePortableCommand(path.join(src, name), script);
    run('/bin/bash', ['-n', script]);
  }
  copyFile(path.join(src, '使用说明.txt'), path.join(root, '使用说明.txt'));
}

async function stageMacApp(bundle, root, version) {
  const src = path.join(TOOLS, 'macos');
  const contents = path.join(bundle, 'Contents');
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  const built = new Date(version.builtAt);
  const beijing = new Date(built.getTime() + 8 * 3600_000).toISOString(); // 与发布标签 pkg-年.月.日 同一口径
  const plist = fs.readFileSync(path.join(src, 'Info.plist'), 'utf8')
    .replaceAll('@@SHORT_VERSION@@', beijing.slice(0, 10).replaceAll('-', '.'))
    .replaceAll('@@BUILD_VERSION@@', beijing.slice(0, 16).replace(/[-T:]/g, (c) => (c === 'T' ? '.' : '')))
    .replaceAll('@@MIN_MACOS@@', MIN_MACOS);
  fs.writeFileSync(path.join(contents, 'Info.plist'), plist);
  capture('plutil', ['-lint', path.join(contents, 'Info.plist')]);
  fs.writeFileSync(path.join(contents, 'PkgInfo'), 'APPL????');
  run('clang', ['-arch', 'arm64', '-arch', 'x86_64', `-mmacosx-version-min=${MIN_MACOS}`, '-fobjc-arc', '-O2', '-Wall', '-Wextra', '-Werror',
    '-Wl,-dead_strip', ...['Cocoa', 'WebKit', 'UserNotifications'].flatMap((name) => ['-framework', name]),
    path.join(src, 'main.m'), path.join(src, 'window.m'), '-o', path.join(contents, 'MacOS', 'OwlAgent')]);
  run('strip', ['-x', path.join(contents, 'MacOS', 'OwlAgent')]);
  copyFile(path.join(src, '使用说明.txt'), path.join(root, '使用说明.txt')); // 菜单「帮助」里打开的就是它
  await makeIcns(path.join(root, 'OwlAgent.icns'));
}

/** 应用图标：浅色圆角底加头像，尺寸和留白按 macOS 图标规范。矢量图用后端依赖里现成的图像库渲染。 */
async function makeIcns(file) {
  const sharp = createRequire(path.join(REPO, 'apps/backend/package.json'))('sharp');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-icon-'));
  const set = path.join(tmp, 'OwlAgent.iconset');
  fs.mkdirSync(set);
  try {
    const owl = await sharp(path.join(TOOLS, '品牌源图', 'OwlAgent-浏览器图标.svg'), { density: 900 })
      .resize(700, 700, { fit: 'contain', background: '#0000' }).png().toBuffer();
    const plate = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="#fff"/><stop offset="1" stop-color="#dfe8f8"/></linearGradient></defs><rect x="100" y="100" width="824" height="824" rx="186" fill="url(#g)"/></svg>');
    const full = await sharp(plate).composite([{ input: owl, left: 162, top: 162 }]).png().toBuffer();
    for (const size of [16, 32, 128, 256, 512]) {
      await sharp(full).resize(size).png().toFile(path.join(set, `icon_${size}x${size}.png`));
      await sharp(full).resize(size * 2).png().toFile(path.join(set, `icon_${size}x${size}@2x.png`));
    }
    run('iconutil', ['-c', 'icns', set, '-o', file]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const identity = () => process.env.OWLAGENT_SIGN_IDENTITY || '';
const entitlements = path.join(TOOLS, 'macos', 'entitlements.plist');

/** 先签包里的每个原生文件。用临时签名时，随包 Node 保留官方签名，不去换它。 */
function signInner(root, { cpu }) {
  const programs = [];
  const libraries = [];
  for (const entry of listTree(root)) {
    if (entry.link !== undefined) continue;
    const file = path.join(root, entry.rel);
    const info = binaryInfo(fs.readFileSync(file).subarray(0, 32768));
    if (!info || info.os !== 'darwin') continue;
    // 有些 Python 库两种芯片放在一个文件里，只留这个包要用的那一半。
    if (info.cpus.length > 1 && info.cpus.includes(cpu)) capture('lipo', [file, '-thin', cpu === 'x64' ? 'x86_64' : 'arm64', '-output', file]);
    if (!identity() && entry.rel === 'runtime/node/bin/node') { capture('codesign', ['--verify', '--strict', file]); continue; }
    (/\/bin\//.test(entry.rel) && info.executable ? programs : libraries).push(file);
  }
  const base = identity() ? ['--force', '--options', 'runtime', '--timestamp', '--sign', identity()] : ['--force', '--timestamp=none', '--sign', '-'];
  for (let i = 0; i < libraries.length; i += 40) capture('codesign', [...base, ...libraries.slice(i, i + 40)]);
  if (programs.length) capture('codesign', [...base, ...(identity() ? ['--entitlements', entitlements] : []), ...programs]);
  console.log(`已签 ${libraries.length + programs.length} 个原生文件（${identity() || '本机临时签名'}）`);
}

function signOuter(bundle) {
  run('xattr', ['-cr', bundle]);
  const base = identity() ? ['--force', '--options', 'runtime', '--timestamp', '--entitlements', entitlements, '--sign', identity()] : ['--force', '--timestamp=none', '--sign', '-'];
  capture('codesign', [...base, bundle]);
  capture('codesign', ['--verify', '--deep', '--strict', bundle]);
}

function makeDmg(bundle, file, work) {
  const folder = path.join(work, 'dmg');
  fs.mkdirSync(folder);
  fs.renameSync(bundle, path.join(folder, 'OwlAgent.app'));
  fs.symlinkSync('/Applications', path.join(folder, 'Applications'));
  fs.copyFileSync(path.join(TOOLS, 'macos', '使用说明.txt'), path.join(folder, '第一次打开请先看.txt'));
  const image = `${file}.dmg`; // hdiutil 认后缀
  fs.rmSync(image, { force: true });
  capture('hdiutil', ['create', '-volname', 'OwlAgent', '-srcfolder', folder, '-fs', 'APFS', '-format', 'ULMO', '-ov', image]);
  capture('hdiutil', ['verify', image]);
  if (identity()) capture('codesign', ['--force', '--timestamp', '--sign', identity(), image]);
  fs.renameSync(image, file);
  fs.renameSync(path.join(folder, 'OwlAgent.app'), bundle);
}

function notarize(file, profile) {
  const image = `${file}.dmg`;
  fs.renameSync(file, image);
  try {
    run('xcrun', ['notarytool', 'submit', image, '--keychain-profile', profile, '--wait']);
    run('xcrun', ['stapler', 'staple', image]);
  } finally { fs.renameSync(image, file); }
}

// ---------- 入口 ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.cache, { recursive: true });
  if (opts.lockWheels) await lockWheels(opts);
  if (!opts.targets.length) return;
  fs.mkdirSync(opts.out, { recursive: true });
  if (!opts.skipBuild) {
    step('编译前端和后端');
    // 直接指定每个应用，避免嵌套 npm 再次选到仓库外的工作区。
    for (const app of ['frontend', 'backend']) {
      const dir = path.join(REPO, 'apps', app);
      run('npm', ['--prefix', dir, '--workspaces=false', 'run', 'build'], { cwd: dir });
    }
  }
  assertBuilt();
  const python = await hostPython(opts);
  const results = [];
  for (const target of opts.targets) results.push(await buildTarget(target, opts, python));
  const packed = results.filter((r) => r.file);
  if (!packed.length) return;
  // 摘要文件和已有的合并：分几次打不同目标时，前面的记录不丢。
  const sums = path.join(opts.out, 'SHA256SUMS');
  const rows = new Map();
  if (fs.existsSync(sums)) for (const line of fs.readFileSync(sums, 'utf8').split('\n')) { const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line); if (m && fs.existsSync(path.join(opts.out, m[2]))) rows.set(m[2], m[1]); }
  for (const r of packed) rows.set(path.basename(r.file), r.sha256);
  fs.writeFileSync(sums, [...rows].sort().map(([name, sum]) => `${sum}  ${name}\n`).join(''));
  for (const r of packed) writeBuildRecord(r.file, r.version, r.sha256);
  for (const r of packed) {
    if (r.launcher) continue;
    console.log(`注意：${path.basename(r.file)} 缺启动入口，只能用来试包，不能发给别人。`);
  }
  if (opts.portable) {
    console.log(`\n成品在 ${opts.out}。请在对应芯片的 macOS 14 或更新系统中解压，再运行 Verify-on-macOS.command 验收。`);
    return;
  }
  console.log(`\n成品在 ${opts.out}\n发布前请在对应系统上运行：node 发行工具/verify-unix.mjs <安装包>\n发布时请把每个安装包和它旁边的 .build.json 一起上传，程序里的「检查更新」靠它判断有没有新版。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((e) => { console.error(`\n打包没完成：${e.message}`); process.exitCode = 1; });
}
