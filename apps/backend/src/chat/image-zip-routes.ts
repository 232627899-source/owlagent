/**
 * 批量图片打包路由（2026-08-30 真机痛点收口）：做 100~281 张海报的任务，交付只能一张张下载——
 * 「打包成 zip」把勾选的图在服务端打成一个有序命名的压缩包（落媒体库＝随时可再下、可转发），
 * 可选直接「打包发微信」（微信单文件 ≤25MB，超了如实说、绝不硬塞）。
 *
 * 与前端图墙的「批量下载」分工：前端批量下载＝浏览器侧直落文件夹/前端打 zip（拿走即走）；
 * 本路由＝**服务端**产物化打包（zip 成为一份正式交付物·可再下载·可发微信·不依赖浏览器能力）。
 */
import { Router } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import { zipFileListToChunks } from '../core/zip.js';
import type { MediaStore } from '../media/store.js';

const log = createLogger('chat-image-zip');

/** 单次最多打包多少张（防误传全量 URL 清单把后端打挂；281 张的真实批量远在此内）。 */
const MAX_IMAGES = 500;
/** 微信单文件上限（与 wechat-gateway sendProducts 的口径一致）：超过就如实告知、绝不硬塞。 */
const WECHAT_FILE_LIMIT = 25 * 1024 * 1024;

interface WechatPusher {
  sendProductToWechat(username: string, kind: 'image' | 'file', buf: Buffer, fileName: string): Promise<{ ok: boolean; error?: string }>;
}

export function createImageZipRouter(media: MediaStore | undefined, wechatGateway: WechatPusher | undefined): Router {
  const r = Router();

  r.post('/images-zip', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { urls?: unknown; sendWechat?: boolean };
    const urls = Array.isArray(body.urls) ? body.urls.filter((u): u is string => typeof u === 'string' && !!u) : [];
    const sendWechat = body.sendWechat === true;
    if (!media) return res.status(500).json({ error: '当前环境没有媒体服务' });
    if (!urls.length) return res.status(400).json({ error: '没有勾选任何图片' });
    if (urls.length > MAX_IMAGES) return res.status(400).json({ error: `一次最多打包 ${MAX_IMAGES} 张，请分批` });

    // 逐张同源 URL → 磁盘路径（只认本人目录·resolveByUrl 内置越权闸）；解析不到的跳过并如实计数。
    const seen = new Set<string>();
    const entries: Array<{ name: string; abs: string }> = [];
    let missing = 0;
    for (const url of urls) {
      let r2: { diskPath: string; fileName: string } | null = null;
      try {
        r2 = media.resolveByUrl(a.profileDir, url);
      } catch {
        r2 = null;
      }
      if (!r2 || seen.has(r2.diskPath)) {
        if (!r2) missing++;
        continue;
      }
      seen.add(r2.diskPath);
      const ext = (path.extname(r2.diskPath).toLowerCase().match(/[a-z0-9]+/)?.[0]) || 'png';
      entries.push({ name: `海报-${String(entries.length + 1).padStart(3, '0')}.${ext}`, abs: r2.diskPath });
    }
    if (!entries.length) return res.status(404).json({ error: '这些图片都找不到了（可能已过期），请刷新后重试' });

    // 服务端流式打 zip 到临时文件（storedOnly：jpg/png 压不动、省 CPU；全程不进内存）→ 收进媒体库成正式交付物。
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-imgzip-'));
    const stamp = new Date();
    const p2 = (n: number) => String(n).padStart(2, '0');
    const zipBase = `OwlAgent-图片打包-${stamp.getFullYear()}${p2(stamp.getMonth() + 1)}${p2(stamp.getDate())}-${p2(stamp.getHours())}${p2(stamp.getMinutes())}`;
    const tmpZip = path.join(tmpDir, zipBase + '.zip');
    let zipUrl = '';
    let zipBytes = 0;
    try {
      const out = fs.openSync(tmpZip, 'w');
      try {
        const meta = await zipFileListToChunks(entries, (b) => {
          let off = 0;
          while (off < b.length) off += fs.writeSync(out, b, off, b.length - off); // 短写补齐，绝不丢字节
        }, { storedOnly: true });
        zipBytes = meta.totalBytes;
      } finally {
        fs.closeSync(out);
      }
      zipUrl = media.saveFileFromPath(a.profileDir, tmpZip, 'zip', 'application/zip', zipBase);
    } catch (e) {
      log.warn('图片打包失败：' + (e as Error).message);
      return res.status(500).json({ error: '打包没成功：' + (e as Error).message });
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* 临时目录清理失败不影响主流程 */
      }
    }

    // 可选：直接打包发微信（≤25MB 才发得动；超了如实说、zip 已在网页可下载）。
    let wechat: { ok: boolean; message: string } | undefined;
    if (sendWechat) {
      if (!wechatGateway) {
        wechat = { ok: false, message: '当前环境没有接入微信通道，请先在「外部通道」里扫码登录微信' };
      } else if (zipBytes > WECHAT_FILE_LIMIT) {
        wechat = { ok: false, message: `压缩包有 ${(zipBytes / 1024 / 1024).toFixed(0)} MB，超过微信单文件 25MB 上限发不出去——已生成下载卡片，请从网页下载或分批发` };
      } else {
        try {
          const zipPath = media.resolveByUrl(a.profileDir, zipUrl)?.diskPath;
          if (!zipPath) throw new Error('压缩包落库后找不到了');
          const buf = fs.readFileSync(zipPath);
          const sent = await wechatGateway.sendProductToWechat(a.workspaceKey, 'file', buf, `${zipBase}.zip`);
          wechat = sent.ok
            ? { ok: true, message: `已把 ${entries.length} 张图打成的压缩包发到你的微信` }
            : { ok: false, message: `微信发送失败：${sent.error || '未知原因'}——压缩包已生成，可从网页下载` };
        } catch (e) {
          wechat = { ok: false, message: `微信发送失败：${(e as Error).message}——压缩包已生成，可从网页下载` };
        }
      }
    }

    log.info(`图片打包：${entries.length} 张（${(zipBytes / 1024 / 1024).toFixed(1)} MB）→ ${zipUrl}${wechat ? ` 发微信${wechat.ok ? '成功' : '失败'}` : ''}`);
    res.json({
      ok: true,
      url: zipUrl,
      name: `${zipBase}.zip`,
      count: entries.length,
      missing,
      bytes: zipBytes,
      wechat,
    });
  });

  return r;
}
