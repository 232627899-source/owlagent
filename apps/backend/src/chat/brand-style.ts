import { readFileSync } from 'node:fs';
import type { MemoryStore } from '../memory/store.js';
import { MAX_BRAND_LOGO_BYTES } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { isMediaAccessDenied, mediaAccessForWorkspace, requireOwnedMediaUrl, type MediaAccess } from '../media/access.js';

/**
 * 解析「当前用户·当前角色」要随 payload 下发给引擎的品牌风格（模块 E·开发文档第七章 §7.3 落点单一）。
 * 取 memory.getBrandStyle(workspaceKey)，按引擎 brandstyle.py **同名**口径直传——enabled/colors/fonts/forbidden/shape/
 *   tone/voice/sourceWatermark 字段名一一对应、**无翻译层**（同一逻辑只留一处）；并把标准 LOGO（logos[0] 同源引用）
 *   反解回磁盘字节 → base64 logoB64（引擎解码后接进既有 LOGO 通道，设计类出稿/出图自动用）。
 * 零回归：品牌主题关 **且** 来源水印关 → 返回 null（不下发；引擎 set_brand_style(None)，各生成器逐字节走原逻辑）。
 *   水印与主题相互独立——主题关、水印开时仍下发（让水印能单独生效）。
 * 标准 LOGO：超 MAX_BRAND_LOGO_BYTES（16MB·store.ts 收口一处）才跳过 base64 下发（防巨串塞引擎 stdin，上传时已温和提示）；普通读取失败不阻断对话/出图，属主拒绝则向上抛出。
 * 收口于此一处函数，被 chat / image / image-edit / export **以及定时任务执行器（jobs/executor）** 各出图出稿入口共用，绝不各写各的（§7.3）。
 *   ★ 用户 2026-07-02：定时任务 / 外部通道（微信·企业微信·钉钉·飞书）出海报也必须**和真人在对话窗口直接对话一样**自动放 LOGO——
 *     故从 chat/routes.ts 抽到这个中立小模块（依赖极轻·只碰 memory/media），让精简的定时任务执行器不必 import 整个 chat HTTP 路由，
 *     两处共用同一份下发口径（同一逻辑只留一处）。routes.ts 仍按原路径 re-export 供既有回归门禁引用（零回归）。
 * 导出仅供回归门禁直接验下发口径（与 buildKnowledgeBlock 同款 export-for-test）。
 */
/** 从 LOGO 文件路径后缀猜 MIME（前端要拼 data URL 把它当画中画素材叠上·导出时按此 ext 交 ffmpeg）。认不出退回 image/png（最常见·绝不瞎猜出 ffmpeg 读不了的容器）。 */
function mimeFromLogoPath(p: string): string {
  const ext = (p.split('.').pop() || '').toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'bmp') return 'image/bmp';
  return 'image/png';
}

/**
 * 解析「当前用户·当前角色」的标准 LOGO 原始字节 → { b64, mime }，供**智能海报**把 LOGO 当可移动可缩放的画中画单独叠上（用户 2026-07-17：LOGO 不烧进背景图·作独立画中画）。
 * 与 resolveBrandStyle 取 LOGO 同一条路（memory.getBrandStyle → logos[0] 同源引用 → media 反解回磁盘字节），只是这里额外带上 mime（前端拼 data URL / 导出按 ext 交 ffmpeg 都要它）——同一逻辑同一来源，绝不各写各的。
 * 品牌主题关 / 没有 LOGO / 无 media / 普通读盘失败 / 超 MAX_BRAND_LOGO_BYTES → 返回 null；属主拒绝则向上抛出，不回素材。
 */
export function resolveBrandLogo(
  memory: MemoryStore,
  media: MediaStore | undefined,
  workspaceKey: string,
  access?: MediaAccess,
): { b64: string; mime: string } | null {
  if (!media) return null;
  const owner = access ?? mediaAccessForWorkspace(media, workspaceKey);
  let bs;
  try {
    bs = memory.getBrandStyle(workspaceKey);
  } catch {
    return null; // 读不到品牌风格绝不阻断出海报
  }
  if (!bs.enabled || !bs.logos.length) return null;
  try {
    const src = bs.logos[0].url || '';
    if (!src.startsWith('/api/media/')) return null;
    const p = requireOwnedMediaUrl(media, src, owner);
    if (!p) return null;
    const buf = readFileSync(p);
    if (!buf.length || buf.length > MAX_BRAND_LOGO_BYTES) return null; // 空 / 超上限（16MB·store.ts 收口）→ 不带（防巨串塞回前端）
    return { b64: buf.toString('base64'), mime: mimeFromLogoPath(p) };
  } catch (e) {
    if (isMediaAccessDenied(e)) throw e;
    return null; // 普通 LOGO 读盘失败 → 不叠 LOGO 画中画（海报照常出），绝不阻断
  }
}

export function resolveBrandStyle(
  memory: MemoryStore,
  media: MediaStore | undefined,
  workspaceKey: string,
  access?: MediaAccess,
): Record<string, unknown> | null {
  const owner = access ?? mediaAccessForWorkspace(media, workspaceKey);
  let bs;
  try {
    bs = memory.getBrandStyle(workspaceKey);
  } catch {
    return null; // 读不到品牌风格绝不阻断主流程
  }
  const wmOn = !!bs.sourceWatermark?.enabled && !!(bs.sourceWatermark.text || '').trim();
  if (!bs.enabled && !wmOn) return null; // 主题关 + 水印关 → 零回归、不下发
  const out: Record<string, unknown> = {
    enabled: bs.enabled,
    colors: bs.colors,
    fonts: bs.fonts,
    forbidden: bs.forbidden,
    sourceWatermark: bs.sourceWatermark,
  };
  if (bs.shape) out.shape = bs.shape;
  if (bs.tone) out.tone = bs.tone;
  if (bs.voice) out.voice = bs.voice;
  // 标准 LOGO：仅主题开时才需要（水印不需要 LOGO）。取第一条 logos 同源引用 → 属主复核 → 磁盘字节 → base64 logoB64。
  if (bs.enabled && bs.logos.length && media) {
    try {
      const src = bs.logos[0].url || '';
      if (src.startsWith('/api/media/')) {
        const p = requireOwnedMediaUrl(media, src, owner);
        if (p) {
          const buf = readFileSync(p);
          if (buf.length && buf.length <= MAX_BRAND_LOGO_BYTES) out.logoB64 = buf.toString('base64');
        }
      }
    } catch (e) {
      if (isMediaAccessDenied(e)) throw e;
      /* 普通 LOGO 读盘失败 → 不带 logoB64（其余品牌能力照常），绝不阻断 */
    }
  }
  return out;
}
