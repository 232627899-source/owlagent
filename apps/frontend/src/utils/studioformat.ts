import { ui as uiText } from '../i18n/ui.js';
// 剪辑器·时间/尺寸格式化族（2026-08-23 从 StudioEditor.vue 拆出·纯函数·可独立单测）：
// 时间刻度/时长徽标/文件大小/相对时间/定格秒数——预览与时间线共用同一套格式化（同一逻辑只留一处）。

/** 相对时间：1 分钟内「刚刚」→ N 分钟前 → N 小时前 → N 天前 → 满 30 天给日期。 */
export function fmtWhen(ms: number): string {
  if (!(ms > 0)) return '';
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return uiText('刚刚');
  if (min < 60) return uiText('{0} 分钟前', [min]);
  const h = Math.floor(min / 60);
  if (h < 24) return uiText('{0} 小时前', [h]);
  const d = Math.floor(h / 24);
  if (d < 30) return uiText('{0} 天前', [d]);
  const date = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** 时间刻度：≥1 小时显示 h:mm:ss（长片「适应」后刻度步长到小时级·60:00 读着费劲·用户 2026-07-20）；不足 1 小时维持 m:ss。 */
export function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 带一位小数的 m:ss.s（播放头精确读数用）。 */
export function fmtTimeMs(sec: number): string {
  const s = Math.max(0, sec || 0);
  const m = Math.floor(s / 60);
  const rest = (s % 60).toFixed(1).padStart(4, '0');
  return `${m}:${rest}`;
}

/** 成片文件大小友好显示：不足 1MB 给 KB、够 MB 给一位小数、上 GB 给两位小数；取不到（0）→空串，界面就不显示。 */
/** 成片文件大小友好显示（2026-08-28 体检复审：与 formbits.ts 的 fmtBytes **行为不同**——本版支持 0→空串/GB 两位小数·studio 专用口径，保留本地实现）。 */
export function fmtBytes(n: number): string {
  if (!(n > 0)) return '';
  if (n < 1024) return `1 KB`;
  if (n < 1024 * 1024) return `${Math.ceil(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 片段块上的时长徽标：不足 1 分钟给一位小数的「秒」（剪辑常见的几秒段看得清），满 1 分钟起用 m:ss。 */
export function fmtDur(sec: number): string {
  const s = Math.max(0, sec || 0);
  if (s < 60) return uiText('{0}秒', [s.toFixed(1)]);
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.round(s % 60)).padStart(2, '0')}`;
}

/** 定格秒数：整数不带小数点、否则一位小数（「尾帧多停 N 秒」角标用）。 */
export function fmtHold(s: number): string {
  return Number.isInteger(s) ? String(s) : s.toFixed(1);
}

// —— 2026-08-24 第二批随迁（StudioEditor 等价拆出·同为纯函数）：自定义宽高比夹取 / blob MIME 猜扩展名 /
//    产出下载名（品牌前缀+类型+时间戳）/ 自动剪辑报告人话说明。 ——
import type { StudioAutocutReport } from '../api/studio';
import { recDownloadName } from './recname'; // 「屏幕录制」系时间戳命名单一真源（opDlName 委托它·同一逻辑只留一处）

/** 把输入夹成 1–999 的正整数（自定义宽/高比每格·防空、防 0、防超大）。 */
export function clampAspectPart(v: string | number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(999, n);
}


/** 从 blob 的 MIME 猜容器扩展名（video/webm;codecs=… → webm）；认不出退回 webm。 */
export function extFromBlob(blob: Blob): string {
  const sub = (blob.type.split('/')[1] || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(sub) ? sub : 'webm';
}


/** 下载名：品牌前缀 + 类型 + 时间戳 + 扩展名（每次产出定格一次，避免同名覆盖）。
 *  时间戳命名逻辑委托 utils/recname 的 recDownloadName（「屏幕录制」系命名同一逻辑只留一处·输出逐字节不变）：
 *  recDownloadName('屏幕录制-MP4', 'mp4') → 「屏幕录制-MP4-YYYYMMDD-HHMMSS.mp4」，与旧内联实现完全一致。 */
export function opDlName(kind: string, ext: string): string {
  return recDownloadName(`屏幕录制-${kind}`, ext);
}


/** 把自动剪辑报告说成人话（成片卡片的说明）：剪掉几处停顿、共几秒、从多长缩到多长。缺字段就少说、绝不编。 */
export function autocutReportNote(rep?: StudioAutocutReport): string {
  if (!rep) return '';
  const n = typeof rep.cut_count === 'number' ? rep.cut_count : 0;
  const removed = typeof rep.removed_s === 'number' ? rep.removed_s : 0;
  const dur = typeof rep.duration_s === 'number' ? rep.duration_s : 0;
  const fin = typeof rep.final_s === 'number' ? rep.final_s : 0;
  if (n <= 0 && removed <= 0) return '';
  const secs = (s: number) => (s >= 60 ? Math.floor(s / 60) + (' ' + uiText('分') + ' ') + Math.round(s % 60) + (' ' + uiText('秒')) : s.toFixed(1) + (' ' + uiText('秒')));
  const from = dur > 0 && fin > 0 ? (' ' + uiText('· 从 {0} 缩到 {1}', [secs(dur), secs(fin)])) : '';
  return uiText('剪掉了 {0} 处停顿、共 {1} 秒{2}。', [n, removed.toFixed(1), from]);
}

