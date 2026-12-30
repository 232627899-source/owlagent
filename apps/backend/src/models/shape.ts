import fs from 'node:fs';
import { DataCorruptionError } from '../core/safe-store.js';
import { readJsonStrict } from '../storage/revision-store.js';
import type { ModelsFile } from './types.js';

export function readModelsJson(file: string): unknown {
  try {
    return readJsonStrict<unknown>(file, { users: {} });
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (value === null) return value;
    } catch {
      throw e;
    }
    throw e;
  }
}

export function rejectModelShape(file: string, detail: string): never {
  const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const cause = new Error(detail);
  try {
    fs.copyFileSync(file, backup);
  } catch (backupError) {
    const error = new DataCorruptionError(file, backup, { cause });
    error.message = `数据文件结构损坏（${detail}），留证失败（目标 ${backup}）：${backupError instanceof Error ? backupError.message : String(backupError)}；拒绝以空数据覆盖：${file}`;
    throw error;
  }
  const error = new DataCorruptionError(file, backup, { cause });
  error.message = `数据文件结构损坏（${detail}），已备份为 ${backup}，拒绝以空数据覆盖：${file}`;
  throw error;
}

/** 共享授权命中的服务商 ID：缺省/共享全部＝全部自有；部分授权取并集且只保留当前仍存在的。 */
export function sharedProviderIdsFrom(d: ModelsFile, fromKey: string): string[] {
  const ownIds = (d.users[fromKey]?.providers || []).map((p) => p.id);
  const grants = Array.isArray(d.shares) ? d.shares.filter((g) => g.from === fromKey) : [];
  if (grants.length === 0) return ownIds;
  if (grants.some((g) => !Array.isArray(g.providerIds))) return ownIds;
  const union = new Set<string>();
  for (const g of grants) for (const id of g.providerIds!) union.add(id);
  return ownIds.filter((id) => union.has(id));
}
