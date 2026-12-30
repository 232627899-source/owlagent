#!/usr/bin/env node
// T151 · 品牌词表加载与匹配：source-gates 第①项与 commit-msg 钩子共用的**唯一**解析入口
// （改一处先摸全链——词表口径只留一份真源，别门禁一套、钩子一套各漏一截）。
import fs from 'node:fs';
import path from 'node:path';

/** 正则转义：词表里的词一律当字面量匹配，别让 . * ( ) 之类当元字符。 */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 读 docs/brand-words.txt，分成硬禁 / 允许 / 观察 / 豁免路径四档。
 * 词表是门禁的命根子——文件缺失一律抛错，绝不静默放行。
 */
export function loadBrandWords(root) {
  const file = path.join(root, 'docs', 'brand-words.txt');
  if (!fs.existsSync(file)) {
    throw new Error(`品牌词表缺失：${file}——词表是门禁的真源，缺了必须红，绝不静默放行。`);
  }
  const deny = [];
  const allow = [];
  const observe = [];
  const exempt = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim(); // 剥行内注释（# 前必须有空白，免得吃掉词本身）
    if (!line || line.startsWith('#')) continue;
    const head = line[0];
    const body = line.slice(1).trim();
    if (head === '+') { if (body) allow.push(body); } else if (head === '~') {
      if (body) observe.push(body);
    } else if (head === '-') { if (body) exempt.push(body); } else deny.push(line);
  }
  return { deny, allow, observe, exempt };
}

/** 把文本里所有 word（大小写不敏感）替换成等长空格——挖空后下标不移位，行列号照样准。 */
function blankOut(text, word) {
  return text.replace(new RegExp(escapeRe(word), 'gi'), (m) => ' '.repeat(m.length));
}

/**
 * 在 text 里找 denyWords 的命中（大小写不敏感子串）。
 * allowWords 先整段挖空：允许词内部若碰巧含硬禁词，绝不误伤。
 * 返回 [{ word, index, line, col, lineText }]（行列从 1 起，lineText 截断 120 字）。
 */
export function findBrandHits(text, denyWords, allowWords = []) {
  if (!text) return [];
  let probe = text;
  for (const a of allowWords) if (a) probe = blankOut(probe, a);

  // 行首下标表：一次算好，命中时二分定位，别每次重扫全文。
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineOf = (idx) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
    }
    return lo;
  };

  const hits = [];
  for (const w of denyWords) {
    if (!w) continue;
    const re = new RegExp(escapeRe(w), 'gi');
    let m;
    while ((m = re.exec(probe)) !== null) {
      const li = lineOf(m.index);
      const end = li + 1 < starts.length ? starts[li + 1] - 1 : text.length;
      hits.push({
        word: w,
        index: m.index,
        line: li + 1,
        col: m.index - starts[li] + 1,
        lineText: text.slice(starts[li], end).replace(/\r$/, '').trim().slice(0, 120),
      });
      if (m.index === re.lastIndex) re.lastIndex++; // 空匹配保险
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

/**
 * AI 署名模式（用户明令：绝不留 AI 署名）。
 * 注意：`Claude` 在品牌扫描里是允许词（要接它的接口），但署名扫描是另一套判定，
 * 「Claude Code」这类署名尾巴照拒——两套判定互不干扰。
 */
export const AI_SIGNATURE_PATTERNS = [
  /Co-?Authored-?By\s*:/i,
  /Generated\s+(with|by)\s+/i,
  /noreply@anthropic\.com/i,
  /🤖\s*Generated/i,
  /Claude\s+Code\b/i,
];

/** 找出第一条命中的 AI 署名片段（没有返回 null）。 */
export function findAiSignature(text) {
  if (!text) return null;
  for (const re of AI_SIGNATURE_PATTERNS) {
    const m = re.exec(text);
    if (m) return { pattern: String(re), snippet: m[0] };
  }
  return null;
}
