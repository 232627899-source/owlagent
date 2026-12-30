#!/usr/bin/env node
// 三维动画运行时同步：把「三维动画生成程序」整理成随 OwlAgent 一起带的一份（程序 + 渲染内核 + 依赖库 + 素材）。
//
//   node scripts/prepare-animation-runtime.mjs --source <生成程序文件夹> [--dest <目录>] [--with-listen-model]
//                                              [--listen-dest <目录>] [--prune] [--dry-run]
//
// 三条原则：
//   ① 只拷不改——程序文件原样带过来（以后程序升级，再跑一遍本脚本即可）；片子、输出、日志落到哪由接入层的引导器决定。
//   ② 不能给第三方的扫描人物素材、网页预览的导出数据、已渲染的画面和成片一律不带；与本系统同版本的视频处理组件不重复带；
//      许可与本产品不兼容的出图组件（本系统 2026-07-21 起已全量迁出）绝不带——原程序 2026-11-20 起也已换成可随包的库，这条留作兜底。
//   ③ 配音后的听写核对组件（模型 + 它专用的库，约 1.7GB）单独放一处，带不带由 --with-listen-model 决定；不带时配音照常，只是不做听写核对。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKIP_NAMES = new Set(['__pycache__', 'Thumbs.db', '.DS_Store']);
const HEAVY_DIRS = new Set(['frames', 'work', 'out', 'sig', '参考成片', '输出']);
const LISTEN_PACKAGES = ['faster_whisper', 'ctranslate2', 'av', 'onnxruntime', 'tokenizers', 'huggingface_hub', 'hf_xet'];
/** 许可与本产品不兼容、绝不随包的库（连同它捎带的小包）。 */
const BLOCKED_PACKAGES = ['pymupdf', 'fitz', 'pymupdf4llm'];
const EXAMPLE_EXT = new Set(['.py', '.json', '.txt', '.md']);
const EXAMPLE_MAX_BYTES = 512 * 1024;
const TEMPLATE_FILM = '新片模板';
const PACK_SAMPLES = '_新建用的样板';
const PACK_SETTINGS = '设置.json';
/** 同步时绝不删的位置（运行中攒下的缓存：合成过的旁白录音、素材检查结果）。 */
const KEEP_PREFIXES = ['lib/cache/', 'lib/kit/cache/'];

const isHeavyDir = (name) => HEAVY_DIRS.has(name) || name.startsWith('frames');

/** pylib 下的一层名字是不是听写核对专用的库（包目录、它的 .libs、它的 dist-info）。 */
export function isListenPackage(name) {
  return packageMatch(name, LISTEN_PACKAGES);
}

const packageMatch = (name, list) => {
  const low = String(name).toLowerCase();
  return list.some((pkg) => low === pkg || low === `${pkg}.libs` || (low.startsWith(`${pkg}-`) && low.endsWith('.dist-info')));
};

/** pylib 下的一层名字是不是绝不随包的库。 */
export function isBlockedPackage(name) {
  return packageMatch(name, BLOCKED_PACKAGES);
}

/** 整个目录是否不用往里走（46GB 的画面帧就是靠这里挡在门外的）。rel 用正斜杠、相对生成程序根。 */
export function pruneDir(rel, opts = {}) {
  const segs = rel.split('/');
  const name = segs[segs.length - 1];
  if (SKIP_NAMES.has(name)) return true;
  if (rel === 'app/web/films' || rel === 'app/web/models') return true;
  if (rel === 'lib/assets/people_scan' || rel === 'lib/assets_extra') return true;
  if (rel === 'runtime/ffmpeg') return true;
  if (rel === 'runtime/whisper') return !opts.withListen;
  if (segs.length === 3 && segs[0] === 'runtime' && segs[1] === 'pylib' && isBlockedPackage(name)) return true;
  if (segs.length === 3 && segs[0] === 'runtime' && segs[1] === 'pylib' && isListenPackage(name)) return !opts.withListen;
  if (segs.length === 1) return !['app', 'lib', 'runtime', '影片', '资料包'].includes(name);
  if ((segs[0] === '影片' || segs[0] === '资料包') && segs.length >= 3 && isHeavyDir(name)) return true;
  return false;
}

/**
 * 一个文件去哪：{ to: 'bundle' | 'listen', rel } 或 null（不带）。size 只用于示例脚本的体积上限。
 * 纯函数——规则全在这里，测试直接喂路径。
 */
export function mapEntry(rel, opts = {}, size = 0) {
  const segs = rel.split('/');
  const name = segs[segs.length - 1];
  const ext = path.posix.extname(name).toLowerCase();
  for (let i = 1; i <= segs.length - 1; i += 1) {
    if (pruneDir(segs.slice(0, i).join('/'), opts)) return null;
  }
  if (SKIP_NAMES.has(name) || ext === '.pyc' || ext === '.blend1') return null;
  const top = segs[0];
  if (segs.length === 1) return ext === '.md' || ext === '.txt' ? { to: 'bundle', rel: `docs/${name}` } : null;
  if (top === 'app') return { to: 'bundle', rel };
  if (top === 'lib') return rel === 'lib/kit/people_scan.py' ? null : { to: 'bundle', rel };
  if (top === 'runtime') {
    if (segs[1] === 'whisper') return { to: 'listen', rel: `model/${segs.slice(2).join('/')}` };
    if (segs[1] === 'pylib' && isListenPackage(segs[2])) return { to: 'listen', rel: `pylib/${segs.slice(2).join('/')}` };
    return { to: 'bundle', rel };
  }
  if (top === '影片') {
    if (segs[1] === TEMPLATE_FILM) return { to: 'bundle', rel: `seed/${rel}` };
    if (!EXAMPLE_EXT.has(ext) || name === 'person_scan.py' || size > EXAMPLE_MAX_BYTES) return null;
    return { to: 'bundle', rel: `examples/${rel}` };
  }
  if (top === '资料包') {
    if (segs[1] === PACK_SAMPLES) return { to: 'bundle', rel: `seed/${rel}` };
    if (segs.length === 2) return name === PACK_SETTINGS ? { to: 'bundle', rel: `seed/${rel}` } : null;
    if (!EXAMPLE_EXT.has(ext) || size > EXAMPLE_MAX_BYTES) return null;
    return { to: 'bundle', rel: `examples/${rel}` };
  }
  return null;
}

const listDir = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/**
 * 渲染内核与它自带的解释器在哪（按目录形态认，不认名字）：
 *   Windows  runtime/<内核>/<内核>.exe                            + <版本>/python/bin/python.exe
 *   macOS    runtime/<内核>/<名字>.app/Contents/MacOS/<名字>       + Contents/Resources/<版本>/python/bin/python3.x
 *   Linux    runtime/<内核>/<内核>                                + <版本>/python/bin/python3.x
 */
export function detectKernel(bundleRoot) {
  const runtime = path.join(bundleRoot, 'runtime');
  for (const dir of listDir(runtime)) {
    if (!dir.isDirectory()) continue;
    const base = `runtime/${dir.name}`;
    const app = listDir(path.join(runtime, dir.name)).find((e) => e.isDirectory() && e.name.endsWith('.app'))?.name;
    const shapes = [
      { kernel: `${base}/${dir.name}.exe`, versions: base, python: /^python\.exe$/ },
      ...(app ? [{ kernel: `${base}/${app}/Contents/MacOS/${app.slice(0, -4)}`, versions: `${base}/${app}/Contents/Resources`, python: /^python3\.\d+$/ }] : []),
      { kernel: `${base}/${dir.name}`, versions: base, python: /^python3\.\d+$/ },
    ];
    for (const shape of shapes) {
      if (!fs.statSync(path.join(bundleRoot, shape.kernel), { throwIfNoEntry: false })?.isFile()) continue;
      for (const ver of listDir(path.join(bundleRoot, shape.versions))) {
        const bin = `${shape.versions}/${ver.name}/python/bin`;
        const python = listDir(path.join(bundleRoot, bin)).find((e) => shape.python.test(e.name))?.name;
        if (python) return { kernel: shape.kernel, python: `${bin}/${python}` };
      }
    }
  }
  return null;
}

/** macOS 的 .app 和 Linux 的动态库里有指向同伴的链接，要照样带上；指到渲染内核文件夹外面的不要。 */
function innerLink(root, rel) {
  if (!rel.startsWith('runtime/')) return '';
  const to = fs.readlinkSync(path.join(root, rel));
  const full = path.posix.normalize(path.posix.join(path.posix.dirname(rel), to));
  return !path.isAbsolute(to) && full.startsWith('runtime/') ? to : '';
}

function* walk(root, rel, opts) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) { // 链接一律不跟进去：防把别处的大目录带进来
      if (innerLink(root, child)) yield child;
      continue;
    }
    if (e.isDirectory()) {
      if (!pruneDir(child, opts)) yield* walk(root, child, opts);
    } else if (e.isFile()) {
      yield child;
    }
  }
}

const sameFile = (src, dst) => {
  try {
    const d = fs.statSync(dst);
    return d.isFile() && d.size === src.size && Math.abs(d.mtimeMs - src.mtimeMs) < 2000;
  } catch {
    return false;
  }
};

function listFiles(root, rel = '') {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(root, child));
    else out.push(child);
  }
  return out;
}

/** 同步主体。返回统计；dryRun 只算不拷。 */
export function sync({ source, dest, listenDest, withListen = false, prune = false, dryRun = false, log = () => {} }) {
  for (const need of ['app/jsfilm.py', 'lib/kit', 'runtime/pylib']) {
    if (!fs.existsSync(path.join(source, need))) throw new Error(`这不像三维动画生成程序的文件夹（缺 ${need}）：${source}`);
  }
  const opts = { withListen };
  const stats = { bundle: { files: 0, bytes: 0, copied: 0 }, listen: { files: 0, bytes: 0, copied: 0 }, skippedBig: 0 };
  const planned = { bundle: new Set(), listen: new Set() };
  let seen = 0;
  for (const rel of walk(source, '', opts)) {
    const srcPath = path.join(source, rel);
    const st = fs.lstatSync(srcPath);
    const target = mapEntry(rel, opts, st.size);
    if (!target) {
      if (st.size > EXAMPLE_MAX_BYTES && /^(影片|资料包)\//.test(rel)) stats.skippedBig += 1;
      continue;
    }
    const base = target.to === 'listen' ? listenDest : dest;
    const dstPath = path.join(base, target.rel);
    const bucket = stats[target.to];
    bucket.files += 1;
    bucket.bytes += st.size;
    planned[target.to].add(target.rel);
    if (st.isSymbolicLink()) {
      if (!dryRun) {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.rmSync(dstPath, { force: true });
        fs.symlinkSync(innerLink(source, rel), dstPath);
      }
    } else if (!dryRun && !sameFile(st, dstPath)) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
      fs.utimesSync(dstPath, st.atime, st.mtime);
      bucket.copied += 1;
    }
    seen += 1;
    if (seen % 2000 === 0) log(`  已处理 ${seen} 个文件 …`);
  }
  const extras = [];
  if (fs.existsSync(dest)) {
    for (const rel of listFiles(dest)) {
      if (rel === 'bundle.json' || planned.bundle.has(rel)) continue;
      if (KEEP_PREFIXES.some((p) => rel.startsWith(p)) || rel.split('/').includes('__pycache__')) continue;
      extras.push(rel);
    }
  }
  if (prune && !dryRun) {
    for (const rel of extras) {
      fs.rmSync(path.join(dest, rel), { force: true });
      // 清空了的文件夹一并收掉（一直收到同步目标为止），免得留下一串空壳让人以为那个库还在
      let dir = path.dirname(path.join(dest, rel));
      while (dir.length > dest.length && dir.startsWith(dest)) {
        try {
          fs.rmdirSync(dir);
        } catch {
          break;
        }
        dir = path.dirname(dir);
      }
    }
  }
  let manifest = null;
  if (!dryRun) {
    const found = detectKernel(dest);
    if (!found) throw new Error('同步完了，但没认出渲染内核和它自带的解释器（runtime 下的目录形态变了）。');
    let note = '';
    try {
      note = fs.readFileSync(path.join(dest, 'docs', '版本和来源.txt'), 'utf8').split(/\r?\n/)[0].replace(/^﻿/, '').trim();
    } catch { /* 没有这份说明不影响使用 */ }
    manifest = {
      id: 'showcase_animation',
      syncedAt: new Date().toISOString(),
      sourceNote: note,
      kernel: found.kernel,
      python: found.python,
      files: stats.bundle.files,
      bytes: stats.bundle.bytes,
    };
    fs.writeFileSync(path.join(dest, 'bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    if (withListen && stats.listen.files) {
      fs.writeFileSync(path.join(listenDest, 'listen.json'), `${JSON.stringify({ syncedAt: manifest.syncedAt, files: stats.listen.files, bytes: stats.listen.bytes }, null, 2)}\n`, 'utf8');
    }
  }
  return { stats, extras, pruned: prune && !dryRun ? extras.length : 0, manifest };
}

const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const valueOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] || '' : '');
  const source = valueOf('--source');
  if (!source) {
    console.error('用法：node scripts/prepare-animation-runtime.mjs --source <三维动画生成程序文件夹> [--with-listen-model] [--prune] [--dry-run]');
    process.exit(2);
  }
  const dest = path.resolve(valueOf('--dest') || path.join(root, '本地多模态', 'engines', 'animation3d'));
  const listenDest = path.resolve(valueOf('--listen-dest') || path.join(root, '本地多模态', 'models', 'animation3d-listen'));
  const withListen = args.includes('--with-listen-model');
  const dryRun = args.includes('--dry-run');
  console.log(`[animation] 从 ${path.resolve(source)}`);
  console.log(`[animation] 到 ${dest}${dryRun ? '（空跑：只算不拷）' : ''}`);
  const started = Date.now();
  const r = sync({ source: path.resolve(source), dest, listenDest, withListen, prune: args.includes('--prune'), dryRun, log: (s) => console.log(s) });
  console.log(`[animation] 程序与渲染内核：${r.stats.bundle.files} 个文件 / ${mb(r.stats.bundle.bytes)}，这次拷了 ${r.stats.bundle.copied} 个`);
  if (withListen) console.log(`[animation] 听写核对组件：${r.stats.listen.files} 个文件 / ${mb(r.stats.listen.bytes)}，这次拷了 ${r.stats.listen.copied} 个 → ${listenDest}`);
  else console.log('[animation] 听写核对组件：这次没带（配音照常，只是不做听写核对；要带加 --with-listen-model）');
  if (r.extras.length) console.log(`[animation] 目标里多出来 ${r.extras.length} 个源里已经没有的文件${r.pruned ? '，已清掉' : '（没动；要清加 --prune）'}`);
  if (r.manifest) console.log(`[animation] 渲染内核：${r.manifest.kernel}`);
  console.log(`[animation] 完成，用时 ${((Date.now() - started) / 1000).toFixed(0)} 秒`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (e) {
    console.error(`[animation] 没做成：${e.message}`);
    process.exit(1);
  }
}
