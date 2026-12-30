import type { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { MemoryStore } from './store.js';
import type { MediaStore } from '../media/store.js';
import { decodeImage } from './image-input.js';

export interface VideoFormatRouteDeps {
  memory: MemoryStore;
  media?: MediaStore;
  pickImageB64: (body: { dataUrl?: unknown; b64?: unknown; mime?: unknown }) => { b64: string; mime: string };
}

export function registerVideoFormatRoutes(r: Router, deps: VideoFormatRouteDeps): void {
  const { memory, media, pickImageB64 } = deps;

  r.get('/video-format', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({ format: memory.getVideoFormat(a.workspaceKey), customized: memory.isVideoFormatCustomized(a.workspaceKey) });
  });

  r.put('/video-format', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { reset?: unknown; format?: unknown };
    if (body.reset === true) {
      res.json({ ok: true, format: memory.resetVideoFormat(a.workspaceKey) });
      return;
    }
    const patch = body.format && typeof body.format === 'object' ? body.format : body;
    res.json({ ok: true, format: memory.setVideoFormat(a.workspaceKey, patch) });
  });

  r.post('/video-format/logo', requireAuth, requirePermission('memory'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(503).json({ error: '媒体存储不可用，暂时无法上传 LOGO' });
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
      const url = media.saveFileB64(a.profileDir, b64, ext, logoMime, name || '视频默认 LOGO');
      const logo = name ? { url, name } : { url };
      res.json({ ok: true, format: memory.setVideoFormat(a.workspaceKey, { logo, logoEnabled: true }) });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
}
