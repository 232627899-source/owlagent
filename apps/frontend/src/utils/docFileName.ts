/**
 * 「取中文友好文件名」（2026-10-19 从 ChatHome.docFileName 抽出）：纯函数，含标题提取、回退、净化与时间戳。
 *
 * 口径（原实现就写在注释里，这里逐条钉住）：
 *   ① 优先取内容里第一个 Markdown 标题行（# ~ ######）；
 *   ② 没有标题 → 用当前对话标题；再没有 → safeFileBase 的兜底「整理结果」；
 *   ③ 净化：去 Windows 非法字符、折叠空白、限长、去结尾点/空格、避开保留名（全在 safeFileBase 里）；
 *   ④ 末尾附 YYYYMMDD-HHmm（本地时间），绝不产出只剩时间戳的裸名。
 */
import { safeFileBase } from './textfile';

const HEADING_RE = /^\s*#{1,6}\s+(.+)$/m;

/** 从内容里取第一个 Markdown 标题（没有就空串）。 */
export function headingOf(content: string): string {
  const m = String(content || '').match(HEADING_RE);
  return m ? m[1].trim() : '';
}

/** 生成文件名主体（不含扩展名）：标题/对话标题 → 净化 → 附带时间戳。 */
export function docFileNameFrom(content: string, fallbackTitle: string, now: Date = new Date()): string {
  const base = safeFileBase(headingOf(content) || String(fallbackTitle || '').trim());
  const p = (n: number) => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
  return `${base}-${ts}`;
}
