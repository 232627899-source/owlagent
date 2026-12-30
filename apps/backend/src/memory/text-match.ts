/**
 * 记忆的字面比对底座（2026-09-15 从 store.ts 拆出）：分词 tokenize + 覆盖率 coverage。
 * 记忆库本身（store.ts）与「改口」认定（correction.ts）共用这一处——同一逻辑只留一处，口径一字未改。
 */

/** 从文本提取检索 token：中文按相邻**双字(bigram)** + 单字，英文/数字按词；去重小写。用于关键词命中打分。 */
export function tokenize(s: string): string[] {
  const out = new Set<string>();
  for (const run of (s || '').match(/[一-鿿]+/g) || []) {
    if (run.length === 1) out.add(run);
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  }
  for (const w of (s || '').toLowerCase().match(/[a-z0-9]{2,}/g) || []) out.add(w);
  return [...out];
}

export type KeywordMatcher = ((text: string) => number) | null;

/** 只在这一轮复用索引，保持逐个 includes 的子串匹配、大小写及去重语义。 */
export function keywordMatcher(context?: string): KeywordMatcher {
  const tokens = context ? tokenize(context) : [];
  if (!tokens.length) return null;
  const simple = (text: string) => {
    let hits = 0;
    for (const token of tokens) if (text.includes(token)) hits++;
    return hits;
  };
  if (tokens.length < 96) return (raw) => simple(raw.toLowerCase());
  // 中文主要是双字，料号等英数词按原长度匹配。长输入配短记忆时改为扫描记忆。
  const words = new Set(tokens);
  const sizes = [...new Set(tokens.map(t => t.length))].sort((a, b) => a - b);
  return (raw) => {
    const text = raw.toLowerCase();
    if (text.length * sizes.length > tokens.length * 2) return simple(text);
    const found = new Set<string>();
    for (const n of sizes) {
      if (n > text.length) break;
      for (let i = 0; i <= text.length - n; i++) {
        const part = text.slice(i, i + n);
        if (words.has(part)) found.add(part);
      }
    }
    return found.size;
  };
}

/**
 * 记忆六·遗忘匹配用「覆盖率」：query 的 token 有多大比例出现在条目 token 里（|q∩item| / |q|）。
 * 换语序/中间插字也能认出「要忘的那条」；因分母是 query 自身 token 数、与条目长短无关，长条目不会被稀释成低分——
 * 只要条目真的把 query 说的内容都包住就算命中，同时短 query（token 少）由调用处另设下限拦住，避免误伤无关长条目。
 */
export function coverage(qtok: Set<string>, itemtok: Set<string>): number {
  if (!qtok.size || !itemtok.size) return 0;
  let inter = 0;
  for (const x of qtok) if (itemtok.has(x)) inter++;
  return inter / qtok.size;
}
