/**
 * 「桌面」「下载」在这台机器上到底是哪个目录——唯一真源（2026-12-23 跨平台版）。
 * 存到桌面（chat/delivery.ts）和选文件夹的快捷入口（core/platform/browse-roots.ts）都从这里取，不各写一份。
 *
 *  · Windows：先问注册表（桌面可能被同步盘或用户挪过位置），再试主目录下的常见位置——与改动前逐条相同；
 *  · macOS：磁盘上固定叫 Desktop / Downloads，访达里显示的「桌面」「下载」只是翻译；
 *  · Linux：中文系统的桌面常常真叫 ~/桌面，由 xdg-user-dirs 决定。先问 xdg-user-dir，没有这个命令就直接读它的配置文件。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { systemRunner, type ToolRunner } from './run-tool.js';

export type UserDirKind = 'desktop' | 'download';

const WIN_SHELL_FOLDERS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders';
/** 注册表里「下载」没有英文名，用的是系统固定编号。 */
const WIN_VALUE: Record<UserDirKind, string> = { desktop: 'Desktop', download: '{374DE290-123F-4565-9164-39C4925E467B}' };
const ENGLISH: Record<UserDirKind, string> = { desktop: 'Desktop', download: 'Downloads' };
const CHINESE: Record<UserDirKind, string[]> = { desktop: ['桌面'], download: ['下载', '下載'] };
const XDG: Record<UserDirKind, string> = { desktop: 'DESKTOP', download: 'DOWNLOAD' };

// macOS / Linux 的绝对路径始终按 POSIX 处理。注入本机临时主目录时保留实际盘符和分隔符。
function posixHomePaths(home: string) {
  return path.posix.isAbsolute(home) ? path.posix : path;
}

/** 注册表查询输出里取目录（展开 %USERPROFILE% 这类变量）。 */
function parseRegDir(out: string, value: string): string {
  const line = out.split(/\r?\n/).find((l) => l.trim().toLowerCase().startsWith(value.toLowerCase()));
  const m = line?.match(/\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
  return m ? m[1].trim().replace(/%([^%]+)%/g, (_w, v: string) => process.env[v] || '') : '';
}

/**
 * 解析 ~/.config/user-dirs.dirs 里某一项。格式固定：XDG_DESKTOP_DIR="$HOME/桌面" 或绝对路径，双引号内用反斜杠转义。
 * 写成主目录本身（"$HOME/"）＝用户关掉了这个目录，按没有算。
 */
export function parseUserDirsFile(text: string, kind: UserDirKind, home: string): string {
  const re = new RegExp(`^\\s*XDG_${XDG[kind]}_DIR\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  let found = '';
  for (const line of text.split('\n')) {
    const m = re.exec(line);
    if (m) found = m[1].replace(/\\(.)/g, '$1'); // 同一项写了两遍时以后写的为准（与系统读法一致）
  }
  if (!found) return '';
  const fromHome = found === '$HOME' || found.startsWith('$HOME/');
  const paths = fromHome ? posixHomePaths(home) : path.posix;
  const abs = fromHome ? paths.join(home, found.slice('$HOME'.length)) : found;
  if (!paths.isAbsolute(abs)) return '';
  const clean = paths.resolve(abs);
  return clean === paths.resolve(home) ? '' : clean;
}

function linuxDirs(kind: UserDirKind, home: string, runner: ToolRunner): string[] {
  const out: string[] = [];
  const asked = runner.runSync('xdg-user-dir', [XDG[kind]], { timeoutMs: 2_000 });
  // 没配置时它会把主目录本身打出来，那不是桌面，丢弃
  const line = asked.code === 0 ? asked.stdout.replace(/\r?\n$/, '') : '';
  const paths = posixHomePaths(home);
  if (line && paths.isAbsolute(line) && paths.resolve(line) !== paths.resolve(home)) out.push(line);
  if (!out.length) {
    try {
      const cfg = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'user-dirs.dirs');
      const dir = parseUserDirsFile(fs.readFileSync(cfg, 'utf8'), kind, home);
      if (dir) out.push(dir);
    } catch {
      /* 没有这个配置文件（精简系统、没登录过桌面）：用下面的常见名字 */
    }
  }
  return out;
}

export interface UserDirDeps {
  platform?: NodeJS.Platform;
  home?: string;
  runner?: ToolRunner;
}

/** 按先后顺序给出候选目录（不保证存在）。 */
export function userDirCandidates(kind: UserDirKind, deps: UserDirDeps = {}): string[] {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? os.homedir();
  const runner = deps.runner ?? systemRunner;
  const out: string[] = [];
  if (platform === 'win32') {
    const q = runner.runSync('reg', ['query', WIN_SHELL_FOLDERS, '/v', WIN_VALUE[kind]]);
    const dir = q.code === 0 ? parseRegDir(q.stdout, WIN_VALUE[kind]) : '';
    if (dir) out.push(dir);
    const paths = path.isAbsolute(home) ? path : path.win32;
    out.push(paths.join(home, ENGLISH[kind]));
    if (kind === 'desktop') out.push(paths.join(home, 'OneDrive', 'Desktop'));
    return out;
  }
  if (platform === 'linux') out.push(...linuxDirs(kind, home, runner));
  const paths = posixHomePaths(home);
  out.push(paths.join(home, ENGLISH[kind]));
  if (platform === 'linux') out.push(...CHINESE[kind].map((n) => paths.join(home, n)));
  return out;
}

/** 真实存在的桌面 / 下载目录；一个都没有返回 null（调用方退回「只给下载」，绝不自己建一个假桌面）。 */
export function resolveUserDir(kind: UserDirKind, deps: UserDirDeps = {}): string | null {
  for (const dir of userDirCandidates(kind, deps)) {
    try {
      if (dir && fs.statSync(dir).isDirectory()) return dir;
    } catch {
      /* 不存在，试下一个 */
    }
  }
  return null;
}

/** 访达里看到的中文名 → 磁盘上的真名。只列系统自带、且固定翻译的那几个。 */
const MAC_LOCALIZED: Record<string, string> = {
  桌面: 'Desktop', 下载: 'Downloads', 文稿: 'Documents', 文档: 'Documents', 图片: 'Pictures', 影片: 'Movies', 音乐: 'Music',
};

/**
 * macOS：用户照访达里看到的写 ~/桌面/周报，磁盘上其实是 ~/Desktop/周报。
 * 只在「照字面不存在、换成真名就存在」时才换，绝不改动真有这个中文目录的情形；其他系统原样返回。
 */
export function delocalizeHomePath(abs: string, deps: Pick<UserDirDeps, 'platform' | 'home'> = {}): string {
  if ((deps.platform ?? process.platform) !== 'darwin') return abs;
  const home = path.resolve(deps.home ?? os.homedir());
  const rel = path.relative(home, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return abs;
  const [first, ...rest] = rel.split(path.sep);
  const real = MAC_LOCALIZED[first.normalize('NFC')];
  if (!real || fs.existsSync(path.join(home, first)) || !fs.existsSync(path.join(home, real))) return abs;
  return path.join(home, real, ...rest);
}
