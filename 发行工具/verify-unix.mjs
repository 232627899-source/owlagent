#!/usr/bin/env node
// macOS / Linux 安装包验证：像用户那样解开，在干净环境里真启动、真干活、真停掉，看有没有留下东西。
//
// 用法：node 发行工具/verify-unix.mjs <安装包 .dmg / .tar.gz，或已解开的目录> [选项]
//   目标机器上没有 Node.js 时，可以用包里自带的：OwlAgent/runtime/node/bin/node 发行工具/verify-unix.mjs ...
//   --mode launcher|direct   launcher 走随包启动器（用户实际走的路，缺省）；direct 直接起随包监督器，只在启动器还没写好时用
//   --static-only            只查文件，不启动（给别的系统的包用）。结论是 UNVERIFIED，不算通过
//   --upgrade                Linux：再跑一遍真实升级和自动换回
//   --result <文件>          把结论写成 JSON
//   --keep                   留下临时目录
//
// 干净环境：独立的主目录、只含系统目录的 PATH、没用过的端口。只结束自己起的进程，不碰正在运行的 OwlAgent。
// 结论：PASS 全部通过；FAIL 有不通过；UNVERIFIED 没有在目标系统上真跑。退出码 0 / 1 / 4。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TARGETS, inspectPackage, macAppProblems, scriptClosure, readyService, sameBuild } from './unix-lib.mjs';
import { listTree, sha256File, verifyManifest } from '../scripts/package-manifest.mjs';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail: String(detail).slice(0, 2000) });
  console.log(`${ok ? '[通过]' : '[不通过]'} ${name}${detail ? `  ${String(detail).slice(0, ok ? 300 : 1500)}` : ''}`);
  return !!ok;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const opts = { mode: 'launcher' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') opts.mode = argv[++i];
    else if (arg === '--result') opts.result = path.resolve(argv[++i]);
    else if (arg === '--static-only') opts.staticOnly = true;
    else if (arg === '--upgrade') opts.upgrade = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg.startsWith('-') || opts.source) throw new Error(`认不出的参数：${arg}`);
    else opts.source = path.resolve(arg);
  }
  if (!opts.source || !fs.existsSync(opts.source)) throw new Error('请写上要验证的安装包');
  if (!['launcher', 'direct'].includes(opts.mode)) throw new Error('--mode 只能是 launcher 或 direct');
  return opts;
}

function must(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (r.error || r.status !== 0) throw new Error(`${command} ${args[0]} 失败：${r.error?.message || String(r.stderr).slice(-800)}`);
  return r.stdout;
}

/** 解到名字带中文和空格的目录：用户的文件夹常常就是这样。返回程序根（macOS 是 Contents/Resources）。 */
function unpack(source, work) {
  const into = path.join(work, '安装 位置');
  fs.mkdirSync(into, { recursive: true });
  if (source.endsWith('.dmg')) {
    const mount = path.join(work, 'dmg');
    fs.mkdirSync(mount);
    must('hdiutil', ['attach', source, '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount]);
    try {
      check('磁盘映像里有应用、应用程序快捷方式和说明', fs.existsSync(path.join(mount, 'OwlAgent.app')) && fs.readlinkSync(path.join(mount, 'Applications')) === '/Applications' && fs.existsSync(path.join(mount, '第一次打开请先看.txt')));
      must('ditto', [path.join(mount, 'OwlAgent.app'), path.join(into, 'OwlAgent.app')]);
    } finally { must('hdiutil', ['detach', mount, '-force']); }
  } else if (fs.statSync(source).isDirectory()) {
    const name = path.basename(source);
    fs.cpSync(source, path.join(into, name), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE });
  } else {
    must('tar', ['-xzf', source, '-C', into], { env: { ...process.env, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' } });
  }
  const top = fs.readdirSync(into);
  check('解开后只有一个顶层目录', top.length === 1 && /^OwlAgent(\.app)?$/.test(top[0]), top.join('、'));
  const app = path.join(into, top[0]);
  return top[0].endsWith('.app') ? { root: path.join(app, 'Contents', 'Resources'), bundle: app } : { root: app, bundle: '' };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

function request(port, url, { method = 'GET', headers = {}, body, timeout = 10_000 } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, agent: false, timeout }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.on('error', () => resolve(null));
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 不是 JSON */ }
        resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), body: buf, json });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

async function waitHealth(port, ms) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    last = await request(port, '/api/health', { timeout: 3000 });
    if (readyService(last)) return last;
    await sleep(500);
  }
  return last;
}

/** 随包 Python 的检查：锁里的库都在、版本对、能用；引擎从包里加载；Office 文件真写真读。 */
const LIB_PROBE = String.raw`
import importlib, importlib.metadata as md, json, os, re, sys
root = sys.argv[1]
import owlagent_engine.cli
assert os.path.realpath(owlagent_engine.__file__).startswith(os.path.realpath(os.path.join(root, "app", "engine")) + os.sep), owlagent_engine.__file__
names = {"pillow": "PIL", "python-docx": "docx", "python-pptx": "pptx", "pdfminer.six": "pdfminer", "pillow-heif": "pillow_heif", "pycryptodomex": "Cryptodome"}
bad = []; count = 0
for line in open(os.path.join(root, "app", "engine", "requirements.lock"), encoding="utf-8"):
    text = line.strip()
    if not text or text.startswith("#") or "dev-only" in text: continue
    spec, _, marker = text.split(" #")[0].partition(";")
    if marker:
        one = r"python_version\s*(?:<|>=)\s*'[\d.]+'"
        assert re.fullmatch(one + r"(?:\s+and\s+" + one + ")*", marker.strip()), "unsupported environment marker: " + marker
        ok = True
        for op, ver in re.findall(r"python_version\s*(<|>=)\s*'([\d.]+)'", marker):
            want = tuple(map(int, ver.split(".")))
            ok = ok and (sys.version_info[:2] < want if op == "<" else sys.version_info[:2] >= want)
        if not ok: continue
    name, ver = spec.strip().split("==")
    try:
        have = md.version(name)
        importlib.import_module(names.get(name.lower(), name.replace("-", "_")))
        if have != ver.strip(): bad.append("%s %s != %s" % (name, have, ver))
    except Exception as exc: bad.append("%s: %r" % (name, exc))
    count += 1
outside = [p for p in sys.path if p and not os.path.realpath(p).startswith(os.path.realpath(root) + os.sep)]
print(json.dumps({"count": count, "bad": bad, "outside": outside, "version": sys.version.split()[0]}))
`;

const OFFICE_PROBE = String.raw`
import base64, io, json, sys, ssl, sqlite3, lzma, bz2, zlib, ctypes, hashlib
import certifi
ssl.create_default_context(cafile=certifi.where())
from docx import Document
from pptx import Presentation
from pptx.util import Inches
from openpyxl import Workbook, load_workbook
doc = Document(); doc.add_paragraph("安装包验证"); buf = io.BytesIO(); doc.save(buf)
assert Document(io.BytesIO(buf.getvalue())).paragraphs[0].text == "安装包验证"
book = Workbook(); book.active["A1"] = 123; buf = io.BytesIO(); book.save(buf)
assert load_workbook(io.BytesIO(buf.getvalue())).active["A1"].value == 123
deck = Presentation(); slide = deck.slides.add_slide(deck.slide_layouts[6])
slide.shapes.add_textbox(Inches(1), Inches(1), Inches(8), Inches(2)).text_frame.text = "安装包验证"
buf = io.BytesIO(); deck.save(buf)
print(json.dumps({"pptx_b64": base64.b64encode(buf.getvalue()).decode(), "name": "安装包验证"}))
`;

function engineChecks(root, env, work) {
  const node = path.join(root, 'runtime/node/bin/node');
  const python = path.join(root, 'runtime/python/bin/python3');
  const version = JSON.parse(fs.readFileSync(path.join(root, 'owlagent-version.json'), 'utf8'));
  const call = (exe, args, options = {}) => spawnSync(exe, args, { env, cwd: work, encoding: 'utf8', timeout: 180_000, maxBuffer: 128 * 1024 * 1024, ...options });
  const nv = call(node, ['--version']);
  check('随包 Node.js 能运行', nv.stdout?.trim() === `v${version.node}`, nv.stdout?.trim() || nv.stderr || nv.error?.message);

  const libs = call(python, ['-X', 'utf8', '-c', LIB_PROBE, root]);
  let info = {};
  try { info = JSON.parse(libs.stdout.trim().split('\n').pop()); } catch { /* 下面判 */ }
  check('随包 Python 能加载引擎和锁定的全部库，版本一致', info.count > 0 && info.bad?.length === 0 && info.version === version.python, info.count ? `${info.count} 个库，Python ${info.version}${info.bad.length ? `，问题：${info.bad.join('；')}` : ''}` : (libs.stderr || libs.error?.message));
  check('随包 Python 只从安装目录里找库', info.outside?.length === 0, (info.outside || []).join('、'));

  const office = call(python, ['-X', 'utf8', '-c', OFFICE_PROBE]);
  const deck = office.stdout?.trim().split('\n').pop() || '';
  check('随包 Python 能新建并读回 Word、Excel、PPT', office.status === 0 && deck.startsWith('{'), office.stderr?.slice(-800));
  const produce = (command, input) => {
    const r = call(python, ['-m', 'owlagent_engine.cli', command], { input, cwd: path.join(root, 'app/engine') });
    for (const line of (r.stdout || '').split('\n')) {
      try { const e = JSON.parse(line); if (e.type === 'file' && e.b64) return { buf: Buffer.from(e.b64, 'base64') }; } catch { /* 不是事件行 */ }
    }
    return { buf: Buffer.alloc(0), why: (r.stderr || r.stdout || r.error?.message || '').slice(-800) };
  };
  const pdf = deck ? produce('pptx2pdf', deck) : { buf: Buffer.alloc(0), why: '没有 PPT 可转' };
  check('引擎把 PPT 转成 PDF', pdf.buf.subarray(0, 4).toString() === '%PDF', pdf.why || `${pdf.buf.length} 字节`);
  const word = produce('docgen', JSON.stringify({ format: 'docx', title: '安装包验证', markdown: '# 安装包验证\n\n正文一段。\n\n- 第一条\n- 第二条\n' }));
  check('引擎生成 Word 文档', word.buf.subarray(0, 2).toString() === 'PK', word.why || `${word.buf.length} 字节`);

  const backend = path.join(root, 'app/apps/backend');
  const sharp = call(node, ['--input-type=module', '-e', "import sharp from 'sharp'; const b = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123' } }).png().toBuffer(); console.log(b.subarray(1, 4).toString())"], { cwd: backend });
  check('图像库能出图', sharp.stdout?.trim() === 'PNG', sharp.stderr?.slice(-600));
  // 写成文件再跑：用 -e 的话，wasm 推理的子线程会继承 --input-type 而报错（Intel 芯片的 Mac 走 wasm）。
  const probe = path.join(work, 'embed-probe.mjs');
  fs.writeFileSync(probe, "const m = await import(process.argv[2]); const v = await m.embedOne('知识库语义检索'); let n = 0; for (const x of v) n += x * x; console.log('DIM', v.length, Math.sqrt(n).toFixed(3)); process.exit(0);");
  const emb = call(node, [probe, pathToFileURL(path.join(backend, 'dist/knowledge/embedder.js')).href], { cwd: backend });
  check('本地向量模型真出 512 维归一向量', /DIM 512 1\.000/.test(emb.stdout || ''), emb.status === 0 ? (emb.stdout || '').trim().split('\n').pop() : emb.stderr?.slice(-600));

  const out = path.join(work, '课件');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, '大纲.md'), '# 安装包验证\n\n## 第一章 开始\n\n### 先看结论\n\n- 第一点内容\n- 第二点内容\n- 第三点内容\n');
  const deckRun = call(node, [path.join(root, 'app/tools/training-deck/generate.js'), out], { cwd: out });
  const made = listTree(out).find((e) => e.rel.endsWith('.pptx'));
  check('内置课件生成器出 PPT', deckRun.status === 0 && made?.size > 10_000, made ? `${made.size} 字节` : `${deckRun.stdout || ''}${deckRun.stderr || ''}`.slice(-800));
}

// CLI 使用本机工具。测试可以传入隔离的进程与端口操作，不改动全局对象。
const liveHost = {
  process, spawn, spawnSync, freePort, waitHealth, request, sleep, check,
  tools: (root) => import(pathToFileURL(path.join(root, 'app/apps/backend/dist/runtime/posix-process.js')).href),
  procStatus: (pid) => fs.readFileSync('/proc/' + pid + '/status', 'utf8'),
  procExe: (pid) => fs.realpathSync('/proc/' + pid + '/exe'),
};

/** 起停的两种走法。都返回 { start, stop, data }。 */
function serviceFor(mode, root, bundle, env, port, { spawn, spawnSync, sleep }) {
  const node = path.join(root, 'runtime/node/bin/node');
  const data = bundle ? path.join(env.HOME, '.owlagent', 'app') : path.join(root, 'data', 'app');
  const full = { ...env, OWLAGENT_PORT: String(port) };
  if (mode === 'launcher') {
    const shell = path.join(root, 'owlagent.sh');
    const call = (...args) => {
      const [exe, argv] = fs.existsSync(shell) ? [shell, args] : [node, [path.join(root, 'app/scripts/posix-launcher.mjs'), ...args]];
      const r = spawnSync(exe, argv, { env: full, cwd: env.HOME, encoding: 'utf8', timeout: 200_000 });
      return { code: r.status, text: `${r.stdout || ''}${r.stderr || ''}${r.error?.message || ''}`.trim(), out: r.stdout || '' };
    };
    return { data, call, start: () => call('start', '--no-open'), stop: () => call('stop') };
  }
  let child;
  let log = '';
  return {
    data,
    start: () => {
      fs.rmSync(path.join(data, 'backend.stop'), { force: true });
      child = spawn(node, [path.join(root, 'app/scripts/supervisor.mjs')], { cwd: env.HOME, env: { ...full, OWLAGENT_SUP_DETACHED: '1', OWLAGENT_LAUNCHER: 'shell', OWLAGENT_NO_NANNY: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
      child.once('error', (err) => { log += err.message; });
      if (!child.pid) return { code: 1, text: '没有创建监督器进程' };
      for (const s of [child.stdout, child.stderr]) s.on('data', (part) => { log += part; });
      return { code: 0, text: '' };
    },
    stop: async () => {
      if (!child?.pid) return { code: 1, text: log || '没有可停止的监督器进程' };
      if (child.exitCode !== null || child.signalCode) return { code: child.exitCode ?? 1, text: log.slice(-800) };
      fs.writeFileSync(path.join(data, 'backend.stop'), '');
      const gone = new Promise((resolve) => (child.exitCode !== null || child.signalCode ? resolve() : child.once('exit', resolve)));
      child.kill('SIGTERM');
      await Promise.race([gone, sleep(40_000)]);
      return { code: child.exitCode ?? 1, text: log.slice(-800) };
    },
  };
}

// 命令行提到临时路径只能用来报错。额外清理前必须两次确认进程用户、真实映像和启动身份。
function cleanupIdentity(root, pid, id, { process, spawnSync, procStatus, procExe }) {
  if (typeof id?.image !== 'string' || !path.isAbsolute(id.image) || !id.commandLine || !Number.isFinite(id.createdAt) || id.createdAt <= 0) return '';
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid) || uid !== process.geteuid?.()) return '';
  try {
    const image = fs.realpathSync(id.image);
    if (!image.startsWith(root + path.sep) || fs.realpathSync(root) !== root) return '';
    const stat = fs.statSync(image);
    if (!stat.isFile()) return '';
    if (process.platform === 'linux') {
      const owner = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)$/m.exec(procStatus(pid));
      if (!owner || !owner.slice(1).every((v) => Number(v) === uid) || !id.startMark || procExe(pid) !== image) return '';
    } else if (process.platform === 'darwin') {
      const ps = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'uid=,ruid='], { encoding: 'utf8', timeout: 5000 });
      const owner = /^(\d+)[ \t]+(\d+)$/.exec(ps.stdout?.trim());
      if (ps.status !== 0 || !owner || Number(owner[1]) !== uid || Number(owner[2]) !== uid) return '';
    } else return '';
    return JSON.stringify([uid, image, stat.dev, stat.ino, id.createdAt, id.startMark, id.commandLine]);
  } catch { return ''; }
}

/** 程序文件在这个目录里、或命令行提到这个目录的进程。 */
async function processesUnder(root, host = liveHost) {
  const { process } = host;
  const tools = await host.tools(root);
  const real = fs.realpathSync(root);
  const rows = tools.posixProcessTable();
  if (!rows?.length) throw new Error('无法核实进程表');
  const found = [];
  for (const { pid, command } of rows) {
    if (!tools.isSinglePid(pid) || pid === 1 || pid === process.pid) continue;
    const id = tools.posixProcessIdentity(pid);
    if (![id?.image, id?.commandLine, command].some((s) => typeof s === 'string' && (s.includes(real) || s.includes(root)))) continue;
    const first = cleanupIdentity(root, pid, id, host);
    found.push({ pid, cleanup() {
      if (!first || first !== cleanupIdentity(root, pid, tools.posixProcessIdentity(pid), host)) return;
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已经退出 */ }
    } });
  }
  return found;
}

export async function liveChecks(root, bundle, env, mode, arch, host = liveHost) {
  const { freePort, waitHealth, request, check, process, sleep, spawnSync } = host;
  const port = await freePort();
  const service = serviceFor(mode, root, bundle, env, port, host);
  const version = JSON.parse(fs.readFileSync(path.join(root, 'owlagent-version.json'), 'utf8'));
  const before = bundle ? listTree(bundle).map((e) => `${e.rel}:${e.size}`).join('\n') : '';
  const t0 = Date.now();
  let completed = false;
  try {
    const begun = service.start();
    // 启动器等待超时会返回非零，后台仍可能继续启动。此时也要在独立的验收目录执行停止。
    if (!check('启动', begun.code === 0, begun.text.slice(-1200))) return;
    const health = await waitHealth(port, 120_000);
    if (!check('服务就绪', readyService(health), readyService(health) ? `用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒` : `${JSON.stringify(health)}\n${tail(path.join(service.data, 'logs', 'backend-boot.out'))}`)) return;
    const tools = await host.tools(root);
    const owner = tools.posixListeners([port])?.get(port);
    const who = owner ? tools.posixProcessIdentity(owner) : null;
    const node = fs.realpathSync(path.join(root, 'runtime/node/bin/node'));
    // Linux 上经转译运行时，系统报的是转译程序，只能看命令行。
    const translated = process.platform === 'linux' && process.arch !== arch;
    check('应答的就是包里的程序', translated ? Boolean(who?.commandLine?.includes(node)) : who?.image === node, who?.image || '查不到监听进程');
    const running = await request(port, '/api/version');
    check('版本接口与安装包一致', sameBuild(running, version), JSON.stringify(running?.json));
    const home = await request(port, '/');
    const index = fs.readFileSync(path.join(root, 'app/apps/frontend/dist/index.html'));
    check('首页就是包里的页面', home?.status === 200 && home.body.equals(index), `${home?.body.length} 字节`);
    const asset = /<script[^>]*\bsrc="(\/assets\/[^"?#]+\.js)"/.exec(index.toString('utf8'))?.[1];
    const script = asset && await request(port, asset);
    check('页面脚本能加载', script?.status === 200 && /javascript/.test(script.type) && script.body.equals(fs.readFileSync(path.join(root, 'app/apps/frontend/dist', asset))), asset);
    for (let i = 0; i < 40 && !fs.existsSync(path.join(service.data, 'seed-state.json')); i++) await sleep(500);
    check('出厂角色已播种', fs.existsSync(path.join(service.data, 'seed-state.json')), service.data);
    const token = fs.readFileSync(path.join(service.data, '.token'), 'utf8').trim();
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const status = (await request(port, '/api/admin/backup/status', { headers }))?.json;
    const inside = (p) => typeof p === 'string' && (path.resolve(p).startsWith(env.HOME + path.sep) || path.resolve(p).startsWith(path.dirname(service.data) + path.sep) || path.resolve(p).startsWith(env.TMPDIR + path.sep));
    if (check('备份位置在这次的隔离目录里', inside(status?.targetDir), status?.targetDir)) {
      const made = (await request(port, '/api/admin/backup/run-now', { method: 'POST', headers, body: '{}', timeout: 180_000 }))?.json;
      check('立即备份能出包', made?.ok === true && inside(made.file) && fs.existsSync(made.file), made?.file || JSON.stringify(made));
    }
    if (service.call) {
      const state = service.call('status', '--json');
      check('启动器认得正在运行', /"state"\s*:\s*"HOT"/.test(state.out), state.text.slice(-400));
      const dry = service.call('--dry-run');
      check('再次启动只会打开页面', /LAUNCH-JUDGE=HOT/.test(dry.out), dry.text.slice(-400));
    }
    completed = true;
  } finally {
    try {
      const halted = await service.stop();
      check('停止', halted.code === 0, halted.text.slice(-800));
    } catch (err) { check('停止', false, err?.message); }
    try {
      let left = [];
      for (let i = 0; i < 20; i++) { left = await processesUnder(root, host); if (!left.length) break; await sleep(500); }
      check('停止后没有残留进程', !left.length, left.map((p) => p.pid).join('、'));
      // 仅沿用完整验收后的清理。中途退出时不凭命令行片段额外发送信号。
      if (completed) for (const p of left) p.cleanup();
    } catch (err) { check('停止后没有残留进程', false, err?.message); }
    try { check('端口已经放开', !(await request(port, '/api/health', { timeout: 1000 }))); }
    catch (err) { check('端口已经放开', false, err?.message); }
  }
  if (service.call) check('停止后启动器判断为没有运行', /LAUNCH-JUDGE=COLD/.test(service.call('--dry-run').out));
  if (bundle) {
    check('运行没有往应用程序包里写东西', listTree(bundle).map((e) => `${e.rel}:${e.size}`).join('\n') === before);
    const signed = spawnSync('codesign', ['--verify', '--deep', '--strict', bundle], { encoding: 'utf8' });
    check('运行之后签名仍然完整', signed.status === 0, signed.stderr);
  } else {
    const problems = verifyManifest(root, { extra: false });
    check('运行之后程序文件没有变', !problems.length, problems.slice(0, 5).join('；'));
  }
}

const tail = (file, bytes = 1200) => { try { return fs.readFileSync(file, 'utf8').slice(-bytes); } catch { return ''; } };

/** 真升级一次：旧安装里放好数据和证书，升级后逐字节核对；再造一个起不来的新版，看会不会换回旧版。 */
function upgradeChecks(root, env, work, source, port) {
  const node = path.join(root, 'runtime/node/bin/node');
  const keep = { 'data/app/用户数据.txt': '不能动', 'data/components/models/模型.bin': 'x'.repeat(4096), 'cert/fullchain.pem': '证书' };
  for (const [rel, text] of Object.entries(keep)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
  fs.writeFileSync(path.join(root, 'app', '旧版才有的文件.txt'), '旧');
  const untouched = () => Object.entries(keep).every(([rel, text]) => fs.readFileSync(path.join(root, rel), 'utf8') === text);
  const run = (pack) => spawnSync(node, [path.join(root, 'app/scripts/posix-upgrade.mjs'), pack], { env: { ...env, OWLAGENT_PORT: String(port) }, cwd: env.HOME, encoding: 'utf8', timeout: 400_000 });
  const good = run(source);
  check('升级成功，旧程序换成新程序', good.status === 0 && !fs.existsSync(path.join(root, 'app', '旧版才有的文件.txt')) && fs.existsSync(path.join(root, '_upgrade-prev/app/旧版才有的文件.txt')), `${good.stdout}${good.stderr}`.slice(-800));
  check('升级没有动数据、组件和证书', untouched());

  const broken = path.join(work, '坏包');
  fs.mkdirSync(broken);
  must('tar', ['-xzf', source, '-C', broken]);
  const inner = path.join(broken, 'OwlAgent');
  fs.writeFileSync(path.join(inner, 'app/apps/backend/dist/index.js'), "console.error('故意起不来'); process.exit(78);\n");
  must(node, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(path.join(root, 'app/scripts/package-manifest.mjs')).href)}); m.writeManifest(${JSON.stringify(inner)});`]);
  const before = sha256File(path.join(root, 'app/apps/backend/dist/index.js'));
  const bad = run(inner);
  check('新版起不来时自动换回旧版', bad.status === 1 && sha256File(path.join(root, 'app/apps/backend/dist/index.js')) === before && /换回/.test(bad.stdout + bad.stderr), `${bad.stdout}${bad.stderr}`.slice(-800));
  check('换回之后数据、组件和证书仍然没动', untouched() && !fs.existsSync(path.join(root, '.owlagent-upgrade')));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-verify-')));
  let verdict = 'FAIL';
  try {
    const { root, bundle } = unpack(opts.source, work);
    const version = JSON.parse(fs.readFileSync(path.join(root, 'owlagent-version.json'), 'utf8'));
    const target = `${version.os}-${version.arch}`;
    console.log(`安装包：${path.basename(opts.source)}  目标 ${target}  版本 ${version.builtAt?.slice(0, 10)} ${version.commit}`);
    const { problems, stats } = inspectPackage(root, TARGETS[target], { launcher: opts.mode === 'launcher' });
    check('文件齐全，没有多余的东西，原生文件都是这个平台的', !problems.length, problems.length ? problems.slice(0, 10).join('；') : `${stats.files} 个文件，${stats.binaries} 个原生文件${stats.glibc ? `，最高用到 glibc ${stats.glibc}` : ''}`);
    const manifest = verifyManifest(root);
    check('逐个核对文件清单', !manifest.length, manifest.slice(0, 5).join('；'));
    const scripts = path.join(root, 'app/scripts');
    const missing = scriptClosure(scripts, fs.readdirSync(scripts).filter((f) => /\.m?js$/.test(f))).missing;
    check('随包脚本的依赖都在', !missing.length, missing.join('、'));
    if (bundle) {
      const shell = macAppProblems(bundle);
      check('应用自带窗口，两种芯片都有，权限说明齐全', !shell.length, shell.join('；'));
    }
    if (bundle && process.platform === 'darwin') {
      const signed = spawnSync('codesign', ['--verify', '--deep', '--strict', bundle], { encoding: 'utf8' });
      check('签名完整', signed.status === 0, signed.stderr);
    }

    const host = process.platform === version.os && !opts.staticOnly;
    if (host) {
      const home = path.join(work, '主 目录');
      const tmp = path.join(work, 'tmp');
      for (const dir of [home, tmp]) fs.mkdirSync(dir);
      const env = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: version.os === 'darwin' ? 'zh_CN.UTF-8' : 'C.UTF-8', PYTHONNOUSERSITE: '1' };
      if (process.arch !== version.arch) console.log(`提醒：这台机器是 ${process.arch}，下面经系统转译运行 ${version.arch} 程序。`);
      engineChecks(root, env, work);
      await liveChecks(root, bundle, env, opts.mode, version.arch);
      if (opts.upgrade) {
        if (bundle || opts.source.endsWith('.dmg')) throw new Error('--upgrade 只用于 Linux 包');
        upgradeChecks(root, env, work, opts.source, await freePort());
        const left = await processesUnder(root);
        check('升级之后没有残留进程', !left.length, left.map((p) => p.pid).join('、'));
        for (const p of left) p.cleanup();
      }
    }
    const failed = results.filter((r) => !r.ok);
    verdict = failed.length ? 'FAIL' : host ? 'PASS' : 'UNVERIFIED';
    console.log(`\n${verdict}  通过 ${results.length - failed.length} 项，不通过 ${failed.length} 项${verdict === 'UNVERIFIED' ? '。只查了文件，没有在目标系统上运行，不能当作已验证。' : ''}`);
    if (opts.result) {
      fs.writeFileSync(opts.result, JSON.stringify({
        verdict, target, commit: version.commit, builtAt: version.builtAt, mode: opts.mode,
        host: `${process.platform}-${process.arch} ${os.release()}`, translated: process.arch !== version.arch, checkedAt: new Date().toISOString(), results,
      }, null, 2) + '\n');
    }
  } finally {
    if (opts.keep) console.log(`临时目录：${work}`);
    else fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  process.exitCode = verdict === 'PASS' ? 0 : verdict === 'UNVERIFIED' ? 4 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => { console.error(`验证没能进行：${e.message}`); process.exitCode = 1; });
}
