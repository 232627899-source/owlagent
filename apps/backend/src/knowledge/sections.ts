/**
 * 长资料的小节（2026-09-25 第四份自检 v2·N6）：一条知识库资料动辄十几万字（整理入库时十来份文档并成一条），
 * 模型要读其中一节只能按字数从头翻十几次，还不知道那一节在哪。这里把「标题行」认出来，供读条目时
 * ① 第一次读长资料附上小节目录；② 按小节名直接跳过去读。**只认位置、不改内容**：全文一个字不动，照旧可按 offset 翻页。
 *
 * 认哪些行（照真实库里的三种样子）：
 *  · Markdown 标题（# / ## …）——多份文档并成一条时，每份文档前面一个一级标题「# 文件名.docx」；
 *  · Word 直转、没有 Markdown 标题的：编号标题行（第X卷 / 第X章 / 第X节 / 一、 / （一） / 1.1 …），且不长、不以句号收尾；
 *  · 目录页里「标题 + 页码」的行（1.1 公司简介\t36）不算——那不是正文位置，跳过去只会落在目录上。
 */
export interface KbSection {
  title: string;
  /** 这一行在全文里的起点（字符下标）。 */
  offset: number;
  /** 层级：1 最高。 */
  level: number;
}

const MD_HEADING = /^(#{1,6})\s+(\S.*)$/;
const CN_NUM = '一二三四五六七八九十百千零〇两';
const NUMBERED: Array<{ re: RegExp; level: number }> = [
  { re: new RegExp(`^第[${CN_NUM}\\d]+[卷部篇]`), level: 1 },
  { re: new RegExp(`^第[${CN_NUM}\\d]+章`), level: 2 },
  { re: new RegExp(`^[${CN_NUM}]+、\\S`), level: 2 },
  { re: new RegExp(`^第[${CN_NUM}\\d]+节`), level: 3 },
  { re: new RegExp(`^（[${CN_NUM}]+）\\S`), level: 3 },
  { re: /^\d{1,2}\.\d{1,2}\.\d{1,2}(?:\s|[一-龥])/, level: 5 },
  { re: /^\d{1,2}\.\d{1,2}(?:\s|[一-龥])/, level: 4 },
];
/** 目录页的「标题 + 页码」：制表符 / 连续空格 / 引导点 后面跟页码收尾。 */
const TOC_LINE = /(?:\t|\s{2,}|[.．…·]{2,})\s*\d{1,4}\s*$/;
const MAX_MD_TITLE = 80;
const MAX_NUM_TITLE = 40;

/** 认出全文里的小节（按出现顺序）。 */
export function kbSections(content: string): KbSection[] {
  const out: KbSection[] = [];
  let pos = 0;
  for (const raw of String(content || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const t = line.trim();
    if (t && !TOC_LINE.test(line)) {
      const md = MD_HEADING.exec(t);
      if (md && md[2]!.length <= MAX_MD_TITLE) {
        out.push({ title: md[2]!.trim(), offset: pos, level: md[1]!.length });
      } else if (!md && t.length <= MAX_NUM_TITLE && !/[。；，,;:：]$/.test(t)) {
        const hit = NUMBERED.find((n) => n.re.test(t));
        if (hit) out.push({ title: t, offset: pos, level: hit.level });
      }
    }
    pos += raw.length + 1;
  }
  return out;
}

/**
 * 目录页认法：一串标题（至少 3 个）在后面**按同样顺序原样又出现一遍**——前一份就是目录页（不带页码、页码规则认不出的那种），
 * 各自换成正文里的那一个。单个同名的不算（两份文档各有一个「概述」都是真小节，一个不合并）。
 * 同名的下一次出现用「从后往前记最近一次」一趟算完，大资料（上千个标题）也不慢。
 */
function tocDupes(sections: KbSection[]): Map<KbSection, KbSection> {
  const next: number[] = new Array(sections.length).fill(-1);
  const last = new Map<string, number>();
  for (let i = sections.length - 1; i >= 0; i--) {
    const k = norm(sections[i]!.title);
    next[i] = last.get(k) ?? -1;
    last.set(k, i);
  }
  const map = new Map<KbSection, KbSection>();
  for (let i = 0; i < sections.length; ) {
    if (next[i]! < 0) {
      i++;
      continue;
    }
    let k = i;
    while (k + 1 < sections.length && next[k + 1]! > next[k]!) k++;
    if (k - i + 1 >= 3) for (let t = i; t <= k; t++) map.set(sections[t]!, sections[next[t]!]!);
    i = k + 1;
  }
  return map;
}

/** 给模型看的小节目录：挑最深、但条数不超过 max 的那几层（至少给最高一层，超了就截前 max 条）。 */
export function kbToc(sections: KbSection[], max = 40): { items: KbSection[]; total: number } {
  if (!sections.length) return { items: [], total: 0 };
  const levels = [...new Set(sections.map((s) => s.level))].sort((a, b) => a - b);
  // 先去掉目录页那一串（后面按同样顺序又出现一遍的），再挑层——免得目录页的标题把名额占掉
  const dupes = tocDupes(sections);
  const uniq = sections.filter((s) => !dupes.has(s));
  let pick = uniq.filter((s) => s.level <= levels[0]!);
  for (const lv of levels.slice(1)) {
    const next = uniq.filter((s) => s.level <= lv);
    if (next.length > max) break;
    pick = next;
  }
  return { items: pick.slice(0, max), total: uniq.length };
}

const norm = (s: string): string =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\.(docx?|xlsx?|pptx?|pdf|md|txt)$/i, '')
    .replace(/[\s#·、，。：:;；.\-_—（）()《》【】「」"'“”‘’]/g, '');

/** q 的每个字是否按顺序出现在 t 里（中间可以隔着别的字）。 */
function inOrder(q: string, t: string): boolean {
  let i = 0;
  for (const ch of t) if (ch === q[i] && ++i === q.length) return true;
  return false;
}

/**
 * 按小节名找位置：先认标题（完全一样 → 标题里含它 → 它里含标题 → 字按顺序都在）；标题里都没有，退一步找正文里第一次出现它的那一行
 * （目录页那几行不算），并标明是「正文里第一次出现」而不是一个小节——绝不装作找到了小节。
 */
export function kbFindSection(content: string, sections: KbSection[], query: string): { section: KbSection; byHeading: boolean } | undefined {
  const q = norm(query);
  if (!q) return undefined;
  const byTitle =
    sections.find((s) => norm(s.title) === q)
    ?? sections.find((s) => norm(s.title).includes(q))
    ?? sections.find((s) => norm(s.title).length >= 4 && q.includes(norm(s.title)))
    // 字都按顺序出现（「首电邀约话术」对「05 首电与邀约话术.docx」）：只认 4 个字以上的名字，挑最短（最贴切）的那个标题
    ?? (q.length >= 4 ? [...sections].filter((s) => inOrder(q, norm(s.title))).sort((a, b) => a.title.length - b.title.length)[0] : undefined);
  if (byTitle) return { section: tocDupes(sections).get(byTitle) ?? byTitle, byHeading: true };
  let pos = 0;
  for (const raw of String(content || '').split('\n')) {
    if (!TOC_LINE.test(raw) && norm(raw).includes(q)) return { section: { title: raw.trim().slice(0, 60), offset: pos, level: 9 }, byHeading: false };
    pos += raw.length + 1;
  }
  return undefined;
}
