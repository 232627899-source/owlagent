import { Router, type Response } from 'express';
import { runEngineOnce } from '../core/engine-once.js';
import { withCreativeSlot, GateAbortedError } from '../core/fair-gate.js';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import type { ModelStore } from '../models/store.js';
import type { MemoryStore } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { resolveBrandStyle } from './brand-style.js';
import { resolveImageGen } from './mediaresolve.js';

const log = createLogger('image-routes');

function imageMime(raw: unknown): string | undefined {
  if (raw == null || raw === '') return 'image/png';
  if (typeof raw !== 'string') return;
  const mime = raw.trim().toLowerCase();
  return /^image\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(mime) ? mime : undefined;
}

type ImageRequest = { prompt: string; size?: unknown; image?: { b64: string; mime: string } };

export function createImageRouter(store: ModelStore, memory: MemoryStore, media: MediaStore | undefined): Router {
  const r = Router();

  async function sendImage(cmd: 'image' | 'image-edit', res: Response, request: ImageRequest) {
    const { username: owner, workspaceKey } = getAuth(res)!;
    const label = cmd === 'image' ? '生图' : '改图';
    const connection = resolveImageGen(store, workspaceKey);
    if (!connection) {
      res.status(400).json({ error: '请打开左下角的「模型配置」，选择支持' + label + '的图像模型。' });
      return;
    }
    const { type, baseURL, apiKey, model, userParams } = connection;
    const payload = {
      type, baseURL, apiKey, model, userParams, prompt: request.prompt,
      size: typeof request.size === 'string' ? request.size : '',
      image: request.image, brandStyle: resolveBrandStyle(memory, media, workspaceKey),
    };
    let image: string | undefined;
    try {
      const result = await withCreativeSlot('image', owner, () => runEngineOnce({
        args: [cmd], payload, client: res, label, timeoutMs: 20 * 60_000, fallbackError: label + '失败',
        onEvent(ev) {
          if (ev.type !== 'image' || !Array.isArray(ev.images)) return;
          const im = ev.images[0];
          if (typeof im?.b64 === 'string' && im.b64) {
            const mime = imageMime(im.mime);
            if (mime) image = 'data:' + mime + ';base64,' + im.b64;
          } else if (typeof im?.url === 'string' && im.url) image = im.url;
        },
        pick: () => image,
      }), res);
      if (!res.destroyed) res.json({ image: result });
    } catch (e) {
      if (e instanceof GateAbortedError || res.destroyed) return;
      log.warn(label + '引擎没有返回可用图片');
      res.status(502).json({ error: (e as Error).message || label + '失败' });
    }
  }

  r.post('/image', requireAuth, requirePermission('chat'), (req, res) => {
    const body = (req.body ?? {}) as { prompt?: string; size?: string };
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      res.status(400).json({ error: '请描述你想画的画面' });
      return;
    }

    return sendImage('image', res, { prompt, size: body.size });
  });

  /**
   * 画布「按标注改图」：前端把（原图 + 用户在画布上画的标注）拍平成一张图发来，
   * 这里取当前生效的生图模型 → 启动引擎 image-edit 子进程 → 把「按标注修改、去掉标注痕迹」的指令
   * 连同这张拍平图一起送去改图 → 收回改后图，整体 JSON 返回（改图是单次结果，不必流式）。
   * 铁律：改图失败一律如实报错，**绝不退化成凭空文生图**（那会丢掉原图、违背「改这张图」本意）。
   */
  r.post('/image/edit', requireAuth, requirePermission('chat'), (req, res) => {
    const body = (req.body ?? {}) as {
      image?: string | { b64?: string; mime?: string };
      note?: string;
      size?: string;
    };
    // 拍平后的标注图：data URL 字符串或 {b64,mime} 都收（前端 canvas.toDataURL 出的是 data URL）。
    let imgB64: string | undefined;
    let imgMime: string | undefined;
    if (typeof body.image === 'string') {
      const src = body.image.trim();
      const comma = src.indexOf(',');
      const prefix = comma > 0 && comma < 100 && /^data:([^;]+);base64$/i.exec(src.slice(0, comma));
      if (prefix) {
        imgMime = imageMime(prefix[1]);
        imgB64 = src.slice(comma + 1).trim();
      }
    } else if (body.image && typeof body.image.b64 === 'string') {
      imgB64 = body.image.b64.trim();
      imgMime = imageMime(body.image.mime);
    }
    if (!imgB64 || !imgMime) {
      res.status(400).json({ error: '请先在画布上标注要修改的图片，再重新提交。' });
      return;
    }

    // F5 指令：标注本身就是「怎么改」的指示——把改动应用到画面、并抹掉标注痕迹，其余尽量不动。
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    let prompt =
      '这张图片上有人用线条、箭头、文字或方框做了标注，标出了想要修改的地方。' +
      '请按这些标注修改图片：把标注指示的改动应用到画面上，并去除标注本身（线条／箭头／文字／方框）的痕迹，' +
      '输出一张干净的修改后图片。标注以外的部分尽量保持原样、不要改动。';
    if (note) prompt += ' 用户的补充说明：' + note;

    return sendImage('image-edit', res, {
      prompt, size: body.size, image: { b64: imgB64, mime: imgMime },
    });
  });

  return r;
}
