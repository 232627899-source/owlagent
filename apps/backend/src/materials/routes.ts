import { Router } from 'express';
import { localPathProblem, remapMissingDrive } from '../core/drive-fallback.js';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { isPublicMode } from '../config/paths.js';
import type { MaterialsTaskManager } from './executor.js';
import type { MaterialsTaskInput } from './store.js';

/**
 * 「微信资料整理（不靠密钥·归集硬盘明文资料→抽 markdown）」路由（权限 memory，与知识库 / 聊天整理同口径）：
 *  POST /            新建并开跑（dest 必填＝保存位置；sourceRoots 可选；withMd 缺省＝开）
 *  GET  /            列出我的任务
 *  GET  /:id         查某任务进度 / 统计（前端轮询）
 *  POST /:id/cancel  中止
 *  POST /:id/resume  继续整理（断点重续：复用同一条记录、照原保存位置重跑，已归集的按内容认作已有跳过、只补收剩下的、不翻倍）
 *  DELETE /:id       删除记录（只删记录；用户保存位置里的「微信资料整理」文件夹是他的资料、绝不动）
 *
 * 产出落在用户自己选的目标位置，不进媒体下载目录，故无下载端点；归集好后可在对话里让 AI「汇编成销售/产品知识库 Word」。
 */
export function createMaterialsRouter(mgr: MaterialsTaskManager): Router {
  const r = Router();
  const perm = requirePermission('memory');

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ tasks: mgr.list(a.username) });
  });

  r.get('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const t = mgr.get(a.username, req.params.id);
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ task: t });
  });

  r.post('/', requireAuth, perm, (req, res) => {
    // 公开/云端模式：本任务会**读取调用方给的服务器路径**（sourceRoots）并归集到 dest——用户不在服务器本机，
    //   任意登录用户都能借此把服务器上任意目录的文件读走/复制走（越权读取服务端文件系统）。这是本机桌面版专属功能，
    //   云端一律婉拒、绝不 spawn 引擎、绝不碰盘（08 篇「绝不外泄服务端文件系统」）。本地模式行为分毫不变。
    if (isPublicMode()) {
      res.status(403).json({ error: '云端模式不支持整理服务器上的文件夹（这是本机桌面版功能）' });
      return;
    }
    const a = getAuth(res)!;
    const t = mgr.start(a.username, a.workspaceKey, (req.body ?? {}) as MaterialsTaskInput);
    if (!t) {
      const given = (req.body ?? {}) as Record<string, unknown>;
      const wrong = ['dest'].map((k) => localPathProblem(remapMissingDrive(String(given[k] ?? '')).path)).find(Boolean);
      res.status(400).json({ error: wrong || '请告诉我把资料保存到哪（没给保存位置），或进行中的任务数已达上限' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.post('/:id/cancel', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const t = mgr.cancel(a.username, req.params.id);
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.post('/:id/resume', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const t = mgr.resume(a.username, req.params.id, true); // 手动续：自动重连的次数从头算
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = mgr.remove(a.username, req.params.id);
    if (!ok) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true });
  });

  return r;
}
