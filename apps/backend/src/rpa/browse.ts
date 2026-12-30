/**
 * 编排器「浏览…」的目录列表：只列名字、不读内容，仅本机模式用（公开模式在路由里就婉拒了）。
 *
 * 每一项都带**完整路径**，前端点哪项就拿哪项的 path 去打开——以前由前端用反斜杠自己拼，
 * macOS / Linux 上拼出来的是 /Users/me\Documents，子目录永远打不开。
 */
import fs from 'node:fs';
import path from 'node:path';
import { browseRoots, windowsDrives } from '../core/platform/browse-roots.js';

export interface BrowseEntry { name: string; path: string; dir: boolean }
/** dirs / files 是旧字段（只有名字），留着给还在用它们的地方；新代码一律用 entries。 */
export interface BrowseResult { cwd: string; parent?: string; dirs: string[]; files: string[]; entries: BrowseEntry[] }

const LIMIT = 400;

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** 没指定路径时的起点：Windows 列盘符；macOS / Linux 用「浏览文件夹」共用的那份起点（桌面、下载、主目录、外接盘、根目录）。 */
export function browseStart(platform: NodeJS.Platform = process.platform): BrowseEntry[] {
  const spots = platform === 'win32' ? windowsDrives().filter((d) => d.path >= 'C') : browseRoots();
  return spots.map(({ name, path: p }) => ({ name, path: p, dir: true }));
}

/** 列一个目录。空路径 → 起点。打不开时抛出系统原始错误，由路由转成中文提示。 */
export function listBrowse(target: string): BrowseResult {
  if (!target) {
    const entries = browseStart();
    return { cwd: '', dirs: entries.map((e) => (process.platform === 'win32' ? e.name : e.path)), files: [], entries };
  }
  const entries = fs.readdirSync(target, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
    .slice(0, LIMIT)
    .map((e) => {
      const p = path.join(target, e.name);
      return { name: e.name, path: p, dir: e.isDirectory() || (e.isSymbolicLink() && isDir(p)) }; // 指向文件夹的链接也当文件夹
    });
  const dirs = entries.filter((e) => e.dir).slice(0, 200);
  const files = entries.filter((e) => !e.dir).slice(0, 200);
  const up = path.dirname(target);
  return { cwd: target, parent: up === target ? '' : up, dirs: dirs.map((e) => e.name), files: files.map((e) => e.name), entries: [...dirs, ...files] };
}
