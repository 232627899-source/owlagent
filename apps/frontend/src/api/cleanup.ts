import { apiGet, apiPost } from './client';

/**
 * 垃圾清理与留存（05 篇模块 19 / 08 篇铁律 32 · 仅管理员 / 权限归 settings）。
 * 只清理成品/上传目录里无主/过期的文件；扫描只读，清理默认 dryRun 预览、确认后才真删。
 */

/** 单个用户桶的占用统计（桶名为脱敏短名，非绝对路径）。 */
export interface UserUsage {
  bucket: string;
  files: number;
  bytes: number;
}

/** 一个过期文件项（path 为相对/脱敏路径）。 */
export interface ExpiredItem {
  path: string;
  bytes: number;
  ageDays: number;
}

export interface ScanResult {
  totalFiles: number;
  totalBytes: number;
  olderThanDays: number;
  byUser: UserUsage[];
  /** 无主桶（已删除账号残留的目录）；后端未给（能力关闭）时按空数组处理。 */
  orphans?: UserUsage[];
  expired: ExpiredItem[];
  expiredCount: number;
  expiredBytes: number;
  /** 名字合计字节（不做 inode 去重的朴素求和）；老后端不给 → 按 undefined 处理。 */
  namesBytes?: number;
  /** 同内容去重省下的字节（namesBytes − totalBytes）。 */
  dedupSavedBytes?: number;
  /** 过期但**仍被引用**的文件（默认不删）。 */
  referenced?: { count: number; bytes: number; files: ExpiredItem[] };
  /** 引用保护本次是否真生效（'off'＝没做保护，与升级前行为一致）。 */
  referenceCheck?: 'on' | 'off';
  /** 内容库孤儿（.content 里再没名字引用的副本）——由启动期/清理后的扫除回收。 */
  orphanContent?: { files: number; bytes: number };
  /** 已删对话残留的引擎工作区（2026-10-18）：只报数，不提供删除。 */
  orphanWorkspaces?: { dirs: number; bytes: number; oldestDays: number };
  /** 只读观察目录（2026-10-18）：恢复前快照 / 改名快照等——只报数、不提供删除。 */
  observed?: Array<{ name: string; files: number; bytes: number; oldestDays: number }>;
  /** 命中 30 秒缓存时后端会带这两个字段（cachedAt＝那次真扫的时刻），面板据此说明「这是几秒前的结果」。 */
  cached?: boolean;
  cachedAt?: number;
  /** 2026-10-20：缓存已过期、后端先给旧数字并在后台刷新（面板据此写「正在后台刷新…」）。 */
  stale?: boolean;
  /** 2026-10-19（审查 P1-1①）：后端实测的耗时分解——面板把它如实写出来，前端不另算。 */
  timings?: { walkMs: number; observedMs: number; orphansMs: number; totalMs: number };
}

/** 一条删除/跳过记录。 */
export interface CleanItem {
  path: string;
  bytes: number;
  ageDays?: number;
  reason?: string;
}

export interface CleanResult {
  previewId?: string;
  /** 分批口径：还剩多少个没清（>0 时面板提示「再点一次继续」）。 */
  remaining?: number;
  /** 本次请求的分批上限。 */
  maxFiles?: number;
  dryRun: boolean;
  olderThanDays: number;
  deleted: CleanItem[];
  deletedCount: number;
  freedBytes: number;
  skipped: CleanItem[];
  /** 本次删掉的**名字**字节合计（旧口径）；与 freedBytes 的差＝被别的名字撑着、并没真腾出来的部分。 */
  freedNamesBytes?: number;
  /** 因「仍被引用」而未删的文件数/字节。 */
  referencedSkipped?: { count: number; bytes: number };
  /** 真删后回收掉的内容库副本。 */
  contentReclaimed?: { files: number; bytes: number };
}

/** 扫描白名单目录（只读，绝不删）。olderThanDays 默认 7。 */
export function scanCleanup(olderThanDays?: number, force = false) {
  const qs = olderThanDays ? `?olderThanDays=${encodeURIComponent(olderThanDays)}` : '';
  const fresh = force ? (qs ? '&force=1' : '?force=1') : '';
  return apiGet<ScanResult>(`/api/cleanup/scan${qs}${fresh}`);
}

/**
 * 清理过期文件。dryRun=true（默认）只预览"将删哪些、释放多少"，不真删；
 * dryRun=false 才真删（后端删前对每个文件再过安全闸门）。
 * includeReferenced=true＝连同「仍被对话 / 产出记录引用」的过期文件一起删（默认 false：这类文件只统计、不删）。
 */
export function cleanupRun(olderThanDays: number, dryRun: boolean, includeReferenced = false, previewId?: string) {
  return apiPost<CleanResult>('/api/cleanup/clean', { olderThanDays, dryRun, includeReferenced, previewId });
}

/** 无主目录专项清理（2026-08-30 用户「不能只清无主目录吗」）：只清已删账号残留目录、
 *  不论文件新旧；在册用户的文件（含过期的）一个字节不碰。dryRun 语义同上：先预览再确认真删。 */
export function cleanupOrphans(dryRun: boolean, previewId?: string) {
  return apiPost<CleanResult>('/api/cleanup/clean', { onlyOrphans: true, dryRun, previewId });
}
