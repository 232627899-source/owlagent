export const VIDEO_ASPECTS = ['16:9', '9:16', '1:1', '4:5', 'custom'] as const;
export type VideoAspect = (typeof VIDEO_ASPECTS)[number];
export type VideoQuality = 'draft' | 'standard' | 'high';
export type VideoLogoPosition = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right' | 'center';

export interface VideoFormat {
  enabled: boolean;
  aspect: VideoAspect;
  width: number;
  height: number;
  fps: number;
  secondsPerImage: number;
  transition: 'none' | 'fade';
  transitionDuration: number;
  container: 'mp4' | 'mov';
  quality: VideoQuality;
  logoEnabled: boolean;
  logo?: { url: string; name?: string } | null;
  logoPosition: VideoLogoPosition;
  logoOpacity: number;
  logoWidthPercent: number;
  logoMargin: number;
  subtitle: {
    fontSize: number;
    marginV: number;
    color: 'white' | 'yellow' | 'black';
    position: 'bottom' | 'top';
  };
}

export const VIDEO_FORMAT_DEFAULTS: VideoFormat = {
  enabled: false,
  aspect: '16:9',
  width: 1920,
  height: 1080,
  fps: 30,
  secondsPerImage: 3,
  transition: 'fade',
  transitionDuration: 0.6,
  container: 'mp4',
  quality: 'standard',
  logoEnabled: true,
  logo: null,
  logoPosition: 'top_left',
  logoOpacity: 1,
  logoWidthPercent: 12,
  logoMargin: 24,
  subtitle: { fontSize: 24, marginV: 24, color: 'white', position: 'bottom' },
};

const ASPECT_SIZES: Record<Exclude<VideoAspect, 'custom'>, [number, number]> = {
  '16:9': [1920, 1080],
  '9:16': [1080, 1920],
  '1:1': [1080, 1080],
  '4:5': [1080, 1350],
};

function enumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && allowed.includes(value as T) ? (value as T) : fallback;
}

function numberValue(value: unknown, min: number, max: number, fallback: number, integer = false): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) return fallback;
  const v = integer ? Math.round(n) : n;
  return Math.min(max, Math.max(min, v));
}

function evenDimension(value: unknown, fallback: number): number {
  return Math.max(16, Math.min(7680, numberValue(value, 16, 7680, fallback, true)) & ~1);
}

function logoValue(value: unknown): { url: string; name?: string } | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as { url?: unknown; name?: unknown };
  const url = typeof o.url === 'string' ? o.url.trim().slice(0, 500) : '';
  if (!url.startsWith('/api/media/')) return null;
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, 120) : '';
  return name ? { url, name } : { url };
}

export function normalizeVideoFormat(input: unknown): VideoFormat {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const subtitle = (o.subtitle && typeof o.subtitle === 'object' ? o.subtitle : {}) as Record<string, unknown>;
  const aspect = enumValue(o.aspect, VIDEO_ASPECTS, VIDEO_FORMAT_DEFAULTS.aspect);
  const preset = aspect === 'custom' ? null : ASPECT_SIZES[aspect];
  return {
    enabled: o.enabled === true,
    aspect,
    width: preset ? preset[0] : evenDimension(o.width, VIDEO_FORMAT_DEFAULTS.width),
    height: preset ? preset[1] : evenDimension(o.height, VIDEO_FORMAT_DEFAULTS.height),
    fps: numberValue(o.fps, 1, 60, VIDEO_FORMAT_DEFAULTS.fps, true),
    secondsPerImage: numberValue(o.secondsPerImage, 0.2, 60, VIDEO_FORMAT_DEFAULTS.secondsPerImage),
    transition: enumValue(o.transition, ['none', 'fade'] as const, VIDEO_FORMAT_DEFAULTS.transition),
    transitionDuration: numberValue(o.transitionDuration, 0, 5, VIDEO_FORMAT_DEFAULTS.transitionDuration),
    container: enumValue(o.container, ['mp4', 'mov'] as const, VIDEO_FORMAT_DEFAULTS.container),
    quality: enumValue(o.quality, ['draft', 'standard', 'high'] as const, VIDEO_FORMAT_DEFAULTS.quality),
    logoEnabled: o.logoEnabled === undefined ? VIDEO_FORMAT_DEFAULTS.logoEnabled : o.logoEnabled === true,
    logo: logoValue(o.logo),
    logoPosition: enumValue(o.logoPosition, ['top_left', 'top_right', 'bottom_left', 'bottom_right', 'center'] as const, VIDEO_FORMAT_DEFAULTS.logoPosition),
    logoOpacity: numberValue(o.logoOpacity, 0.05, 1, VIDEO_FORMAT_DEFAULTS.logoOpacity),
    logoWidthPercent: numberValue(o.logoWidthPercent, 1, 50, VIDEO_FORMAT_DEFAULTS.logoWidthPercent),
    logoMargin: numberValue(o.logoMargin, 0, 500, VIDEO_FORMAT_DEFAULTS.logoMargin, true),
    subtitle: {
      fontSize: numberValue(subtitle.fontSize, 6, 200, VIDEO_FORMAT_DEFAULTS.subtitle.fontSize, true),
      marginV: numberValue(subtitle.marginV, 0, 500, VIDEO_FORMAT_DEFAULTS.subtitle.marginV, true),
      color: enumValue(subtitle.color, ['white', 'yellow', 'black'] as const, VIDEO_FORMAT_DEFAULTS.subtitle.color),
      position: enumValue(subtitle.position, ['bottom', 'top'] as const, VIDEO_FORMAT_DEFAULTS.subtitle.position),
    },
  };
}

export function mergeVideoFormat(current: VideoFormat, patch: unknown): VideoFormat {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...current };
  for (const key of [
    'enabled', 'aspect', 'width', 'height', 'fps', 'secondsPerImage', 'transition', 'transitionDuration',
    'container', 'quality', 'logoEnabled', 'logoPosition', 'logoOpacity', 'logoWidthPercent', 'logoMargin',
  ] as const) {
    if (key in p) next[key] = p[key];
  }
  if ('logo' in p) next.logo = p.logo === null ? null : logoValue(p.logo) ?? current.logo ?? null;
  if (p.subtitle && typeof p.subtitle === 'object') next.subtitle = { ...current.subtitle, ...(p.subtitle as object) };
  return normalizeVideoFormat(next);
}

export const VIDEO_QUALITY_ENCODING: Record<VideoQuality, { preset: string; crf: string }> = {
  draft: { preset: 'veryfast', crf: '23' },
  standard: { preset: 'medium', crf: '18' },
  high: { preset: 'slow', crf: '16' },
};
