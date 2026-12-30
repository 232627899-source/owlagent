// 附件、来源、文件改动用的线条小图标。彩色表情在三个系统上长得不一样，和文字也对不齐，所以不用。
import { ICONS } from '../../utils/icons';

export function fileGlyph(mime: string, name: string): string {
  const kind = mime.split('/')[0];
  if (kind === 'audio' || kind === 'video' || kind === 'image') return ICONS[kind];
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['xls', 'xlsx', 'csv'].includes(ext)) return ICONS.chart;
  if (['ppt', 'pptx'].includes(ext)) return ICONS.slides;
  if (['zip', 'rar', '7z'].includes(ext)) return ICONS.folder;
  return ICONS.files;
}

const SOURCES: Record<string, string> = { mem: ICONS.history, kb: ICONS.book, skill: ICONS.skill, dataset: ICONS.chart, web: ICONS.browser };
export const sourceGlyph = (key: string): string => SOURCES[key] || ICONS.search;

const CHANGES: Record<string, string> = { write: ICONS.files, copy: ICONS.copy, delete: ICONS.trash, send: ICONS.up };
export const changeGlyph = (op: string): string => CHANGES[op] || ICONS.edit;
