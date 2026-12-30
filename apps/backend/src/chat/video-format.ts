import fs from 'node:fs';
import type { MemoryStore } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { isMediaAccessDenied, mediaAccessForWorkspace, requireOwnedMediaUrl, type MediaAccess } from '../media/access.js';
import type { VideoFormat } from '../memory/videoformat.js';

export type ResolvedVideoFormat = VideoFormat & { logoB64?: string; logoExt?: 'png' | 'jpg' | 'webp' };

export function resolveVideoFormat(
  memory: MemoryStore,
  media: MediaStore | undefined,
  workspaceKey: string,
  access?: MediaAccess,
  brandStyle?: { logos?: Array<{ url?: string }> } | null,
): ResolvedVideoFormat {
  const owner = access ?? mediaAccessForWorkspace(media, workspaceKey);
  try {
    const format = memory.getVideoFormat(workspaceKey);
    const out: ResolvedVideoFormat = { ...format };
    if (!format.enabled || !format.logoEnabled) return out;
    const url = format.logo?.url || brandStyle?.logos?.[0]?.url || memory.getBrandStyle(workspaceKey).logos[0]?.url || '';
    if (!url || !media) return out;
    const file = requireOwnedMediaUrl(media, url, owner);
    if (!file) return out;
    try {
      const buf = fs.readFileSync(file);
      if (!buf.length || buf.length > 8 * 1024 * 1024) return out;
      out.logoB64 = buf.toString('base64');
      const lower = file.toLowerCase();
      out.logoExt = lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'jpg' : lower.endsWith('.webp') ? 'webp' : 'png';
    } catch {
      /* 普通读取失败只少默认 LOGO，其它视频格式照常生效 */
    }
    return out;
  } catch (e) {
    if (isMediaAccessDenied(e)) throw e;
    return memory.getVideoFormat(workspaceKey);
  }
}

export function withVideoSubtitleDefaults(
  cueStyle: { color?: string; position?: string; fontSize?: number; marginV?: number } | undefined,
  format: ResolvedVideoFormat,
): { color: string; position: string; fontSize: number; marginV: number } | undefined {
  if (!format.enabled) return cueStyle as { color: string; position: string; fontSize: number; marginV: number } | undefined;
  return {
    color: cueStyle?.color || format.subtitle.color,
    position: cueStyle?.position || format.subtitle.position,
    fontSize: cueStyle?.fontSize ?? format.subtitle.fontSize,
    marginV: cueStyle?.marginV ?? format.subtitle.marginV,
  };
}
