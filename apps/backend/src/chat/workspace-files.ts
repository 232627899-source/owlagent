import fs from 'node:fs';
import path from 'node:path';
import { PROGRAM_ROOT, isPublicMode } from '../config/paths.js';
import { checkRead } from '../core/path-guard.js';
import { authorizeHttpFile } from '../core/http-file-auth.js';
import { conversationWorkspaceRoot } from '../core/engine-run.js';
import type { AuthInfo } from '../auth/service.js';

export interface WorkspaceFileHit {
  /** 相对工作区根的正斜杠路径（供 @path 插入） */
  path: string;
  /** 绝对路径（本机模式供对比/定位用；云端公开模式不返回绝对路径） */
  fullPath?: string;
}

const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__',
  'dist', 'build', 'out', '.next', '.nuxt', 'coverage', 'target',
  '.claude', '.idea', '.vscode', '版本备份', '_回收站', '_搜索结果', '_系统记录',
]);

const SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.mp4', '.mov', '.avi', '.mkv', '.mp3', '.wav', '.ogg', '.flac',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.pyd', '.pyc', '.wasm', '.lockb',
]);

interface CachedListing {
  at: number;
  files: Array<{ rel: string; base: string; full: string }>;
}

const CACHE_TTL_MS = 5_000;
const MAX_CACHE_ROOTS = 8;
const MAX_SCAN_FILES = 12_000;
const listingCache = new Map<string, CachedListing>();

async function scanWorkspaceFiles(rootDir: string): Promise<Array<{ rel: string; base: string; full: string }>> {
  const normRoot = path.resolve(rootDir);
  const now = Date.now();
  const hit = listingCache.get(normRoot);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.files;

  const out: Array<{ rel: string; base: string; full: string }> = [];
  const queue: string[] = [normRoot];
  while (queue.length > 0 && out.length < MAX_SCAN_FILES) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= MAX_SCAN_FILES) break;
      const name = ent.name;
      if (!name || name === '.' || name === '..') continue;
      const full = path.join(cur, name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.endsWith('.egg-info')) continue;
        queue.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(name).toLowerCase();
        if (SKIP_EXTS.has(ext)) continue;
        if (checkRead(full)) continue;
        const rel = path.relative(normRoot, full).split(path.sep).join('/');
        if (!rel || rel.startsWith('..')) continue;
        out.push({ rel, base: name, full });
      }
    }
  }
  if (listingCache.size >= MAX_CACHE_ROOTS) {
    const oldest = listingCache.keys().next().value;
    if (oldest) listingCache.delete(oldest);
  }
  listingCache.set(normRoot, { at: now, files: out });
  return out;
}

function scoreFileMatch(relLower: string, baseLower: string, qLower: string): number {
  if (!qLower) return 100 - Math.min(90, relLower.length);
  if (baseLower === qLower) return 1000;
  if (baseLower.startsWith(qLower)) return 850 - Math.min(80, baseLower.length);
  const baseIdx = baseLower.indexOf(qLower);
  if (baseIdx >= 0) return 700 - baseIdx * 4 - Math.min(60, relLower.length);
  if (relLower.startsWith(qLower)) return 600 - Math.min(60, relLower.length);
  const relIdx = relLower.indexOf(qLower);
  if (relIdx >= 0) return 500 - Math.min(80, relIdx) - Math.min(60, relLower.length);
  // 轻量字符子序列匹配（如 `chathm` 命中 `ChatHome.vue`）
  let qi = 0;
  for (let i = 0; i < relLower.length && qi < qLower.length; i++) {
    if (relLower[i] === qLower[qi]) qi++;
  }
  if (qi === qLower.length) return 220 - Math.min(100, relLower.length);
  return 0;
}

export async function queryWorkspaceFiles(
  auth: AuthInfo,
  opts: { convId?: string; q?: string; limit?: number; dir?: string; filesRoot?: string },
): Promise<{ root: string; files: WorkspaceFileHit[] }> {
  const pub = isPublicMode();
  const limit = Math.max(1, Math.min(60, Number(opts.limit) || 30));
  const qLower = String(opts.q || '').trim().replace(/^@+/, '').replace(/\\/g, '/').toLowerCase();

  let targetRoot = '';
  const explicitDir = String(opts.dir || '').trim();
  if (explicitDir && !pub) {
    const owned = authorizeHttpFile(auth, explicitDir, 'read', { filesRoot: opts.filesRoot });
    if (owned.ok && !checkRead(owned.path) && fs.existsSync(owned.path)) {
      try {
        if (fs.statSync(owned.path).isDirectory()) targetRoot = owned.path;
      } catch { /* ignore */ }
    }
  }
  if (!targetRoot && opts.convId) {
    let convRoot = conversationWorkspaceRoot(process.env, opts.convId, auth.workspaceKey || auth.username);
    // 仅本机内置管理员可查看旧版工程文件。不会把旧目录挂载为引擎根或写入新会话。
    if (!pub && auth.role === 'admin' && auth.workspaceKey === 'admin' && convRoot && !fs.existsSync(convRoot)) {
      convRoot = conversationWorkspaceRoot(process.env, opts.convId);
    }
    if (convRoot && fs.existsSync(convRoot)) {
      try {
        const entries = fs.readdirSync(convRoot);
        if (entries.some((n) => !SKIP_DIRS.has(n))) targetRoot = convRoot;
      } catch { /* ignore */ }
    }
  }
  // 本机管理员开发态：会话沙盒为空时回退当前仓库根，开箱即可 @工程文件
  if (!targetRoot && !pub && auth.role === 'admin' && fs.existsSync(PROGRAM_ROOT)) {
    targetRoot = PROGRAM_ROOT;
  }
  if (!targetRoot) return { root: '', files: [] };

  const all = await scanWorkspaceFiles(targetRoot);
  const scored: Array<{ score: number; rel: string; full: string }> = [];
  for (const item of all) {
    const sc = scoreFileMatch(item.rel.toLowerCase(), item.base.toLowerCase(), qLower);
    if (sc > 0) scored.push({ score: sc, rel: item.rel, full: item.full });
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  return {
    root: pub ? '' : targetRoot,
    files: scored.slice(0, limit).map((s) => (pub ? { path: s.rel } : { path: s.rel, fullPath: s.full })),
  };
}
