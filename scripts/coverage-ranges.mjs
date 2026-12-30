export const MEASUREMENT_VERSION = 3;

const BASE64 = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((char, index) => [char, index]));

function decodeVlq(segment) {
  const values = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit = BASE64.get(char);
    if (digit === undefined) return null;
    value += (digit & 31) * (2 ** shift);
    if ((digit & 32) === 0) {
      const negative = value % 2 === 1;
      value = Math.floor(value / 2);
      values.push(negative ? -value : value);
      value = 0;
      shift = 0;
    } else {
      shift += 5;
      if (shift > 50) return null;
    }
  }
  return shift === 0 && values.length ? values : null;
}

function lineStartsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function sourceMapMapper(cache, sourceText, selectedSourceIndex) {
  const data = cache?.data;
  if (!data || typeof data.mappings !== 'string' || !Array.isArray(cache.lineLengths) || !cache.lineLengths.length) return null;
  if (!cache.lineLengths.every((n) => Number.isInteger(n) && n >= 0)) return null;
  const generatedStarts = [0];
  for (let i = 0; i < cache.lineLengths.length - 1; i++) generatedStarts.push(generatedStarts[i] + cache.lineLengths[i] + 1);
  const generatedTotal = generatedStarts.at(-1) + cache.lineLengths.at(-1);
  const sources = Array.isArray(data.sources) ? data.sources : [];
  const contents = Array.isArray(data.sourcesContent) ? data.sourcesContent : [];
  let candidates;
  if (Number.isInteger(selectedSourceIndex)) {
    if (selectedSourceIndex < 0 || selectedSourceIndex >= sources.length) return null;
    const embedded = contents[selectedSourceIndex];
    if (embedded !== undefined && embedded !== null && embedded !== sourceText) return null;
    candidates = [selectedSourceIndex];
  } else {
    candidates = contents.map((content, index) => content === sourceText ? index : -1).filter((index) => index >= 0);
  }
  if (!candidates.length) return null;
  let selected = candidates[0];
  if (candidates.length > 1) {
    const exact = candidates.find((index) => sources[index] === cache.url || sources[index] === sourceText);
    if (exact !== undefined) selected = exact;
  }

  const originalStarts = lineStartsOf(sourceText);
  const segments = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;
  const generatedLines = data.mappings.split(';');
  for (let generatedLine = 0; generatedLine < generatedLines.length; generatedLine++) {
    if (generatedLine >= generatedStarts.length) return null;
    let generatedColumn = 0;
    if (!generatedLines[generatedLine]) continue;
    for (const text of generatedLines[generatedLine].split(',')) {
      const fields = decodeVlq(text);
      if (!fields || ![1, 4, 5].includes(fields.length)) return null;
      generatedColumn += fields[0];
      if (generatedColumn < 0 || generatedColumn > cache.lineLengths[generatedLine]) return null;
      if (fields.length === 1) continue;
      sourceIndex += fields[1];
      originalLine += fields[2];
      originalColumn += fields[3];
      if (fields.length === 5) nameIndex += fields[4];
      if (sourceIndex !== selected) continue;
      if (originalLine < 0 || originalLine >= originalStarts.length || originalColumn < 0) return null;
      const originalOffset = originalStarts[originalLine] + originalColumn;
      if (originalOffset > sourceText.length) return null;
      segments.push({ generatedOffset: generatedStarts[generatedLine] + generatedColumn, originalOffset });
    }
  }
  segments.sort((a, b) => a.generatedOffset - b.generatedOffset);

  const firstAtOrAfter = (offset) => {
    let lo = 0;
    let hi = segments.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].generatedOffset < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const mapRange = (startOffset, endOffset) => {
    const first = firstAtOrAfter(startOffset);
    let index = first;
    let min = Infinity;
    let max = -Infinity;
    while (index < segments.length && segments[index].generatedOffset < endOffset) {
      min = Math.min(min, segments[index].originalOffset);
      max = Math.max(max, segments[index].originalOffset);
      index++;
    }
    if (min < max) return [min, max];
    const left = min === max ? min : first > 0 ? segments[first - 1].originalOffset : null;
    const right = segments[index];
    if (left === null || !right || left >= right.originalOffset) return null;
    return [left, right.originalOffset];
  };
  return { generatedTotal, mapRange };
}

const SOURCE_MAP_MAPPERS = new WeakMap();
function cachedSourceMapMapper(cache, sourceText, selectedSourceIndex) {
  if (!cache || typeof cache !== 'object') return null;
  const cached = SOURCE_MAP_MAPPERS.get(cache);
  if (cached?.sourceText === sourceText && cached.selectedSourceIndex === selectedSourceIndex) return cached.mapper;
  const mapper = sourceMapMapper(cache, sourceText, selectedSourceIndex);
  SOURCE_MAP_MAPPERS.set(cache, { sourceText, selectedSourceIndex, mapper });
  return mapper;
}

function normalizeFunction(fn, maxOffset = Infinity) {
  if (!fn || typeof fn.functionName !== 'string' || !Array.isArray(fn.ranges) || !fn.ranges.length) return null;
  const ranges = [];
  for (const range of fn.ranges) {
    if (!range || !Number.isInteger(range.startOffset) || !Number.isInteger(range.endOffset) || !Number.isInteger(range.count)) return null;
    if (range.startOffset < 0 || range.endOffset <= range.startOffset || range.endOffset > maxOffset || range.count < 0) return null;
    ranges.push({ startOffset: range.startOffset, endOffset: range.endOffset, count: range.count });
  }
  const root = ranges[0];
  if (ranges.slice(1).some((range) => range.startOffset < root.startOffset || range.endOffset > root.endOffset)) return null;
  return { functionName: fn.functionName, ranges };
}

export function normalizeCoverageEntry(entry, sourceMapCache, sourceText, selectedSourceIndex) {
  if (!entry || !Array.isArray(entry.functions)) return [];
  if (!sourceMapCache) return entry.functions.map((fn) => normalizeFunction(fn, sourceText.length)).filter(Boolean);
  const mapper = cachedSourceMapMapper(sourceMapCache, sourceText, selectedSourceIndex);
  if (!mapper) return [];
  const out = [];
  for (let index = 0; index < entry.functions.length; index++) {
    const generated = normalizeFunction(entry.functions[index], mapper.generatedTotal);
    if (!generated) continue;
    const generatedRoot = generated.ranges[0];
    const isScriptRoot = index === 0 && generated.functionName === '' && generatedRoot.startOffset === 0;
    const root = isScriptRoot ? [0, sourceText.length] : mapper.mapRange(generatedRoot.startOffset, generatedRoot.endOffset);
    if (!root) continue;
    const ranges = [{ startOffset: root[0], endOffset: root[1], count: generatedRoot.count }];
    for (const range of generated.ranges.slice(1)) {
      const mapped = mapper.mapRange(range.startOffset, range.endOffset);
      if (!mapped) continue;
      const startOffset = Math.max(root[0], Math.min(root[1], mapped[0]));
      const endOffset = Math.max(root[0], Math.min(root[1], mapped[1]));
      if (endOffset <= startOffset) continue;
      ranges.push({ startOffset, endOffset, count: range.count });
    }
    const normalized = normalizeFunction({ functionName: generated.functionName, ranges }, sourceText.length);
    if (normalized) out.push(normalized);
  }
  return out;
}

function buildTree(items) {
  const roots = [];
  const stack = [];
  const sorted = [...items].sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  for (const item of sorted) {
    const node = { item, children: [] };
    let attached = false;
    while (stack.length) {
      const parent = stack.at(-1);
      if (item.startOffset >= parent.item.startOffset && item.endOffset <= parent.item.endOffset) {
        parent.children.push(node);
        attached = true;
        break;
      }
      stack.pop();
    }
    if (!attached) roots.push(node);
    stack.push(node);
  }
  return roots;
}

function contains(item, startOffset, endOffset) {
  return item.startOffset <= startOffset && item.endOffset >= endOffset;
}

function deepestAt(nodes, startOffset, endOffset) {
  let best = null;
  const visit = (node, depth) => {
    if (!contains(node.item, startOffset, endOffset)) return;
    const span = node.item.endOffset - node.item.startOffset;
    const bestSpan = best ? best.node.item.endOffset - best.node.item.startOffset : Infinity;
    if (!best || depth > best.depth || (depth === best.depth && span < bestSpan)) best = { node, depth };
    for (const child of node.children) visit(child, depth + 1);
  };
  for (const node of nodes) visit(node, 0);
  return best?.node || null;
}

function groupCoverageAt(group, startOffset, endOffset) {
  let lo = 0;
  let hi = group.atoms.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (group.atoms[mid].startOffset <= startOffset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return false;
  const atom = group.atoms[found];
  return atom.endOffset >= endOffset && atom.covered;
}

// 对同一函数，tsx 的映射从 function 开始，tsc 可能从函数名开始。只修正分组键，
// 不扩展任何分片的实际区间。名称、源码声明和终点都要吻合，嵌套函数仍各自判定。
function declarationStart(fn, root, source) {
  const start = root.startOffset;
  const keyword = start - 'function '.length;
  if (keyword < 0 || !source.startsWith('function ', keyword)) return start;
  if (keyword && !/\s/u.test(source[keyword - 1])) return start;
  const name = fn.functionName;
  if (typeof name !== 'string' || !/^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u.test(name)) return start;
  if (start + name.length >= root.endOffset || !source.startsWith(name + '(', start)) return start;
  if (source[root.endOffset] !== '}' && source[root.endOffset - 1] !== '}') return start;
  return keyword;
}

export function mergeCoverageFunctions(functions, sourceText = '') {
  const identities = new Map();
  for (const fn of functions) {
    const root = fn.ranges[0];
    const key = JSON.stringify([fn.functionName, declarationStart(fn, root, sourceText), root.endOffset]);
    if (!identities.has(key)) identities.set(key, { startOffset: root.startOffset, endOffset: root.endOffset, fragments: [] });
    const identity = identities.get(key);
    identity.startOffset = Math.min(identity.startOffset, root.startOffset);
    identity.fragments.push(fn);
  }

  const groups = [];
  for (const identity of identities.values()) {
    const boundaries = new Set([identity.startOffset, identity.endOffset]);
    const fragments = identity.fragments.map((fn) => {
      for (const range of fn.ranges) {
        boundaries.add(range.startOffset);
        boundaries.add(range.endOffset);
      }
      return buildTree(fn.ranges);
    });
    const offsets = [...boundaries].sort((a, b) => a - b);
    const atoms = [];
    for (let i = 0; i + 1 < offsets.length; i++) {
      const startOffset = offsets[i];
      const endOffset = offsets[i + 1];
      const covered = fragments.some((tree) => {
        const inner = deepestAt(tree, startOffset, endOffset);
        return inner ? inner.item.count > 0 : false;
      });
      atoms.push({ startOffset, endOffset, covered });
    }
    groups.push({ startOffset: identity.startOffset, endOffset: identity.endOffset, atoms });
  }

  const buckets = new Map();
  for (const group of groups) {
    const key = `${group.startOffset}:${group.endOffset}`;
    if (!buckets.has(key)) buckets.set(key, { startOffset: group.startOffset, endOffset: group.endOffset, members: [] });
    buckets.get(key).members.push(group);
  }
  const tree = buildTree([...buckets.values()]);
  const boundaries = new Set();
  for (const group of groups) for (const atom of group.atoms) {
    boundaries.add(atom.startOffset);
    boundaries.add(atom.endOffset);
  }
  const offsets = [...boundaries].sort((a, b) => a - b);
  const covered = [];
  for (let i = 0; i + 1 < offsets.length; i++) {
    const startOffset = offsets[i];
    const endOffset = offsets[i + 1];
    const bucket = deepestAt(tree, startOffset, endOffset);
    if (!bucket) continue;
    if (bucket.item.members.every((group) => groupCoverageAt(group, startOffset, endOffset))) covered.push({ startOffset, endOffset });
  }
  return covered;
}
