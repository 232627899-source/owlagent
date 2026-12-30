import { TextDecoder } from 'node:util';

export type DiffHunkType = 'del' | 'add' | 'same';

export interface DiffHunk {
  type: DiffHunkType;
  lines: string[];
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
let gbDecoder: TextDecoder | null = null;

function getGbDecoder(): TextDecoder | null {
  if (gbDecoder) return gbDecoder;
  try {
    gbDecoder = new TextDecoder('gb18030');
    return gbDecoder;
  } catch {
    return null;
  }
}

/**
 * 解码对比文件字节：优先严格 UTF-8（剥 BOM），遇到非 UTF-8 字节自动回退 GB18030，
 * 并把 CRLF / CR 统一归一为 LF，避免不同行尾导致整篇标红或中文乱码。
 */
export function decodeDiffText(buf: Buffer): string {
  let raw: string;
  try {
    raw = UTF8_FATAL.decode(buf);
  } catch {
    const gb = getGbDecoder();
    raw = gb ? gb.decode(buf) : buf.toString('utf-8');
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  return raw.replace(/\r\n?/g, '\n');
}

interface RawOp {
  op: DiffHunkType;
  line: string;
}

function appendOp(hunks: DiffHunk[], lastKind: { v: DiffHunkType | '' }, op: DiffHunkType, line: string): void {
  if (lastKind.v === op && hunks.length > 0) {
    hunks[hunks.length - 1].lines.push(line);
  } else {
    hunks.push({ type: op, lines: [line] });
    lastKind.v = op;
  }
}

function appendRange(hunks: DiffHunk[], lastKind: { v: DiffHunkType | '' }, op: DiffHunkType, arr: string[], lo: number, hi: number): void {
  for (let i = lo; i < hi; i++) appendOp(hunks, lastKind, op, arr[i]);
}

/** 小窗口精确 LCS（紧凑一维 Int32Array，仅用于 <= 25 万格的局部块）。 */
function diffSmallWindow(
  a: string[], aLo: number, aHi: number,
  b: string[], bLo: number, bHi: number,
  out: RawOp[],
): void {
  const m = aHi - aLo;
  const n = bHi - bLo;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const ai = a[aLo + i];
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (ai === b[bLo + j]) dp[row + j] = dp[nextRow + j + 1] + 1;
      else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[aLo + i] === b[bLo + j]) {
      out.push({ op: 'same', line: a[aLo + i] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      out.push({ op: 'del', line: a[aLo + i] });
      i++;
    } else {
      out.push({ op: 'add', line: b[bLo + j] });
      j++;
    }
  }
  while (i < m) out.push({ op: 'del', line: a[aLo + i++] });
  while (j < n) out.push({ op: 'add', line: b[bLo + j++] });
}

/** 在两边都恰好只出现 1 次的锚点行（优先选靠中间的非空行），将大文件瞬间切成小块。 */
function findUniqueAnchor(
  a: string[], aLo: number, aHi: number,
  b: string[], bLo: number, bHi: number,
): [number, number] | null {
  const aMap = new Map<string, number>();
  for (let i = aLo; i < aHi; i++) {
    const ln = a[i];
    if (!ln.trim()) continue;
    aMap.set(ln, aMap.has(ln) ? -1 : i);
  }
  if (aMap.size === 0) return null;
  const bMap = new Map<string, number>();
  for (let j = bLo; j < bHi; j++) {
    const ln = b[j];
    const ai = aMap.get(ln);
    if (ai === undefined || ai < 0) continue;
    bMap.set(ln, bMap.has(ln) ? -1 : j);
  }
  const mid = (aLo + aHi) >> 1;
  let best: [number, number] | null = null;
  let bestDist = Infinity;
  for (const [ln, bj] of bMap) {
    if (bj < 0) continue;
    const ai = aMap.get(ln)!;
    const dist = Math.abs(ai - mid);
    if (dist < bestDist) {
      bestDist = dist;
      best = [ai, bj];
    }
  }
  return best;
}

/** Hirschberg 线性空间正向半程 LCS 行。 */
function lcsForward(a: string[], aLo: number, aHi: number, b: string[], bLo: number, bHi: number): Int32Array {
  const n = bHi - bLo;
  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let i = aLo; i < aHi; i++) {
    const ai = a[i];
    curr[0] = 0;
    for (let j = 1; j <= n; j++) {
      if (ai === b[bLo + j - 1]) curr[j] = prev[j - 1] + 1;
      else curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev;
}

/** Hirschberg 线性空间反向半程 LCS 行。 */
function lcsBackward(a: string[], aLo: number, aHi: number, b: string[], bLo: number, bHi: number): Int32Array {
  const n = bHi - bLo;
  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let i = aHi - 1; i >= aLo; i--) {
    const ai = a[i];
    curr[n] = 0;
    for (let j = n - 1; j >= 0; j--) {
      if (ai === b[bLo + j]) curr[j] = prev[j + 1] + 1;
      else curr[j] = prev[j] >= curr[j + 1] ? prev[j] : curr[j + 1];
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev;
}

function diffSlice(
  a: string[], aLo: number, aHi: number,
  b: string[], bLo: number, bHi: number,
  out: RawOp[],
): void {
  while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) {
    out.push({ op: 'same', line: a[aLo] });
    aLo++;
    bLo++;
  }
  let tailCount = 0;
  while (aLo < aHi && bLo < bHi && a[aHi - 1] === b[bHi - 1]) {
    aHi--;
    bHi--;
    tailCount++;
  }
  const m = aHi - aLo;
  const n = bHi - bLo;
  if (m === 0) {
    for (let j = bLo; j < bHi; j++) out.push({ op: 'add', line: b[j] });
  } else if (n === 0) {
    for (let i = aLo; i < aHi; i++) out.push({ op: 'del', line: a[i] });
  } else if (m === 1) {
    const idx = b.indexOf(a[aLo], bLo);
    if (idx >= bLo && idx < bHi) {
      for (let j = bLo; j < idx; j++) out.push({ op: 'add', line: b[j] });
      out.push({ op: 'same', line: a[aLo] });
      for (let j = idx + 1; j < bHi; j++) out.push({ op: 'add', line: b[j] });
    } else {
      out.push({ op: 'del', line: a[aLo] });
      for (let j = bLo; j < bHi; j++) out.push({ op: 'add', line: b[j] });
    }
  } else if (m * n <= 250_000) {
    diffSmallWindow(a, aLo, aHi, b, bLo, bHi, out);
  } else {
    const anchor = findUniqueAnchor(a, aLo, aHi, b, bLo, bHi);
    if (anchor) {
      let [ai, bj] = anchor;
      let runStartA = ai;
      let runStartB = bj;
      while (runStartA > aLo && runStartB > bLo && a[runStartA - 1] === b[runStartB - 1]) {
        runStartA--;
        runStartB--;
      }
      let runEndA = ai + 1;
      let runEndB = bj + 1;
      while (runEndA < aHi && runEndB < bHi && a[runEndA] === b[runEndB]) {
        runEndA++;
        runEndB++;
      }
      diffSlice(a, aLo, runStartA, b, bLo, runStartB, out);
      for (let k = runStartA; k < runEndA; k++) out.push({ op: 'same', line: a[k] });
      diffSlice(a, runEndA, aHi, b, runEndB, bHi, out);
    } else if (m * n <= 40_000_000) {
      const aMid = aLo + (m >> 1);
      const fwd = lcsForward(a, aLo, aMid, b, bLo, bHi);
      const bwd = lcsBackward(a, aMid, aHi, b, bLo, bHi);
      let bestJ = 0;
      let bestScore = -1;
      for (let j = 0; j <= n; j++) {
        const s = fwd[j] + bwd[j];
        if (s > bestScore) {
          bestScore = s;
          bestJ = j;
        }
      }
      const bMid = bLo + bestJ;
      diffSlice(a, aLo, aMid, b, bLo, bMid, out);
      diffSlice(a, aMid, aHi, b, bMid, bHi, out);
    } else {
      // 极端无唯一锚点超大块（>4000 万格全重复行）：直接输出删增块，保证不卡死主线程、不丢任何一行
      for (let i = aLo; i < aHi; i++) out.push({ op: 'del', line: a[i] });
      for (let j = bLo; j < bHi; j++) out.push({ op: 'add', line: b[j] });
    }
  }
  for (let k = 0; k < tailCount; k++) {
    out.push({ op: 'same', line: a[aHi + k] });
  }
}

/**
 * 行级差异对比（首尾裁剪 + 唯一行锚点切分 + Hirschberg 线性内存算法）：
 * 完整支持 4MB+ 数万行大文件对比，杜绝二维全矩阵导致的 V8 内存溢出与主线程假死。
 */
export function computeLineDiff(oldText: string, newText: string): DiffHunk[] {
  const normOld = oldText.replace(/\r\n?/g, '\n');
  const normNew = newText.replace(/\r\n?/g, '\n');
  const oldLines = normOld.split('\n');
  const newLines = normNew.split('\n');
  if (normOld === normNew) {
    return [{ type: 'same', lines: oldLines }];
  }
  const m = oldLines.length;
  const n = newLines.length;
  let prefix = 0;
  const maxPrefix = Math.min(m, n);
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  const maxSuffix = Math.min(m - prefix, n - prefix);
  while (suffix < maxSuffix && oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]) suffix++;

  const hunks: DiffHunk[] = [];
  const lastKind: { v: DiffHunkType | '' } = { v: '' };
  if (prefix > 0) appendRange(hunks, lastKind, 'same', oldLines, 0, prefix);
  const midOps: RawOp[] = [];
  diffSlice(oldLines, prefix, m - suffix, newLines, prefix, n - suffix, midOps);
  for (const item of midOps) appendOp(hunks, lastKind, item.op, item.line);
  if (suffix > 0) appendRange(hunks, lastKind, 'same', oldLines, m - suffix, m);
  return hunks;
}
