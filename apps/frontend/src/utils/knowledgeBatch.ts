import { ui as uiText } from '../i18n/ui.js';
import { withoutSystemFiles } from './systemFiles';
import type { KnowledgeEntry } from '../api/knowledge';
import { MAX_DOC_CHARS } from './kbcrud';

export interface BatchRow {
  id: string;
  title: string;
  source: string;
  content?: string;
  blocked?: string;
  note?: string;
}

export function matchesBatch(row: BatchRow, query: string) {
  return (row.title + '\n' + row.source).toLowerCase().includes(query.trim().toLowerCase());
}

export function selectRows(current: ReadonlySet<string>, rows: BatchRow[], checked: boolean) {
  const next = new Set(current);
  for (const row of rows) {
    if (row.blocked) continue;
    if (checked) next.add(row.id);
    else next.delete(row.id);
  }
  return next;
}

// 接口限制标题 120、来源 200 个 UTF-16 码元。长路径保留文件夹名和文件名两端。
function fit(text: string, max: number) {
  if (text.length <= max) return text;
  const start = Math.floor(max / 3);
  return text.slice(0, start).replace(/[\uD800-\uDBFF]$/, '') + '…' +
    text.slice(start + 1 - max).replace(/^[\uDC00-\uDFFF]/, '');
}

export async function scanDocuments(
  files: File[], entries: Pick<KnowledgeEntry, 'title' | 'content'>[],
  extract: (file: File) => Promise<string | null>, signal: AbortSignal,
  report: (count: number) => void,
) {
  const known = new Map<string, Set<string>>();
  function remember(title: string, text: string) {
    const key = title.trim().toLowerCase();
    const contents = known.get(key) ?? new Set<string>();
    if (contents.has(text)) return 'duplicate';
    contents.add(text);
    known.set(key, contents);
    return contents.size > 1 ? 'conflict' : 'new';
  }
  for (const entry of entries) remember(entry.title, entry.content);
  const rows: BatchRow[] = [];
  for (const file of withoutSystemFiles(files)) {
    if (signal.aborted) break;
    const path = (file.webkitRelativePath || file.name).replaceAll('\\', '/');
    const title = fit(file.name.replace(/\.[^.]+$/, '').trim() || file.name, 120);
    const row: BatchRow = { id: String(rows.length), title, source: fit(path, 200) };
    try {
      if (file.name.startsWith('~$')) row.blocked = uiText('临时文件');
      else if (!file.size) row.blocked = uiText('空文件');
      else {
        const raw = await extract(file);
        if (signal.aborted) break;
        const text = raw?.trim();
        if (raw == null) row.blocked = uiText('暂不支持此格式');
        else if (!text) row.blocked = uiText('未提取到文字');
        else if (text.length > MAX_DOC_CHARS) row.blocked = (uiText('超过') + ' ') + MAX_DOC_CHARS + (' ' + uiText('字符，请拆分'));
        else {
          const state = remember(title, text);
          if (state === 'duplicate') row.blocked = uiText('标题和正文重复');
          else {
            row.content = text;
            if (state === 'conflict') row.note = uiText('同名，另存一条');
            if (row.source !== path) row.note = [row.note, uiText('来源路径已缩短')].filter(Boolean).join(' · ');
          }
        }
      }
    } catch (err) {
      if (signal.aborted) break;
      row.blocked = (err as Error)?.name === 'PasswordException' ? uiText('文档需要密码') : uiText('读取失败，请检查文件');
    }
    rows.push(row);
    report(rows.length);
    // 大量空文件或不支持的文件也给界面留出响应时间。
    if (rows.length % 50 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }
  return rows;
}

// 控制每次提交的正文大小，单个文件保持完整。失败时只重试未确认写入的批次。
export function* importGroups(rows: BatchRow[], maxBytes = 4 * 1024 * 1024) {
  let group: BatchRow[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const row of rows) {
    if (row.blocked || !row.content) continue;
    const size = encoder.encode(JSON.stringify(row)).byteLength;
    if (group.length && (bytes + size > maxBytes || group.length >= 100)) {
      yield group;
      group = [];
      bytes = 0;
    }
    group.push(row);
    bytes += size;
  }
  if (group.length) yield group;
}
