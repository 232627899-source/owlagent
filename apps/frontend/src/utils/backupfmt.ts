import { ui as uiText } from '../i18n/ui.js';
/**
 * T96 · 备份徽章的纯计算。
 * 放在这里而不是塞进 .vue：前端测试跑在 tsx --test、import 不了 .vue，
 * 判据下沉成纯函数才能被**真跑**验证，而不是只扫一遍源码字面。
 */

/** 距上次**真落包**几天；从来没有过一次真落包返回 null（绝不用 0 冒充「今天刚备过」）。 */
export function daysAgoOf(lastPackedAt: number, now: number = Date.now()): number | null {
  if (!lastPackedAt) return null;
  return Math.floor((now - lastPackedAt) / 86_400_000);
}

/** 超期＝从没备过，或超过 overdueDays 天没备。自动备份关着不算超期（2026-09-19 起默认关闭——关着是用户的选择，不报警）。 */
export function isOverdue(daysAgo: number | null, overdueDays = 7, enabled = true): boolean {
  if (!enabled) return false;
  return daysAgo === null || daysAgo > overdueDays;
}

/** 徽章配色：超期红、临期（还差两天到期）黄、正常绿；自动备份关着＝灰（不报警）。 */
export function badgeClass(
  daysAgo: number | null,
  overdueDays = 7,
  enabled = true,
): 'bk-badge red' | 'bk-badge warn' | 'bk-badge ok' | 'bk-badge off' {
  if (!enabled) return 'bk-badge off';
  if (isOverdue(daysAgo, overdueDays)) return 'bk-badge red';
  return (daysAgo as number) >= overdueDays - 2 ? 'bk-badge warn' : 'bk-badge ok';
}

/** 「上次备份…」的人话；自动备份关着先说「已关闭」，备过的话照样带上上次是哪天。 */
export function lastBackupText(daysAgo: number | null, enabled = true): string {
  const last = daysAgo === null ? '' : daysAgo === 0 ? uiText('上次备份：今天') : uiText('上次备份：{0} 天前', [daysAgo]);
  if (!enabled) return last ? uiText('自动备份已关闭（{0}）', [last]) : uiText('自动备份已关闭');
  return last || uiText('还没有过自动备份');
}

/** 体积人话（列表里一眼看清多大）。 */
export function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Number((bytes / 1024).toFixed(1)) + ' KB';
  const mb = bytes / 1024 / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

/** 这些备份文件一共多少个、占多少字节（列表顶上那句「共 N 个，占 X」）。 */
export function backupTotal(files: ReadonlyArray<{ size: number }>): { count: number; bytes: number } {
  let bytes = 0;
  for (const f of files) bytes += Number.isFinite(f.size) && f.size > 0 ? f.size : 0;
  return { count: files.length, bytes };
}

type BackupFileLike = { name: string; size: number; mtimeMs: number; kind: string };
const isDataPack = (f: BackupFileLike): boolean => f.kind === 'auto' || f.kind === 'manual';

/**
 * 删除前的确认话术：说清删的是哪个、多大、删了恢复不了；要删的是**最新那份数据备份**时再多提醒一句，
 * 删了之后一份数据备份都不剩就直说（代码快照 / 补丁这些小文件不算数据备份）。
 */
export function deleteConfirmText(file: BackupFileLike, files: ReadonlyArray<BackupFileLike>): string {
  let text = uiText('确定删除「{0}」（{1}）吗？删除后无法恢复。', [file.name, sizeText(file.size)]);
  if (!isDataPack(file)) return text;
  const packs = files.filter(isDataPack);
  const newest = packs.reduce<BackupFileLike | null>((a, f) => (!a || f.mtimeMs > a.mtimeMs ? f : a), null);
  if (newest && newest.name === file.name) {
    text += '\n\n' + (packs.length <= 1 ? uiText('这是仅有的一份数据备份，删掉后就一份数据备份都没有了。') : uiText('这是最新的一份数据备份。'));
  }
  return text;
}
