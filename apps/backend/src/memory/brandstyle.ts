// 品牌风格族（2026-08-23 从 memory/store.ts 拆出）：品牌风格(brand-style)的完整数据面——调性/口吻/形状语言/色板字体/
// LOGO 组/水印/禁用项等字段的清洗(normalize)与合并(merge)、签名去重(sig)、默认种子(seed)、透明 PNG 检查与温和提醒。
// 纯数据规整（读盘仅在 seed 兜底一处）；store.ts 保留记忆存取/召回/淘汰，并再导出本族（消费方 import 路径不变）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from '../core/safe-store.js';

import { clampStr } from '../core/strbits.js'; // 单一真源（engineerin-08·2026-09-12；trim+截断与原 strbits 一致）
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export type WatermarkPosition = 'tl' | 'tr' | 'bl' | 'br' | 'center';

/** 来源水印（§7.5）：产出物上的浅色署名/来源标记。默认关闭、零回归（enabled=false 时产出与现状逐字节一致）。 */
export interface SourceWatermark {
  enabled: boolean;
  text: string;
  position: WatermarkPosition;
  /** 透明度 0~1（很淡，默认 0.12）。 */
  opacity: number;
}

/** 一条 LOGO 引用（§7.1）：文件存媒体目录、此处只存同源下载地址 + 适用场景 + 上传时的温和提醒。 */
export interface BrandLogo {
  /** 同源相对 URL（/api/media/...）。 */
  url: string;
  /** 原始文件名（可选）。 */
  name?: string;
  /** 适用场景（如「深色背景」「页眉」，可选）。 */
  scene?: string;
  /** 上传时若非 PNG/无透明通道的温和提醒（不拦截上传，仅记录，可选）。 */
  warning?: string;
}

/** 品牌风格（§7.1）：enabled 开关 + LOGO + 配色/字体/设计守则 + 调性/口吻 + 来源水印。 */
export interface BrandStyle {
  /** 开关（§7.2）：关闭则任何任务都不自动注入；只影响本人本角色。 */
  enabled: boolean;
  /** LOGO 文件引用（§7.1）。 */
  logos: BrandLogo[];
  /** 配色（主色/强调色/中性色…）：键＝语义名（如 brand/gold/deep 或 primary/accent/neutral），值＝色值。 */
  colors: Record<string, string>;
  /** 字体（中英文/标题正文）：键＝场景名（如 zh/en/heading/body），值＝字体名。 */
  fonts: Record<string, string>;
  /** 禁用项（§7.1 forbidden[]）：出图/出稿时「务必避免」的清单（如「拉伸变形 LOGO」「低俗」）；与引擎 brandstyle.forbidden() 同名直传。 */
  forbidden: string[];
  /** 设计形状语言（§7.1 shape，可选）：圆角/留白/图标风格的一句话描述；与引擎 brandstyle.shape() 同名直传。 */
  shape?: string;
  /** 视觉调性词（§7.1，可选）。 */
  tone?: string;
  /** 口吻语气（§7.1，可选）。 */
  voice?: string;
  /** 来源水印（§7.5）。 */
  sourceWatermark: SourceWatermark;
}

// —— 品牌风格各字段上限（NFR 安全校验：防超大输入；与前端编辑上限对齐，5e 串接） ——
const MAX_BRAND_FORBIDDEN = 40; // 禁用项条数
const MAX_BRAND_FORBIDDEN_LEN = 200; // 单条禁用项
const MAX_BRAND_SHAPE = 200; // 形状语言描述
const MAX_BRAND_KV = 24; // colors/fonts 各自键数
const MAX_BRAND_VAL = 60; // 单个色值/字体名
const MAX_BRAND_KEY = 40; // 键名长度
const MAX_BRAND_TONE = 200; // 调性
const MAX_BRAND_VOICE = 200; // 口吻
const MAX_BRAND_LOGOS = 12; // LOGO 条数
const MAX_WM_TEXT = 80; // 水印文字
const MAX_BRAND_TEXT_FIELD = 200; // logo name/scene/warning 等单字段
// 标准 LOGO 单文件字节上限（5e 串接·收口一处）：上传口不拦（照常保存、展示）；到「下发给引擎叠图/出稿」这一程，
// 超此值的 LOGO 不随每轮 payload 走 base64（防把巨串塞进引擎 stdin），并在上传时温和提示「太大可能不自动叠加」。
// 取 16MB＝真实高清 LOGO（数 MB）留足余量，同时给每轮下发的 base64 体积封顶。resolveBrandStyle（chat/routes.ts）与
// brandLogoWarning（本文件）共用此一处口径，绝不各写各的（§7.3）。
export const MAX_BRAND_LOGO_BYTES = 16 * 1024 * 1024; // 16MB

const WM_POSITIONS = new Set<WatermarkPosition>(['tl', 'tr', 'bl', 'br', 'center']);

/** 出厂默认品牌风格（seed/brand-style.json 缺失/损坏时的兜底；内容＝《品牌规范手册》）。 */
const DEFAULT_BRAND_STYLE: BrandStyle = {
  enabled: false,
  logos: [],
  colors: { deep: '#163A7A', brand: '#1E4A92', gold: '#F2B91F' },
  fonts: { zh: '思源黑体', en: 'Montserrat' },
  forbidden: ['拉伸变形 LOGO', '改动品牌主色', '给 LOGO 加阴影描边或叠复杂底纹', '低俗、夸大宣传、山寨感'],
  shape: '圆角克制、留白充足、线性图标',
  sourceWatermark: { enabled: false, text: '', position: 'br', opacity: 0.12 },
};



/** 归一一个「键→字符串值」字典（colors/fonts）：只留字符串值、键值各自限长、限条数。返回全新对象。 */
function normStrRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === 'object') {
    let n = 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (n >= MAX_BRAND_KV) break;
      if (typeof v !== 'string' || !k) continue;
      out[k.slice(0, MAX_BRAND_KEY)] = v.slice(0, MAX_BRAND_VAL);
      n++;
    }
  }
  return out;
}

function normLogos(raw: unknown): BrandLogo[] {
  if (!Array.isArray(raw)) return [];
  const out: BrandLogo[] = [];
  for (const x of raw) {
    if (out.length >= MAX_BRAND_LOGOS) break;
    if (!x || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    const url = clampStr(o.url, 512);
    if (!url) continue;
    const logo: BrandLogo = { url };
    const name = clampStr(o.name, MAX_BRAND_TEXT_FIELD);
    const scene = clampStr(o.scene, MAX_BRAND_TEXT_FIELD);
    const warning = clampStr(o.warning, MAX_BRAND_TEXT_FIELD);
    if (name) logo.name = name;
    if (scene) logo.scene = scene;
    if (warning) logo.warning = warning;
    out.push(logo);
  }
  return out;
}

function normSourceWatermark(raw: unknown): SourceWatermark {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  let opacity = typeof o.opacity === 'number' && Number.isFinite(o.opacity) ? o.opacity : 0.12;
  if (opacity < 0) opacity = 0;
  if (opacity > 1) opacity = 1;
  const position = typeof o.position === 'string' && WM_POSITIONS.has(o.position as WatermarkPosition) ? (o.position as WatermarkPosition) : 'br';
  return { enabled: o.enabled === true, text: clampStr(o.text, MAX_WM_TEXT), position, opacity };
}

/**
 * 把任意输入归一成合法 BrandStyle（缺字段补默认、超长截断、非法值丢弃）。**全新对象**（含嵌套），
 * 故返回值可安全交给调用方改动，绝不污染缓存/既有数据。存储/读取/导入/PUT 四处共用此一套口径。
 */
export function normalizeBrandStyle(raw: unknown): BrandStyle {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const bs: BrandStyle = {
    enabled: o.enabled === true,
    logos: normLogos(o.logos),
    colors: normStrRecord(o.colors),
    fonts: normStrRecord(o.fonts),
    // 禁用项：兼容旧形——早期把 forbidden+shape 合并存过 rules[]，缺 forbidden 时回退取 rules（迁移不丢用户既有数据）。
    forbidden: (Array.isArray(o.forbidden) ? o.forbidden : Array.isArray(o.rules) ? o.rules : [])
      .filter((s): s is string => typeof s === 'string')
      .map((s) => s.slice(0, MAX_BRAND_FORBIDDEN_LEN))
      .slice(0, MAX_BRAND_FORBIDDEN),
    sourceWatermark: normSourceWatermark(o.sourceWatermark),
  };
  const tone = clampStr(o.tone, MAX_BRAND_TONE).trim(); // 去首尾空白后落盘（与 profile/记忆文本同口径）；空 → 不保留
  const voice = clampStr(o.voice, MAX_BRAND_VOICE).trim();
  const shape = clampStr(o.shape, MAX_BRAND_SHAPE).trim();
  if (tone) bs.tone = tone;
  if (voice) bs.voice = voice;
  if (shape) bs.shape = shape;
  return bs;
}

/** 合并补丁到既有品牌风格（支持「只 PUT 一两个字段」的部分更新：水印子结构浅合并，其余整字段替换），再归一。 */
export function mergeBrandStyle(base: BrandStyle, patch: unknown): BrandStyle {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(p, k);
  const merged: Record<string, unknown> = {
    enabled: has('enabled') ? p.enabled : base.enabled,
    logos: has('logos') ? p.logos : base.logos,
    colors: has('colors') ? p.colors : base.colors,
    fonts: has('fonts') ? p.fonts : base.fonts,
    // 禁用项：优先 patch.forbidden；其次兼容旧 patch.rules；都没给才保留既有（部分更新不误清）。
    forbidden: has('forbidden') ? p.forbidden : has('rules') ? p.rules : base.forbidden,
    shape: has('shape') ? p.shape : base.shape,
    tone: has('tone') ? p.tone : base.tone,
    voice: has('voice') ? p.voice : base.voice,
    sourceWatermark:
      has('sourceWatermark') && p.sourceWatermark && typeof p.sourceWatermark === 'object'
        ? { ...base.sourceWatermark, ...(p.sourceWatermark as object) }
        : base.sourceWatermark,
  };
  return normalizeBrandStyle(merged);
}

/** 稳定序列化（品牌风格单值的 identical/conflict 判定 + 导出 text 载荷）：归一后 JSON，字段顺序固定。 */
export function brandStyleSig(bs: BrandStyle): string {
  return JSON.stringify(normalizeBrandStyle(bs));
}

// —— 出厂默认品牌风格的加载（§7.1「默认值用 seed/brand-style.json」）——
// 与 seeder.ts 同款 seedDir 解析（src/dist 两端 ../../seed 一致，支持 OWLAGENT_SEED_DIR 覆盖、便于隔离测试）。
function brandSeedDir(): string {
  return process.env.OWLAGENT_SEED_DIR ? path.resolve(process.env.OWLAGENT_SEED_DIR) : path.resolve(moduleDir, '..', '..', 'seed');
}
const _seedRawCache = new Map<string, unknown>(); // 按目录缓存「原始 style 对象」；归一在每次读取时做，保证返回全新对象。
export function seedDefaultBrandStyle(): BrandStyle {
  const dir = brandSeedDir();
  let raw = _seedRawCache.get(dir);
  if (raw === undefined) {
    raw = DEFAULT_BRAND_STYLE;
    try {
      const j = readJsonSafe<{ style?: unknown } | null>(path.join(dir, 'brand-style.json'), null);
      if (j && j.style && typeof j.style === 'object') raw = j.style;
    } catch {
      /* 读不到/坏 → 用内置默认 */
    }
    _seedRawCache.set(dir, raw);
  }
  return normalizeBrandStyle(raw);
}

/** PNG 透明判定（§7.1 温和提醒）：是否为 PNG 且带透明（颜色类型 6/4，或存在 tRNS 块）。纯函数，便于单测。 */
export function isTransparentPng(buf: Buffer): boolean {
  if (!buf || buf.length < 33) return false;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) return false;
  // IHDR 数据从偏移 16 起：宽(4)[16..20) 高(4)[20..24) 位深(1)[24] 颜色类型(1)[25]。
  const colorType = buf[25];
  if (colorType === 6 || colorType === 4) return true; // RGBA / 灰度+Alpha
  // 否则在 IDAT 前扫描有无 tRNS 块（调色板/灰度/真彩的透明信息）。
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'tRNS') return true;
    if (type === 'IDAT' || type === 'IEND') break;
    if (!Number.isFinite(len) || len < 0) break;
    off += 12 + len; // 长度(4)+类型(4)+数据(len)+CRC(4)
  }
  return false;
}

/** LOGO 上传的温和提醒（§7.1：绝不因格式不符/过大而拒绝；通过则无提醒）。
 *  过大优先提示（超 MAX_BRAND_LOGO_BYTES 时下发环节不会自动叠加，需诚实告知）；否则回退透明背景提示。 */
export function brandLogoWarning(buf: Buffer): string | undefined {
  if (buf && buf.length > MAX_BRAND_LOGO_BYTES) {
    const mb = (MAX_BRAND_LOGO_BYTES / (1024 * 1024)).toFixed(0);
    return `LOGO 文件较大（超过 ${mb}MB），在自动叠加到海报/文档时可能不会生效；建议压缩或上传更小的 LOGO（当前文件已照常保存）`;
  }
  return isTransparentPng(buf) ? undefined : '建议上传 PNG 格式、透明背景的图片（当前文件已照常保存，仅作温和提醒）';
}
