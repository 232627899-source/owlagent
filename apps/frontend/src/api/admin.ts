import { apiDelete, apiGet, apiPost, apiPut } from './client';
import type { PublicUser } from './users';

/**
 * 模块F·管理员免密代登（开发文档 §8）：
 *  · impersonate：管理员免密切到某「普通用户」身份运行（后端签发短效代登令牌；只能代登普通用户）。
 *  · exitImpersonation：退出代登，销毁该令牌、回到管理员自身。
 * 令牌的暂存/切换/回退由 auth store（beginImpersonation/endImpersonation）负责，本层只发请求。
 */
export function impersonate(username: string) {
  return apiPost<{ ok: boolean; token: string; target: PublicUser; expiresAt: number }>(
    '/api/admin/impersonate',
    { username },
  );
}

export function exitImpersonation() {
  return apiPost<{ ok: boolean }>('/api/admin/impersonate/exit');
}

/**
 * T96 · 每日自动备份（仅管理员）：状态 / 设置 / 立即备份 / 目录清点 / 旧包就地修复。
 * 旧包修复补的只是包尾 4 个字节的目录长度——包内数据一字节不动，绝不是「重打一份今天的顶上」。
 */
export interface BackupStatus {
  enabled: boolean;
  hour: number;
  minute: number;
  targetDir: string;
  keep: number;
  overdueDays: number;
  forceEveryDays: number;
  repoBundle: boolean;
  /** 唯一备份（2026-09-19）：每次备份只留最新一份（新包写好、校验过才删旧的）；老后端没有这个字段＝没开。 */
  single?: boolean;
  lastAt: number;
  lastPackedAt: number;
  daysAgo: number | null;
  overdue: boolean;
  lastError: string;
  lastFile: string;
  nextAt: number;
  targetDirIsDefault: boolean;
  /** 备份口令状态（2026-09-16）：plain＝没设 / sealed＝已设 / stale＝设过但本机主钥换了（老后端没有这个字段）。 */
  keyProtection?: 'plain' | 'sealed' | 'stale';
}

export interface BackupFile {
  name: string;
  size: number;
  mtimeMs: number;
  kind: 'auto' | 'manual' | 'bundle' | 'other';
  legacyBroken: boolean;
  note?: string;
}

export function getBackupStatus() {
  return apiGet<BackupStatus>('/api/admin/backup/status');
}

export function saveBackupSettings(patch: Partial<BackupStatus>, expectedDir: string) {
  return apiPut<{ ok: boolean; settings: BackupStatus; note?: string }>('/api/admin/backup/settings', { ...patch, expectedDir }); // note：这台电脑上没有填的那个盘、已改用 C 盘同样位置时的说明
}

export function runBackupNow(expectedDir: string) {
  return apiPost<{ ok: boolean; skipped?: boolean; file?: string; bytes?: number; fileCount?: number; rotated?: string[]; error?: string }>(
    '/api/admin/backup/run-now', { expectedDir },
  );
}

export function listBackupFiles() {
  return apiGet<{ dir: string; files: BackupFile[] }>('/api/admin/backup/files');
}

/** 设 / 换备份口令（口令只放请求体，绝不进 URL）。 */
export function setBackupPassphrase(passphrase: string) {
  return apiPut<{ ok: boolean; keyProtection: 'sealed' }>('/api/admin/backup/passphrase', { passphrase });
}

/** 清掉备份口令：之后的备份照旧带明文钥匙。 */
export function clearBackupPassphrase() {
  return apiDelete<{ ok: boolean; keyProtection: 'plain' }>('/api/admin/backup/passphrase');
}

/** 删除备份文件（2026-09-19）：只认本产品打的备份文件名；回删掉的 / 拒绝的（带原因）/ 腾出的字节数，外加最新的文件列表。 */
export interface BackupDeleteResult {
  ok: boolean;
  deleted: { name: string; size: number }[];
  rejected: { name: string; reason: string }[];
  freedBytes: number;
  error?: string;
  dir?: string;
  files?: BackupFile[];
}
export function deleteBackupFiles(files: string[], expectedDir: string) {
  return apiPost<BackupDeleteResult>('/api/admin/backup/delete', { files, expectedDir });
}

/** 唯一备份打开那一刻：本机的旧备份当场只留最新一份（正在备份时不动手，那一轮做完自然只留最新一份）。 */
export function keepNewestBackupOnly(expectedDir: string) {
  return apiPost<{ ok: boolean; deleted: string[]; freedBytes: number; note: string; dir?: string; files?: BackupFile[] }>(
    '/api/admin/backup/keep-newest', { expectedDir },
  );
}

export function repairBackupFile(file: string, expectedDir: string) {
  return apiPost<{ ok: boolean; repaired: boolean; before?: number; after?: number; entries?: number; note?: string }>(
    '/api/admin/backup/repair',
    { file, expectedDir },
  );
}

// —— 系统提醒（2026-09-20 用户：「类似这样的提醒，不要弹出了」「收件箱/通知中心，可以放到运行日志里面」）——
//    以前这些提醒只弹页面顶部横幅、点掉就没；现在收进「运行日志」里安静列着，点「知道了」才消。
export interface SystemAlertItem {
  key: string;
  level: 'info' | 'warn' | 'error';
  text: string;
  /** 最近一次出现 */
  at: number;
  /** 第一次出现 */
  firstAt: number;
}

export function listSystemAlerts() {
  return apiGet<{ issues: SystemAlertItem[] }>('/api/admin/alerts');
}

export function dismissSystemAlert(key: string) {
  return apiPost<{ ok: boolean; issues: SystemAlertItem[] }>('/api/admin/alerts/dismiss', { key });
}

// —— 网络自检（2026-09-20）：通道连不上时，一键测清楚「到底是谁的锅」——
//    只对写死的几个目标握一次手（不发任何数据），回每个目标的结果 + 一句人话结论。
export interface NetProbe {
  host: string;
  label: string;
  control: boolean;
  ips: string[];
  fakeIp: boolean;
  verdict: 'ok' | 'garbled' | 'refused' | 'timeout' | 'cert' | 'dns-fail' | 'error';
  detail: string;
  ms: number;
}

export function runNetCheck() {
  return apiGet<{ at: number; probes: NetProbe[]; conclusion: string }>('/api/admin/netcheck');
}
