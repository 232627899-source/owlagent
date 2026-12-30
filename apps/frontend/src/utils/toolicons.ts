import { ui as uiText } from '../i18n/ui.js';
/**
 * 外部通道、工作组·产物卡的图标与类型判定（2026-08-28 从 ChannelRecordsView 拆出）：
 * 按 MIME/文件名认类型——纯映射、零状态。工具图标在 utils/chatfmt 的 toolIcon，和主对话同一份。
 */
import { ICONS } from './icons';

/** ★产物卡：按 MIME/文件名判断类型 → 线条图标（用 v-html 放进页面，文件名只拿来判断，不会进图形）。 */
export function fileTypeIcon(mime?: string, name?: string): string {
  const m = (mime || '') + ' ' + (name || '').toLowerCase();
  if (m.includes('pdf')) return ICONS.files;
  if (m.includes('ppt') || m.includes('presentation') || m.includes('slides')) return ICONS.slides;
  if (m.includes('sheet') || m.includes('excel') || m.includes('csv') || m.includes('xls')) return ICONS.chart;
  if (m.includes('word') || m.includes('doc')) return ICONS.files;
  if (m.includes('audio') || m.includes('mp3') || m.includes('wav')) return ICONS.audio;
  if (m.includes('video') || m.includes('mp4')) return ICONS.video;
  if (m.includes('zip') || m.includes('rar')) return ICONS.folder;
  return ICONS.files;
}

export function fileTypeLabel(mime?: string, name?: string): string {
  const m = (mime || '') + ' ' + (name || '').toLowerCase();
  if (m.includes('pdf')) return uiText('PDF 文档');
  if (m.includes('ppt') || m.includes('presentation') || m.includes('slides')) return uiText('演示文稿');
  if (m.includes('sheet') || m.includes('excel') || m.includes('csv') || m.includes('xls')) return uiText('Excel 表格');
  if (m.includes('word') || m.includes('doc')) return uiText('Word 文档');
  if (m.includes('audio')) return uiText('音频文件');
  if (m.includes('video')) return uiText('视频文件');
  return uiText('文件');
}

export function fileTypeClass(mime?: string, name?: string): string {
  const m = (mime || '') + ' ' + (name || '').toLowerCase();
  if (m.includes('ppt') || m.includes('presentation') || m.includes('slides')) return 'ppt';
  if (m.includes('pdf')) return 'pdf';
  if (m.includes('sheet') || m.includes('excel') || m.includes('csv') || m.includes('xls')) return 'xls';
  if (m.includes('word') || m.includes('doc')) return 'doc';
  return '';
}
