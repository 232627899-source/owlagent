import type { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { MemoryStore } from './store.js';
import type { MediaStore } from '../media/store.js';
import { isMediaAccessDenied, mediaAccessFromAuth } from '../media/access.js';
import { animationLogoImage, animationRuntimeStatus, animationWorkDirProblem } from '../chat/animation-format.js';

/** 三维动画格式（记忆面板「三维动画」页签）：读 / 改 / 恢复默认；读的时候一并给出「组件在不在、片子放在哪」。 */
export function registerAnimationFormatRoutes(r: Router, deps: { memory: MemoryStore; media?: MediaStore }): void {
  const { memory, media } = deps;
  const status = (a: NonNullable<ReturnType<typeof getAuth>>) => {
    try {
      return animationRuntimeStatus(memory, a.workspaceKey, media, media ? mediaAccessFromAuth(media, a) : undefined);
    } catch (e) {
      if (isMediaAccessDenied(e)) return animationRuntimeStatus(memory, a.workspaceKey);
      throw e;
    }
  };

  r.get('/animation-format', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    res.json({
      format: memory.animationFormats.get(a.workspaceKey),
      customized: memory.animationFormats.customized(a.workspaceKey),
      status: status(a),
    });
  });

  // 页签「效果示例」用的标志图：实际会用哪张就给哪张（「品牌风格」里上传的，或程序自带的）。只给图片字节，不缓存。
  r.get('/animation-format/logo', requireAuth, requirePermission('memory'), (_req, res) => {
    const a = getAuth(res)!;
    let image: ReturnType<typeof animationLogoImage>;
    try {
      image = animationLogoImage(memory, a.workspaceKey, media, media ? mediaAccessFromAuth(media, a) : undefined);
    } catch (e) {
      if (isMediaAccessDenied(e)) image = animationLogoImage(memory, a.workspaceKey);
      else throw e;
    }
    if (!image) {
      res.status(404).json({ error: '没有可用的标志：「品牌风格」里没上传，这台电脑也没带三维动画组件。' });
      return;
    }
    res.setHeader('Content-Type', image.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(image.data);
  });

  r.put('/animation-format', requireAuth, requirePermission('memory'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { reset?: unknown; format?: unknown };
    if (body.reset === true) {
      const format = memory.animationFormats.reset(a.workspaceKey);
      res.json({ ok: true, format, status: status(a) });
      return;
    }
    const patch = (body.format && typeof body.format === 'object' ? body.format : body) as Record<string, unknown>;
    if (typeof patch.workDir === 'string') {
      const problem = animationWorkDirProblem(patch.workDir);
      if (problem) {
        res.status(400).json({ error: problem });
        return;
      }
    }
    const format = memory.animationFormats.set(a.workspaceKey, patch);
    res.json({ ok: true, format, status: status(a) });
  });
}
