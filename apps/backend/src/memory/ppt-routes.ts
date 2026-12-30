/**
 * PPT 格式路由（2026-10-22 用户）：记忆面板「PPT 格式」页签——两套风格（浅色/深色），各自上传一份 LOGO。
 *
 * 走独立小模块而不是继续往 routes.ts 里塞：那份文件已经很大，而这一族只有三条路由（读 / 存 / 传 LOGO），
 * 与「文档格式」「品牌风格」同一套手感（GET 读当前 + customized；PUT 部分更新、reset 回出厂）。
 */
import type { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { MemoryStore } from './store.js';
import type { MediaStore } from '../media/store.js';
import { decodeImage } from './image-input.js';

export interface PptFormatRouteDeps {
  memory: MemoryStore;
  media?: MediaStore;
  /** 复用 routes.ts 里的 dataURL/裸 base64 解析（同一套口径，别各写一份）。 */
  pickImageB64: (body: { dataUrl?: unknown; b64?: unknown; mime?: unknown }) => { b64: string; mime: string };
}

export function registerPptFormatRoutes(r: Router, deps: PptFormatRouteDeps): void {
  const { memory, media, pickImageB64 } = deps;

  r.get('/ppt-format', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ format: memory.getPptFormat(a.workspaceKey), customized: memory.isPptFormatCustomized(a.workspaceKey) });
  });

  r.put('/ppt-format', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { reset?: unknown; format?: unknown };
    if (body.reset === true) {
      res.json({ ok: true, format: memory.resetPptFormat(a.workspaceKey) });
      return;
    }
    const patch = body.format && typeof body.format === 'object' ? body.format : body;
    res.json({ ok: true, format: memory.setPptFormat(a.workspaceKey, patch) });
  });

  // 上传某一套风格的 LOGO：theme=light|dark；落本人媒体目录、只存同源引用。
  // 只收 PNG/JPG/WebP（PNG 透明底在深色皮肤上效果最好），上限 8MB；坏图如实拒绝，绝不悄悄塞一张用不了的。
  r.post('/ppt-format/logo', requireAuth, requirePermission('memory'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(503).json({ error: '媒体存储不可用，暂时无法上传 LOGO' });
      return;
    }
    const body = (req.body ?? {}) as { theme?: unknown; dataUrl?: unknown; b64?: unknown; mime?: unknown; name?: unknown };
    const theme = String(body.theme ?? '').trim().toLowerCase();
    if (theme !== 'light' && theme !== 'dark') {
      res.status(400).json({ error: 'theme 必须是 light 或 dark' });
      return;
    }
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
    if (buf.length > 8 * 1024 * 1024) {
      res.status(400).json({ error: 'LOGO 太大了（上限 8MB），换一张小一点的' });
      return;
    }
    const image = await decodeImage(buf);
    const isPng = image?.ext === 'png';
    const isJpg = image?.ext === 'jpg';
    const isWebp = image?.ext === 'webp';
    if (!isPng && !isJpg && !isWebp) {
      res.status(400).json({ error: 'LOGO 只支持 PNG / JPG / WebP（PNG 透明底效果最好）' });
      return;
    }
    try {
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
      const ext = isPng ? 'png' : isJpg ? 'jpg' : 'webp';
      const logoMime = isPng ? 'image/png' : isJpg ? 'image/jpeg' : 'image/webp';
      const url = media.saveFileB64(a.profileDir, b64, ext, logoMime, name || 'PPT LOGO');
      const logo = name ? { url, name } : { url };
      const patch = theme === 'light' ? { light: { logo } } : { dark: { logo } };
      res.json({ ok: true, format: memory.setPptFormat(a.workspaceKey, patch) });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
}