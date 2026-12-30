/**
 * 「浏览文件夹」从哪儿开始——唯一真源（2026-12-23 跨平台版）。
 * 批量整理知识库的选文件夹和流程编排的路径浏览共用；起点里的每一项都真实存在、都能再点进去。
 *  · Windows：桌面、主目录 + 各盘符；
 *  · macOS：桌面、下载、主目录、根目录 + /Volumes 下挂着的盘；
 *  · Linux：同上，外接盘看 /media/<用户>、/run/media/<用户>、/mnt。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveUserDir } from './user-dirs.js';

export interface BrowseRoot {
  name: string;
  path: string;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function windowsDrives(): BrowseRoot[] {
  const out: BrowseRoot[] = [];
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const d = `${c}:\\`;
    try {
      fs.accessSync(d);
      out.push({ name: d, path: d });
    } catch {
      /* 无此盘符 */
    }
  }
  return out;
}

export interface VolumeDeps {
  platform?: NodeJS.Platform;
  user?: string;
  readdir?: (dir: string) => string[];
  isDir?: (p: string) => boolean;
  realpath?: (p: string) => string;
}

function currentUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || ''; // 容器里跑的临时用户号没有名字
  }
}

/** 挂着的外接盘 / 其他卷。macOS 的 /Volumes 里也有指回系统盘的那一项，不重复列。 */
export function mountedVolumes(deps: VolumeDeps = {}): BrowseRoot[] {
  const platform = deps.platform ?? process.platform;
  const readdir = deps.readdir ?? ((d: string) => { try { return fs.readdirSync(d); } catch { return []; } });
  const dir = deps.isDir ?? isDir;
  const real = deps.realpath ?? ((p: string) => { try { return fs.realpathSync(p); } catch { return p; } });
  const user = deps.user ?? currentUser();
  const parents = platform === 'darwin' ? ['/Volumes'] : platform === 'linux' ? [...(user ? [`/media/${user}`, `/run/media/${user}`] : []), '/mnt'] : [];
  return parents.flatMap((parent) =>
    readdir(parent)
      .filter((n) => !n.startsWith('.'))
      .sort((a, b) => a.localeCompare(b))
      .map((n) => ({ name: n, path: path.posix.join(parent, n) }))
      .filter((v) => dir(v.path) && real(v.path) !== '/'),
  );
}

/** 起点列表。 */
export function browseRoots(): BrowseRoot[] {
  const home = os.homedir();
  const out: BrowseRoot[] = [];
  const desktop = resolveUserDir('desktop');
  if (desktop) out.push({ name: '桌面', path: desktop });
  if (process.platform !== 'win32') {
    const download = resolveUserDir('download');
    if (download) out.push({ name: '下载', path: download });
  }
  if (isDir(home)) out.push({ name: '主目录', path: home });
  if (process.platform === 'win32') return [...out, ...windowsDrives()];
  return [...out, ...mountedVolumes(), { name: '/', path: '/' }];
}
