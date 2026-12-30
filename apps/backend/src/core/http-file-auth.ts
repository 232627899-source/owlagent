import fs from 'node:fs';
import path from 'node:path';
import { AccountStore } from '../auth/accounts.js';
import type { AuthInfo } from '../auth/service.js';
import { PersonaStore } from '../personas/store.js';
import { isOwnAliasSeg, type MediaOwnerDirectory } from '../media/guard.js';
import { parsePersistedRows, type PersistedJobMeta } from '../chat/job-restore.js';
import { isPublicMode, resolveAppDataRoot } from '../config/paths.js';
import { conversationScope, safeSeg } from './strbits.js';
import { canonicalize, checkRead, checkWrite } from './path-guard.js';
import { foldNameKey, foldPathKey } from './platform/fs-case.js';

export type HttpFileAction = 'read' | 'write';
export type HttpFileAuthorization = { ok: true; path: string } | { ok: false; error: string };

interface AllowedRoot {
  base: string;
  segments: string[];
}

const DENIED = '没有可验证的文件归属，公开模式下只能访问本人目录和本人会话改动的文件';

function pathKey(p: string): string {
  return foldPathKey(path.resolve(p)); // 大小写按所在磁盘的真实行为判，不按系统名猜
}

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

function insideRoot(candidate: string, root: string): boolean {
  const c = pathKey(candidate);
  const r = pathKey(root);
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function rootPath(root: AllowedRoot): string {
  return path.join(path.resolve(root.base), ...root.segments);
}

function realRoot(root: AllowedRoot): string {
  return canonicalize(rootPath(root));
}

function intactRoot(root: AllowedRoot): boolean {
  const expected = path.join(canonicalize(root.base), ...root.segments);
  return samePath(realRoot(root), expected);
}

function allowedByRoot(candidate: string, root: AllowedRoot): boolean {
  return intactRoot(root) && insideRoot(candidate, realRoot(root));
}

function deny(action: HttpFileAction): HttpFileAuthorization {
  return { ok: false, error: `${DENIED}（${action === 'read' ? '读取' : '写入'}）` };
}

function managedSegKey(raw: string): string {
  return foldNameKey(safeSeg(raw, 'default'), resolveAppDataRoot());
}

interface OwnershipContext {
  accounts: ReturnType<AccountStore['list']>;
  directory: MediaOwnerDirectory;
  workspaceKeys: string[];
}

function ownDirectory(auth: AuthInfo, appData: string): OwnershipContext | null {
  try {
    const accountStore = new AccountStore(appData);
    const personaStore = new PersonaStore(appData);
    const accounts = accountStore.list();
    const current = accounts.find((a) => a.username === auth.username);
    if (!current || current.role !== 'user' || current.profileDir !== auth.profileDir) return null;
    const workspaceKeys = personaStore.allWorkspaceKeys(auth.username);
    const directory: MediaOwnerDirectory = {
      accounts: () => accounts.map((a) => ({ username: a.username, profileDir: a.profileDir })),
      workspaceKeysOf: (username) => username === auth.username ? workspaceKeys : personaStore.allWorkspaceKeys(username),
    };
    const ownSeg = managedSegKey(auth.profileDir);
    const collides = accounts.some((a) => a.username !== auth.username && (
      managedSegKey(a.profileDir) === ownSeg
      || directory.workspaceKeysOf(a.username).some((key) => managedSegKey(key) === ownSeg)
    ));
    if (collides) return null;
    return { accounts, directory, workspaceKeys };
  } catch {
    return null;
  }
}

function standardRoots(auth: AuthInfo, appData: string, filesRoot: string, own: OwnershipContext): AllowedRoot[] | null {
  if (!auth.profileDir || !own.workspaceKeys.length) return null;
  const roots: AllowedRoot[] = [];
  const seen = new Set<string>();
  const addManagedSeg = (raw: string): void => {
    const seg = safeSeg(raw, 'default');
    const key = managedSegKey(raw);
    if (!seg || seen.has(key)) return;
    seen.add(key);
    roots.push(
      { base: filesRoot, segments: [seg] },
      { base: appData, segments: ['uploads-staging', seg] },
    );
  };

  addManagedSeg(auth.profileDir);
  for (const key of own.workspaceKeys) {
    const seg = managedSegKey(key);
    if (isOwnAliasSeg(seg, auth.username, own.directory, managedSegKey)) addManagedSeg(key);
  }

  const deliverySeg = safeSeg(auth.username, 'user');
  const deliveryCollision = own.accounts.some((a) => a.username !== auth.username && managedSegKey(a.username) === managedSegKey(auth.username));
  if (!deliveryCollision) roots.push({ base: appData, segments: ['deliveries', deliverySeg] });
  return roots;
}

function conversationRootSeg(convId: string, workspaceKey?: string): string {
  const safe = conversationScope(workspaceKey, convId) || String(convId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  return safe ? `conv-${safe}` : '';
}

function ownJob(meta: PersistedJobMeta, auth: AuthInfo, workspaceKeys: string[]): boolean {
  if (!workspaceKeys.includes(meta.workspaceKey)) return false;
  if (meta.profileDir !== 'default' && meta.profileDir !== auth.profileDir) return false;
  // 老作业缺省 default 时以账号名为准；显式目录也必须匹配，矛盾记录不得拿来授权。
  return meta.username === auth.username && (meta.profileDir === 'default' || meta.profileDir === auth.profileDir);
}

function eventTouchesPath(line: string, candidate: string): boolean {
  if (!line.includes('"files_changed"')) return false;
  try {
    const event = JSON.parse(line) as { type?: unknown; path?: unknown; backup?: unknown; backup2?: unknown };
    if (event.type !== 'files_changed') return false;
    return [event.path, event.backup, event.backup2].some((value) => {
      if (typeof value !== 'string' || !value || !path.isAbsolute(value)) return false;
      try {
        return samePath(canonicalize(value), candidate);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function allowedByConversationJob(candidate: string, auth: AuthInfo, appData: string, workspaceKeys: string[]): boolean {
  const workspace: AllowedRoot = { base: appData, segments: ['workspace'] };
  if (!intactRoot(workspace)) return false;
  const workspaceReal = realRoot(workspace);
  if (!insideRoot(candidate, workspaceReal)) return false;
  const relative = path.relative(workspaceReal, candidate);
  const rootSeg = relative.split(path.sep)[0];
  if (!rootSeg.startsWith('conv-') || rootSeg === 'conv-') return false;

  const ownJobs: string[] = [];
  let foreignClaim = false;
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(appData, 'chat-jobs')).filter((name) => name.endsWith('.ndjson'));
  } catch {
    return false;
  }
  for (const name of names) {
    const file = path.join(appData, 'chat-jobs', name);
    let rows: string[];
    try {
      rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    } catch {
      continue;
    }
    const header = parsePersistedRows(rows.slice(0, 1), Date.now());
    if (!header) continue;
    // 旧记录仍须本人且无歧义。新记录只认可账号和角色对应的工作目录。
    if (conversationRootSeg(header.meta.convId, header.meta.workspaceKey) !== rootSeg &&
        conversationRootSeg(header.meta.convId) !== rootSeg) continue;
    if (!ownJob(header.meta, auth, workspaceKeys)) {
      foreignClaim = true;
      continue;
    }
    ownJobs.push(file);
  }
  if (foreignClaim) return false;

  for (const file of ownJobs) {
    try {
      const parsed = parsePersistedRows(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean), Date.now());
      if (parsed?.lines.some((line) => eventTouchesPath(line, candidate))) return true;
    } catch {
      // 留痕读不出来就不是授权依据；继续查其他本人作业。
    }
  }
  return false;
}

export function authorizeHttpFile(
  auth: AuthInfo,
  inputPath: string,
  action: HttpFileAction,
  opts: { filesRoot?: string; appDataRoot?: string } = {},
): HttpFileAuthorization {
  const raw = String(inputPath || '').trim();
  if (!raw || raw.includes('\0')) return deny(action);
  let candidate: string;
  try {
    candidate = canonicalize(raw);
  } catch {
    return deny(action);
  }
  const redline = action === 'read' ? checkRead(candidate) : checkWrite(candidate);
  if (redline) return { ok: false, error: redline };
  if (!isPublicMode() || auth.role === 'admin') return { ok: true, path: candidate };
  if (!path.isAbsolute(raw)) return deny(action);

  const appData = path.resolve(opts.appDataRoot || resolveAppDataRoot());
  const filesRoot = path.resolve(opts.filesRoot || process.env.OWLAGENT_FILES_ROOT || path.join(appData, 'files'));
  const own = ownDirectory(auth, appData);
  if (!own) return deny(action);
  const roots = standardRoots(auth, appData, filesRoot, own);
  if (!roots) return deny(action);
  try {
    if (roots.some((root) => allowedByRoot(candidate, root))) return { ok: true, path: candidate };
    if (allowedByConversationJob(candidate, auth, appData, own.workspaceKeys)) return { ok: true, path: candidate };
  } catch {
    return deny(action);
  }
  return deny(action);
}
