import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { MediaStore } from '../media/store.js';
import {
  StudioProjectStore,
  StudioProjectError,
  type StudioProjectContent,
} from './projects.js';

/**
 * 视频创作台·工程存档接口（设计文档 §7.4 自动保存与恢复；开发计划一期 1.6 工程与素材接口 / 1.7 原子落盘）。
 *
 * 薄编排：本文件只把「谁在操作（属主）＋要改哪个工程（:id）＋前端提交的完整工程状态」交给 StudioProjectStore，
 *   落盘/副本回退/损坏恢复/隔离/上限全在 store 里（可单测）。这里只管鉴权、属主换算、入参取信封、错误码翻译。
 *
 *   POST   /                新建工程（可带初始画布/轨道）→ { project }
 *   GET    /                列举我的工程（摘要·更新时间倒序）→ { projects }
 *   GET    /:id             打开工程（损坏回退副本·主备都坏诚实 422）→ { project }
 *   PUT    /:id             保存（前端提交完整工程状态·原子落盘+保留前次副本）→ { project, savedAt }
 *   POST   /:id/autosave    自动保存（同一落盘·仅语义上标注 autosaved）→ { project, savedAt, autosaved:true }
 *   DELETE /:id             删除我的工程（连同副本·幂等）→ { ok, deleted }
 *
 * 属主隔离：属主段＝media.userSeg(profileDir)（与生成图/我的录像同一净化口径），一个用户的工程只在自己目录里、彼此不可见不可改。
 * 安全：本系列端点只在「本属主的工程目录」内读写结构化 JSON，绝不读服务器本机任意文件、payload 不带任何高危工具开关。
 */
export function createStudioProjectsRouter(store: StudioProjectStore, media: MediaStore): Router {
  const r = Router();

  // 属主段：与生成图/我的录像同一口径（一人一目录·store 内再做一次净化兜底）。
  const ownerOf = (res: import('express').Response): string => media.userSeg(getAuth(res)!.profileDir);

  // 错误码 → HTTP 状态：诚实翻译，绝不把「工程不存在/损坏/超额」笼统成 500。
  const fail = (res: import('express').Response, err: unknown): void => {
    if (err instanceof StudioProjectError) {
      const status =
        err.code === 'not_found'
          ? 404
          : err.code === 'corrupt'
            ? 422
            : err.code === 'over_quota'
              ? 409
              : err.code === 'too_large'
                ? 413
                : 400; // bad_input
      res.status(status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: (err as Error)?.message || '工程操作失败，请稍后重试' });
  };

  const contentOf = (req: import('express').Request): StudioProjectContent => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return {
      name: b.name,
      canvas: b.canvas,
      tracks: b.tracks,
      subtitles: b.subtitles,
      params: b.params,
    };
  };

  // 新建工程（缺省建空工程：横版画布、空轨道）。
  r.post('/', requireAuth, requirePermission('studio'), (req, res) => {
    try {
      const project = store.create(ownerOf(res), contentOf(req));
      res.status(201).json({ project });
    } catch (err) {
      fail(res, err);
    }
  });

  // 列举我的工程（摘要·更新时间倒序·坏文件不打没整张表）。
  r.get('/', requireAuth, requirePermission('studio'), (_req, res) => {
    try {
      res.json({ projects: store.list(ownerOf(res)) });
    } catch (err) {
      fail(res, err);
    }
  });

  // 打开工程：不存在 404；主备都坏诚实 422（绝不当空工程返回）。
  r.get('/:id', requireAuth, requirePermission('studio'), (req, res) => {
    try {
      const project = store.get(ownerOf(res), String(req.params.id));
      if (!project) {
        res.status(404).json({ error: '工程不存在或已被删除', code: 'not_found' });
        return;
      }
      res.json({ project });
    } catch (err) {
      fail(res, err);
    }
  });

  // 保存（前端提交完整工程状态）：原子落盘 + 保留前次成功副本；保存到不存在的 id → 404（不复活已删工程）。
  r.put('/:id', requireAuth, requirePermission('studio'), (req, res) => {
    try {
      const project = store.save(ownerOf(res), String(req.params.id), contentOf(req));
      res.json({ project, savedAt: project.updatedAt });
    } catch (err) {
      fail(res, err);
    }
  });

  // 自动保存：与手动保存同一原子落盘，仅在回执里标注 autosaved，供前端把状态标成「已保存」。
  r.post('/:id/autosave', requireAuth, requirePermission('studio'), (req, res) => {
    try {
      const project = store.save(ownerOf(res), String(req.params.id), contentOf(req));
      res.json({ project, savedAt: project.updatedAt, autosaved: true });
    } catch (err) {
      fail(res, err);
    }
  });

  // 删除我的工程（连同副本·幂等：不存在也回 200 deleted:false 不报错）。
  r.delete('/:id', requireAuth, requirePermission('studio'), (req, res) => {
    try {
      const deleted = store.remove(ownerOf(res), String(req.params.id));
      res.json({ ok: true, deleted });
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
