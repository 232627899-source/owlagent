import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PROGRAM_ROOT } from '../config/paths.js';
import { componentsDir, expandHome } from '../core/platform/components-dir.js';

/**
 * 可选程序在哪（后端侧的唯一真源）：ffmpeg、三维渲染程序、语音服务的 Python、离线对话服务……
 * 浏览器内核要连沙箱、资料目录一起判断，在 core/platform/browsers.ts。
 *
 * 候选位置写在 engine/owlagent_engine/tool_locations.json，引擎 toolpaths.py 读同一份、走同样的顺序，
 * 所以同一台机器上两边找到的是同一个程序。
 *
 * macOS / Linux 的顺序：显式环境变量 → 可选组件目录 → 程序目录里的随包位置 → 系统常见安装位置 → PATH。
 * Windows 保持原来的位置和先后（程序目录里的「本地多模态」与 vendor）。
 */
interface ToolSpec {
  module?: string;
  env: string;
  exe?: string[];
  bundled?: string[];
  runtime?: string[];
  darwin?: string[];
  linux?: string[];
  bin?: string[];
}
interface ToolLocations {
  binDirs: Record<string, string[]>;
  tools: Record<string, ToolSpec>;
  ffmpegNeeds: Record<string, string[]>;
  modules: Record<string, { name: string; darwin?: string; linux?: Record<string, string>; manual?: string }>;
}
export interface ToolCandidate { source: 'env' | 'bundled' | 'system' | 'path'; file: string }

export const TOOL_LOCATIONS_FILE = path.join(PROGRAM_ROOT, 'engine', 'owlagent_engine', 'tool_locations.json');
let cachedSpec: ToolLocations | undefined;
const spec = (): ToolLocations => (cachedSpec ??= JSON.parse(fs.readFileSync(TOOL_LOCATIONS_FILE, 'utf8')) as ToolLocations);

/** 放 engines/ 与 models/ 的目录，先后就是查找顺序。显式指定了 OWLAGENT_LOCAL_MM_DIR 就只认它。 */
export function multimodalRoots(): string[] {
  const explicit = process.env.OWLAGENT_LOCAL_MM_DIR?.trim();
  if (explicit) return [path.resolve(explicit)];
  const bundled = path.join(PROGRAM_ROOT, '本地多模态');
  return process.platform === 'win32' ? [bundled] : [componentsDir(), bundled];
}

/** 组件里的一个文件或文件夹。几处都没有时返回首选位置，给「缺什么」的提示用。 */
export function componentPath(relative: string): string {
  const places = multimodalRoots().map((root) => path.join(root, relative));
  return places.find((place) => fs.existsSync(place)) ?? places[0]!;
}

/** 同一目录内的工具可以互相定位。无法读取路径时，不能把上级目录误当成工具目录。 */
function toolDirectory(base: string): string | undefined {
  try {
    return fs.statSync(base).isDirectory() ? base : path.dirname(base);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? path.dirname(base) : undefined;
  }
}

const newestFirst = (a: string, b: string): number => b.localeCompare(a, 'en', { numeric: true });

/** 把路径里的 * 展开（只匹配一层名字），版本号大的排前面；没有 * 就原样返回。 */
function expand(pattern: string, root?: string): string[] {
  // 根目录按原名查找。程序名和版本号的模板只在位置表中展开。
  const full = root === undefined ? expandHome(pattern) : pattern;
  if (!full.includes('*')) return [root === undefined ? full : path.join(root, full)];
  let found = [root === undefined ? '' : root.replace(/\/+$/, '')];
  for (const part of full.split('/').slice(root === undefined ? 1 : 0)) {
    if (!part.includes('*')) {
      found = found.map((base) => `${base}/${part}`);
      continue;
    }
    const rule = new RegExp(`^${part.split('*').map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    found = found.flatMap((base) => {
      try {
        return fs.readdirSync(base || '/').filter((name) => rule.test(name)).map((name) => `${base}/${name}`);
      } catch {
        return [];
      }
    });
  }
  return found.filter((file) => fs.existsSync(file)).sort(newestFirst);
}

export function runnable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** snap 装的程序，含发行版放在 /usr/bin 下、转手去调 snap 的那种小脚本。 */
export function isSnap(file: string): boolean {
  let fd = -1;
  try {
    if (file.startsWith('/snap/') || fs.realpathSync(file) === '/usr/bin/snap') return true;
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(4096);
    const text = head.toString('latin1', 0, fs.readSync(fd, head, 0, head.length, 0));
    return text.startsWith('#!') && text.includes('/snap/bin/');
  } catch {
    return false;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

/** macOS / Linux 上真实存在且可执行的候选，按查找顺序排好。 */
export function toolCandidates(name: string, platform: string = process.platform): ToolCandidate[] {
  const all = spec().tools;
  const tool = all[name] ?? Object.values(all).find((item) => item.exe?.includes(name));
  if (!tool) throw new Error(`没有登记过的程序：${name}`);
  const out: ToolCandidate[] = [];
  const deferred: ToolCandidate[] = [];
  const seen = new Set<string>();
  const consider = (source: ToolCandidate['source'], file: string): void => {
    if (seen.has(file) || !runnable(file)) return;
    seen.add(file);
    ((source === 'system' || source === 'path') && isSnap(file) ? deferred : out).push({ source, file });
  };
  const add = (source: ToolCandidate['source'], pattern: string, root?: string): void => {
    for (const file of expand(pattern.replaceAll('{exe}', name), root)) consider(source, file);
  };
  const explicit = process.env[tool.env]?.trim();
  if (explicit) {
    // 环境变量也可以写成目录（Poppler 历来如此）：几个常见的层次都看一眼。
    const base = expandHome(explicit);
    if (tool.exe) {
      const folder = toolDirectory(base);
      if (folder !== undefined) {
        for (const sub of ['bin', 'Library/bin', '']) consider('env', path.join(folder, sub, name));
      }
    } else if (fs.existsSync(base)) {
      consider('env', base);
    } else {
      add('env', base);
    }
  }
  for (const relative of tool.bundled ?? []) {
    const roots = relative.startsWith('vendor/') ? [componentsDir(), PROGRAM_ROOT] : multimodalRoots();
    for (const root of roots) add('bundled', relative, root);
  }
  for (const relative of tool.runtime ?? []) {
    for (const root of [path.dirname(PROGRAM_ROOT), PROGRAM_ROOT]) add('bundled', relative, path.join(root, 'runtime'));
  }
  for (const pattern of tool[platform as 'darwin' | 'linux'] ?? []) add('system', pattern);
  for (const dir of spec().binDirs[platform] ?? []) for (const exe of tool.bin ?? []) add('system', `${dir}/${exe}`);
  // PATH 的目录名按原样使用。占位符只在位置表里的文件名中替换。
  const folders = new Set((process.env.PATH ?? '').split(path.delimiter));
  for (const exe of tool.bin ?? []) {
    for (const dir of folders) if (path.isAbsolute(dir)) consider('path', path.join(dir, exe.replaceAll('{exe}', name)));
  }
  return [...out, ...deferred];
}

/** 找到就返回绝对路径，找不到返回 null。只用于 macOS / Linux。 */
export const findTool = (name: string): string | null => toolCandidates(name)[0]?.file ?? null;

const probed = new Map<string, string[]>();

/** 这份 ffmpeg 缺哪些编码器或滤镜（每份、每类只问一次）；跑不起来按全缺算。 */
export function ffmpegLacks(ffmpeg: string, needs: Record<string, string[]> = spec().ffmpegNeeds): string[] {
  let stamp: number;
  try {
    stamp = fs.statSync(ffmpeg, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  } catch {
    return Object.values(needs).flat();
  }
  return Object.entries(needs).flatMap(([kind, names]) => {
    const key = `${ffmpeg}\0${stamp}\0${kind}`;
    let listed = probed.get(key);
    if (!listed) {
      try {
        const text = execFileSync(ffmpeg, ['-hide_banner', `-${kind}`], {
          encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
        });
        listed = [...text.matchAll(/^\s*[A-Z.|]+\s+(\S+)/gm)].map((row) => row[1]!);
      } catch {
        listed = [];
      }
      probed.set(key, listed);
    }
    return names.filter((name) => !listed.includes(name));
  });
}

/** 定位 ffmpeg。都没有时返回裸名 ffmpeg，由调用方按「启动失败」如实提示。 */
export function ffmpegPath(): string {
  if (process.platform === 'win32') {
    const explicit = process.env.OWLAGENT_FFMPEG_BIN;
    if (explicit && fs.existsSync(explicit)) return explicit;
    const bundled = path.join(multimodalRoots()[0]!, 'engines', 'ffmpeg', 'ffmpeg.exe');
    return fs.existsSync(bundled) ? bundled : 'ffmpeg';
  }
  const found = toolCandidates('ffmpeg');
  const first = found[0];
  if (!first) return 'ffmpeg';
  if (first.source === 'env' || first.source === 'bundled' || found.length === 1) return first.file;
  // 系统里装了不止一份（常见于精简版和完整版并存）：挑第一份编码器和字幕滤镜齐全的。
  return (found.find((item) => !ffmpegLacks(item.file).length) ?? first).file;
}

/** 语音服务专用的 Python（库是单独装的一套，不拿系统 Python 顶替）。没装时返回它该在的位置。 */
export function speechPython(): string {
  if (process.platform === 'win32') return path.join(multimodalRoots()[0]!, 'engines', 'asr-python', 'python.exe');
  return findTool('speech-python') ?? componentPath('engines/asr-python/bin/python3');
}

function linuxPackageCommand(packages: Record<string, string>): string {
  const commands: Record<string, string> = { apt: 'sudo apt install', dnf: 'sudo dnf install', pacman: 'sudo pacman -S', zypper: 'sudo zypper install' };
  const manager = Object.keys(commands).find((name) => packages[name] && ['/usr/bin', '/bin'].some((dir) => runnable(`${dir}/${name}`)));
  return manager ? `${commands[manager]} ${packages[manager]}` : '';
}

/**
 * 缺某个组件时告诉用户怎么装。Windows 用调用方给的原文案；macOS / Linux 给出能直接粘贴执行的命令。
 * again：组件装过、但坏了。不带 --force 安装程序只看文件在不在，会说「已经装好」，等于没修。
 */
export function installHint(module: string, windows: string, { again = false } = {}): string {
  if (process.platform === 'win32') return windows;
  const info = spec().modules[module]!;
  if (info.manual) return `${info.manual.replaceAll('{components}', componentsDir())}。`;
  const own = process.platform === 'darwin' ? info.darwin : linuxPackageCommand(info.linux ?? {});
  const script = path.join(PROGRAM_ROOT, 'scripts', 'install-optional.mjs');
  if (again) return `请在终端运行 "${process.execPath}" "${script}" ${module} --force 重新安装「${info.name}」。`;
  return `请在终端运行 "${process.execPath}" "${script}" ${module} 安装「${info.name}」${own ? `，也可以自己装（${own}）` : ''}。`;
}
