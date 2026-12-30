import { withCreativeSlot } from '../core/fair-gate.js';
import { Router, type Response } from 'express';
import { existsSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import type { ModelStore } from '../models/store.js';
import { SOURCE_SIDECAR_SUFFIX, type MediaStore } from '../media/store.js';
import type { AuthInfo } from '../auth/service.js';
import { engineMediaAccess, mediaAccessFromAuth, requireOwnedMediaUrl } from '../media/access.js';
import type { MemoryStore } from '../memory/store.js';
import { runEngineOnce } from '../core/engine-once.js';
import { checkRead } from '../core/path-guard.js';
import { authorizeHttpFile } from '../core/http-file-auth.js';
import { localSaveFailure, resolveLocalSaveDir, saveDeliveryCopy } from './delivery.js';
import { resolveBrandStyle } from './brand-style.js';
import { resolveImageGen } from './mediaresolve.js';
import { dataUrlToB64 } from './routes.js';

const log = createLogger('ppt-routes');

type MediaStoreT = MediaStore | undefined;

/** PPT 版式目录一项（供前端「在线可视化编辑·选版式」下拉分组渲染）：引擎 ppt_layout_catalog 的直传结构。 */
type PptLayoutCatalogEntry = { id: string; name: string; group: string; thumb: string };

/** PPT 风格（命名主题）目录一项（供前端「在线编辑·选风格」下拉铺开全部内置主题）：引擎 ppt_style_catalog 的直传结构。 */
type PptStyleCatalogEntry = { name: string; light: boolean; group: string };

/** PPT 语义图标目录一项（供前端「在线编辑·给要点配图标」选择器铺开全部图标）：引擎 ppt_icon_catalog 的直传结构（含内联 SVG）。 */
type PptIconCatalogEntry = { name: string; label: string; group: string; svg: string };

const pptMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

interface PptSource {
  title: string;
  subtitle: string;
  markdown: string;
  pages: unknown[];
  catalog: PptLayoutCatalogEntry[];
  styles: PptStyleCatalogEntry[];
  icons: PptIconCatalogEntry[];
  derived: boolean;
  style?: string;
  useLogo?: boolean;
  withImages?: boolean;
}

function runEnginePptSource(client: Response, payload: {
  path?: string; pptx_b64?: string; name?: string; source?: unknown;
}): Promise<PptSource> {
  let result: PptSource | undefined;
  return runEngineOnce({
    client, args: ['ppt-source'], payload, label: '读取 PPT', timeoutMs: 10 * 60_000, fallbackError: '没能还原 PPT 大纲',
    onEvent(ev) {
      if (ev.type !== 'result') return;
      result = {
        title: typeof ev.title === 'string' ? ev.title : '',
        subtitle: typeof ev.subtitle === 'string' ? ev.subtitle : '',
        markdown: typeof ev.markdown === 'string' ? ev.markdown : '',
        pages: Array.isArray(ev.pages) ? ev.pages : [],
        catalog: Array.isArray(ev.catalog) ? ev.catalog : [],
        styles: Array.isArray(ev.styles) ? ev.styles : [],
        icons: Array.isArray(ev.icons) ? ev.icons : [],
        derived: !!ev.derived,
        style: typeof ev.style === 'string' ? ev.style : undefined,
        useLogo: typeof ev.use_logo === 'boolean' ? ev.use_logo : undefined,
        withImages: typeof ev.with_images === 'boolean' ? ev.with_images : undefined,
      };
    },
    pick: () => result,
  });
}

interface PptFile { b64: string; source?: unknown; applied: unknown[]; failed: unknown[] }
const pptLabels = { 'ppt-edit': '重新生成 PPT', 'ppt-write': '写回 PPT 编辑', 'ppt-redraw-bg': '重绘 PPT 背景' };

/** 编辑大纲、在原件上改字、仅重绘背景共用收尾。按框写回失败时保留逐项结果及业务错误码。 */
function runPptFile(cmd: keyof typeof pptLabels, client: Response, payload: Record<string, unknown>): Promise<PptFile> {
  let result: PptFile | undefined;
  let failure: Error | undefined;
  const label = pptLabels[cmd];
  return runEngineOnce({
    client, args: [cmd], payload, label, timeoutMs: 10 * 60_000, fallbackError: label + '失败',
    onEvent(ev) {
      const applied = Array.isArray(ev.applied) ? ev.applied : [];
      const failed = Array.isArray(ev.failed) ? ev.failed : [];
      if (ev.type === 'file' && typeof ev.b64 === 'string' && ev.b64) {
        result = { b64: ev.b64, source: ev.source, applied, failed };
      } else if (ev.type === 'error') {
        const error = typeof ev.error === 'string' && ev.error ? ev.error : label + '失败';
        failure = Object.assign(new Error(error), { code: ev.code, applied, failed });
      }
    },
    pick() {
      if (!result && failure) throw failure;
      return result;
    },
  });
}

function pptName(raw: unknown, title = ''): string {
  return (String(raw || '').trim() || title).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ')
    .replace(/\.pptx$/i, '').trim().slice(0, 80) || '演示文稿';
}

// 无效索引不能转成 0，避免 null、false、空字符串误重绘第一页。
function redrawSelection(body: { regenCover?: boolean; regenIndices?: unknown; regenTitles?: unknown }) {
  const regenIndices = new Set<number>();
  if (Array.isArray(body.regenIndices)) {
    for (const value of body.regenIndices) {
      const index = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
      if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) regenIndices.add(index);
    }
  }
  const titles = Array.isArray(body.regenTitles) ? body.regenTitles : [];
  return {
    regenCover: body.regenCover === true,
    regenIndices: [...regenIndices],
    regenTitles: [...new Set(titles.filter((t): t is string => typeof t === 'string').map(t => t.trim()).filter(Boolean))],
  };
}

/** 规整「按框写回」的文本编辑清单（/ppt/write 与 /ppt/redraw-bg-inplace 共用·同一逻辑只留一处）：
 *  不过滤、不改原数组下标，page/sid/text 及非法项原样交引擎逐项验证并回失败；合法 row+col 只做数值化。 */
function normalizePptWriteEdits(rawEdits: unknown): unknown[] {
  const arr = Array.isArray(rawEdits) ? rawEdits : [];
  return arr.map((e) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return e;
    const raw = e as Record<string, unknown>;
    const out: Record<string, unknown> = { ...raw };
    const row = Number(raw.row);
    const col = Number(raw.col);
    if (
      raw.row != null && raw.col != null &&
      Number.isInteger(row) && row >= 0 &&
      Number.isInteger(col) && col >= 0
    ) {
      out.row = row;
      out.col = col;
    }
    return out;
  });
}

function invalidPptWriteEditsContainer(rawEdits: unknown): Record<string, unknown> | null {
  if (rawEdits == null || Array.isArray(rawEdits)) return null;
  const raw = typeof rawEdits === 'object' ? rawEdits as Record<string, unknown> : {};
  return {
    index: 0,
    page: raw.page ?? null,
    sid: raw.sid ?? null,
    stage: 'validate',
    code: 'invalid_edit',
    error: 'edits 必须是编辑项数组；未写回或生成新文件。',
  };
}

function verifyPptWriteAccounting(edits: unknown[], out: { applied: unknown[]; failed: unknown[] }): void {
  if (!edits.length) return;
  if (out.applied.length + out.failed.length !== edits.length) {
    throw Object.assign(new Error('引擎没有逐项返回文本编辑终态，已拒绝保存产物。'), {
      code: 'PPT_EDIT_RESULT_INCOMPLETE', applied: out.applied, failed: out.failed,
    });
  }
  if (!out.applied.length) {
    throw Object.assign(new Error('没有一处编辑经保存并重开读回验证成功，未生成新文件。'), {
      code: 'PPT_EDITS_NOT_APPLIED', applied: out.applied, failed: out.failed,
    });
  }
}

export function createPptRouter(store: ModelStore, media: MediaStoreT, memory: MemoryStore): Router {
  const r = Router();

  function ownedPpt(auth: AuthInfo, url?: string): string | undefined {
    if (!media || !url) return;
    const p = requireOwnedMediaUrl(media, String(url), mediaAccessFromAuth(media, auth));
    return p && /\.pptx$/i.test(p) && existsSync(p) ? p : undefined;
  }

  async function savePpt(auth: AuthInfo, name: string, out: PptFile, saveTo?: string, keepOutline = false) {
    const source = keepOutline && out.source && typeof out.source === 'object' ? JSON.stringify(out.source) : undefined;
    const url = media?.saveFileB64(auth.profileDir, out.b64, 'pptx', pptMime, name, source);
    let savedPath: string | undefined;
    let saveNote: string | undefined; // 没存成时给用户看的原因
    if (saveTo) {
      let dest: ReturnType<typeof resolveLocalSaveDir> | undefined;
      try {
        dest = resolveLocalSaveDir(saveTo, auth);
        if (dest) {
          const file = (url && media?.resolveUrlToPath(url)) || Buffer.from(out.b64, 'base64');
          savedPath = await saveDeliveryCopy(dest, name, 'pptx', file);
        }
      } catch (e) {
        if (!url) throw e;
        log.warn('PPT 已可下载，另存副本失败：' + (e as Error).message);
        if (dest?.scope === 'desktop') saveNote = localSaveFailure(e, dest.dir);
      }
    }
    if (!url && !savedPath) throw new Error('未找到可用的 PPT 保存位置，请检查文件存储设置。');
    return { url, name: name + '.pptx', ext: 'pptx', mime: pptMime, savedPath, saveNote };
  }

  /**
   * PPT「右击下载卡·在线编辑」取可编辑源（§六）：定位对话里那份 .pptx → 尽力还原成可编辑大纲回给面板。
   * P0：老 PPT（无可编辑存档）走引擎 ppt-source 从 .pptx 还原「文字 + 结构」，诚实 derived=true（视觉样式不保证）。
   * 安全（§五）：只认同源 /api/media 地址解析到的本机文件、且须是 .pptx；文件走同源、不落密钥（沿用媒体库规矩）。
   */
  r.post('/ppt/source', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    const body = (_req.body ?? {}) as { url?: string; name?: string; pptxDataUrl?: string };
    const name = String(body.name || '').trim();
    const pptxPath = ownedPpt(a, body.url);
    const pptxB64 = body.pptxDataUrl ? dataUrlToB64(String(body.pptxDataUrl)) : '';
    if (!pptxPath && !pptxB64) {
      res.status(400).json({ error: '没找到要编辑的 PPT 文件（请对一张 PPT 下载卡右键打开）' });
      return;
    }
    // 「真·源大纲」旁车（<uuid>.pptx.source）：生成 / 上次编辑这份 PPT 时随成品存下的**原始大纲**。
    // 有它 → 交引擎直接用真源、不反读：编辑后重渲与原件分毫不差（derived=false，根治「排版没按原本来」）。
    // 读不到（老 PPT 无旁车）/坏 JSON → 静默回落引擎「从 .pptx 反读」的诚实兜底（derived=true）。
    let sidecarSource: unknown;
    if (pptxPath) {
      try {
        const sc = await readFile(pptxPath + SOURCE_SIDECAR_SUFFIX, 'utf-8');
        if (sc && sc.trim()) sidecarSource = JSON.parse(sc);
      } catch {
        /* 无旁车 / 坏 JSON → 回落反读兜底 */
      }
    }
    try {
      const out = await runEnginePptSource(res, {
        path: pptxPath,
        pptx_b64: pptxPath ? undefined : pptxB64,
        name,
        source: sidecarSource,
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      if (res.destroyed) return;
      log.warn('取 PPT 可编辑源失败：' + (e as Error).message);
      res.status(502).json({ ok: false, error: (e as Error).message });
    }
  });

  /**
   * PPT「右击下载卡·在线编辑」重渲染回填（§六）：从改后的大纲 + 整份选项，走与首次生成**完全同一套**
   * markdown_to_pptx 整份重渲染出新 .pptx → 存媒体库得同源地址（可选存桌面）→ 回下载信息。
   * 生图（背景）用**现在生效的生图模型**、品牌风格（含标准 LOGO / 来源水印）随 payload 下发——与首次生成同口径。
   * 铁律（§五 / R8）：重渲失败按 4xx/5xx 如实报错、绝不产空文件、绝不动原卡（前端保留原 PPT 可回退）。
   */
  r.post('/ppt/edit', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    const body = (_req.body ?? {}) as {
      title?: string;
      markdown?: string;
      pages?: unknown[];
      subtitle?: string;
      style?: string;
      withImages?: boolean;
      useLogo?: boolean;
      name?: string;
      saveTo?: string;
      baseUrl?: string; // 被编辑的成品 .pptx 同源地址：导出时复用它那整套背景图（导出＝所见的预览＝原成品，不再重生图）
      skipToc?: boolean; // 「删除目录页」：这份不排目录页（用户 2026-07-12）；缺省＝维持自动生成
      coverAlign?: string; // 封面排版：auto/left/center/right（用户 2026-07-12「第一页可以更改三个排版」）；缺省＝自动判断
    };
    const md = String(body.markdown || '').trim();
    const hasPages = Array.isArray(body.pages) && body.pages.length > 0;
    if (!md && !hasPages) {
      res.status(400).json({ error: '没有可重新生成的内容（大纲为空）' });
      return;
    }
    const title = String(body.title || '').trim();
    const name = pptName(body.name, title);
    // 生图（背景图）用现在生效的生图模型；品牌风格（含标准 LOGO / 来源水印）随 payload 下发——与首次生成完全同口径。
    const imageGen = resolveImageGen(store, a.workspaceKey);
    const brandStyle = resolveBrandStyle(memory, media, a.workspaceKey);
    // 解析「被编辑的成品 PPT」本机路径（在成品上改）：只认同源 /api/media 地址、且须是 .pptx——沿用媒体库规矩、不落密钥。
    // 有它，引擎导出时就复用成品那份的整套背景（消除「预览有背景、下载却换了图/没图」的所见≠所得）；缺它按原有生图/纯排版走。
    const basePath = ownedPpt(a, body.baseUrl);
    try {
      const out = await withCreativeSlot(imageGen && body.withImages !== false && !basePath ? 'image' : null, a.username, () => runPptFile('ppt-edit', res, {
        title,
        markdown: md || undefined,
        pages: !md && hasPages ? body.pages : undefined, // markdown 优先；只在没 markdown 时用结构化 pages
        subtitle: body.subtitle,
        style: body.style,
        with_images: body.withImages,
        use_logo: !!body.useLogo,
        imageGen: imageGen ? { ...imageGen, cacheScope: a.profileDir } : undefined,
        brandStyle,
        mediaAccess: engineMediaAccess(media, mediaAccessFromAuth(media, a)),
        name,
        base_path: basePath, // 有成品就复用其整套背景图导出（背景纹丝不动·所见即所得）；缺则按原路生图/纯排版
        skip_toc: !!body.skipToc, // 「删除目录页」：导出这份也不排目录页（与预览同口径）
        cover_align: body.coverAlign || 'auto', // 「封面排版三选」：导出与预览同口径（缺省 auto＝自动判断）
      }), res);
      const file = await savePpt(a, name, out, body.saveTo, true);
      log.info(`用户 ${a.username} 在线编辑重生成 PPT 成功《${name}》`);
      res.json({ ok: true, ...file });
    } catch (e) {
      if (res.destroyed) return;
      log.warn('在线编辑重生成 PPT 失败：' + (e as Error).message);
      res.status(502).json({ ok: false, error: (e as Error).message });
    }
  });

  /**
   * PPT「按框写回·外部/老 PPT 就地改字」（用户 2026-07-10：所有编辑都直接在预览上改、且预览与原件分毫不差）。
   * 面板对**外部/老 PPT**（无引擎存档、走直读原件的那种）在预览上直接改字后点「另存为」，把累计的这批文本编辑
   * `edits=[{page,sid,text}]` 交引擎 ppt-write **就地打进原件**：按 (页序, shape_id) 精确换文字、保留原样式，
   * 其余版式/背景/图片分毫不动——导出＝所见＝原件（只换了字）。产出新 .pptx 落媒体库、可选存本机（桌面等）。
   * 铁律：必须有 base（在原件上改·只认同源 /api/media 的 .pptx）；缺 base → 400 如实告知，绝不凭空造一份（那会丢版式/背景/图片）。
   */
  r.post('/ppt/write', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    const body = (_req.body ?? {}) as {
      edits?: unknown; // [{page:0基页序, sid:shape_id, text:新文字·可含\n多行}]
      name?: string;
      saveTo?: string;
      baseUrl?: string; // 被编辑的原 .pptx 同源地址：就地写回它（在原件上改·分毫不差）
    };
    // 只认同源 /api/media 的 .pptx——必须有 base 才能「在原件上改字」（缺 base 无从写回·绝不凭空造）。
    const basePath = ownedPpt(a, body.baseUrl);
    if (!basePath) {
      res
        .status(400)
        .json({ error: '就地改字要基于已打开的这份 PPT（没找到它的原文件），请重新打开这份 PPT 后再试。' });
      return;
    }
    const invalidContainer = invalidPptWriteEditsContainer(body.edits);
    if (invalidContainer) {
      res.status(422).json({ ok: false, error: invalidContainer.error, applied: [], failed: [invalidContainer] });
      return;
    }
    // 保留原项及索引交引擎逐项结算；非法项不能在这里消失成「空编辑复制」。
    const edits = normalizePptWriteEdits(body.edits);
    const name = pptName(body.name);
    try {
      const out = await runPptFile('ppt-write', res, { base_path: basePath, edits, name });
      verifyPptWriteAccounting(edits, out);
      const file = await savePpt(a, name, out, body.saveTo);
      const failed = out.failed;
      if (failed.length) log.warn(`用户 ${a.username} 在线编辑就地改字 PPT 部分完成《${name}》：成功 ${out.applied.length} 处，失败 ${failed.length} 处`);
      else log.info(`用户 ${a.username} 在线编辑就地改字 PPT 成功《${name}》（写回 ${out.applied.length} 处）`);
      res.json({ ok: failed.length === 0, partial: failed.length > 0, ...file, applied: out.applied, failed });
    } catch (e) {
      if (res.destroyed) return;
      const failure = e as Error & { code?: string; applied?: unknown[]; failed?: unknown[] };
      log.warn('在线编辑就地改字 PPT 失败：' + failure.message);
      res.status(failure.code === 'PPT_EDITS_NOT_APPLIED' ? 422 : 502).json({ ok: false, error: failure.message, applied: failure.applied || [], failed: failure.failed || [] });
    }
  });

  /**
   * PPT「重绘这一页背景」（用户 2026-07-09）：在**这份成品**基础上，只把用户选中的那一页背景现场重新生成一张新的，
   * 其余整套背景**分毫不动**（仍复用原图、不重生、不花钱）。走与 /ppt/edit **完全同一套** markdown_to_pptx，只多带
   * regen_cover / regen_titles 指明重画哪页。产出一份新 .pptx 落媒体库、把地址回给面板当**新的编辑底稿**（面板据此刷新预览、
   * 看到新背景），**不推回对话**（不刷屏）；用户满意后再点「另存为」才落成品到对话。
   * 铁律：必须有 base（在成品上改）＋配了生图模型才做；缺 base / 没生图模型 / 没指定页 → 400 如实告知，绝不弄丢原 PPT。
   */
  r.post('/ppt/redraw-bg', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    const body = (_req.body ?? {}) as {
      title?: string;
      markdown?: string;
      pages?: unknown[];
      subtitle?: string;
      style?: string;
      useLogo?: boolean;
      name?: string;
      baseUrl?: string; // 这份成品 .pptx 的同源地址：在它基础上改、复用其整套背景（只换被点那页）
      regenCover?: boolean; // 重绘封面/目录/结尾共用的封面背景
      regenIndices?: unknown; // 要重绘的内容页**节序号**（数组·主）——按位置精确重画：同标题两页各占一号、绝不串页
      regenTitles?: unknown; // 要重绘的内容页标题（数组·兼容）——按标题重画其配图（同标题多页会一起换）
      skipToc?: boolean; // 「删除目录页」：重排态重绘背景时也保持不排目录页（与预览/导出同口径，不让目录悄悄回来）
      coverAlign?: string; // 封面排版 auto/left/center/right：重排态重绘背景时保持同一封面排版（不让排版悄悄回弹）
    };
    const md = String(body.markdown || '').trim();
    const hasPages = Array.isArray(body.pages) && body.pages.length > 0;
    if (!md && !hasPages) {
      res.status(400).json({ error: '没有可重绘的内容（这份 PPT 的大纲为空）' });
      return;
    }
    // 只认同源 /api/media 的 .pptx——必须有 base 才能「在成品上改、只换这一页背景」（缺 base 无从复用其余整套背景）。
    const basePath = ownedPpt(a, body.baseUrl);
    if (!basePath) {
      res.status(400).json({ error: '重绘背景要基于已生成的这份 PPT（没找到它的原文件），请重新打开这份 PPT 后再试。' });
      return;
    }
    // 重绘背景＝真生成新图，必须配了生图模型；没配就如实告知去添加（绝不假装重绘、绝不弄丢原背景）。
    const imageGen = resolveImageGen(store, a.workspaceKey);
    if (!imageGen) {
      res.status(400).json({ error: '请打开左下角的「模型配置」，选择生图模型后再重绘背景。' });
      return;
    }
    const { regenCover, regenIndices, regenTitles } = redrawSelection(body);
    if (!regenCover && !regenIndices.length && !regenTitles.length) {
      res.status(400).json({ error: '先在左侧选中要重绘背景的那一页，再点「背景重绘」。' });
      return;
    }
    const title = String(body.title || '').trim();
    const name = pptName(body.name, title);
    const brandStyle = resolveBrandStyle(memory, media, a.workspaceKey);
    try {
      const out = await withCreativeSlot('image', a.username, () => runPptFile('ppt-edit', res, {
        title,
        markdown: md || undefined,
        pages: !md && hasPages ? body.pages : undefined,
        subtitle: body.subtitle,
        style: body.style,
        with_images: true, // 有 base 时引擎恒走复用路径；这里显式 true 表意「要背景图」（复用 + 只重绘被点页）
        use_logo: !!body.useLogo,
        imageGen: imageGen ? { ...imageGen, cacheScope: a.profileDir } : undefined,
        brandStyle,
        mediaAccess: engineMediaAccess(media, mediaAccessFromAuth(media, a)),
        name,
        base_path: basePath, // 复用这份成品的整套背景
        regen_cover: regenCover, // 只重绘封面（封面/目录/结尾共用）
        regen_indices: regenIndices, // 只重绘这些内容页**节序号**的背景（主·同标题两页各占一号绝不串）
        regen_titles: regenTitles, // 只重绘这些内容页标题的背景（兼容）
        skip_toc: !!body.skipToc, // 「删除目录页」：重绘背景重排这份时同样不排目录页（与预览/导出同口径）
        cover_align: body.coverAlign || 'auto', // 「封面排版三选」：重绘背景重排时保持同一封面排版
      }), res);
      const file = await savePpt(a, name, out, undefined, true);
      log.info(`用户 ${a.username} 重绘 PPT 背景成功《${name}》（封面:${regenCover} 页序号:${regenIndices.length} 页标题:${regenTitles.length}）`);
      res.json({ ok: true, ...file });
    } catch (e) {
      if (res.destroyed) return;
      log.warn('重绘 PPT 背景失败：' + (e as Error).message);
      res.status(502).json({ ok: false, error: (e as Error).message });
    }
  });

  /**
   * PPT「重绘背景·就地换」（用户 2026-07-10：重绘背景也改成直接在成品上换、不再重渲草稿）：在**这份成品** .pptx 上
   * 只把被点页的满幅背景图换成现生成的新图，其余所有形状（文字框等）逐字节不动（换图不换框）——故换背景后预览与成品分毫不差、
   * 页内直接编辑记的每处改动（按 shape_id）依旧句句有效。可把待写回的文本编辑(edits)同批打进去（换背景 + 改字一次落地）。
   * 与 /ppt/redraw-bg（重渲染草稿·会重排全页）殊途：本路由**不重渲、不套模板**，只按 shape 就地换那一张背景图。
   * 产出新 .pptx 落媒体库、把地址回给面板当**新的编辑底稿**（不写 source 旁车·仍是直读件·下次照样按框可点着改）。
   * 铁律：必须有 base（在成品上改）＋配了生图模型才做；缺 base / 没生图模型 / 没指定页 → 400 如实告知，绝不弄丢原 PPT。
   */
  r.post('/ppt/redraw-bg-inplace', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    const body = (_req.body ?? {}) as {
      edits?: unknown; // [{page,sid,text}]：待写回的页内直接编辑，随重绘一并打进原件（换背景 + 改字一次落地）
      style?: string;
      name?: string;
      baseUrl?: string; // 这份成品 .pptx 的同源地址：在它基础上就地换背景
      regenCover?: boolean; // 重绘封面/目录/结尾共用的封面背景
      regenIndices?: unknown; // 要重绘的内容页**节序号**（数组·主）——按位置精确重画：同标题两页各占一号、绝不串页
      regenTitles?: unknown; // 要重绘的内容页标题（数组·兼容）
    };
    // 只认同源 /api/media 的 .pptx——必须有 base 才能「在成品上就地换背景」（缺 base 无从写回·绝不凭空造）。
    const basePath = ownedPpt(a, body.baseUrl);
    if (!basePath) {
      res.status(400).json({ error: '重绘背景要基于已打开的这份 PPT（没找到它的原文件），请重新打开这份 PPT 后再试。' });
      return;
    }
    // 重绘背景＝真生成新图，必须配了生图模型；没配就如实告知去添加（绝不假装重绘、绝不弄丢原背景）。
    const imageGen = resolveImageGen(store, a.workspaceKey);
    if (!imageGen) {
      res.status(400).json({ error: '请打开左下角的「模型配置」，选择生图模型后再重绘背景。' });
      return;
    }
    const { regenCover, regenIndices, regenTitles } = redrawSelection(body);
    if (!regenCover && !regenIndices.length && !regenTitles.length) {
      res.status(400).json({ error: '先在左侧选中要重绘背景的那一页，再点「背景重绘」。' });
      return;
    }
    const invalidContainer = invalidPptWriteEditsContainer(body.edits);
    if (invalidContainer) {
      res.status(422).json({ ok: false, error: invalidContainer.error, applied: [], failed: [invalidContainer] });
      return;
    }
    // 保留原项及索引（与 /ppt/write 同口径·含表格单元格 row/col·同一逻辑只留一处）。
    const edits = normalizePptWriteEdits(body.edits);
    const name = pptName(body.name);
    try {
      const out = await withCreativeSlot('image', a.username, () => runPptFile('ppt-redraw-bg', res, {
        base_path: basePath, // 在这份成品上就地换背景
        edits, // 同批把页内直接编辑打进去（换背景 + 改字一次落地）
        style: body.style,
        imageGen: imageGen ? { ...imageGen, cacheScope: a.profileDir } : undefined,
        regen_cover: regenCover,
        regen_indices: regenIndices,
        regen_titles: regenTitles,
        name,
      }), res);
      verifyPptWriteAccounting(edits, out);
      const file = await savePpt(a, name, out, undefined);
      const failed = out.failed;
      if (failed.length) log.warn(`用户 ${a.username} 就地重绘 PPT 背景部分完成《${name}》：写回成功 ${out.applied.length} 处，失败 ${failed.length} 处`);
      else log.info(`用户 ${a.username} 就地重绘 PPT 背景成功《${name}》（封面:${regenCover} 页序号:${regenIndices.length} 页标题:${regenTitles.length} 同批改字:${out.applied.length} 处）`);
      res.json({ ok: failed.length === 0, partial: failed.length > 0, ...file, applied: out.applied, failed });
    } catch (e) {
      if (res.destroyed) return;
      const failure = e as Error & { code?: string; applied?: unknown[]; failed?: unknown[] };
      log.warn('就地重绘 PPT 背景失败：' + failure.message);
      res.status(failure.code === 'PPT_EDITS_NOT_APPLIED' ? 422 : 502).json({ ok: false, error: failure.message, applied: failure.applied || [], failed: failure.failed || [] });
    }
  });

  /**
   * PPT「三栏在线编辑·所见即所得预览」（§六）：从当前大纲（改后即时）走与 /ppt/edit **完全同一套** markdown_to_pptx
   * 真渲染，再把成品 .pptx 反读成「版面清单」回给面板，供左侧真实缩略图 + 中间选中页做 1:1 实时预览。
   * 预览默认**不配图**（又快又不花钱）——版式/坐标/配色/字号与最终导出分毫不差，只差 AI 背景大图（点「重新生成」导出时才生成）。
   * 品牌风格（品牌色/字体/LOGO）随 payload 下发，与最终导出同口径，保证「编辑态所见」= 「导出所得」。不落任何文件、只回 JSON。
   */
  /** ★ 素材缩略图（用户 2026-08-02：改动卡里的图片文件直接看见小图，不用点开）：
   *  仅图片扩展名；本机/管理员保留三红线外的绝对路径能力，公开普通用户另须通过本人文件属主闸。 */
  r.get('/asset-preview', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const p = String(req.query.path || '');
    const ext = (p.split('.').pop() || '').toLowerCase();
    const ALLOWED = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg']);
    if (!p || !ALLOWED.has(ext)) {
      res.status(400).json({ error: '只支持图片文件预览' });
      return;
    }
    const owned = authorizeHttpFile(a, p, 'read', { filesRoot: media?.directory });
    if (!owned.ok) { res.status(403).json({ error: owned.error }); return; }
    const abs = owned.path;
    if (!existsSync(abs)) {
      res.status(404).json({ error: '图片不存在' });
      return;
    }
    const gP = checkRead(abs);
    if (gP) { res.status(403).json({ error: gP }); return; }
    try {
      const file = await open(abs, 'r');
      try {
        const stat = await file.stat();
        if (!stat.isFile()) { res.status(404).json({ error: '图片不存在' }); return; }
        if (stat.size > 30 * 1024 * 1024) { res.status(413).json({ error: '图片超过 30MB' }); return; }
        res.setHeader('Content-Type', ext === 'jpg' ? 'image/jpeg' : ext === 'svg' ? 'image/svg+xml' : 'image/' + ext);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (ext === 'svg') res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
        res.setHeader('Cache-Control', 'private, max-age=300');
        if (!stat.size) { res.end(); return; }
        await pipeline(file.createReadStream({ end: stat.size - 1 }), res);
      } finally {
        await file.close();
      }
    } catch {
      if (!res.headersSent && !res.destroyed) res.status(500).json({ error: '无法读取图片，请检查文件是否仍然存在。' });
    }
  });

  return r;
}
