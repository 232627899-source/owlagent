import { ui as uiText } from '../i18n/ui.js';
/* T133 磁盘低水位·前端纯函数（文案与「该不该弹」判定）。不碰 DOM、不发请求，可确定性单测。
   判据下沉到这里就是为了能真跑断言，而不是只在 .vue 里扫字面。 */

/** 字节折成「X.X GB」；拿不到（未定义/负数/非有限数）一律回空串——由调用方决定「不显示这一段」，绝不显示 NaN 糊弄。 */
export function gbText(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  return (bytes / 1e9).toFixed(1) + ' GB';
}

/**
 * 横幅文案：拿得到数字就报数字，拿不到（云端非管理员，明细走 memDetail 闸）就只说事——
 * **绝不因为缺数字就不提醒**（宁可少一句数字，也不能失声）。
 */
export function diskBannerText(d: { tier: string; freeBytes?: number; totalBytes?: number }): string {
  const free = gbText(d?.freeBytes);
  const total = gbText(d?.totalBytes);
  const head = d?.tier === 'critical' ? uiText('磁盘快满了') : uiText('磁盘空间不足');
  const num = free ? (total ? uiText('：只剩 {0} / {1}', [free, total]) : uiText('：只剩 {0}', [free])) : '';
  return (
    uiText('{0}{1}——请清理这个盘，或把数据目录换到空间大的盘', [head, num]) +
    uiText('（设 OWLAGENT_APP_DATA 指向新目录后重启；先复制旧目录过去，源目录别删）。')
  );
}

/**
 * 该不该弹：用户点 ✕ 关掉的是**当时那个档位**，不是「本次启动已提示过」——
 * 剩 9GB 时关掉、盘掉到 800MB（档位恶化）必须再弹一次，绝不把「情况变糟」压掉（铁律 0）。
 * 磁盘恢复后调用方把 dismissedTier 清空，下次再坏照常弹。
 */
export function shouldShowDiskBanner(d: { tier: string } | null, dismissedTier: string): boolean {
  return !!d && d.tier !== dismissedTier;
}

/**
 * 设置页「关于」那一行：数据目录 X · 所在盘剩余 Y / Z。
 * 数字拿不到就回空串（调用方据此整行不显示）——绝不显示「未知」糊弄用户。
 */
export function dataRootLine(root?: string, freeBytes?: number, totalBytes?: number): string {
  const r = (root || '').trim();
  const free = gbText(freeBytes);
  const total = gbText(totalBytes);
  if (!r || !free || !total) return '';
  return uiText('数据目录 {0} · 所在盘剩余 {1} / {2}', [r, free, total]);
}
