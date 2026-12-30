/**
 * 录像 / 成片的下载文件名——纯函数、零 DOM，供 StudioPanel 与后端回归门禁共用。
 *
 * 为什么要时间戳：原来录像、成片都是固定名（「屏幕录制.webm」/「屏幕录制-已剪.mp4」），录多段一起下载会同名互相覆盖，
 * 也不好按时间找。这里把「清洗过的标题 + -YYYYMMDD-HHMMSS + 扩展名」拼成名字：既防撞（差一秒就是不同文件），又天然按时间排序。
 * 时间戳该在「录完 / 剪完」那一刻定格一次（组件里存进 ref），别放在渲染里每帧现算，否则文件名会随渲染乱跳。
 */

/** 两位补零（月/日/时/分/秒）。 */
function p2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 生成带时间戳的下载文件名：`<清洗后的标题>-YYYYMMDD-HHMMSS.<ext>`。
 * - 标题去掉文件系统非法字符（\ / : * ? " < > |），压掉多余空白，截到 40 字；空标题回落「屏幕录制」。
 * - 扩展名去掉点号与非字母数字、转小写；空则回落 webm。
 * - at 默认取当前时间；调用方应在「录完/剪完」传入定格的时刻，保证同一份文件名稳定不变。
 */
export function recDownloadName(base: string, ext: string, at: Date = new Date()): string {
  const clean =
    (base || '').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || '屏幕录制';
  const ts = `${at.getFullYear()}${p2(at.getMonth() + 1)}${p2(at.getDate())}-${p2(at.getHours())}${p2(at.getMinutes())}${p2(at.getSeconds())}`;
  const e = (ext || '').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'webm';
  return `${clean}-${ts}.${e}`;
}
