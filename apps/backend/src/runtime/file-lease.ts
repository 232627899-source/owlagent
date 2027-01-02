import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { CapabilityPermit } from './capability-permit.js';

export const FILE_PERMIT_WINDOW_MS = 30 * 60_000;

// 仅内存持有。每轮一张，进程退出、取消或换轮后立即无效。
type FileOwner = { username: string; profileDir: string };
const running = new Map<string, { id: string; user: string; profile: string; active: () => boolean }>();

export function bindFileLease(
  id: unknown, owner: FileOwner, child: ChildProcess, raw: unknown, active: () => boolean,
): { key: string; release(): void } | undefined {
  const permit = raw as CapabilityPermit | undefined;
  if (!permit?.fs?.enabled || permit.net?.enabled || permit.procs?.enabled ||
      typeof id !== 'string' || !id || !owner.username || !owner.profileDir || !child.pid) return;
  const key = randomUUID();
  running.set(key, {
    id, user: owner.username, profile: owner.profileDir,
    active: () => !child.killed && child.exitCode == null && child.signalCode == null && active(),
  });
  return { key, release: () => { running.delete(key); } };
}

export function renewFileLease(
  id: unknown, key: unknown, stillAllowed: (user: string, profile: string) => boolean,
): number | undefined {
  if (typeof key !== 'string' || typeof id !== 'string') return;
  const lease = running.get(key);
  if (!lease || lease.id !== id || !lease.active() || !stillAllowed(lease.user, lease.profile)) return;
  // 服务端不接受调用方提供的用户、目录、操作或有效期。
  return Date.now() + FILE_PERMIT_WINDOW_MS;
}
