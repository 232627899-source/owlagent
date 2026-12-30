/**
 * 三维动画格式（记忆面板「三维动画」页签）：用内置的三维动画插件做产品资料时的默认做法。
 * 一套产品资料八样：CAD 图、二维图、效果图、三维模型、三维动画、参数表、方案 PPT、说明（也可以只做其中一样）。
 * 每一项都对应插件里真实生效的一个开关——没有摆设：
 *   语言 → 预览 / 加字幕 / 配音出中文、英文还是都出；配音 → 成片要不要合成旁白；
 *   预览清晰度 → 预览每几帧取一帧、多大、采样多少；效果图质量 → 资料包效果图的采样数；
 *   正式渲染前先问我 → 关（默认）＝预览自检无误就直接渲染出成片，开＝预览后等用户点头；
 *   整套带三维动画 / 带方案 PPT → 做整套资料时这两样放不放进去（关掉只影响「整套」，单独要时照样做）；
 *   资料包出 PDF → 图纸与参数表要不要 PDF；公司 / 作者 → 图纸标题栏、参数表、说明、文档属性上的署名；
 *   工作目录 → 片子与画面帧放在哪（空＝每个账号在数据目录里自带的一份）。
 */
export type AnimationLanguage = 'cn' | 'en' | 'both';
export type AnimationPreviewQuality = 'fast' | 'standard' | 'fine';
export type AnimationStillQuality = 'draft' | 'standard' | 'fine';

export interface AnimationFormat {
  enabled: boolean;
  language: AnimationLanguage;
  voice: boolean;
  previewQuality: AnimationPreviewQuality;
  stillQuality: AnimationStillQuality;
  confirmBeforeRender: boolean;
  packFilm: boolean;
  packPpt: boolean;
  packPdf: boolean;
  company: string;
  author: string;
  workDir: string;
}

export const ANIMATION_FORMAT_DEFAULTS: AnimationFormat = {
  enabled: false,
  language: 'both',
  voice: true,
  previewQuality: 'standard',
  stillQuality: 'standard',
  confirmBeforeRender: false,
  packFilm: true,
  packPpt: true,
  packPdf: true,
  company: '',
  author: '',
  workDir: '',
};

const KEYS = Object.keys(ANIMATION_FORMAT_DEFAULTS) as Array<keyof AnimationFormat>;

function enumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && allowed.includes(value as T) ? (value as T) : fallback;
}

/** 单行文字：去控制字符、去首尾空白、限长。 */
function textValue(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export function normalizeAnimationFormat(value: unknown): AnimationFormat {
  const o = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const d = ANIMATION_FORMAT_DEFAULTS;
  return {
    enabled: o.enabled === true,
    language: enumValue(o.language, ['cn', 'en', 'both'] as const, d.language),
    voice: typeof o.voice === 'boolean' ? o.voice : d.voice,
    previewQuality: enumValue(o.previewQuality, ['fast', 'standard', 'fine'] as const, d.previewQuality),
    stillQuality: enumValue(o.stillQuality, ['draft', 'standard', 'fine'] as const, d.stillQuality),
    confirmBeforeRender: o.confirmBeforeRender === true,
    packFilm: typeof o.packFilm === 'boolean' ? o.packFilm : d.packFilm,
    packPpt: typeof o.packPpt === 'boolean' ? o.packPpt : d.packPpt,
    packPdf: typeof o.packPdf === 'boolean' ? o.packPdf : d.packPdf,
    company: textValue(o.company, 80),
    author: textValue(o.author, 40),
    workDir: textValue(o.workDir, 260),
  };
}

export function mergeAnimationFormat(current: AnimationFormat, patch: unknown): AnimationFormat {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...current };
  for (const key of KEYS) {
    if (key in p) next[key] = p[key];
  }
  return normalizeAnimationFormat(next);
}

interface AnimationFormatMemory {
  animationFormat?: AnimationFormat;
}

/** 落在记忆库每个工作区键下的一个字段；没改过不落盘（「是否落盘」即「是否定制过」）。 */
export class AnimationFormatStore<T extends AnimationFormatMemory> {
  constructor(
    private readonly users: () => Record<string, T>,
    private readonly save: (users: Record<string, T>) => void,
    private readonly empty: () => T,
  ) {}

  get(username: string): AnimationFormat {
    return normalizeAnimationFormat(this.users()[username]?.animationFormat || ANIMATION_FORMAT_DEFAULTS);
  }

  customized(username: string): boolean {
    return !!this.users()[username]?.animationFormat;
  }

  set(username: string, patch: unknown): AnimationFormat {
    const users = this.users();
    const u = (users[username] ||= this.empty());
    u.animationFormat = mergeAnimationFormat(this.get(username), patch);
    this.save(users);
    return u.animationFormat;
  }

  reset(username: string): AnimationFormat {
    const users = this.users();
    const u = users[username];
    if (u?.animationFormat) {
      delete u.animationFormat;
      this.save(users);
    }
    return normalizeAnimationFormat(ANIMATION_FORMAT_DEFAULTS);
  }
}
