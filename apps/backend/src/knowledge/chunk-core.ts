/**
 * 知识库·切块纯算法族（T174·2026-09-05 从 vector-core.ts 原样迁出，一个字符未改）。
 *
 * 为什么单独成一个文件：切块本身是**纯函数、离线确定性、零依赖**，而 vector-core.ts 顶上挂着
 * fs / safe-store / embedder（连着 undici 与本地模型懒加载）这一串重家伙。入库风险检测（trust.ts）要按
 * 「向量索引那把尺」逐块定位命中位置——同一逻辑只留一处，绝不另抄一份切法；但它是 create/update/import/
 * 开机自检共用的同步热路径，绝不能顺手把整条嵌入依赖拖进去。故把切块族下沉到本模块：
 *   · vector-core.ts 照旧 import 并**再导出** chunkText —— vector-store.ts / 单测 / 按模块名整体引用的调用方全部路径不变；
 *   · trust.ts 直接 import 本模块，零重家伙。
 */

const CHUNK_CHARS = 400; // 每块约 400 字
const CHUNK_OVERLAP = 60; // 长段落回退切分时相邻块重叠，避免切断句子丢上下文
const MAX_CHUNKS_PER_ENTRY = 6000; // 单条目最多块数：随 MAX_CONTENT 调到 200 万字同步上调（约 200 万字 / ~340字步进），免大条目语义检索覆盖不全；子串检索仍走全文不受此限

// —— 结构化分单元（阶段2·《知识库能力升级与优化方案》§8.3「结构优先、模型窗口校验、必要时重叠」·2026-08-23）——

/** 结构块：标题行 / 表格区 / 普通段落。按空行与结构边界切开（绝不把表格行拦腰截进两个块）。 */
interface StructBlock {
  kind: 'heading' | 'table' | 'para';
  lines: string[];
  level?: number;
  title?: string;
}

/** 标题行识别（保守口径：markdown # / 第X章节篇 / 一、/ 1.2 等短标题行；拿不准不当标题——误升级比漏识别更伤）。 */
function headingLevel(ln: string): number {
  const m = /^(#{1,6})\s+/.exec(ln);
  if (m) return m[1].length;
  if (ln.length > 40) return 0; // 长行一律不当标题（防把正文首句误判）
  if (/^第[0-9一二三四五六七八九十百]+[章节篇][、：:．. ]/.test(ln)) return 2;
  if (/^[一二三四五六七八九十]+、\S/.test(ln)) return 3;
  if (/^\d+(\.\d+)*[、.．]\s*\S/.test(ln)) return 3;
  return 0;
}

function splitStructBlocks(text: string): StructBlock[] {
  const blocks: StructBlock[] = [];
  let cur: string[] = [];
  let curKind: 'table' | 'para' | null = null;
  const flush = (): void => {
    if (cur.length) {
      blocks.push({ kind: curKind || 'para', lines: cur });
      cur = [];
      curKind = null;
    }
  };
  for (const rawLn of text.split('\n')) {
    const ln = rawLn.trimEnd();
    const t = ln.trim();
    if (!t) {
      flush(); // 空行＝段落边界
      continue;
    }
    const h = headingLevel(t);
    if (h) {
      flush();
      blocks.push({ kind: 'heading', lines: [t], level: h, title: t.replace(/^#+\s*/, '') });
      continue;
    }
    if (t.startsWith('|')) {
      if (curKind !== 'table') {
        flush();
        curKind = 'table';
      }
      cur.push(ln);
      continue;
    }
    if (curKind === 'table') flush(); // 表格区结束
    curKind = 'para';
    cur.push(ln);
  }
  flush();
  return blocks;
}

/** 长纯文本回退切分（原固定窗口逻辑：句末/换行优先 + 重叠，绝不切断句子）。 */
function splitLongPlain(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const window = text.slice(i, end);
      const bp = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？'), window.lastIndexOf('. '));
      if (bp > CHUNK_CHARS * 0.5) end = i + bp + 1; // 在后半段的断点处断
    }
    const piece = text.slice(i, end).trim();
    if (piece) out.push(piece);
    if (end >= text.length) break;
    i = Math.max(end - CHUNK_OVERLAP, i + 1); // 重叠，但保证前进（防死循环）
  }
  return out;
}

/** 超预算表格按行切：表头（含分隔行）每块重复（§8.3「表头与相关数据行一起进入单元」），绝不在行中间断。 */
function splitTable(lines: string[]): string[] {
  const header: string[] = [];
  if (lines.length && lines[0].trim().startsWith('|')) header.push(lines[0]);
  if (lines.length > 1 && /^\|[\s:|-]+\|$/.test(lines[1].trim())) header.push(lines[1]);
  const rows = lines.slice(header.length);
  const out: string[] = [];
  let cur = header.join('\n');
  for (const row of rows) {
    if (cur && (cur + '\n' + row).length > CHUNK_CHARS) {
      out.push(cur);
      cur = header.join('\n');
    }
    cur = cur ? cur + '\n' + row : row;
  }
  if (cur.trim()) out.push(cur);
  return out.length ? out : [lines.join('\n')];
}

/**
 * 把长文本切成知识单元（阶段2·§8.3 结构优先版）：
 *  · 先按结构切块（标题/表格区/空行分段）——表格绝不在行中间断、段落不被字符窗口拦腰截；
 *  · 小块按预算（约 400 字）合并装箱；单块超预算：表格按行切且表头每块重复、长段落回退句末优先窗口切分（带重叠）；
 *  · 每个单元带**标题路径**前缀（【上级 / 下级】）——单元自带"它在文档哪里"的上下文（无标题的纯文本不加前缀·零变化）。
 * 旧固定字符窗口只在「无结构长段落」这条回退路上保留。
 */
/**
 * 建向量用的正文（优化清单第 3 条·上下文化切块·2026-09-21）：条目标题前缀进正文（【标题】\n…），切块后每块都自带「它属于哪份资料」。
 * 用用户真实知识库题库量出来：bge-small 融合档答案命中 @1 50→53/72、@3 59→61、MRR 0.784→0.809（scripts/kb-eval-real.mjs --title-prefix）。
 * 只影响向量与命中片段的正文前缀，条目本体一字不动；标题空 / 只有空白 → 原样不加。所有建向量的入口都走这一处（路由 / 网关 / 评测脚本）。
 */
export function indexTextOf(title: string | undefined | null, content: string): string {
  const t = (title || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  return t ? `【${t}】\n${content || ''}` : content || '';
}

export function chunkText(content: string): string[] {
  const text = content.replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  const chunks: string[] = [];
  const pathStack: { level: number; title: string }[] = [];
  const prefixOf = (): string => (pathStack.length ? '【' + pathStack.map((p) => p.title).join(' / ') + '】\n' : '');
  let cur = '';
  const pushCur = (): void => {
    const t = cur.trim();
    if (t) chunks.push(prefixOf() + t);
    cur = '';
  };
  for (const b of splitStructBlocks(text)) {
    if (chunks.length >= MAX_CHUNKS_PER_ENTRY) break;
    if (b.kind === 'heading') {
      pushCur();
      while (pathStack.length && pathStack[pathStack.length - 1].level >= (b.level || 2)) pathStack.pop();
      pathStack.push({ level: b.level || 2, title: b.title || '' });
      cur = b.lines[0]; // 标题行进正文流（自身也参与检索）
      continue;
    }
    const body = b.lines.join('\n');
    if (body.length + prefixOf().length > CHUNK_CHARS) {
      if (cur) pushCur();
      // 单块超预算：表格按行切（表头重复）、长段落回退窗口切（带重叠）
      let parts: string[];
      if (b.kind === 'table') parts = splitTable(b.lines);
      else if (body.length > CHUNK_CHARS) parts = splitLongPlain(body);
      else parts = [body]; // 仅因标题路径前缀略超预算：原样带上（软预算）
      for (const p of parts) {
        const t = p.trim();
        if (t) chunks.push(prefixOf() + t);
        if (chunks.length >= MAX_CHUNKS_PER_ENTRY) break;
      }
      continue;
    }
    if (!cur) {
      cur = body;
      continue;
    }
    if ((cur + '\n' + body).length + prefixOf().length > CHUNK_CHARS) {
      pushCur();
      cur = body;
    } else {
      cur += '\n' + body;
    }
  }
  pushCur();
  return chunks.slice(0, MAX_CHUNKS_PER_ENTRY);
}
