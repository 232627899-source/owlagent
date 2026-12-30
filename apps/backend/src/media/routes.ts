import fs from 'node:fs';
import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { MediaStore } from './store.js';
import { MediaStorageError } from './storage.js';
import { mediaAccessFromAuth, resolveMediaUrl } from './access.js';
import { preprocessMedia } from './media-preprocess.js';
import { capabilities } from './local-multimodal.js';

/**
 * 媒体上传：把一张 base64 图片落到当前用户的硬盘目录，返回同源相对 URL。
 * 用于把"历史遗留在浏览器本地库里的大图"迁移到硬盘——本地库只留小链接，写入才稳。
 */
export function createMediaRouter(media: MediaStore): Router {
  const r = Router();

  /**
   * 媒体流水线能力探测（前端开机问一次，据此决定是否放出音视频入口、怎么提示降级）。
   * 旧后端没这接口 → 前端拿到 404 → 当流水线不可用、保持现状（优雅降级）。
   */
  r.get('/capabilities', requireAuth, requirePermission('chat'), async (_req, res) => {
    const caps = await capabilities();
    res.json({ pipeline: true, sourceUploads: true, ...caps });
  });
  /**
   * 删除本人的若干产物（我的交付物面板「批量删除」）：body { urls: string[] }，只删属于自己的、存在的文件。
   * 逐个走 MediaStore.deleteByUrl（安全三关：用户段属主 + 类型白名单 + basename 防穿越/拒旁车），越权/非法一律跳过。
   * 幂等：已不在的算成功。返回 { ok, deleted, failed:[越权或非法的 URL] }，让前端据实反馈。
   */
  r.post('/delete', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const urls = ((req.body ?? {}) as { urls?: unknown }).urls;
    if (!Array.isArray(urls)) {
      res.status(400).json({ ok: false, error: '缺少要删除的文件列表（urls）' });
      return;
    }
    let deleted = 0;
    const failed: string[] = [];
    for (const raw of urls) {
      const url = typeof raw === 'string' ? raw : '';
      if (!url) {
        continue;
      }
      try {
        const r2 = media.deleteByUrl(a.profileDir, url);
        if (!r2.ok) failed.push(url);
        else if (r2.deleted) deleted++;
      } catch {
        failed.push(url);
      }
    }
    res.json({ ok: true, deleted, failed });
  });
  r.post('/upload', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const dataUrl = String((req.body as { dataUrl?: string })?.dataUrl || '');
    const m = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
    if (!m) {
      res.status(400).json({ error: '无效图片数据' });
      return;
    }
    try {
      res.json({ url: media.save(a.profileDir, m[2], m[1]) });
    } catch (e) {
      if (e instanceof MediaStorageError) res.status(503).json(e.body());
      else res.status(500).json({ error: (e as Error).message });
    }
  });

  /**
   * 大文件流式上传（音视频等）：请求体即原始文件字节，**边收边写盘、不进内存**——绕开聊天 JSON 体积上限。
   * 文件名/类型走 query（?name=&type=）。返回同源相对 URL（磁盘绝对路径留服务端、不外发）。
   * 用于"视频分析"等场景：大视频先落盘，再由服务端按路径交本地多模态服务处理。
   */
  r.post('/upload-stream', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    const type =
      (typeof req.query.type === 'string' && req.query.type) ||
      (req.headers['content-type'] && req.headers['content-type'] !== 'application/octet-stream'
        ? String(req.headers['content-type'])
        : '');
    try {
      const out = await media.saveStream(a.profileDir, req, { name, mime: type });
      res.json({ ok: true, url: out.url, name, bytes: out.bytes, category: out.category });
    } catch (e) {
      // 超限/落盘失败：413（体积）或 500，给出人话原因。
      if (e instanceof MediaStorageError) {
        res.status(503).json(e.body());
        return;
      }
      const msg = (e as Error).message || '上传失败';
      res.status(/超过上限/.test(msg) ? 413 : 500).json({ ok: false, error: msg });
    }
  });

  /**
   * 媒体自动预处理（篇20 二/五）：把已上传的音视频转成"字幕"文字（识图统一走对话层在线/Ollama 视觉模型）。
   * SSE 流：边跑边发进度（提取音频/转写），末条 `{type:"result", subtitle, notes, ok}`。
   * 仅处理"受管区内且属主合法"的文件（media/access 先验属主再做路径反解）；缺服务/包均优雅降级、不报错。
   */
  r.post('/preprocess', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { url?: string; type?: string };
    // 预处理只处理本人及合法角色目录；本机/管理员身份不在此入口放大源文件范围。
    const access = mediaAccessFromAuth(media, a);
    const scoped = { ...access, publicMode: true, role: 'user' as const };
    const resolved = resolveMediaUrl(media, String(body.url || ''), scoped);
    if (resolved.kind === 'denied') {
      res.status(403).json({ ok: false, error: '只能处理自己上传的媒体文件' });
      return;
    }
    if (resolved.kind !== 'ok') {
      res.status(400).json({ ok: false, error: '找不到该媒体文件（或路径不合法）' });
      return;
    }
    const diskPath = resolved.path;
    // 媒体类型：前端可显式传 type；否则按 URL 的类型子目录推断。
    let mime = body.type || '';
    if (!mime) {
      const url = String(body.url || '');
      mime = /\/video\//.test(url)
        ? 'video/*'
        : /\/audio\//.test(url)
          ? 'audio/*'
          : /\/images\//.test(url)
            ? 'image/*'
            : '';
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (obj: unknown): void => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };
    let preprocessOk = false;
    try {
      const result = await preprocessMedia(diskPath, mime, media.scratchDir(a.profileDir), (text) =>
        send({ type: 'status', text }),
      );
      // ★ 只认「处理完整」(done) 才算成功（BUG-30）：降级/没转成/被取消（done:false）一律不算——
      //   服务没起、包装、转写全失败时 result 照样正常返回（ok:false），绝不能当成功把源删了。
      preprocessOk = !!result.done;
      send({ type: 'result', ...result });
    } catch (e) {
      send({ type: 'error', error: (e as Error).message });
    } finally {
      // 用完即删源「音视频」：它只为这次预处理而上传，几个 G 不该一直占盘（篇20 中间产物留存治理）。
      // ★ 但只在**处理完整**后删（BUG-30）：失败/降级/中断删源=几个 G 白传还得重传——留源，用户点重试直接用。
      // 图片不删——它可能还作为普通图片附件被引用。
      if (preprocessOk && (mime.startsWith('video/') || mime.startsWith('audio/'))) {
        try {
          fs.unlinkSync(diskPath);
        } catch {
          /* 已删/不存在，忽略 */
        }
      }
    }
    send({ type: 'end' });
    res.end();
  });
  return r;
}
