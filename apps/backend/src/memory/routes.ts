import { Router } from 'express';
import { readFileSync } from 'node:fs';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { MEMORY_PKG_KIND, brandLogoWarning, type MemoryStore, type MemoryKind, type BrandLogo } from './store.js';
import { DOC_FORMAT_PRESET_STANDARD, enableDocFormatDefaults } from './docformat.js';
import path from 'node:path';
import { seedDir } from '../seed/seeder.js';
import type { MediaStore } from '../media/store.js';
import { mediaAccessFromAuth, requireOwnedMediaUrl } from '../media/access.js';
import type { ModelStore } from '../models/store.js';
import { buildProviders, runEngineBrandAnalyze } from '../core/engine-run.js';
import { parseResolution } from '../core/import-resolution.js';
import { listArchived, restoreArchived, purgeArchived } from './archive.js'; // 记忆归档（2026-09-21·满了不淘汰）
import type { ConsolidateReport } from './consolidate.js';
import { registerPptFormatRoutes } from './ppt-routes.js'; // PPT 格式（2026-10-22）：两套风格 + 各自 LOGO
import { registerVideoFormatRoutes } from './video-routes.js';
import { registerAnimationFormatRoutes } from './animation-routes.js';
import { decodeImage } from './image-input.js';

function parseKind(v: unknown): MemoryKind | null {
  return v === 'fact' || v === 'preference' ? v : null;
}

/** 从 dataURL（data:&lt;mime&gt;;base64,&lt;...&gt;）或裸 base64 取出 {b64, mime}；解析不出 dataURL 时整串当裸 b64。 */
function pickImageB64(body: { dataUrl?: unknown; b64?: unknown; mime?: unknown }): { b64: string; mime: string } {
  let b64 = typeof body.b64 === 'string' ? body.b64 : '';
  let mime = typeof body.mime === 'string' ? body.mime : '';
  if (typeof body.dataUrl === 'string' && body.dataUrl) {
    const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(body.dataUrl);
    if (m) {
      mime = mime || m[1];
      b64 = m[2];
    } else if (!b64) {
      b64 = body.dataUrl; // 容错：纯 base64 串塞进了 dataUrl 字段
    }
  }
  return { b64, mime };
}

/** 由 MIME 取 LOGO 落盘扩展名（白名单，默认 png）。 */
function logoExtFromMime(mime: string): string {
  if (/png/i.test(mime)) return 'png';
  if (/jpe?g/i.test(mime)) return 'jpg';
  if (/webp/i.test(mime)) return 'webp';
  if (/svg/i.test(mime)) return 'svg';
  return 'png';
}

/**
 * 长期记忆管理（范式六"透明可干预可撤销" / 06 篇 §2.2 / 权限 memory）：
 * 让用户**看见并掌控** AI 记住了关于自己的什么——查看 / 手动新增 / 编辑 / 删除 / 清空。
 * ⑧ 按「当前角色的工作区」隔离（a.workspaceKey）：每个角色独立记忆；默认角色＝既有数据。
 * 模块E §7.1：品牌风格（LOGO + 设计风格 + 来源水印）亦挂在记忆下、按工作区隔离，故 GET/PUT/上传 LOGO 三口收在本路由。
 * media 为可选注入：上传 LOGO 需要它落盘（缺省时该口返回 503，其余记忆能力不受影响）。
 * modelStore 为可选注入：PRD §4.3「AI 看 LOGO 自动生成品牌风格」需要它按当前角色解析出模型回退链（缺省时该口返回 503）。
 */
export function createMemoryRouter(
  memory: MemoryStore,
  media?: MediaStore,
  modelStore?: ModelStore,
  // 记忆整并（2026-09-21）：用该账号自己的模型链把意思相同的几条合成一条（bootstrap 接线）；缺省→ /consolidate 503 如实说。
  consolidate?: (workspaceKey: string, username: string) => Promise<ConsolidateReport>,
): Router {
  const r = Router();

  // 查看：列出当前用户的事实 + 偏好。
  r.get('/', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json(memory.list(a.workspaceKey));
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 模块D §6.3·记忆导入导出（四步，与技能/知识对齐）。静态路径，注册在动态 /:kind/:at 之前，路径不冲突。
  // ════════════════════════════════════════════════════════════════════════════

  // ① 一键批量导出：把当前工作区的全部记忆（事实/偏好/画像）导成「固定格式记忆包」（前端据此触发下载）。
  r.get('/export', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json(memory.exportAll(a.workspaceKey));
  });
  // ② 选择性导出：传记忆项 ref 列表（fact:<at>/preference:<at>/profile）→ 只导出所选项。
  r.post('/export-selected', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const raw = (req.body as { ids?: unknown })?.ids;
    const ids = Array.isArray(raw) ? (raw.filter((x) => typeof x === 'string') as string[]) : [];
    res.json(memory.exportMany(a.workspaceKey, ids));
  });
  // ③ 导入预扫描（dry-run）：吃记忆包 → 只读分类（全新/相同自动略过/画像冲突/非法），回冲突清单供前端裁决。绝不改库。
  r.post('/import/preview', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown };
    if (body.kind !== MEMORY_PKG_KIND) {
      res.status(400).json({ error: '这不是记忆包文件（格式不符），请选择由「批量导出」导出的记忆包' });
      return;
    }
    res.json(memory.previewImport(a.workspaceKey, body.items));
  });
  // ④ 一键批量导入：吃记忆包 → 校验是记忆包 → 按裁决批量并入（离散条目追加去重、画像单值按 覆盖/保留）。
  r.post('/import', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown; resolution?: unknown };
    if (body.kind !== MEMORY_PKG_KIND) {
      res.status(400).json({ error: '这不是记忆包文件（格式不符），请选择由「批量导出」导出的记忆包' });
      return;
    }
    const resolution = parseResolution(body.resolution);
    const result = memory.importWithResolution(a.workspaceKey, body.items, resolution);
    res.json({ ok: true, result, list: memory.list(a.workspaceKey) });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 记忆二·召回方式（角色级开关，升级需求·开发文档第三章「记忆二」）：读/设本角色「关键词 / 语义 / 融合」召回。
  //   默认 keyword（零回归）；semantic/hybrid 靠随包本地固定嵌入(bge-small-zh)，与用户所选对话模型解耦。静态单段路径，与 /:kind/:at 双段不冲突。
  // ════════════════════════════════════════════════════════════════════════════
  r.get('/recall-mode', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ mode: memory.getRecallMode(a.workspaceKey) });
  });
  r.put('/recall-mode', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const mode = (req.body as { mode?: unknown })?.mode;
    res.json({ ok: true, mode: memory.setRecallMode(a.workspaceKey, mode) });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 记忆三·会话后台自动提取开关（角色级，升级需求·开发文档第三章「记忆三」）：读/设本角色「后台兜底提取」。
  //   缺省开（2026-09-21 起；关掉显式落 false）；开着时由上层编排在会话停顿/每 N 轮时以异步后台任务
  //   回顾近段对话、用轻量模型抽取主流程遗漏的事实/偏好/反馈，去重后走 memory.add，严格不阻塞主对话。
  //   静态单段路径，注册在动态 /:kind/:at（双段）之前，绝不被其捕获。
  // ════════════════════════════════════════════════════════════════════════════
  r.get('/auto-extract', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ enabled: memory.getAutoExtract(a.workspaceKey) });
  });
  r.put('/auto-extract', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const enabled = (req.body as { enabled?: unknown })?.enabled;
    res.json({ ok: true, enabled: memory.setAutoExtract(a.workspaceKey, enabled) });
  });

  // 记忆六·严格遗忘：可见「已遗忘」态 + 主动遗忘。
  //   /forgotten、/forget 为单段静态路径，注册在动态 /:kind/:at（双段）之前，绝不被其捕获。
  r.get('/forgotten', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ items: memory.listForgotten(a.workspaceKey) });
  });
  // 据自然语言 query 确定性匹配并真删相关条目；返回真正删掉的正文（空＝没找到该忘的，绝不假装已忘）。
  r.post('/forget', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const query = (req.body as { query?: unknown })?.query;
    if (typeof query !== 'string' || !query.trim()) return res.status(400).json({ error: '缺少要忘记的内容' });
    res.json({ ok: true, removed: memory.forget(a.workspaceKey, query).removed });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 记忆·近义重复体检与清理（#432·帮用户挑出记忆页里已有的近义重复、逐条确认后再删）：
  //   #431 只拦住「新的」重复自动记，拦不了此前已积累的旧重复。这里另开一条**独立于确定性去重层**的检测路径——
  //   GET 只读体检、成组返回（**绝不删**）；POST 按用户**逐条勾选**的 kind+at 批量删（复用「已遗忘」墓碑·可核验·**绝不自动静默删**）。
  //   两条均为静态路径，注册在动态 /:kind/:at（双段）之前：'/near-duplicates' 单段、'/near-duplicates/remove' 双段但首段≠fact/preference，绝不被其捕获。
  // ════════════════════════════════════════════════════════════════════════════
  r.get('/near-duplicates', requireAuth, requirePermission('memory'), async (_req, res) => {
    const a = getAuth(res)!;
    res.json(await memory.findNearDuplicates(a.workspaceKey)); // 只读体检：成组返回疑似近义重复，绝不改库
  });
  r.post('/near-duplicates/remove', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const raw = (req.body as { targets?: unknown })?.targets;
    // 只认「用户勾选」传来的 {kind,at,text}，逐条归一：kind 必须是 fact/preference、at 必须是有限数，否则丢弃（绝不误删）；
    //   正文 text 可选、仅用于**同毫秒撞 at 时消歧**（删中用户真正勾的那条，绝不误删旁条），非字符串则不带（退回按 at 定位）。
    const targets = Array.isArray(raw)
      ? raw
          .map((t) => (t && typeof t === 'object' ? (t as { kind?: unknown; at?: unknown; text?: unknown }) : null))
          .map((t) => ({ kind: parseKind(t?.kind), at: Number(t?.at), text: typeof t?.text === 'string' ? t.text : undefined }))
          .filter((t): t is { kind: MemoryKind; at: number; text: string | undefined } => !!t.kind && Number.isFinite(t.at))
      : [];
    const removed = memory.removeMany(a.workspaceKey, targets).removed; // 只删勾选中的这几条，删掉进「已遗忘」
    res.json({ ok: true, removed, list: memory.list(a.workspaceKey) });
  });

  // ═════════════════════════════════════════════════════════════════
  // 记忆·归档与整并（优化清单第 5 条·2026-09-21·「记忆满了整并不淘汰」）：
  //   存储满 200 条不再删最旧的，溢出的进归档（GET /archived 可看、POST /archived/restore 可恢复、DELETE /archived/:at 才彻底删）；
  //   POST /consolidate 用用户自己的模型把意思相同的几条合成一条、原句归档（可恢复）。没接模型链（consolidate 缺省）→ 503 如实说。
  //   四条都是静态路径 / 首段≠fact|preference，注册在动态 /:kind/:at 之前不会被其捕获。
  // ═════════════════════════════════════════════════════════════════
  r.get('/archived', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ items: memory.withUser(a.workspaceKey, (u) => listArchived(u), false) });
  });
  r.post('/archived/restore', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { at?: unknown; text?: unknown };
    const at = Number(body.at);
    if (!Number.isFinite(at)) return res.status(400).json({ error: '缺少要恢复的条目' });
    const item = memory.withUser(a.workspaceKey, (u) => restoreArchived(u, at, typeof body.text === 'string' ? body.text : undefined));
    if (!item) return res.status(404).json({ error: '归档里没有这条（可能已恢复或已彻底删除）' });
    res.json({ ok: true, item, list: memory.list(a.workspaceKey) });
  });
  r.delete('/archived/:at', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const at = Number(req.params.at);
    if (!Number.isFinite(at)) return res.status(400).json({ error: '缺少要删除的条目' });
    const text = typeof req.query.text === 'string' ? req.query.text : undefined;
    const ok = memory.withUser(a.workspaceKey, (u) => purgeArchived(u, at, text));
    if (!ok) return res.status(404).json({ error: '归档里没有这条' });
    res.json({ ok: true });
  });
  r.post('/consolidate', requireAuth, requirePermission('memory'), async (_req, res) => {
    const a = getAuth(res)!;
    if (!consolidate) return res.status(503).json({ error: '整并需要接上模型链，这套环境没接（重启一次程序后再试）' });
    try {
      res.json(await consolidate(a.workspaceKey, a.username));
    } catch (e) {
      res.status(500).json({ error: '整并没能完成：' + ((e as Error).message || String(e)) });
    }
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 模块E §7.1/§7.2/§7.5/§11.2·品牌风格（本人本角色）：读 / 保存（含来源水印与开关）/ 上传 LOGO。
  //   静态路径，注册在动态 /:kind/:at 之前（'/brand-style' 单段、'/brand-style/logo' 双段，与 /:kind/:at 双段路径不冲突）。
  // ════════════════════════════════════════════════════════════════════════════

  // ════════════════════════════════════════════════════════════════════════════
  // 文档格式（2026-10-17 用户：记忆面板新增「文档格式」页签，可开关、可逐项改）。
  //   与品牌风格同一套手感：读回当前生效值 + 是否改过；PUT 部分更新（body.reset===true 回出厂）。
  // ════════════════════════════════════════════════════════════════════════════
  // 默认背景图（随包 seed 资产）：`<img>` 与 CSS 背景图都不带令牌，所以这条**不需要登录**——
  // 它只是一张模板底图，不含任何用户数据。读不到就 404，前端回落成「没有背景」。
  r.get('/doc-format/default-background', (_req, res) => {
    try {
      const buf = readFileSync(path.join(seedDir(), 'docformat', 'background.jpg'));
      res.type('image/jpeg').set('Cache-Control', 'public, max-age=86400').send(buf);
    } catch {
      res.status(404).end();
    }
  });

  // 默认封面图案（随包 seed 资产·模板封面中央那枚图形）：同上，不需要登录。
  r.get('/doc-format/default-cover', (_req, res) => {
    try {
      const buf = readFileSync(path.join(seedDir(), 'docformat', 'cover.png'));
      res.type('image/png').set('Cache-Control', 'public, max-age=86400').send(buf);
    } catch {
      res.status(404).end();
    }
  });

  r.get('/doc-format', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ format: memory.getDocFormat(a.workspaceKey), customized: memory.isDocFormatCustomized(a.workspaceKey) });
  });
  r.put('/doc-format', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { reset?: unknown; preset?: unknown; format?: unknown };
    if (body.reset === true) {
      res.json({ ok: true, format: memory.resetDocFormat(a.workspaceKey) });
      return;
    }
    // 一键套用「标准版式」（来自《示例机器人文档程序》：思源黑体 Light + Calibri、不倾斜、目录到二级）——
    // 预设值只存在后端一处（memory/docformat.ts），前端不抄一份，免得两边漂。
    if (body.preset === 'standard') {
      res.json({ ok: true, format: memory.setDocFormat(a.workspaceKey, { ...DOC_FORMAT_PRESET_STANDARD, enabled: true }) });
      return;
    }
    const patch = body.format && typeof body.format === 'object' ? body.format : body;
    // 打开总开关那一下：背景图/目录/封面页/页码/禁倾斜/写作风格一并按模板默认打开（之后单项开关照常可关）。
    res.json({ ok: true, format: memory.setDocFormat(a.workspaceKey, enableDocFormatDefaults(patch)) });
  });

  // 上传「文档格式」的整页背景图（2026-10-17）：落本人媒体目录、只存同源引用，并顺手把背景开关打开。
  // 只收 PNG / JPEG（Word 背景图只嵌这两种），上限 16MB；坏图/超限如实拒绝，绝不悄悄塞一张用不了的图。
  r.post('/doc-format/background', requireAuth, requirePermission('memory'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(503).json({ error: '媒体存储不可用，暂时无法上传背景图' });
      return;
    }
    const body = (req.body ?? {}) as { dataUrl?: unknown; b64?: unknown; mime?: unknown; name?: unknown };
    const { b64 } = pickImageB64(body);
    if (!b64) {
      res.status(400).json({ error: '缺少图片数据（dataUrl 或 b64）' });
      return;
    }
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) {
      res.status(400).json({ error: '图片数据为空' });
      return;
    }
    if (buf.length > 16 * 1024 * 1024) {
      res.status(400).json({ error: '背景图太大了（上限 16MB），换一张小一点的' });
      return;
    }
    const image = await decodeImage(buf);
    const isPng = image?.ext === 'png';
    const isJpg = image?.ext === 'jpg';
    if (!isPng && !isJpg) {
      res.status(400).json({ error: '背景图只支持 PNG / JPG' });
      return;
    }
    try {
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
      const url = media.saveFileB64(a.profileDir, b64, isPng ? 'png' : 'jpg', isPng ? 'image/png' : 'image/jpeg', name || '背景图');
      const format = memory.setDocFormat(a.workspaceKey, {
        background: { enabled: true, image: { url, ...(name ? { name } : {}) }, removed: false },
      });
      res.json({ ok: true, format });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  // 上传「文档格式」的封面 LOGO：只换中央图案，不改变封面页开关；移除后由引擎回退到页眉 LOGO。
  r.post('/doc-format/cover-logo', requireAuth, requirePermission('memory'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(503).json({ error: '媒体存储不可用，暂时无法上传封面 LOGO' });
      return;
    }
    const body = (req.body ?? {}) as { dataUrl?: unknown; b64?: unknown; mime?: unknown; name?: unknown };
    const { b64 } = pickImageB64(body);
    if (!b64) {
      res.status(400).json({ error: '缺少图片数据（dataUrl 或 b64）' });
      return;
    }
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) {
      res.status(400).json({ error: '图片数据为空' });
      return;
    }
    if (buf.length > 16 * 1024 * 1024) {
      res.status(400).json({ error: '封面 LOGO 太大了（上限 16MB），换一张小一点的' });
      return;
    }
    const image = await decodeImage(buf);
    const isPng = image?.ext === 'png';
    const isJpg = image?.ext === 'jpg';
    if (!isPng && !isJpg) {
      res.status(400).json({ error: '封面 LOGO 只支持 PNG / JPG' });
      return;
    }
    try {
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
      const url = media.saveFileB64(a.profileDir, b64, isPng ? 'png' : 'jpg', isPng ? 'image/png' : 'image/jpeg', name || '封面 LOGO');
      const format = memory.setDocFormat(a.workspaceKey, {
        cover: { image: { url, ...(name ? { name } : {}) } },
      });
      res.json({ ok: true, format });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  // PPT 格式（两套风格 + 各自 LOGO）：三条路由在独立小模块里，避免这份文件继续膨胀。
  registerPptFormatRoutes(r, { memory, media, pickImageB64 });
  registerVideoFormatRoutes(r, { memory, media, pickImageB64 });
  registerAnimationFormatRoutes(r, { memory, media });

  // 读取当前生效的品牌风格（未定制过 → 出厂默认 seed/brand-style.json）。customized＝是否已定制过
  // （已落盘 brandStyle）；前端据此决定记忆·选择性导出里是否列出「品牌风格」一项（§6.3 包含品牌风格配置）。
  r.get('/brand-style', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ style: memory.getBrandStyle(a.workspaceKey), customized: memory.isBrandStyleCustomized(a.workspaceKey) });
  });
  // 保存品牌风格：body.reset===true → 重置为出厂默认；否则把 body.style（整体）或 body 自身（部分字段）当补丁合并落盘。
  r.put('/brand-style', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { reset?: unknown; style?: unknown };
    if (body.reset === true) {
      res.json({ ok: true, style: memory.resetBrandStyle(a.workspaceKey) });
      return;
    }
    const patch = body.style && typeof body.style === 'object' ? body.style : body;
    res.json({ ok: true, style: memory.setBrandStyle(a.workspaceKey, patch) });
  });
  // 上传 LOGO：落盘到本人媒体目录（只存同源引用进品牌风格），默认追加；replaceFirst===true 时替换首项。
  // 非 PNG/无透明 → warning，绝不拒绝上传。
  r.post('/brand-style/logo', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(503).json({ error: '媒体存储不可用，暂时无法上传 LOGO' });
      return;
    }
    const body = (req.body ?? {}) as { dataUrl?: unknown; b64?: unknown; mime?: unknown; name?: unknown; scene?: unknown; replaceFirst?: unknown };
    const { b64, mime } = pickImageB64(body);
    if (!b64) {
      res.status(400).json({ error: '缺少图片数据（dataUrl 或 b64）' });
      return;
    }
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) {
      res.status(400).json({ error: '图片数据为空' });
      return;
    }
    const warning = brandLogoWarning(buf); // §7.1 温和提醒（不拦截）
    const name = typeof body.name === 'string' ? body.name : '';
    const scene = typeof body.scene === 'string' ? body.scene : '';
    try {
      // 文件落「本人媒体目录」(a.profileDir，与其它媒体一致)；品牌风格本体存「本角色工作区」(a.workspaceKey)。
      const url = media.saveFileB64(a.profileDir, b64, logoExtFromMime(mime), mime || 'image/png', name);
      const logo: BrandLogo = { url };
      if (name) logo.name = name;
      if (scene) logo.scene = scene;
      if (warning) logo.warning = warning;
      const style = memory.addBrandLogo(a.workspaceKey, logo, body.replaceFirst === true);
      res.json({ ok: true, style, ...(warning ? { warning } : {}) });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  // AI 看 LOGO 自动生成品牌风格建议（PRD §4.3「上传 LOGO 后，系统调大模型据 LOGO 自动生成配色/字体/设计守则/
  //   禁用项，生成后也可人工再编辑」）。用「当前角色」所选对话模型的看图能力（与出图/出稿同一回退链，buildProviders
  //   按 workspaceKey 解析，与 chat 一致）。**只回建议、绝不自动落盘**——前端填回编辑后再走 PUT 保存（透明可干预）。
  //   入参：body 直接给图片（dataUrl / b64+mime），或给已上传 LOGO 的同源引用 logoUrl（从媒体目录读回字节）。
  r.post('/brand-style/analyze-logo', requireAuth, requirePermission('memory'), async (req, res) => {
    const a = getAuth(res)!;
    if (!modelStore) {
      res.status(503).json({ error: 'AI 生成暂不可用' });
      return;
    }
    const body = (req.body ?? {}) as { dataUrl?: unknown; b64?: unknown; mime?: unknown; logoUrl?: unknown };
    let { b64, mime } = pickImageB64(body);
    // 没直接给图片字节、但给了已上传 LOGO 的同源引用 → 从媒体目录读出字节（复用 resolveBrandStyle 同款解析）。
    if (!b64 && typeof body.logoUrl === 'string' && body.logoUrl.startsWith('/api/media/') && media) {
      try {
        // 只认本人专属目录或无撞名的合法角色媒体段（与下载闸同一属主口径）
        const p = requireOwnedMediaUrl(media, body.logoUrl, mediaAccessFromAuth(media, a));
        if (p) {
          const buf = readFileSync(p);
          if (buf.length && buf.length <= 5_000_000) b64 = buf.toString('base64');
        }
      } catch {
        /* 读盘失败 → 下面统一按"缺图片"报错 */
      }
    }
    if (!b64) {
      res.status(400).json({ error: '缺少 LOGO 图片（dataUrl / b64 或 logoUrl）' });
      return;
    }
    // 与 chat 一致：模型配置按「当前角色工作区」解析（每个角色可有各自模型），故传 a.workspaceKey。
    const providers = buildProviders(modelStore, a.workspaceKey);
    if (!providers.length) {
      res.status(400).json({ error: '还没有可用模型——请先在「模型」里配置，或手动填写品牌风格' });
      return;
    }
    const result = await runEngineBrandAnalyze(
      { providers, logo: { b64, mime: mime || 'image/png' } },
      { timeoutMs: 120000 },
    );
    if (result.error || !result.data) {
      res.status(502).json({ error: result.error || 'AI 没能生成建议，请稍后重试或手动填写' });
      return;
    }
    res.json({ ok: true, suggestion: result.data });
  });

  // 手动新增一条（用户主动让 AI 记住某事/某偏好）。
  r.post('/', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { kind?: unknown; text?: unknown; validity?: unknown; topic?: unknown; validUntil?: unknown };
    const kind = parseKind(body.kind);
    const text = typeof body.text === 'string' ? body.text : '';
    if (!kind || !text.trim()) {
      res.status(400).json({ error: '缺少 kind(fact/preference) 或 text' });
      return;
    }
    // 2026-09-21：手动新增也能带时效（不带＝长期，与以前一字不差）
    const ok = memory.add(a.workspaceKey, kind, text, false, { validity: body.validity, topic: body.topic, validUntil: body.validUntil });
    res.json({ ok, list: memory.list(a.workspaceKey) });
  });
  // 改一条记忆的时效（2026-09-21·用户「不能张冠李戴」）：长期 / 一事一议（带话题）/ 有时限（带到期）。
  //   有时限的到期认不出、一事一议没话题 → 404 不改（绝不编日期、绝不让条目进不了任何一轮）。text 同 important：同毫秒撞 at 时消歧。
  r.post('/:kind/:at/validity', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const kind = parseKind(req.params.kind);
    const at = Number(req.params.at);
    const body = (req.body ?? {}) as { validity?: unknown; topic?: unknown; validUntil?: unknown; text?: unknown };
    if (!kind || !Number.isFinite(at)) {
      res.status(400).json({ error: '参数错误' });
      return;
    }
    const ok = memory.setValidity(a.workspaceKey, kind, at, { validity: body.validity, topic: body.topic, validUntil: body.validUntil }, typeof body.text === 'string' ? body.text : undefined);
    res.status(ok ? 200 : 404).json({ ok, list: memory.list(a.workspaceKey) });
  });
  // 旧记忆按时效整理一遍（2026-09-21）：确定性、只标不删、只动还没定过时效的条目；返回改了哪几条给人扫一眼。
  r.post('/reclassify', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    const changed = memory.reclassify(a.workspaceKey);
    res.json({ ok: true, changed, list: memory.list(a.workspaceKey) });
  });

  // 用户画像（滚动摘要，§2.2/2.7 自我进化产物）：查看走 GET /(list 已含 profile)；此处允许用户手动编辑/清空。
  r.put('/profile', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const text = typeof (req.body as { text?: unknown })?.text === 'string' ? (req.body as { text: string }).text : '';
    const profile = memory.setProfile(a.workspaceKey, text);
    res.json({ ok: true, profile, list: memory.list(a.workspaceKey) });
  });

  // 编辑一条（按 kind + at 定位）。prevText＝这条**改动前**的原正文，仅用于**同毫秒撞 at 时消歧**（改中用户真正点的那条，非旁条）；缺省退回按 at 首个（向后兼容）。
  r.put('/:kind/:at', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const kind = parseKind(req.params.kind);
    const at = Number(req.params.at);
    const body = (req.body ?? {}) as { text?: unknown; prevText?: unknown };
    const text = typeof body.text === 'string' ? body.text : '';
    const prevText = typeof body.prevText === 'string' ? body.prevText : undefined;
    if (!kind || !Number.isFinite(at)) {
      res.status(400).json({ error: '参数错误' });
      return;
    }
    const ok = memory.update(a.workspaceKey, kind, at, text, prevText);
    res.status(ok ? 200 : 404).json({ ok, list: memory.list(a.workspaceKey) });
  });

  // 手动标记/取消"重要"（范式六·可干预：用户也能定哪条优先保留与注入）。text＝该条正文，仅用于**同毫秒撞 at 时消歧**（标中用户真正点的那条）；缺省退回按 at 首个（向后兼容）。
  r.post('/:kind/:at/important', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const kind = parseKind(req.params.kind);
    const at = Number(req.params.at);
    const body = (req.body ?? {}) as { important?: unknown; text?: unknown };
    const important = !!body.important;
    const text = typeof body.text === 'string' ? body.text : undefined;
    if (!kind || !Number.isFinite(at)) {
      res.status(400).json({ error: '参数错误' });
      return;
    }
    const ok = memory.setImportant(a.workspaceKey, kind, at, important, text);
    res.status(ok ? 200 : 404).json({ ok, list: memory.list(a.workspaceKey) });
  });

  // 删除一条（按 kind + at 定位）。?text＝该条正文（DELETE 无 body，走 query），仅用于**同毫秒撞 at 时消歧**（删中用户真正点的那条，绝不误删旁条）；缺省退回按 at 首个（向后兼容）。
  r.delete('/:kind/:at', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const kind = parseKind(req.params.kind);
    const at = Number(req.params.at);
    const text = typeof req.query.text === 'string' ? req.query.text : undefined;
    if (!kind || !Number.isFinite(at)) {
      res.status(400).json({ error: '参数错误' });
      return;
    }
    const ok = memory.remove(a.workspaceKey, kind, at, text);
    res.status(ok ? 200 : 404).json({ ok, list: memory.list(a.workspaceKey) });
  });

  // 清空（可选 ?kind=fact|preference，不给则两类全清）——危险动作，前端会先弹确认。
  r.delete('/', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const kind = parseKind(req.query.kind);
    const n = memory.clear(a.workspaceKey, kind ?? undefined);
    res.json({ ok: true, cleared: n, list: memory.list(a.workspaceKey) });
  });

  return r;
}
