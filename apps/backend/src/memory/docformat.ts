/**
 * 文档格式（2026-10-17 用户：把《示例机器人文档程序》的版式搬进系统，在「我的记忆」里加一个「文档格式」页签，
 * 可开启/关闭、可逐项修改）。
 *
 * 与「品牌风格」的分工（别混）：
 *   · 品牌风格 = 视觉身份（页眉 LOGO、品牌色、字体、禁用项、来源水印）——决定「像不像我们家的东西」；
 *   · 文档格式 = 版式规格（字号、行距、段距、首行缩进、目录、页边距、禁斜体）与可选封面 LOGO——决定「读起来是不是同一套排版」。
 * 二者都能配字体：优先级 **品牌风格 ＞ 文档格式 ＞ 出厂**（品牌是你此刻对这份产出的明确要求，文档格式是常态偏好）。
 *
 * 出厂值刻意与 OwlAgent 现有出稿版式**逐字节对齐**（微软雅黑 Light / 正文 10.5pt / 1.3 倍行距 / 段后 6pt / 无首行缩进），
 * 所以「开启但一项不改」＝产出与现在几乎一致；想套用《示例机器人文档程序》那套（思源黑体 Light · Calibri · 不倾斜 ·
 * 目录只到二级）点一下「标准版式」即可。开关关闭 = 引擎完全按旧版式出稿（零行为变化）。
 */

/** 默认背景图的同源地址（由 memory 路由从 seed/docformat/background.jpg 直接回；未登录也能取，`<img>`/背景图才画得出来）。 */
export const DEFAULT_BG_URL = '/api/memory/doc-format/default-background';
/** 封面 LOGO的默认资产（模板封面中央那枚红色 JL 图形）。 */
export const DEFAULT_COVER_URL = '/api/memory/doc-format/default-cover';

/** 文档格式（按工作区/角色隔离；只存用户改过的值，未改的走出厂默认）。 */
import { DEFAULT_WRITING_STYLE } from './writing-style.js';

export interface DocFormat {
  enabled: boolean;
  /** 中文字体（eastAsia 槽）。 */
  fontZh: string;
  /** 西文字体（ascii/hAnsi 槽）；空＝跟随中文字体。 */
  fontEn: string;
  /** 正文字号（pt）。 */
  sizeBody: number;
  /** 一级/二级/三级标题字号（pt）。 */
  sizeH1: number;
  sizeH2: number;
  sizeH3: number;
  /** 行距倍数（1.0–3.0；1.3＝现版式）。 */
  lineSpacing: number;
  /** 段后间距（pt；6＝现版式）。 */
  spaceAfter: number;
  /** 正文首行缩进（字符数；0＝现版式不缩进）。 */
  firstLineIndent: number;
  /** 全文禁倾斜（《示例机器人文档程序》明确要求：Word/Excel 一律不带斜体）。 */
  noItalic: boolean;
  /** 目录：是否生成、收录到第几级、标题文字。 */
  toc: { enabled: boolean; levels: 1 | 2 | 3; title: string; /** 自动补页码（随包 LibreOffice/Poppler 量真页；新默认开，已有显式关闭保留） */ autoPages: boolean };
  /** 页边距（厘米）。 */
  page: { top: number; bottom: number; left: number; right: number };
  /** 页眉（LOGO 仍由品牌风格提供；这里只加一行文字）。 */
  header: { text: string; align: 'left' | 'center' | 'right' };
  /** 页脚：自定义一行文字 + 页码开关（页码默认开＝现有行为）。 */
  footer: { text: string; pageNumber: boolean };
  /** 整页背景：纯色和/或一张图（图片铺满每页、压在正文下面）。 */
  background: { enabled: boolean; color: string; image?: { url: string; name?: string } | null; /** 用户显式移除过默认图 → 不再回落默认 */ removed?: boolean };
  /** 封面页：品牌色块 + LOGO + 大标题 + 副标题/日期。 */
  cover: { enabled: boolean; subtitle: string; date: boolean; /** 封面落款（公司名）；空＝不显示 */ company?: string; /** 封面中央图案；默认＝随包模板资产 */ image?: { url: string; name?: string } | null };
  /** 写作风格（生成文档时给模型的文字风格要求；空＝不指定）。 */
  writing: { style: string };
  /** Word 标题文字颜色（独立设置，不跟随品牌配色；空＝回文档格式默认）。 */
  headings: { h1: string; h2: string; h3: string };
}

/** 出厂默认＝现有出稿版式（开启但不改任何一项 → 产出与旧版一致，用户不会因为「开了个开关」发现文档变样）。 */
export const DOC_FORMAT_DEFAULTS: DocFormat = {
  enabled: false,
  // —— 以下全部照《示例机器人文档程序》的品牌模板（brand.docx 的 styles.xml + sectPr）逐项取：
  //     Normal 11pt / 段后 8pt / 1.3 倍行距；标题 21.5 / 17 / 14pt、段前 16/16/8pt、1.1 倍、近黑 #1A1A1A；
  //     正文思源黑体 Light、西文 Calibri；四边页边距 720twip＝1.27cm；全文不倾斜；目录只收 1-2 级。
  fontZh: '思源黑体 Light',
  fontEn: 'Calibri',
  sizeBody: 11,
  sizeH1: 21.5,
  sizeH2: 17,
  sizeH3: 14,
  lineSpacing: 1.3,
  spaceAfter: 8,
  firstLineIndent: 0,
  noItalic: true,
  toc: { enabled: true, levels: 2, title: '目录', autoPages: true },
  page: { top: 1.27, bottom: 1.27, left: 1.27, right: 1.27 },
  header: { text: '', align: 'left' },
  footer: { text: '', pageNumber: true }, // 页码默认开＝与现在一致
  // 默认背景＝那份品牌模板里的整页底图（随包 seed 资产，公网路由直接取）；用户上传/移除后以用户的为准。
  background: { enabled: true, color: '', image: { url: DEFAULT_BG_URL, name: '默认背景图' } },
  cover: { enabled: true, subtitle: '', date: true, image: { url: DEFAULT_COVER_URL, name: '默认封面 LOGO' } }, // 模板有封面页；启用文档格式即默认带上
  // 默认写作风格＝用户自己的那份「写东西的习惯」原文（桌面 txt），一字不改；可在这里继续改。
  writing: { style: DEFAULT_WRITING_STYLE },
  headings: { h1: '#1A1A1A', h2: '#1A1A1A', h3: '#1A1A1A' },
};

/** 一键套用的「标准版式」：与出厂默认完全一致（都取自那份品牌模板）。留作「改乱了想一键回到标准」的入口。 */
export const DOC_FORMAT_PRESET_STANDARD: Partial<DocFormat> = {
  fontZh: DOC_FORMAT_DEFAULTS.fontZh,
  fontEn: DOC_FORMAT_DEFAULTS.fontEn,
  sizeBody: DOC_FORMAT_DEFAULTS.sizeBody,
  sizeH1: DOC_FORMAT_DEFAULTS.sizeH1,
  sizeH2: DOC_FORMAT_DEFAULTS.sizeH2,
  sizeH3: DOC_FORMAT_DEFAULTS.sizeH3,
  lineSpacing: DOC_FORMAT_DEFAULTS.lineSpacing,
  spaceAfter: DOC_FORMAT_DEFAULTS.spaceAfter,
  firstLineIndent: DOC_FORMAT_DEFAULTS.firstLineIndent,
  noItalic: true,
  toc: { enabled: true, levels: 2, title: '目录', autoPages: true },
  page: { top: 1.27, bottom: 1.27, left: 1.27, right: 1.27 },
  headings: { h1: '#1A1A1A', h2: '#1A1A1A', h3: '#1A1A1A' },
};

const clampNum = (v: unknown, min: number, max: number, fallback: number, step = 0.1): number => {
  if (v === undefined || v === null || v === '') return fallback; // 没给 ≠ 0（Number('') === 0 这个坑曾把默认字号压成 7pt）
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n)) return fallback;
  const q = Math.round(n / step) * step;
  return Math.min(Math.max(q, min), max);
};
const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
};
const pickEnum = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  (typeof v === 'string' && (allowed as readonly string[]).includes(v)) ? (v as T) : fallback;
/** 颜色：只收 #RRGGBB（统一大写）；空/脏值 → ''（＝不设）。 */
const hexColor = (v: unknown): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toUpperCase() : '';
};
/** 背景图引用：只认同源 /api/media/ 下的已落盘文件（与品牌 LOGO 同一套存储口径）。 */
const bgImage = (v: unknown): { url: string; name?: string } | null => {
  if (!v || typeof v !== 'object') return null;
  const o = v as { url?: unknown; name?: unknown };
  if (typeof o.url !== 'string' || !o.url.startsWith('/api/media/')) return null;
  const out: { url: string; name?: string } = { url: o.url.slice(0, 500) };
  if (typeof o.name === 'string' && o.name.trim()) out.name = o.name.trim().slice(0, 120);
  return out;
};

const text = (v: unknown, max: number, fallback: string): string => {
  if (typeof v !== 'string') return fallback;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  return s || fallback;
};

/** 把任意输入规整成一份合法文档格式（越界夹紧、脏值回出厂、未知字段丢弃）。 */
export function normalizeDocFormat(input: unknown): DocFormat {
  const d = DOC_FORMAT_DEFAULTS;
  const o = (input && typeof input === 'object' ? input : {}) as Partial<DocFormat>;
  const toc = (o.toc && typeof o.toc === 'object' ? o.toc : {}) as Partial<DocFormat['toc']>;
  const page = (o.page && typeof o.page === 'object' ? o.page : {}) as Partial<DocFormat['page']>;
  const header = (o.header && typeof o.header === 'object' ? o.header : {}) as Partial<DocFormat['header']>;
  const footer = (o.footer && typeof o.footer === 'object' ? o.footer : {}) as Partial<DocFormat['footer']>;
  const background = (o.background && typeof o.background === 'object' ? o.background : {}) as Partial<DocFormat['background']>;
  const cover = (o.cover && typeof o.cover === 'object' ? o.cover : {}) as Partial<DocFormat['cover']>;
  const writing = (o.writing && typeof o.writing === 'object' ? o.writing : {}) as Partial<DocFormat['writing']>;
  const headings = (o.headings && typeof o.headings === 'object' ? o.headings : {}) as Partial<DocFormat['headings']>;
  const backgroundImage = bgImage(background.image);
  const backgroundRemoved = background.image === null || (background.removed === true && !backgroundImage);
  return {
    enabled: o.enabled === true,
    fontZh: text(o.fontZh, 60, d.fontZh),
    fontEn: text(o.fontEn, 60, d.fontEn), // 出厂 Calibri（模板里的西文字体）
    sizeBody: clampNum(o.sizeBody, 7, 16, d.sizeBody, 0.5),
    sizeH1: clampNum(o.sizeH1, 12, 36, d.sizeH1, 0.5), // 0.5 步长：模板的一级标题是 21.5pt，不能被圆成 22
    sizeH2: clampNum(o.sizeH2, 10, 30, d.sizeH2, 1),
    sizeH3: clampNum(o.sizeH3, 9, 24, d.sizeH3, 1),
    lineSpacing: clampNum(o.lineSpacing, 1, 3, d.lineSpacing, 0.05),
    spaceAfter: clampNum(o.spaceAfter, 0, 24, d.spaceAfter, 0.5),
    firstLineIndent: clampNum(o.firstLineIndent, 0, 4, d.firstLineIndent, 0.5),
    noItalic: o.noItalic !== false, // 缺省 true（这套版式的主旨就是「不倾斜」）
    toc: {
      enabled: toc.enabled !== false,
      levels: (clampInt(toc.levels, 1, 3, d.toc.levels) as 1 | 2 | 3),
      title: text(toc.title, 20, d.toc.title),
      autoPages: toc.autoPages === undefined ? d.toc.autoPages : toc.autoPages === true,
    },
    page: {
      // 步长 0.01：默认 2.54cm（1 英寸）必须原样留住，不能被量化成 2.5。
      top: clampNum(page.top, 0.5, 6, d.page.top, 0.01),
      bottom: clampNum(page.bottom, 0.5, 6, d.page.bottom, 0.01),
      left: clampNum(page.left, 0.5, 6, d.page.left, 0.01),
      right: clampNum(page.right, 0.5, 6, d.page.right, 0.01),
    },
    header: {
      text: text(header.text, 60, ''),
      align: pickEnum(header.align, ['left', 'center', 'right'] as const, d.header.align),
    },
    footer: {
      text: text(footer.text, 60, ''),
      pageNumber: footer.pageNumber !== false, // 缺省开＝现有「第 X 页」不变
    },
    background: {
      // 缺省→出厂 true（模板每页都有底图）；显式 false 才关。
      enabled: 'enabled' in background ? background.enabled === true : d.background.enabled,
      color: hexColor(background.color),
      // image:null 或 removed=true 才移除；有效新图优先并清除旧移除标记。
      image: backgroundRemoved ? null : (backgroundImage || d.background.image),
      ...(backgroundRemoved ? { removed: true as const } : {}),
    },
    cover: {
      enabled: 'enabled' in cover ? cover.enabled === true : d.cover.enabled, // 缺省＝模板默认（开）
      subtitle: text(cover.subtitle, 80, ''),
      date: cover.date !== false,
      company: text(cover.company, 60, ''),
      image: cover.image === null ? null : (bgImage(cover.image) || d.cover.image), // 显式移除→跟随页眉 LOGO；未配置→随包默认图
    },
    // 整段风格提示词：明确传空串＝用户要「不额外要求」，必须尊重；只有没传这个键才回默认那份。
    writing: {
      style: typeof writing.style === 'string'
        ? writing.style.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 4000)
        : d.writing.style,
    },
    headings: {
      h1: hexColor(headings.h1) || d.headings.h1, // 空/脏值 → 回模板色 #1A1A1A（不是「不指定」，保证默认可复现）
      h2: hexColor(headings.h2) || d.headings.h2,
      h3: hexColor(headings.h3) || d.headings.h3,
    },
  };
}

/**
 * 「启用文档格式」＝整套模板一次到位（用户 2026-10-17）：把开关打到 true 的那一次，
 * 背景图 / 目录 / 封面页 / 页码 / 禁倾斜一律默认开启；写作风格若还空着就填默认那份。
 * 只动 master 变 true 的那一下——之后用户单独关掉某一项（比如不要封面），不会再被强行打开。
 * 纯函数、返回新对象，便于门禁直接验。
 */
export function enableDocFormatDefaults(patch: unknown): Record<string, unknown> {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  if (p.enabled !== true) return p;
  const sub = (k: string) => (p[k] && typeof p[k] === 'object' ? (p[k] as Record<string, unknown>) : {});
  return {
    ...p,
    background: { ...sub('background'), enabled: true },
    cover: { ...sub('cover'), enabled: true },
    toc: { ...sub('toc'), enabled: true },
    footer: { ...sub('footer'), pageNumber: true },
    noItalic: true,
    writing: { ...sub('writing'), style: String(sub('writing').style ?? '').trim() || DEFAULT_WRITING_STYLE },
  };
}

/** 部分更新（PATCH 语义）：未出现的字段保持原值；出现则按同一套规则规整。 */
export function mergeDocFormat(cur: DocFormat, patch: unknown): DocFormat {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...cur };
  for (const k of ['enabled', 'fontZh', 'fontEn', 'sizeBody', 'sizeH1', 'sizeH2', 'sizeH3', 'lineSpacing', 'spaceAfter', 'firstLineIndent', 'noItalic'] as const) {
    if (k in p) next[k] = p[k];
  }
  if (p.toc && typeof p.toc === 'object') next.toc = { ...cur.toc, ...(p.toc as object) };
  if (p.page && typeof p.page === 'object') next.page = { ...cur.page, ...(p.page as object) };
  if (p.header && typeof p.header === 'object') next.header = { ...cur.header, ...(p.header as object) };
  if (p.footer && typeof p.footer === 'object') next.footer = { ...cur.footer, ...(p.footer as object) };
  if (p.background && typeof p.background === 'object') {
    const background = p.background as Record<string, unknown>;
    next.background = {
      ...cur.background,
      ...background,
      ...('image' in background && background.image === null ? { removed: true } : {}),
    };
  }
  if (p.cover && typeof p.cover === 'object') next.cover = { ...cur.cover, ...(p.cover as object) };
  if (p.writing && typeof p.writing === 'object') next.writing = { ...cur.writing, ...(p.writing as object) };
  if (p.headings && typeof p.headings === 'object') next.headings = { ...cur.headings, ...(p.headings as object) };
  return normalizeDocFormat(next);
}
