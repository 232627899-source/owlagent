import { isPublicMode } from '../config/paths.js';
import type { AuthInfo } from '../auth/service.js';
import { hasOwnProfileCollision, isOwnAliasSeg, mediaSegKey, type MediaOwnerDirectory } from './guard.js';
import { parseMediaUrl, type MediaStore } from './store.js';

export interface MediaIdentity {
  username: string;
  role: 'admin' | 'user';
  profileDir: string;
}

export interface MediaAccess extends MediaIdentity {
  publicMode: boolean;
  owners?: MediaOwnerDirectory;
}

export type MediaResolution =
  | { kind: 'ok'; path: string; user: string }
  | { kind: 'missing' | 'denied' | 'invalid' };

const OWNER_DIRECTORIES = new WeakMap<MediaStore, MediaOwnerDirectory>();

export class MediaAccessDeniedError extends Error {
  readonly code = 'MEDIA_OWNER_DENIED';

  constructor() {
    super('无权读取该媒体：地址不属于当前用户或其合法角色');
    this.name = 'MediaAccessDeniedError';
  }
}

export function isMediaAccessDenied(error: unknown): boolean {
  return error instanceof MediaAccessDeniedError || (error as { code?: unknown } | null)?.code === 'MEDIA_OWNER_DENIED';
}

export function registerMediaOwnerDirectory(media: MediaStore, owners: MediaOwnerDirectory): void {
  OWNER_DIRECTORIES.set(media, owners);
}

function ownersOf(media: MediaStore | undefined, access?: MediaAccess): MediaOwnerDirectory | undefined {
  return access?.owners ?? (media ? OWNER_DIRECTORIES.get(media) : undefined);
}

export function mediaAccessFromAuth(
  media: MediaStore | undefined,
  auth: AuthInfo,
  publicMode = isPublicMode(),
): MediaAccess {
  return {
    username: auth.username,
    role: auth.role,
    profileDir: auth.profileDir,
    publicMode,
    owners: ownersOf(media),
  };
}

export function mediaAccessForWorkspace(
  media: MediaStore | undefined,
  workspaceKey: string,
  publicMode = isPublicMode(),
): MediaAccess {
  const owners = ownersOf(media);
  if (!publicMode) return { username: workspaceKey, role: 'user', profileDir: workspaceKey, publicMode, owners };
  try {
    const accounts = owners?.accounts() || [];
    const account = accounts.find((a) => a.username === workspaceKey)
      ?? accounts.find((a) => owners?.workspaceKeysOf(a.username).includes(workspaceKey));
    if (account) {
      return {
        username: account.username,
        role: account.role === 'admin' ? 'admin' : 'user',
        profileDir: account.profileDir,
        publicMode,
        owners,
      };
    }
  } catch {
    // 账号目录不可信时只保留下面的空身份，公开模式 fail closed。
  }
  return { username: '', role: 'user', profileDir: '', publicMode, owners };
}

function unrestricted(_media: MediaStore | undefined, access?: MediaAccess): boolean {
  if (!access) return !isPublicMode();
  return !access.publicMode || access.role === 'admin';
}

export function canReadMediaSeg(media: MediaStore, seg: string, access?: MediaAccess): boolean {
  if (unrestricted(media, access)) return true;
  if (!access?.username || !access.profileDir || !seg) return false;
  const owners = ownersOf(media, access);
  if (hasOwnProfileCollision(media, access.username, access.profileDir, owners)) return false;
  if (mediaSegKey(media.userSeg(access.profileDir), media.directory) === mediaSegKey(seg, media.directory)) return true;
  if (!owners) return false;
  try {
    return isOwnAliasSeg(seg, access.username, owners, (key) => media.userSeg(key), media.directory);
  } catch {
    return false;
  }
}

export function allowedMediaSegments(media: MediaStore, access?: MediaAccess): string[] {
  if (unrestricted(media, access) || !access?.profileDir) return [];
  const own = media.userSeg(access.profileDir);
  const out = new Set<string>();
  if (canReadMediaSeg(media, own, access)) out.add(own);
  const owners = ownersOf(media, access);
  if (!owners || !access.username) return [...out];
  try {
    for (const key of owners.workspaceKeysOf(access.username)) {
      const seg = media.userSeg(key);
      if (canReadMediaSeg(media, seg, access)) out.add(seg);
    }
  } catch {
    // 本人专属目录仍可依据可信 AuthInfo 使用；无法验证的别名不下发。
  }
  return [...out];
}

export function authorizeMediaUrl(media: MediaStore, url: string, access?: MediaAccess): MediaResolution & { user?: string } {
  const parsed = parseMediaUrl(url);
  if (!parsed || [parsed.user, parsed.cat, parsed.name].some((part) => !part || /[\\/\0]/.test(part) || part.includes('..'))) {
    return { kind: 'invalid' };
  }
  if (!canReadMediaSeg(media, parsed.user, access)) return { kind: 'denied' };
  return { kind: 'ok', path: '', user: parsed.user };
}

export function resolveMediaUrl(media: MediaStore, url: string, access?: MediaAccess): MediaResolution {
  const authorized = authorizeMediaUrl(media, url, access);
  if (authorized.kind !== 'ok') return authorized;
  const resolved = media.resolveUrlToPath(url);
  return resolved ? { kind: 'ok', path: resolved, user: authorized.user || '' } : { kind: 'missing' };
}

export function resolveOwnedMediaProduct(media: MediaStore, url: string, access?: MediaAccess): ReturnType<MediaStore['resolveByUrl']> {
  const resolved = resolveMediaUrl(media, url, access);
  return resolved.kind === 'ok' ? media.resolveByUrl(resolved.user, url) : null;
}

export function requireOwnedMediaUrl(media: MediaStore, url: string, access?: MediaAccess): string | null {
  const resolved = resolveMediaUrl(media, url, access);
  if (resolved.kind === 'denied') throw new MediaAccessDeniedError();
  return resolved.kind === 'ok' ? resolved.path : null;
}

export function engineMediaAccess(media: MediaStore | undefined, access?: MediaAccess): { enforce: boolean; allowedSegments: string[] } {
  if (unrestricted(media, access)) return { enforce: false, allowedSegments: [] };
  return {
    enforce: true,
    allowedSegments: media ? allowedMediaSegments(media, access) : [],
  };
}
