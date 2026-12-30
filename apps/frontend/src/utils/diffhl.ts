/**
 * 编程工作台·diff 视图的纯函数助手（用户 2026-07-30 优化④）：轻量语法高亮 + 并排模式行配对。
 * 纯函数、零依赖——后端门禁可跨包 await import 真跑（与 micvad/speakfeed 同一成例）。
 * 不引 highlight.js：只在行内做「字符串/注释/数字/关键字」四类轻着色，单遍扫描保证引号内的 URL/色值绝不误判为注释。
 */

export interface HlToken { t: string; c: 'kw' | 'str' | 'com' | 'num' | 'plain' }

export type DiffLang = 'clike' | 'py' | 'sql' | 'css' | 'sh';

const KW: Record<DiffLang, RegExp> = {
  clike: /\b(const|let|var|function|return|if|else|for|while|switch|case|break|continue|new|class|extends|import|export|from|default|try|catch|finally|throw|async|await|typeof|instanceof|in|of|this|null|undefined|true|false|void|delete|yield|static|get|set|public|private|protected|interface|type|enum|implements|package|struct|fn|mut|impl|trait|match|where|go|chan|defer|func|select|map|range|make|nil|override|readonly|namespace|using|sealed|abstract|virtual|base|params|ref|out|is|as)\b/g,
  py: /\b(def|class|return|if|elif|else|for|while|try|except|finally|with|as|import|from|raise|pass|break|continue|and|or|not|in|is|None|True|False|lambda|yield|global|nonlocal|assert|del|async|await|print|self|cls)\b/g,
  sql: /\b(SELECT|INSERT|UPDATE|DELETE|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|ON|GROUP|BY|ORDER|LIMIT|OFFSET|AS|AND|OR|NOT|NULL|CREATE|TABLE|ALTER|DROP|INDEX|VALUES|SET|INTO|DISTINCT|COUNT|SUM|AVG|MAX|MIN|select|insert|update|delete|from|where|join|on|group|by|order|limit|as|and|or|not|null|create|table|values|set|into)\b/g,
  css: /\b(important|solid|none|auto|inherit|initial|unset|flex|grid|block|inline|relative|absolute|fixed|sticky|hidden|visible|pointer|default|center|left|right|top|bottom|normal|bold|italic|transparent|currentColor|var|calc|min|max|clamp|rgb|rgba|hsl|hsla|color-mix|srgb)\b/g,
  sh: /\b(if|then|else|elif|fi|for|while|do|done|case|esac|in|function|return|exit|export|local|readonly|set|unset|shift|echo|printf|cd|pwd|true|false)\b/g,
};

const NUM_RE = /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;

/** 按文件扩展名挑语法族（覆盖常见前后端与配置后缀；未知后缀回落 clike）。 */
export function langOf(path: string): DiffLang {
  const ext = (path.split(/[\\/]/).pop()?.split('.').pop() || '').toLowerCase();
  if (ext === 'py' || ext === 'pyw') return 'py';
  if (ext === 'sql') return 'sql';
  if (ext === 'css' || ext === 'scss' || ext === 'less') return 'css';
  if (ext === 'sh' || ext === 'bash' || ext === 'zsh' || ext === 'yaml' || ext === 'yml' || ext === 'toml' || ext === 'ini' || ext === 'conf' || ext === 'env') return 'sh';
  return 'clike';
}

function scanStringEnd(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2;
      continue;
    }
    if (line[i] === quote) return i + 1;
    i += 1;
  }
  return line.length;
}

function matchCommentAt(line: string, i: number, lang: DiffLang): number {
  const c = line[i];
  const next = line[i + 1] || '';
  if (lang === 'clike') {
    if (c === '/' && next === '/') return line.length;
    if (c === '/' && next === '*') {
      const close = line.indexOf('*/', i + 2);
      return close >= 0 ? close + 2 : line.length;
    }
    return -1;
  }
  if (lang === 'py' || lang === 'sh') {
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]) || lang === 'py')) return line.length;
    return -1;
  }
  if (lang === 'sql') {
    if (c === '-' && next === '-') return line.length;
    if (c === '/' && next === '*') {
      const close = line.indexOf('*/', i + 2);
      return close >= 0 ? close + 2 : line.length;
    }
    return -1;
  }
  if (lang === 'css') {
    if (c === '/' && next === '*') {
      const close = line.indexOf('*/', i + 2);
      return close >= 0 ? close + 2 : line.length;
    }
    return -1;
  }
  return -1;
}

/** 把一行代码切成着色段。单遍左→右扫描：字符串字面量优先于注释，再对普通段做数字与关键字着色。
 *  逐段返回、调用方负责安全文本节点渲染——本函数绝不返回 HTML。 */
export function hlLine(line: string, lang: DiffLang = 'clike'): HlToken[] {
  const kw = KW[lang] || KW.clike;
  const out: HlToken[] = [];
  const push = (t: string, c: HlToken['c']) => {
    if (!t) return;
    const prev = out[out.length - 1];
    if (prev && prev.c === c && c === 'plain') prev.t += t;
    else out.push({ t, c });
  };
  const emitKeywords = (seg: string) => {
    if (!seg) return;
    let l2 = 0;
    kw.lastIndex = 0;
    let m2: RegExpExecArray | null;
    while ((m2 = kw.exec(seg))) {
      push(seg.slice(l2, m2.index), 'plain');
      push(m2[0], 'kw');
      l2 = m2.index + m2[0].length;
    }
    push(seg.slice(l2), 'plain');
  };
  const emitCodeSeg = (seg: string) => {
    if (!seg) return;
    let last = 0;
    NUM_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NUM_RE.exec(seg))) {
      emitKeywords(seg.slice(last, m.index));
      push(m[0], 'num');
      last = m.index + m[0].length;
    }
    emitKeywords(seg.slice(last));
  };

  let plainStart = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      emitCodeSeg(line.slice(plainStart, i));
      const end = scanStringEnd(line, i, ch);
      push(line.slice(i, end), 'str');
      i = end;
      plainStart = i;
      continue;
    }
    const cmtEnd = matchCommentAt(line, i, lang);
    if (cmtEnd > i) {
      emitCodeSeg(line.slice(plainStart, i));
      push(line.slice(i, cmtEnd), 'com');
      i = cmtEnd;
      plainStart = i;
      continue;
    }
    i += 1;
  }
  emitCodeSeg(line.slice(plainStart));
  return out;
}

export interface DiffHunkLike { type: 'del' | 'add' | 'same'; lines: string[] }
export interface SideRow {
  left: { type: 'del' | 'same'; line: string; no: number } | null;
  right: { type: 'add' | 'same'; line: string; no: number } | null;
  collapsed?: number; // 折叠的同文行数（>6 行的 same 块收成一行占位，点击可按 hunkIdx 展开）
  hunkIdx?: number;
}

export interface UnifiedRow {
  oldNo: number | null; // 改动前行号（add 行为 null）
  newNo: number | null; // 改动后行号（del 行为 null）
  type: 'del' | 'add' | 'same';
  line: string;
  collapsed?: number;
  hunkIdx?: number;
}

/** 统一视图带行号：del 只涨旧号、add 只涨新号、same 双涨；>6 行 same 默认折叠成一行（expanded 命中时完整展开）。 */
export function numberUnified(hunks: DiffHunkLike[], expanded?: ReadonlySet<number>): UnifiedRow[] {
  const rows: UnifiedRow[] = [];
  let oldNo = 1, newNo = 1;
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    if (h.type === 'same' && h.lines.length > 6 && !expanded?.has(hi)) {
      rows.push({ oldNo, newNo, type: 'same', line: '', collapsed: h.lines.length, hunkIdx: hi });
      oldNo += h.lines.length;
      newNo += h.lines.length;
      continue;
    }
    for (const line of h.lines) {
      if (h.type === 'del') rows.push({ oldNo: oldNo++, newNo: null, type: 'del', line });
      else if (h.type === 'add') rows.push({ oldNo: null, newNo: newNo++, type: 'add', line });
      else rows.push({ oldNo: oldNo++, newNo: newNo++, type: 'same', line });
    }
  }
  return rows;
}

/** 并排模式：把统一 diff 的 hunks 配成左右两列行（del 在左、add 在右；同一 hunk 内 del/add 按序两两配对，
 *  删多出来的左单挂、增多出来的右单挂；same 直通两列、>6 行默认折叠且支持点击展开，左右各自带真实行号）。 */
export function pairHunks(hunks: DiffHunkLike[], expanded?: ReadonlySet<number>): SideRow[] {
  const rows: SideRow[] = [];
  let oldNo = 1, newNo = 1;
  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    if (h.type === 'same') {
      if (h.lines.length > 6 && !expanded?.has(i)) {
        rows.push({ left: null, right: null, collapsed: h.lines.length, hunkIdx: i });
        oldNo += h.lines.length;
        newNo += h.lines.length;
      } else {
        for (const line of h.lines) {
          rows.push({ left: { type: 'same', line, no: oldNo++ }, right: { type: 'same', line, no: newNo++ } });
        }
      }
      continue;
    }
    if (h.type === 'del') {
      const nx = hunks[i + 1];
      const adds = nx && nx.type === 'add' ? nx.lines : [];
      const n = Math.max(h.lines.length, adds.length);
      for (let k = 0; k < n; k++) {
        rows.push({
          left: k < h.lines.length ? { type: 'del', line: h.lines[k], no: oldNo++ } : null,
          right: k < adds.length ? { type: 'add', line: adds[k], no: newNo++ } : null,
        });
      }
      if (adds.length) i++; // add 已配对消费
      continue;
    }
    for (const line of h.lines) {
      rows.push({ left: null, right: { type: 'add', line, no: newNo++ } });
    }
  }
  return rows;
}
