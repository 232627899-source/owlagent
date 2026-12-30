// 把一段文字按「搜索命中处」切成若干段——纯函数版（可被后端回归门禁直接 import 跑，不依赖浏览器/Vue）。
//
// 背景：左侧对话列表支持按标题/内容搜索，命中内容时还会给一小段上下文片段说明"为什么它出现在结果里"。
// 但一直没把命中的那几个字真正标出来：标题命中时更是连片段都没有、完全看不出哪儿匹配了。这里只做一件事——
// 把文字按命中位置切成 [普通段 / 命中段 / 普通段…]，让调用方按段渲染（命中段套个高亮 <mark>）。
//
// 铁律：只切分、不转义、不拼 HTML。调用方把每段当纯文本塞进各自的 <span>/<mark>，天然没有 XSS 之忧
//（对话正文里可能带 < > & 这类字符，绝不能走 v-html）。

/** 一段文字：hit=true 即"命中搜索词"（供高亮），false 为其余普通文字。 */
export interface TextPart {
  text: string;
  hit: boolean;
}

/**
 * 按搜索词把文字切成命中/非命中段：
 *  - 大小写不敏感（与列表搜索同口径）；中文无大小写、按原样匹配。
 *  - 空词 / 空文本 → 整段原样返回（绝不改动原文一个字，也不误标）。
 *  - 一段里多次出现同一词，每一处都单独标出来。
 *  - 只切分、绝不注入 HTML；空串段不产出（免得渲染出多余空节点）。
 */
export function highlightParts(text: string, query: string): TextPart[] {
  const src = text || '';
  const q = (query || '').trim();
  if (!q || !src) return src ? [{ text: src, hit: false }] : [];
  const hay = src.toLowerCase();
  const needle = q.toLowerCase();
  const parts: TextPart[] = [];
  let i = 0;
  while (i < src.length) {
    const idx = hay.indexOf(needle, i);
    if (idx < 0) {
      parts.push({ text: src.slice(i), hit: false });
      break;
    }
    if (idx > i) parts.push({ text: src.slice(i, idx), hit: false });
    parts.push({ text: src.slice(idx, idx + needle.length), hit: true });
    i = idx + needle.length;
  }
  return parts.filter((p) => p.text.length > 0);
}
