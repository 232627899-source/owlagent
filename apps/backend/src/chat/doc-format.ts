import fs from 'node:fs';
import path from 'node:path';
import { isQuotedTranslation } from './fastlane.js';
import type { MemoryStore } from '../memory/store.js';
import { DEFAULT_BG_URL, DEFAULT_COVER_URL } from '../memory/docformat.js';
import { DEFAULT_WRITING_STYLE } from '../memory/writing-style.js';
import { seedDir } from '../seed/seeder.js';
import type { MediaStore } from '../media/store.js';
import { isMediaAccessDenied, mediaAccessForWorkspace, requireOwnedMediaUrl, type MediaAccess } from '../media/access.js';

/** 背景图上限（与品牌 LOGO 的 16MB 同档；超过就不带，绝不让一个巨串把负载撑爆）。 */
const MAX_BG_BYTES = 16 * 1024 * 1024;

// 首次读取与保存后的出厂文案仅换行不同。个人设置原样保留，短答不再为默认稿件格式花费数千 token。
const FACTORY_STYLES = new Set([DEFAULT_WRITING_STYLE.trim(), DEFAULT_WRITING_STYLE.replace(/[\u0000-\u001f\u007f]/g, '').trim()]);
const DRAFT = /写作风格|写作习惯|文风|润色|改写|撰写|起草|拟稿|扩写|续写|成稿|写.{0,6}(篇|封|份|段|稿)|文案|文章|邮件|公文|纪要|说明书|计划书|白皮书|演讲|发言稿|新闻稿|公众号|投标|标书|论文|简历|文档|方案|报告|[周月年]报|手册|课件|演示文稿|幻灯|策划|汇报|(?:^|[^\da-z])(?:docx?|word|pptx?|draft|rewrite|polish|proposal|report|e-?mail|article)\b/i;
const BRIEF = /不超过\s*\d{1,2}\s*个?字|(?:用|限|只要|只写|只需|只回|给我)\s*[一两二三四五\d]\s*句|只输出.{0,6}(?:答案|编号|译文)|只(?:需)?翻译/;

function wantsDraftStyle(text?: string, previous = ''): boolean {
  if (!text?.trim()) return true;
  if (isQuotedTranslation(text)) return false;
  if (BRIEF.test(text) && !/写作风格|写作习惯|文风/.test(text)) return false;
  if (DRAFT.test(text)) return true;
  return !!previous && /继续|接着|补充|再来|改|优化|调整|精简|简短|长一点|重做|重写|扩充|详细|完善|按上|照上|就这|可以|好的/.test(text) && DRAFT.test(previous);
}

/**
 * 写作风格（文档格式页签里的「写作风格」）：给系统提示追加一段**只约束成稿文字**的要求。
 * 为什么放在系统提示：文档是模型先写 Markdown 再交给 make_document 排版的，风格必须从写的时候就生效；
 * 措辞刻意收窄到「写文档/报告/方案/邮件」，日常闲聊不受影响，且明确「不改事实与数据」。
 * 没配 / 已清空 → 原样返回（零回归）。**与版式开关无关**：配了就生效。
 */
export function systemWithDocStyle(system: string | undefined, docFormat: unknown, text?: string, previous?: string): string | undefined {
  const style = (docFormat as { writing?: { style?: unknown } } | undefined)?.writing?.style;
  const s = typeof style === 'string' ? style.trim().slice(0, 4000) : '';
  if (!s || (FACTORY_STYLES.has(s) && !wantsDraftStyle(text, previous))) return system;
  // 整段习惯原样带上（用户的原文，绝不改写），只在写文档/报告/方案/邮件时生效；
  // 后一句是护栏：风格只管怎么说，不许动事实、数据与来源。
  const block = `【写作风格】下面是用户写东西的习惯。写文档、报告、方案、邮件等成稿时严格照这个来；日常闲聊不受影响。绝不为风格改动事实、数据与来源。\n${s}`;
  return system && system.trim() ? `${system.trim()}\n\n${block}` : block;
}

/**
 * 文档格式随负载下发的唯一口径（2026-10-17）：
 * **总是回**——里面的「写作风格」独立于版式开关（配了就生效）；版式是否生效由引擎看 `enabled`：
 * 关着 → 引擎整段忽略 → 产出与改动前逐字节一致（谁没开版式开关，就一分钱的行为变化都没有）。
 * 普通读取异常当作没配置（绝不让一个偏好设置把出稿/对话链路带崩）；媒体属主拒绝则明确中断，绝不回文件。
 *
 * 背景图：存的是同源引用（/api/media/…），这里读成字节随负载下发（与品牌 LOGO 的 logoB64 同一套口径），
 * 引擎再把图铺进页眉的 behindDoc 层。只有版式真启用时才读（关着不必白扛一份图）；不存在/普通失败/超限只丢图。
 */
export function resolveDocFormat(
  memory: MemoryStore,
  media: MediaStore | undefined,
  workspaceKey: string,
  brandStyle?: { logos?: Array<{ url?: string }> } | null,
  access?: MediaAccess,
): unknown {
  const owner = access ?? mediaAccessForWorkspace(media, workspaceKey);
  try {
    const f = memory.getDocFormat(workspaceKey);
    const out: Record<string, unknown> = { ...f };
    const url = f.enabled && f.background?.enabled ? f.background.image?.url || '' : '';
    const mediaPath = url && url !== DEFAULT_BG_URL && media ? requireOwnedMediaUrl(media, url, owner) : null;
    if (url) {
      try {
        // 默认底图是随包 seed 资产（公网路由那条）；用户自己传的先过与下载闸同口径的属主检查。
        const p = url === DEFAULT_BG_URL ? path.join(seedDir(), 'docformat', 'background.jpg') : mediaPath;
        if (p) {
          const buf = fs.readFileSync(p);
          if (buf.length && buf.length <= MAX_BG_BYTES) out.backgroundB64 = buf.toString('base64');
        }
      } catch {
        /* 普通读盘失败 → 不带背景图；属主拒绝在读取前已由外层抛出 */
      }
    }
    // 封面图案（模板中央那枚图形）：默认走 seed 资产；用户换过就按同源引用读。
    const coverUrl = f.enabled && f.cover?.enabled ? f.cover.image?.url || '' : '';
    const coverPath = coverUrl && coverUrl !== DEFAULT_COVER_URL && media ? requireOwnedMediaUrl(media, coverUrl, owner) : null;
    if (coverUrl) {
      try {
        const cp = coverUrl === DEFAULT_COVER_URL ? path.join(seedDir(), 'docformat', 'cover.png') : coverPath;
        if (cp) {
          const cbuf = fs.readFileSync(cp);
          if (cbuf.length && cbuf.length <= MAX_BG_BYTES) out.coverB64 = cbuf.toString('base64');
        }
      } catch {
        /* 普通读盘失败 → 只少一个图案；属主拒绝在读取前已由外层抛出 */
      }
    }
    // 页眉 LOGO：文档格式开着就用品牌的那张 LOGO（与品牌主题开关无关——页签里明说「页眉 LOGO」跟着文档格式走）。
    // 引擎侧品牌令牌自带 logo 时不覆盖（品牌主题开着仍以品牌为准）。
    let logoUrl = f.enabled && f.header ? brandStyle?.logos?.[0]?.url || '' : '';
    if (f.enabled && f.header && !logoUrl) {
      try {
        logoUrl = memory.getBrandStyle(workspaceKey).logos[0]?.url || '';
      } catch {
        /* 品牌配置读不到 → 不下发 LOGO，其余文档格式照常 */
      }
    }
    const logoPath = logoUrl && media ? requireOwnedMediaUrl(media, logoUrl, owner) : null;
    if (logoUrl) {
      try {
        const lp = logoPath;
        if (lp) {
          const lbuf = fs.readFileSync(lp);
          if (lbuf.length && lbuf.length <= MAX_BG_BYTES) out.logoB64 = lbuf.toString('base64');
        }
      } catch {
        /* 普通读盘失败 → 页眉少一个图；属主拒绝在读取前已由外层抛出 */
      }
    }
    return out;
  } catch (e) {
    if (isMediaAccessDenied(e)) throw e;
    return undefined;
  }
}

/**
 * PPT 格式随负载下发（2026-10-22）：与 resolveDocFormat 同一套口径——**总是回**，是否生效由引擎看 enabled；
 * 两套风格的 LOGO 按需读成字节（只加在启用时，且各限 8MB；不存在/普通读失败只丢那一份，属主拒绝则中断出稿）。
 */
export function resolvePptFormat(
  memory: MemoryStore,
  media: MediaStore | undefined,
  workspaceKey: string,
  access?: MediaAccess,
): Record<string, unknown> {
  const owner = access ?? mediaAccessForWorkspace(media, workspaceKey);
  try {
    const f = memory.getPptFormat(workspaceKey);
    const out: Record<string, unknown> = { ...f };
    if (!f.enabled) return out;
    for (const theme of ['light', 'dark'] as const) {
      const url = f[theme]?.logo?.url || '';
      if (!url) continue;
      const p = media ? requireOwnedMediaUrl(media, url, owner) : null;
      try {
        if (!p) continue;
        const buf = fs.readFileSync(p);
        if (buf.length && buf.length <= 8 * 1024 * 1024) out[theme + 'LogoB64'] = buf.toString('base64');
      } catch {
        /* 普通读盘失败只丢这一份 LOGO；属主拒绝在读取前已由外层抛出 */
      }
    }
    return out;
  } catch (e) {
    if (isMediaAccessDenied(e)) throw e;
    return {};
  }
}
