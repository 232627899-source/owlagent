// macOS / Linux 安装包的规则：目标平台、哪些文件进包、哪些不进、怎么核对。
// build-unix.mjs（打包）和 verify-unix.mjs（验证）共用；这里只读写传进来的目录，不起子进程。
import fs from 'node:fs';
import path from 'node:path';
import { gitFiles } from '../scripts/repo-files.mjs';
import { linkInside, listTree } from '../scripts/package-manifest.mjs';

/** Linux 包要求的最低 glibc；macOS 包要求的最低系统。改这里要同步改说明文件。 */
export const MIN_GLIBC = '2.28';
export const MIN_MACOS = '14.0';

/**
 * 四个目标。wheels 是能装的轮子平台标签（从新到旧），canvas 等原生 npm 包按 os + cpu 挑。
 * 数组顺序就是 --target all 的打包顺序。
 */
export const TARGETS = {
  'darwin-arm64': { os: 'darwin', cpu: 'arm64', label: 'macOS（Apple 芯片）', wheels: ['macosx_14_0_arm64'] },
  'darwin-x64': { os: 'darwin', cpu: 'x64', label: 'macOS（Intel 芯片）', wheels: ['macosx_14_0_x86_64'] },
  'linux-x64': { os: 'linux', cpu: 'x64', label: 'Linux（x86_64）', wheels: ['manylinux_2_28_x86_64', 'manylinux_2_17_x86_64', 'manylinux2014_x86_64'] },
  'linux-arm64': { os: 'linux', cpu: 'arm64', label: 'Linux（ARM64）', wheels: ['manylinux_2_28_aarch64', 'manylinux_2_17_aarch64', 'manylinux2014_aarch64'] },
};

/** 发布件的名字。程序内「检查更新」（apps/backend/src/admin/update-check.ts）按同样的名字去找。 */
export function assetName(target, { portable = false } = {}) {
  const { os, cpu } = TARGETS[target];
  if (os === 'darwin' && portable) return `OwlAgent-public-macos-${cpu}.tar.gz`;
  return os === 'darwin' ? `OwlAgent-public-macos-${cpu}.dmg` : `OwlAgent-public-linux-${cpu}.tar.gz`;
}

/** 随包的运行时脚本入口；它们的本地 import 会顺着一起带上。optional 的是别处提供的，没有就不带。 */
export const RUNTIME_SCRIPTS = [
  'launcher-state.mjs', 'supervisor.mjs', 'health-domains.mjs', 'verify-stop.mjs',
  'posix-upgrade.mjs', 'package-manifest.mjs', 'owlagent-https-proxy.js',
];
export const OPTIONAL_SCRIPTS = ['posix-launcher.mjs', 'install-optional.mjs', 'optional-sources.json', 'support-bundle.mjs', 'start-speech.sh', 'start-local-chat.sh'];
/** 本机语音服务的入口（模型和依赖由 install-optional 另装）。少了它们，装好语音组件也起不来。 */
export const SPEECH_FILES = ['asr_gpu_server.py', 'tts_server.py', 'start_speech.py'];

/** 前后端两个子项目共用的图像库，只在 app/node_modules 放一份。 */
export const sharedPackages = ({ os, cpu }) => [
  'sharp', '@img/colour', `@img/sharp-${os}-${cpu}`, `@img/sharp-libvips-${os}-${cpu}`, 'detect-libc', 'semver',
];

/** 上游不再给 Intel 芯片的 Mac 出原生推理库，那边改用 wasm 版（后端 knowledge/onnx-wasm.ts）。 */
export const needsWasm = ({ os, cpu }) => os === 'darwin' && cpu === 'x64';

const DEV_FILE = /(?:\.(?:js|cjs|mjs)\.map|\.d\.[cm]?ts(?:\.map)?)$/;

/** 后端依赖里不进包的：开发文件、浏览器版和没启用的入口、别的平台的原生库。返回 true 表示不要。 */
export function skipBackendModule(rel, target, facts = {}) {
  const { os, cpu } = target;
  const under = (dir) => rel === dir || rel.startsWith(`${dir}/`);
  if (under('.bin') || rel === '.package-lock.json' || rel.includes('/.bin/') || rel.endsWith('/.bin')) return true;
  if (DEV_FILE.test(rel)) return true;
  if (under('@img') || sharedPackages(target).some(under)) return true;
  if (rel.startsWith('onnxruntime-web/') || rel === 'onnxruntime-web') {
    if (!needsWasm(target)) return true;
    // 只留用得到的纯处理器版本，显卡、浏览器几个版本有一百多 MB。
    if (/^onnxruntime-web\/(?:lib|docs|types)(?:\/|$)/.test(rel)) return true;
    if (rel.startsWith('onnxruntime-web/dist/') && !/\/(?:ort\.node\.min\.js|ort-wasm-simd-threaded\.(?:mjs|wasm))$/.test(rel)) return true;
  }
  if (under('onnxruntime-node/script')) return true;
  const ort = 'onnxruntime-node/bin/napi-v6';
  if (rel.startsWith(`${ort}/`)) {
    const [o, c, file] = rel.slice(ort.length + 1).split('/');
    if (o !== os || (c && c !== cpu)) return true;
    // 同一份动态库上游放了两个文件名。加载时认的是带主版本号的那个，另一个是重复的。
    if (file && os === 'darwin' && /^libonnxruntime\.\d+\.\d+.*\.dylib$/.test(file)) return true;
  }
  const tf = '@huggingface/transformers';
  if (under(`${tf}/src`) || under(`${tf}/types`)) return true;
  if (rel.startsWith(`${tf}/dist/`) && !/^transformers\.node\.[cm]js$/.test(rel.slice(tf.length + 6))) return true;
  if (facts.playwrightIsThin && (under('playwright/lib') || under('playwright-core/lib/vite'))) return true;
  if (facts.larkUsesLib && under('@larksuiteoapi/node-sdk/es')) return true;
  return false;
}

/** 哪些瘦身规则成立，看装好的依赖自己怎么写；上游改了入口，规则就自动不生效，保留完整依赖。 */
export function backendFacts(modules) {
  const read = (rel) => { try { return fs.readFileSync(path.join(modules, rel), 'utf8'); } catch { return ''; } };
  let lark = {};
  try { lark = JSON.parse(read('@larksuiteoapi/node-sdk/package.json') || '{}'); } catch { /* 读不出就不瘦身 */ }
  return {
    playwrightIsThin: /module\.exports = require\('playwright-core'\)/.test(read('playwright/index.js'))
      && /from 'playwright-core'/.test(read('playwright/index.mjs')),
    larkUsesLib: !lark.exports && /^(\.\/)?lib\//.test(lark.main || ''),
  };
}

/** 课件生成器里不进包的。它是 CommonJS，只用服务端渲染图标。 */
export function skipDeck(rel, target) {
  if (rel === '示例' || rel.startsWith('示例/') || rel === '输出' || rel.startsWith('输出/')) return true;
  if (!rel.startsWith('node_modules/')) return false;
  const mod = rel.slice('node_modules/'.length);
  const under = (dir) => mod === dir || mod.startsWith(`${dir}/`);
  if (under('.bin') || under('.cache') || mod === '.package-lock.json' || mod.includes('/.bin/')) return true;
  if (DEV_FILE.test(mod)) return true;
  if (under('@img') || under('@napi-rs') || under('pdfjs-dist') || sharedPackages(target).some(under)) return true;
  if (under('jszip/dist')) return true;
  const icon = /^react-icons\/([^/]+)\//.exec(mod);
  if (icon && !['fa', 'lib'].includes(icon[1])) return true;
  if (mod === 'react-icons/fa/index.mjs') return true;
  if (/^pptxgenjs\/dist\/pptxgen\.(?:bundle|min|es)\.js$/.test(mod)) return true;
  return /^react-dom\/cjs\/react-dom-(?:client|profiling|server(?:-legacy)?\.(?:browser|edge|bun))\./.test(mod);
}

/** 引擎里不进包的：虚拟环境、测试、缓存、根目录的临时脚本，以及单独分发的宣传片字体和参考片。 */
export function skipEngine(rel) {
  const parts = rel.split('/');
  if (parts.some((p) => ['__pycache__', '.pytest_cache', '.venv', '.ruff_cache', '_archive_test_out', 'build'].includes(p) || p.endsWith('.egg-info'))) return true;
  if (parts[0] === 'tests' || rel === 'unittest_json_runner.py' || /\.py[co]$/.test(rel)) return true;
  if (parts.length === 1 && /^_.*\.(?:py|pptx|pdf|png|docx)$/.test(rel)) return true;
  return /^owlagent_engine\/plugins\/showcase_promo\/(?:fonts|references)(?:\/|$)/.test(rel);
}

/** Python 运行时里用不到的：图形界面工具包、自带测试、头文件。Windows 随包的精简版同样没有这些。 */
export function skipPython(rel) {
  if (/^(?:include|share)(?:\/|$)/.test(rel)) return true;
  if (/^bin\//.test(rel)) return !/^bin\/python(?:3(?:\.\d+)?)?$/.test(rel);
  const lib = /^lib\/([^/]+)(.*)$/.exec(rel);
  if (!lib) return false;
  if (/^(?:itcl|tcl|tk|thread)\d|^libt(?:cl|k)|^pkgconfig$|^libpython/.test(lib[1])) return true;
  const std = /^\/([^/]+)(.*)$/.exec(lib[2]);
  if (!std || !/^python3\.\d+$/.test(lib[1])) return false;
  if (/^(?:test|idlelib|tkinter|turtledemo|ensurepip|turtle\.py|config-.*|__pycache__)$/.test(std[1])) return true;
  return /^lib-dynload$/.test(std[1]) && /^\/(?:_tkinter|_test|_xxtest|xxlimited|xxsubtype|_ctypes_test)/.test(std[2]);
}

/** 三方 Python 库里用不到的：测试、类型存根、Windows 启动器、pip 装 --target 时写的命令壳。 */
export function skipSitePackage(rel) {
  const parts = rel.split('/');
  if (parts[0] === 'bin' || parts.includes('__pycache__') || parts.includes('tests')) return true;
  return /\.(?:pyi|py[co]|exe)$/.test(rel) || /\.dist-info\/(?:direct_url\.json|REQUESTED)$/.test(rel);
}

/**
 * 仓库里某个目录下能进包的文件：git 认识的才算，临时草稿和没入库的产物不会混进去。
 * 拿不到 git（源码导出副本）时按盘上的列，靠上面的规则排除。
 */
export function repoTree(repo, dir, skip = () => false) {
  const root = path.join(repo, dir);
  const known = gitFiles(repo);
  const prefix = dir.endsWith('/') ? dir : `${dir}/`;
  const files = known && known.some((f) => f.startsWith(prefix))
    ? known.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)).filter((f) => fs.existsSync(path.join(root, f)))
    : listTree(root, { skip: (rel) => skip(rel) }).map((e) => e.rel);
  return files.filter((rel) => !skip(rel) && !/(?:^|\/)(?:\.DS_Store|\._[^/]*)$/.test(rel)).sort();
}

/** 复制时只留两种权限：能执行的 755，其余 644。能执行的必须真是程序或带 #! 的脚本。 */
export function copyFile(from, to) {
  const stat = fs.lstatSync(from);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (stat.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); return; }
  fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(to, (stat.mode & 0o111) && isProgram(to) ? 0o755 : 0o644);
}

export function copyTree(from, to, skip = () => false) {
  for (const entry of listTree(from, { skip })) copyFile(path.join(from, entry.rel), path.join(to, entry.rel));
}

function head(file, size = 4096) {
  const fd = fs.openSync(file, 'r');
  try { const buf = Buffer.alloc(size); return buf.subarray(0, fs.readSync(fd, buf, 0, size, 0)); } finally { fs.closeSync(fd); }
}

function isProgram(file) {
  const start = head(file, 64);
  if (start.subarray(0, 2).toString('latin1') === '#!') return true;
  const info = binaryInfo(start);
  return !!info && info.executable;
}

const MACH_CPU = { 0x01000007: 'x64', 0x0100000c: 'arm64' };
const ELF_CPU = { 0x3e: 'x64', 0xb7: 'arm64' };

/**
 * 认出原生程序和动态库是给谁用的。不是原生文件返回 null。
 * @param {Buffer} buf 文件开头（macOS 的最低系统要求在加载命令里，要给够 4096 字节以上）
 */
export function binaryInfo(buf) {
  if (buf.length < 20) return null;
  const be = buf.readUInt32BE(0);
  if (buf.readUInt32LE(0) === 0xfeedfacf) {
    const info = { os: 'darwin', cpus: [MACH_CPU[buf.readUInt32LE(4)] || 'other'], executable: buf.readUInt32LE(12) === 2, minOS: '' };
    let at = 32;
    for (let i = buf.length >= 32 ? buf.readUInt32LE(16) : 0; i > 0 && at + 16 <= buf.length; i--) {
      const cmd = buf.readUInt32LE(at);
      if (cmd === 0x32 || cmd === 0x24) { // LC_BUILD_VERSION / LC_VERSION_MIN_MACOSX
        const v = buf.readUInt32LE(at + (cmd === 0x32 ? 12 : 8));
        info.minOS = `${v >>> 16}.${(v >>> 8) & 0xff}`;
      }
      at += Math.max(8, buf.readUInt32LE(at + 4));
    }
    return info;
  }
  if (be === 0xcafebabe && buf.readUInt32BE(4) < 20) { // 通用二进制（Java 的 class 文件头相同，第二个字很大）
    const cpus = [];
    for (let i = 0; i < buf.readUInt32BE(4) && 8 + i * 20 + 4 <= buf.length; i++) cpus.push(MACH_CPU[buf.readUInt32BE(8 + i * 20)] || 'other');
    return { os: 'darwin', cpus, executable: true, minOS: '' };
  }
  if (be === 0x7f454c46) {
    const type = buf.readUInt16LE(16);
    return { os: 'linux', cpus: [ELF_CPU[buf.readUInt16LE(18)] || 'other'], executable: type === 2 || type === 3 };
  }
  if (buf.readUInt16LE(0) === 0x5a4d && buf.length >= 0x40) return { os: 'win32', cpus: ['other'], executable: true };
  return null;
}

/** 一个 Linux 原生文件最高要求到哪个 glibc（从符号版本字串里取，取不到返回空）。 */
export function maxGlibc(buf) {
  let best = 0;
  for (const m of buf.toString('latin1').matchAll(/GLIBC_2\.(\d{1,3})(?!\d)/g)) best = Math.max(best, Number(m[1]));
  return best ? `2.${best}` : '';
}

export const versionAbove = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

/** 随包脚本的本地 import 闭包，以及它们按文件名读的同目录 JSON。缺一个就报错，不带残缺的包出门。 */
export function scriptClosure(dir, entries) {
  const seen = new Set();
  const missing = [];
  const queue = [...entries];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) { missing.push(rel); continue; }
    seen.add(rel);
    if (!/\.[cm]?js$/.test(rel)) continue;
    const text = fs.readFileSync(file, 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
    for (const m of text.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`](\.{1,2}\/[^'"`$\r\n]+)['"`]/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (target.startsWith('../')) throw new Error(`随包脚本 ${rel} 引用了 scripts 之外的文件：${m[1]}`);
      queue.push(target);
    }
    for (const m of text.matchAll(/['"`/]([\w-]+\.json)['"`]/g)) if (fs.existsSync(path.join(dir, m[1]))) queue.push(m[1]);
  }
  return { files: [...seen].sort(), missing };
}

/** 真实配置、账号、令牌、证书私钥。只看文件名，不读内容；带 example / sample / template 的示例可以有。 */
const SECRET = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|[^/]*\.token|[^/]*\.vault-key|initial-admin-password\.txt|users\.json|models\.json|pending-delivery\.json|conversations\.json|messages\.json|sessions\.json|privkey[^/]*\.pem|[^/]*\.(?:key|pfx|p12))$/i;
const JUNK = /(?:^|\/)(?:\.DS_Store|\._[^/]*|\.git|\.venv|\.pytest_cache|\.ruff_cache|npm-debug\.log)(?:\/|$)/;

/** 包里必须有的（相对安装根，macOS 是 Contents/Resources）。 */
export function requiredFiles(target, { launcher = true, portable = false } = {}) {
  const { os, cpu } = target;
  const lib = os === 'darwin' ? 'dylib' : 'so';
  return [
    'owlagent-version.json', 'starting.html',
    'runtime/node/bin/node', 'runtime/node/LICENSE', 'runtime/python/bin/python3',
    'app/apps/backend/dist/index.js', 'app/apps/backend/package.json', 'app/apps/backend/seed/personas.json',
    'app/apps/frontend/dist/index.html', 'app/engine/owlagent_engine/cli.py',
    'app/tools/training-deck/generate.js', 'app/scripts/components-v2.json', 'app/scripts/supervisor.mjs', 'app/scripts/posix-upgrade.mjs',
    `app/node_modules/@img/sharp-${os}-${cpu}/package.json`, 'app/node_modules/sharp/package.json',
    'app/本地多模态/engines/fonts/NotoSansSC-Light.ttf', 'app/本地多模态/engines/fonts/NotoSansSC-Regular.otf', 'app/本地多模态/engines/fonts/OFL.txt',
    ...(needsWasm(target) ? ['ort.node.min.js', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'].map((f) => `app/apps/backend/node_modules/onnxruntime-web/dist/${f}`) : [
      `app/apps/backend/node_modules/onnxruntime-node/bin/napi-v6/${os}/${cpu}/onnxruntime_binding.node`,
      `app/apps/backend/node_modules/onnxruntime-node/bin/napi-v6/${os}/${cpu}/libonnxruntime.${lib === 'so' ? 'so.1' : '1.dylib'}`,
    ]),
    ...(launcher ? ['app/scripts/posix-launcher.mjs'] : []),
    ...(os === 'linux' ? ['install.sh', 'uninstall.sh', '使用说明.txt', 'cert/README.txt', 'app/deploy/linux/owlagent.service', 'app/deploy/linux/owlagent-https.service', 'app/deploy/linux/install-server.sh',
      'app/deploy/linux/install-files.sh', 'app/deploy/linux/check-install-stage.mjs', ...(launcher ? ['owlagent.sh'] : [])] : portable
      ? ['OwlAgent.command', 'OwlAgent-server.command', 'Install-components.command', 'Verify-on-macOS.command', '使用说明.txt']
      : ['OwlAgent.icns', '使用说明.txt']),
  ];
}

// 少一条，对应的功能就会被系统直接拒绝，而且多半不出提示。
const MAC_USAGE = ['AppleEvents', 'DesktopFolder', 'DocumentsFolder', 'DownloadsFolder', 'RemovableVolumes', 'NetworkVolumes', 'LocalNetwork', 'Microphone', 'Camera'];

/**
 * 查 Mac 应用外壳：主程序两种芯片都有、确实带着窗口，Info.plist 该写的都写了。返回问题清单。
 * 只读文件，不用系统工具，所以在 Linux 上也能查。
 * @param {string} bundle OwlAgent.app 的路径
 */
export function macAppProblems(bundle) {
  const problems = [];
  const read = (rel) => { try { return fs.readFileSync(path.join(bundle, 'Contents', rel)); } catch { problems.push(`缺文件：Contents/${rel}`); return Buffer.alloc(0); } };
  const program = read('MacOS/OwlAgent');
  const cpus = binaryInfo(program)?.cpus || [];
  for (const cpu of ['arm64', 'x64']) if (!cpus.includes(cpu)) problems.push(`主程序里没有 ${cpu} 那一份`);
  for (const name of ['WebKit', 'UserNotifications']) {
    const uses = program.toString('latin1').split(`/System/Library/Frameworks/${name}.framework/Versions/A/${name}\0`).length - 1;
    if (uses < cpus.length || !uses) problems.push(`主程序没有链接 ${name}`);
  }
  const plist = read('Info.plist').toString('utf8');
  const value = (key) => new RegExp(`<key>${key}</key>\\s*(?:<string>([^<]*)</string>|<(true|false)/>)`).exec(plist)?.slice(1).find((v) => v !== undefined) ?? '';
  const left = /@@\w+@@/.exec(plist);
  if (left) problems.push(`Info.plist 里还有没换掉的占位：${left[0]}`);
  for (const key of ['CFBundleIdentifier', 'CFBundleShortVersionString', 'CFBundleVersion', ...MAC_USAGE.map((name) => `NS${name}UsageDescription`)]) {
    if (!value(key).trim()) problems.push(`Info.plist 没有写 ${key}`);
  }
  if (value('LSMinimumSystemVersion') !== MIN_MACOS) problems.push(`Info.plist 里的最低系统是 ${value('LSMinimumSystemVersion')}，应为 ${MIN_MACOS}`);
  // 登录自启时只留菜单栏图标；同时只开一份；网页是本机的 http 地址；界面和系统弹窗都用中文。
  for (const key of ['LSUIElement', 'LSMultipleInstancesProhibited', 'NSAllowsLocalNetworking']) if (value(key) !== 'true') problems.push(`Info.plist 里的 ${key} 应为 true`);
  if (value('NSAllowsArbitraryLoads')) problems.push('Info.plist 不该放开全部不加密的连接（NSAllowsArbitraryLoads）');
  if (!/<key>CFBundleLocalizations<\/key>\s*<array>\s*<string>zh-Hans<\/string>/.test(plist)) problems.push('Info.plist 没有写明界面语言是中文，系统弹窗会变成英文');
  return problems;
}

/**
 * 把组装好的目录从头查一遍：该有的有、不该有的没有、每个原生文件都是给这个平台的。返回问题清单。
 * @param {string} root 安装根（macOS 传 Contents/Resources）
 * @param {{ os: string, cpu: string }} target
 * @param {{ launcher?: boolean, traces?: string[] }} [opts] traces 是不许出现在包里的字样（打包机的主目录、仓库路径）
 */
export function inspectPackage(root, target, { launcher = true, portable = false, traces = [] } = {}) {
  const problems = [];
  const stats = { files: 0, bytes: 0, binaries: 0, glibc: '', minOS: '' };
  for (const rel of requiredFiles(target, { launcher, portable })) if (!fs.existsSync(path.join(root, rel))) problems.push(`缺文件：${rel}`);
  const needles = traces.filter(Boolean).map((t) => Buffer.from(t));
  for (const entry of listTree(root)) {
    const { rel } = entry;
    if (entry.odd) { problems.push(`不是普通文件：${rel}`); continue; }
    if (/^data(?:\/|$)/.test(rel)) problems.push(`带了运行数据：${rel}`);
    if (/^cert\//.test(rel) && rel !== 'cert/README.txt') problems.push(`带了证书目录里的文件：${rel}`);
    if (SECRET.test(rel)) problems.push(`带了账号、令牌或私钥一类的文件：${rel}`);
    if (JUNK.test(rel) || (/^app\//.test(rel) && /\.[cm]?js\.map$/.test(rel))) problems.push(`带了开发痕迹：${rel}`);
    if (entry.link !== undefined) {
      if (!linkInside(rel, entry.link)) problems.push(`符号链接指到了包外：${rel} -> ${entry.link}`);
      else if (!fs.existsSync(path.join(root, rel))) problems.push(`符号链接是断的：${rel} -> ${entry.link}`);
      continue;
    }
    stats.files += 1;
    stats.bytes += entry.size;
    if (entry.mode !== 0o755 && entry.mode !== 0o644) problems.push(`权限不对（${entry.mode.toString(8)}）：${rel}`);
    const buf = fs.readFileSync(path.join(root, rel));
    const info = binaryInfo(buf);
    if (info) {
      stats.binaries += 1;
      if (info.os !== target.os || !info.cpus.includes(target.cpu)) problems.push(`不是给 ${target.os}-${target.cpu} 用的原生文件：${rel}`);
      if (info.minOS && versionAbove(info.minOS, stats.minOS || '0')) stats.minOS = info.minOS;
      if (info.minOS && versionAbove(info.minOS, MIN_MACOS)) problems.push(`要求 macOS ${info.minOS}，高于说明里的 ${MIN_MACOS}：${rel}`);
      const glibc = info.os === 'linux' ? maxGlibc(buf) : '';
      if (glibc && versionAbove(glibc, stats.glibc || '0')) stats.glibc = glibc;
      if (glibc && versionAbove(glibc, MIN_GLIBC)) problems.push(`要求 glibc ${glibc}，高于说明里的 ${MIN_GLIBC}：${rel}`);
    }
    for (const needle of needles) if (buf.includes(needle)) problems.push(`留有打包机的路径（${needle}）：${rel}`);
  }
  const node = path.join(root, 'runtime/node/bin/node');
  if (fs.existsSync(node) && !(fs.statSync(node).mode & 0o100)) problems.push('runtime/node/bin/node 没有可执行权限');
  return { problems, stats };
}

// 没有 Git 元数据的源码包也有构建时间。两个空提交号不能证明连上的就是本次安装的版本。
export function sameBuild(reply, version) {
  const actual = reply?.json;
  return reply?.status === 200 && actual?.product === 'OwlAgent' && version?.product === 'OwlAgent'
    && !!version.version && actual.version === version.version
    && !!version.builtAt && actual.buildAt === version.builtAt
    && (actual.commit || '') === (version.commit || '');
}

export function readyService(reply) {
  const health = reply?.json;
  return reply?.status === 200 && health?.product === 'OwlAgent' && health.alive === true && health.ready === true;
}
