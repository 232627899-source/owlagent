#!/usr/bin/env node
// macOS 虚拟机中运行。只操作验收程序解开的临时副本，不安装、不启动菜单栏程序。
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const usage = [
  '用法  node 发行工具/macos/verify-vm.mjs <本次生成的 .dmg 或 OwlAgent.app> [--source 源码根目录] [--out 报告父目录]',
  '在 macOS 普通账号下运行，需要 Node.js 和 Xcode 命令行工具。脚本随源码使用时不用传 --source。',
  '每次新建报告目录。退出码 0 表示自动项通过，1 表示失败，4 表示当前平台无法验证。窗口、录屏和权限另做人工验收。',
].join('\n');
const runProbe = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

function options(argv) {
  const args = { repo: path.resolve(here, '../..'), out: process.cwd() };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source' || a === '--out') {
      if (seen.has(a) || !argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('参数重复或缺少路径 ' + a);
      seen.add(a);
      args[a === '--source' ? 'repo' : 'out'] = path.resolve(argv[++i]);
    } else if (!args.image && a && !a.startsWith('-')) args.image = path.resolve(a);
    else throw new Error('无法识别的参数 ' + a);
  }
  if (!args.image) throw new Error(usage);
  return args;
}

// 模拟服务只绑定本机临时端口。测试的是从 window.m 编译出的真实客户端。
export async function probeChecks(binary, env) {
  const checks = [];
  const good = JSON.stringify({ product: 'OwlAgent', alive: true, busy: 1, background: 0 });
  const version = JSON.stringify({ product: 'OwlAgent', buildAt: '2026-12-25T12:00:00Z' });
  for (const [name, expected, body, status = 200, route = '/api/health'] of [
    ['本机后台', true, good],
    ['版本信息', true, version, 200, '/api/version'],
    ['别的程序', false, '{"product":"Other","alive":true}'],
    ['别的版本接口', false, '{"buildAt":"yesterday"}', 200, '/api/version'],
    ['HTTP 错误', false, good, 503],
    ['禁止跟随重定向', false, good, 302],
    ['非布尔存活值', false, '{"product":"OwlAgent","alive":1}'],
    ['任务数无效', false, '{"product":"OwlAgent","alive":true,"busy":null}'],
    ['响应不完整', false, good.slice(0, -1)],
    ['响应过大', false, ' '.repeat(1024 * 1024) + good],
    ['持续收到数据也有总时限', false, null],
  ]) {
    const paths = [];
    const server = http.createServer((req, res) => {
      paths.push(req.url);
      if (req.url !== route) { res.end(good); return; }
      res.writeHead(status, { 'Content-Type': 'application/json', ...(status === 302 ? { Location: '/redirected' } : {}) });
      if (body !== null) { res.end(body); return; }
      res.write(' ');
      const drip = setInterval(() => res.write(' '), 150);
      const finish = setTimeout(() => res.end(good), 6000);
      res.once('close', () => { clearInterval(drip); clearTimeout(finish); });
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const { stdout } = await runProbe(binary, [String(server.address().port), route], { env, timeout: 15_000 });
      assert.deepEqual(paths, [route], name + ' 请求地址或次数异常');
      assert.equal(stdout.trim(), expected ? 'ACCEPT' : 'REJECT', name);
      checks.push(name);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }
  return checks;
}

// 安装清单只能证明打包时已有的文件没有丢失。另核对启动页实际使用的两张静态图及源码原图。
export function checkStaticLogos(repo, app, inside) {
  const dist = path.join(app, 'apps/frontend/dist');
  const source = path.join(repo, 'apps/frontend/public');
  const html = fs.readFileSync(inside(path.join(dist, 'index.html')), 'utf8');
  const entry = /<script\b[^>]*\bsrc="\/assets\/([\w.-]+\.js)"/.exec(html)?.[1];
  assert.ok(entry, '没有找到本次构建的网页入口脚本');
  const script = fs.readFileSync(inside(path.join(dist, 'assets', entry)), 'utf8');
  const names = ['owlagent-logo.png', 'owlagent-logo.svg'];
  for (const name of names) {
    assert.ok(script.includes('/' + name), '网页入口没有使用本轮静态图标  ' + name);
    const packed = fs.readFileSync(inside(path.join(dist, name)));
    const original = fs.readFileSync(path.join(source, name));
    const svg = (file) => file.toString('utf8').replaceAll('\r\n', '\n');
    assert.ok(packed.length && (name.endsWith('.svg') ? svg(packed) === svg(original) : packed.equals(original)),
      '安装包的静态图标与本轮源码不一致  ' + name);
  }
  return names;
}

// 仅用于已经通过签名和清单检查的受信任安装包。用随包解释器单独核对预编译结果，不导入引擎。
// 并行编译时常量可能共用引用，字节数会变化。比较代码对象时补上 Python 默认忽略的路径等字段。
const cacheProbe = String.raw`
import importlib.util as iu, io, json, marshal, sys, types
from pathlib import Path

def same(a, b):
    if type(b) is not types.CodeType or a != b:
        return False
    for key in ('co_filename', 'co_qualname', 'co_stacksize', 'co_code', 'co_linetable', 'co_exceptiontable'):
        if getattr(a, key, None) != getattr(b, key, None):
            return False
    return all(same(x, y) for x, y in zip(a.co_consts, b.co_consts) if isinstance(x, types.CodeType))

root = Path(sys.argv[1])
sources, caches = json.load(sys.stdin)
wanted = {Path(iu.cache_from_source(str(Path(f)))).as_posix(): f for f in sources}
if not wanted or sorted(wanted) != sorted(caches):
    sys.exit('缓存清单不一致')
for cache, name in wanted.items():
    try:
        source = (root / name).read_bytes()
        data = (root / cache).read_bytes()
        if data[:16] != iu.MAGIC_NUMBER + (3).to_bytes(4, 'little') + iu.source_hash(source):
            sys.exit('缓存头不一致 ' + name)
        code = compile(source, 'app/engine/' + name, 'exec', dont_inherit=True, optimize=0)
        raw = io.BytesIO(data[16:])
        if not same(code, marshal.load(raw)) or raw.read(1):
            sys.exit('缓存内容不一致 ' + name)
    except Exception:
        sys.exit('缓存读取失败 ' + name)
print(len(wanted))
`;

function regular(root, name) {
  const file = path.resolve(root, name);
  assert.ok(file.startsWith(root + path.sep) && fs.realpathSync(file) === file && fs.lstatSync(file).isFile(),
    '验收只读取指定目录里的普通文件  ' + name);
  return fs.readFileSync(file);
}

function compareSource(repo, root, name, original = name) {
  const src = regular(repo, original), packed = regular(root, name);
  if (src.equals(packed)) return;
  // Git 导出的文本可能采用另一种换行。逐字节保留其余内容和所有二进制资源。
  const lf = (bytes) => bytes.toString('latin1').replaceAll('\r\n', '\n');
  assert.ok((name === 'starting.html' || /\.(?:py|m?js|sh|json|toml|lock|txt|python-version)$/.test(name)) && lf(src) === lf(packed),
    '安装包与当前源码不一致，请重新打包  ' + name);
}

// 首屏和菜单中的帮助文件由打包器单独复制，位于 app 目录的上一级。
export function checkBundleResources(repo, resources) {
  compareSource(repo, resources, 'starting.html');
  compareSource(repo, resources, '使用说明.txt', '发行工具/macos/使用说明.txt');
  return ['starting.html', '使用说明.txt'];
}

// 安装包自己的清单只能校验自身。用打包器的选择规则另查一次，旧引擎、少打的文件和遗留副本都应报错。
export function checkRuntimeSources(repo, app, lib, listTree, python, env) {
  const scripts = path.join(repo, 'scripts');
  const optional = lib.OPTIONAL_SCRIPTS.filter((name) => fs.existsSync(path.join(scripts, name)));
  const { files, missing } = lib.scriptClosure(scripts,
    [...lib.RUNTIME_SCRIPTS, ...optional, 'posix-launcher.mjs', 'components-v2.json']);
  assert.equal(missing.length, 0, '源码缺少启动依赖  ' + missing.join(', '));
  const engine = lib.repoTree(repo, 'engine', lib.skipEngine);
  assert.ok(engine.includes('owlagent_engine/cli.py') && engine.includes('requirements.lock'), '请指定带有引擎的完整源码');
  const caches = [];
  for (const [dir, names] of [['scripts', files], ['engine', engine]]) {
    const folder = path.join(app, dir);
    assert.ok(fs.realpathSync(folder) === folder && fs.lstatSync(folder).isDirectory(), '安装包目录异常  ' + dir);
    const expected = new Set(names);
    const found = new Set();
    for (const entry of listTree(folder)) {
      const name = dir + '/' + entry.rel;
      assert.ok(entry.link === undefined && !entry.odd, '安装包里应为普通文件  ' + name);
      if (dir === 'engine' && name.endsWith('.pyc')) { caches.push(entry.rel); continue; }
      assert.ok(expected.has(entry.rel), '安装包里有本轮未打包的文件  ' + name);
      compareSource(repo, app, name);
      found.add(entry.rel);
    }
    const absent = names.find((name) => !found.has(name));
    assert.ok(!absent, '安装包缺少本轮文件  ' + dir + '/' + absent);
  }
  for (const name of lib.SPEECH_FILES) compareSource(repo, app, '本地多模态/engines/' + name);
  const sources = engine.filter((name) => name.endsWith('.py'));
  const checked = spawnSync(python, ['-I', '-B', '-S', '-X', 'utf8', '-c', cacheProbe, path.join(app, 'engine')], {
    env, windowsHide: true, timeout: 120_000, encoding: 'utf8', input: JSON.stringify([sources, caches]),
  });
  if (checked.error || checked.status !== 0 || checked.stdout.trim() !== String(sources.length)) {
    const why = checked.stderr?.trim().split('\n').at(-1);
    throw new Error('引擎预编译缓存未通过检查  ' + (why?.startsWith('缓存') ? why : '请核对随包解释器和预编译步骤'));
  }
  return { launchScripts: files, engineFiles: engine.length, engineCaches: sources.length, speechFiles: lib.SPEECH_FILES.length };
}

// 每项必须有一条完整的计时结果。仅比较行数和前缀会把重复或中途截断的记录算作通过。
export function countNativeCases(cases, log) {
  const remaining = new Set(cases);
  assert.ok(cases.length && cases.length === remaining.size, '启动场景清单为空或有重复');
  for (const line of log.split(/\r?\n/).map((s) => s.trimStart())) {
    if (!/^(?:PASS|SKIP|FAIL)(?:\s|$)/.test(line)) continue;
    const match = /^PASS (.+)（\d+\.\d 秒）$/.exec(line);
    assert.ok(match && remaining.delete(match[1]), '启动测试有跳过、失败、重复或无效结果');
  }
  assert.equal(remaining.size, 0, '有启动场景未完成');
  return cases.length;
}

export function reportDirectory(folder) {
  const parent = fs.realpathSync(folder);
  if (!fs.statSync(parent).isDirectory() || parent.split(path.sep).some((part) => /\.app$|^\.owlagent$/i.test(part))) {
    throw new Error('报告和临时文件应保存在应用程序和个人数据目录以外。');
  }
  return parent;
}

// 失败时仍可能有看护派生的监督器尚未登记。不要把它要检查的停止标记随解包目录一起删掉。
function cleanNativeTemp(root, passed) {
  const remove = (file) => fs.rmSync(file, { recursive: true, force: true, maxRetries: 3 });
  if (passed) { remove(root); return 0; }
  const directory = (dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
  if (!directory(root) || fs.realpathSync(root) !== root) throw new Error('临时目录已改变');
  let count = 0;
  for (const name of fs.readdirSync(root)) {
    const home = path.join(root, name);
    const state = path.join(home, '.owlagent');
    const data = path.join(state, 'app');
    const stop = path.join(data, 'backend.stop');
    if (!name.startsWith('owl 启动 (验收) ') || !directory(home) || !directory(state) || !directory(data)
      || !fs.lstatSync(stop, { throwIfNoEntry: false })?.isFile()) {
      remove(home);
      continue;
    }
    // 只保留原路径上的停止标记。清除本次验收数据时不跟随链接。
    for (const [dir, keep] of [[home, '.owlagent'], [state, 'app'], [data, 'backend.stop']]) {
      if (fs.realpathSync(dir) !== dir) throw new Error('临时目录已改变');
      for (const child of fs.readdirSync(dir)) if (child !== keep) remove(path.join(dir, child));
    }
    count++;
  }
  if (!count) remove(root);
  return count;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--help') { console.log(usage); return; }
  const args = options(argv);
  if (process.platform !== 'darwin') {
    console.error('UNVERIFIED  需要在 macOS 虚拟机或 Mac 上运行。没有执行原生验收。');
    process.exitCode = 4;
    return;
  }
  if (process.getuid() === 0) throw new Error('请用普通账号运行，不要使用 sudo。');
  const repo = fs.realpathSync(args.repo);
  const image = fs.realpathSync(args.image);
  const pkg = fs.statSync(image);
  if (!(pkg.isFile() && image.endsWith('.dmg')) && !(pkg.isDirectory() && path.basename(image) === 'OwlAgent.app')) {
    throw new Error('需要 .dmg 文件或名为 OwlAgent.app 的应用目录。');
  }
  const tools = path.join(repo, '发行工具');
  const mac = path.join(tools, 'macos');
  for (const file of ['发行工具/unix-lib.mjs', '发行工具/verify-unix.mjs', '发行工具/macos/test/check-probe.m', 'scripts/test-posix-native.mjs']) {
    if (!fs.existsSync(path.join(repo, file))) throw new Error('缺少 ' + file + '，请用 --source 指定完整源码根目录。');
  }
  const lib = await import(pathToFileURL(path.join(tools, 'unix-lib.mjs')).href);
  const { MIN_MACOS } = lib;
  const { listTree } = await import(pathToFileURL(path.join(repo, 'scripts/package-manifest.mjs')).href);
  const out = reportDirectory(args.out);
  const temporary = reportDirectory(os.tmpdir());
  const report = fs.mkdtempSync(path.join(out, 'OwlAgent-mac-'));
  const summary = { verdict: 'FAIL', package: path.basename(image), nodeArch: process.arch, checkedAt: new Date().toISOString(),
    steps: [], manual: '未自动验收窗口、菜单、授权、录屏和打印。请按说明在虚拟机里核对。' };
  console.log('本轮报告  ' + report);
  const work = fs.mkdtempSync(path.join(temporary, 'owl-mac-vm-'));
  const env = {
    HOME: path.join(work, 'home'), TMPDIR: path.join(work, 'tmp'), PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'zh_CN.UTF-8', PYTHONNOUSERSITE: '1',
  };
  const stage = path.join(work, 'stage');
  let nativeTemp;
  for (const dir of [env.HOME, env.TMPDIR, stage]) fs.mkdirSync(dir, { mode: 0o700 });
  const run = (name, exe, params, variables = env) => {
    console.log('正在检查  ' + name);
    const file = path.join(report, name + '.log');
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      const result = spawnSync(exe, params, { cwd: work, env: variables, stdio: ['ignore', fd, fd] });
      if (result.error || result.status !== 0) throw new Error(name + ' 未通过，请看 ' + name + '.log  ' + (result.error?.message || result.signal || result.status));
    } finally { fs.closeSync(fd); }
    summary.steps.push(name);
  };
  try {
    const osInfo = spawnSync('/usr/bin/sw_vers', ['-productVersion'], { env, encoding: 'utf8' });
    summary.macOS = osInfo.stdout?.trim();
    if (osInfo.status !== 0 || !(parseInt(summary.macOS, 10) >= parseInt(MIN_MACOS, 10))) throw new Error('需要 macOS ' + MIN_MACOS + ' 或更高版本。');
    // Apple 芯片上可能连启动本脚本的 Node 都是 x64，不能把它当成 Intel 实机。
    const arm = spawnSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], { env, encoding: 'utf8' });
    summary.host = arm.status === 0 && arm.stdout.trim() === '1' ? 'arm64' : process.arch;
    const flags = ['clang', '-mmacosx-version-min=' + MIN_MACOS, '-fobjc-arc', '-O2', '-Wall', '-Wextra', '-Werror',
      '-framework', 'Cocoa', '-framework', 'WebKit', '-framework', 'UserNotifications', path.join(mac, 'window.m')];
    run('编译两种架构的窗口', '/usr/bin/xcrun', [...flags, '-arch', 'arm64', '-arch', 'x86_64', path.join(mac, 'main.m'), '-o', path.join(work, 'OwlAgent')]);
    const probe = path.join(work, 'probe');
    run('编译本机探测用例', '/usr/bin/xcrun', [...flags, path.join(mac, 'test/check-probe.m'), '-o', probe]);
    run('网页连续退出与手动重试', probe, ['--check-recovery']);
    run('首屏切换端口和退出确认', probe, ['--check-exit']);
    summary.probes = await probeChecks(probe, env);
    summary.steps.push('窗口本机探测');
    // --keep 只在这轮独享的 TMPDIR 里留下一份解开的应用，供后面的启动场景复用。
    const result = path.join(report, 'package.json');
    run('安装包验收', process.execPath, [path.join(tools, 'verify-unix.mjs'), image, '--mode', 'launcher', '--result', result, '--keep'], { ...env, TMPDIR: stage });
    const record = JSON.parse(fs.readFileSync(result, 'utf8'));
    assert.equal(record.verdict, 'PASS', '安装包没有在目标系统通过');
    assert.equal(record.mode, 'launcher', '应使用随包启动器完成验收');
    assert.match(record.target, /^darwin-(arm64|x64)$/);
    assert.ok(record.results.length && record.results.every((r) => r.ok === true), '安装包结果为空或含有失败项');
    for (const name of ['逐个核对文件清单', '签名完整', '运行之后签名仍然完整']) {
      assert.ok(record.results.some((r) => r.name === name), '安装包验收记录缺少  ' + name);
    }
    Object.assign(summary, { target: record.target, translated: record.target !== 'darwin-' + summary.host, builtAt: record.builtAt });
    const copies = fs.readdirSync(stage).filter((name) => name.startsWith('owl-verify-'));
    assert.equal(copies.length, 1, '无法定位唯一的验收副本');
    const inside = (file) => {
      const absolute = fs.realpathSync(file);
      if (!absolute.startsWith(stage + path.sep)) throw new Error('拒绝调用临时验收目录以外的程序。');
      return absolute;
    };
    const res = inside(path.join(stage, copies[0], '安装 位置', 'OwlAgent.app', 'Contents/Resources'));
    summary.bundleResources = checkBundleResources(repo, res);
    summary.steps.push('启动页和菜单帮助与源码一致');
    const app = inside(path.join(res, 'app'));
    const python = inside(path.join(res, 'runtime/python/bin/python3'));
    Object.assign(summary, checkRuntimeSources(repo, app, lib, listTree, python, env));
    summary.steps.push('启动脚本与源码一致');
    summary.steps.push('随包引擎、资源和语音入口与源码一致');
    summary.steps.push('随包引擎预编译缓存与源码一致');
    summary.staticLogos = checkStaticLogos(repo, app, inside);
    summary.steps.push('启动页引用两种静态图标，文件与源码一致');
    const node = inside(path.join(res, 'runtime/node/bin/node'));
    const tests = [path.join(repo, 'scripts/test-posix-native.mjs'), '--app', app];
    run('启动场景清单', node, [...tests, '--list']);
    const cases = fs.readFileSync(path.join(report, '启动场景清单.log'), 'utf8').split(/\r?\n/).filter(Boolean);
    assert.ok(cases.length, '启动场景清单为空');
    nativeTemp = fs.mkdtempSync(path.join(temporary, 'owl-native-'));
    run('启停和故障恢复', node, tests, { ...env, TMPDIR: nativeTemp });
    const log = fs.readFileSync(path.join(report, '启停和故障恢复.log'), 'utf8');
    summary.nativeCases = countNativeCases(cases, log);
    summary.verdict = 'PASS';
  } catch (e) {
    summary.error = e.message;
    throw e;
  } finally {
    if (nativeTemp) {
      const directory = path.basename(nativeTemp);
      try {
        const count = cleanNativeTemp(nativeTemp, summary.verdict === 'PASS');
        if (count) summary.retainedStops = { directory, count, note: '已保留停止标记，请在测试系统重启后清理此临时目录。' };
      } catch {
        summary.verdict = 'FAIL';
        summary.cleanupError = '启停验收临时目录未清理完，请在测试系统重启后核对 ' + directory;
        process.exitCode = 1;
      }
    }
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); }
    catch (e) { summary.verdict = 'FAIL'; summary.cleanupError = e.message; process.exitCode = 1; }
    fs.writeFileSync(path.join(report, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
    console.log(summary.verdict + '  自动检查。' + summary.manual);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => { console.error('FAIL  ' + err.message); process.exitCode = 1; });
}
