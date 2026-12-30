/**
 * PPT 格式（2026-10-22 用户：在「我的记忆」里加一个「PPT 格式」页签——两种风格，浅色与深色，
 * 各自上传一份 LOGO；生成 PPT 时按所选风格与对应 LOGO 出稿）。
 *
 * 与「文档格式」的分工：文档格式管 Word/Excel 的版式；本模块只管 PPT 的两套皮肤与两份 LOGO。
 * 与「品牌风格」的分工：品牌风格是全局视觉身份（LOGO/品牌色/禁用项）；这里是 PPT 场景下的**选择与素材**——
 * 出稿时 PPT 皮肤优先用这里的 LOGO（没传才回落到品牌风格里的 LOGO）。
 *
 * 零回归铁律：未开启 / 未改过 → 引擎照旧按内容自动挑深浅、用品牌风格 LOGO；本模块不给任何默认值改动行为。
 */

/** PPT 可选的两种风格（与生成程序「浅色科技 / 深色高级」一一对应）。 */
export const PPT_THEMES = ['light', 'dark'] as const;
export type PptTheme = (typeof PPT_THEMES)[number];

/** 一套风格下的素材：LOGO（同源地址；空＝这套不指定）。 */
export interface PptThemeSkin {
  /** 该风格使用的 LOGO（媒体同源地址）；空＝不指定，出稿回落到品牌风格 LOGO。 */
  logo?: { url: string; name?: string } | null;
}

export interface PptFormat {
  /** 总开关：关＝引擎完全按现有逻辑（按内容自动挑深浅、用品牌风格 LOGO）。 */
  enabled: boolean;
  /** 默认风格：生成时先按它出（用户当轮明确说深/浅时，那句话优先）。 */
  theme: PptTheme;
  /** 浅色风格的素材。 */
  light: PptThemeSkin;
  /** 深色风格的素材。 */
  dark: PptThemeSkin;
  /** 品牌主色（'#RRGGBB' 或 'RRGGBB'；空＝跟 LOGO 取色）。两套风格共用。 */
  primary: string;
  /** 中文字体（空＝不指定，跟随品牌风格/出厂）。 */
  fontZh: string;
  /** 西文字体（空＝不指定）。 */
  fontEn: string;
  /** 封面与落款（2026-10-22：照参考程序的设置区——公司、主讲、日期、页脚、结尾标题、联系人）。
   *  全部可空：空＝不写这一项，程序自己兜底（与它读 课件.md 时的口径一致）。 */
  company: string;
  presenter: string;
  date: string;
  footer: string;
  /** 结尾页标题/副标题（程序里叫 结尾标题 / 结尾副标题）。 */
  closingTitle: string;
  closingSubtitle: string;
  /** 结尾联系人那行（程序里叫 联系人）。 */
  contact: string;
}

export const PPT_FORMAT_DEFAULTS: PptFormat = {
  enabled: false,
  theme: 'light',
  light: {},
  dark: {},
  primary: '',
  // 默认值以《通用培训课件生成程序》为准：中/西文都用 思源黑体 Light（程序里 headFontFace/bodyFontFace 同一款）。
  //   这台电脑没装思源黑体时，引擎按程序同款规则退到「微软雅黑」并如实说一句。
  fontZh: '思源黑体 Light',
  fontEn: '思源黑体 Light',
  // 这几项程序本身没有硬默认（读 课件.md 里写没写），所以默认留空、由它兜底。
  company: '',
  presenter: '',
  date: '',
  footer: '',
  closingTitle: '',
  closingSubtitle: '',
  contact: '',
};

function normTheme(v: unknown, fallback: PptTheme): PptTheme {
  const s = String(v ?? '').trim().toLowerCase();
  return (PPT_THEMES as readonly string[]).includes(s) ? (s as PptTheme) : fallback;
}

/** 只收同源媒体地址或 http(s)：其它一律当没传（绝不把 javascript: 之类塞进 <img>）。 */
function normLogo(v: unknown): { url: string; name?: string } | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { url?: unknown; name?: unknown };
  const url = typeof o.url === 'string' ? o.url.trim().slice(0, 500) : '';
  if (!url) return null;
  if (!/^(\/api\/|https?:\/\/)/i.test(url)) return null;
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, 120) : '';
  return name ? { url, name } : { url };
}

function normHex(v: unknown): string {
  const s = String(v ?? '').trim().replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}$/.test(s) ? s : '';
}

/** 归一（非法值一律收敛到安全默认，绝不抛）。 */
export function normalizePptFormat(input: unknown): PptFormat {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const light = (o.light && typeof o.light === 'object' ? o.light : {}) as Record<string, unknown>;
  const dark = (o.dark && typeof o.dark === 'object' ? o.dark : {}) as Record<string, unknown>;
  return {
    enabled: o.enabled === true,
    theme: normTheme(o.theme, PPT_FORMAT_DEFAULTS.theme),
    light: { logo: normLogo(light.logo) },
    dark: { logo: normLogo(dark.logo) },
    primary: normHex(o.primary),
    fontZh: typeof o.fontZh === 'string' ? o.fontZh.trim().slice(0, 60) : PPT_FORMAT_DEFAULTS.fontZh,
    fontEn: typeof o.fontEn === 'string' ? o.fontEn.trim().slice(0, 60) : PPT_FORMAT_DEFAULTS.fontEn,
    company: typeof o.company === 'string' ? o.company.trim().slice(0, 60) : '',
    presenter: typeof o.presenter === 'string' ? o.presenter.trim().slice(0, 40) : '',
    date: typeof o.date === 'string' ? o.date.trim().slice(0, 40) : '',
    footer: typeof o.footer === 'string' ? o.footer.trim().slice(0, 60) : '',
    closingTitle: typeof o.closingTitle === 'string' ? o.closingTitle.trim().slice(0, 60) : '',
    closingSubtitle: typeof o.closingSubtitle === 'string' ? o.closingSubtitle.trim().slice(0, 80) : '',
    contact: typeof o.contact === 'string' ? o.contact.trim().slice(0, 120) : '',
  };
}

/** 部分更新：以当前值为底，逐项合并（logo 传 null 表示清掉这一套）。 */
export function mergePptFormat(current: PptFormat, patch: unknown): PptFormat {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...current };
  if ('enabled' in p) next.enabled = p.enabled === true;
  if ('theme' in p) next.theme = normTheme(p.theme, current.theme);
  if ('primary' in p) next.primary = normHex(p.primary);
  if ('fontZh' in p) next.fontZh = String(p.fontZh ?? '').trim().slice(0, 60);
  if ('fontEn' in p) next.fontEn = String(p.fontEn ?? '').trim().slice(0, 60);
  for (const k of ['company', 'presenter', 'date', 'footer', 'closingTitle', 'closingSubtitle', 'contact'] as const) {
    if (k in p) next[k] = String(p[k] ?? '').trim().slice(0, 120);
  }
  for (const key of ['light', 'dark'] as const) {
    if (!(key in p)) continue;
    const src = (p[key] && typeof p[key] === 'object' ? p[key] : {}) as Record<string, unknown>;
    const cur = current[key];
    if ('logo' in src) next[key] = { logo: src.logo === null ? null : normLogo(src.logo) ?? cur.logo ?? null };
  }
  return normalizePptFormat(next);
}

/** 出稿用：这套格式是否真的能影响生成（开关打开即算）。 */
export function pptFormatActive(f: PptFormat | null | undefined): boolean {
  return !!f && f.enabled === true;
}