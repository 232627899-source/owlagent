import { Router } from 'express';
import { localPathProblem, remapMissingDrive } from '../core/drive-fallback.js';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { isPublicMode } from '../config/paths.js';
import type { KbCompileTaskManager } from './executor.js';
import type { KbCompileTaskInput } from './store.js';
import type { UploadStagingStore } from '../uploads/staging.js';

/**
 * 「整理成知识库 Word」路由（权限 memory，与知识库 / 资料整理同口径）：
 *  POST /            新建并开跑（dir 必填＝资料文件夹；kbType 缺省销售；targetWords 缺省 10 万；title 可选）
 *  GET  /?origin=    列出我的任务（origin＝materials/folder-kb 时只返回该面板的，两功能互不串页）
 *  GET  /:id         查某任务进度 / 产出清单（前端轮询）
 *  POST /:id/cancel  中止
 *  POST /:id/resume  继续整理（断点重续：复用同一条记录、照原参数重跑，归集幂等只补收剩下的、再汇编出新成品 Word）
 *  POST /:id/import  一键导入知识库（把汇编出的整本正文切条并进当前工作区知识库；幂等）
 *  DELETE /:id       删除记录（删记录、成品 Word 引用、本任务正文档；用户那个资料文件夹是他的资料、绝不动）
 *
 * 下载：成品 Word 已落媒体目录、走同源静态托管（/api/media/...），前端直接用 task.files[].url 下载，无需本路由再开下载端点。
 * 一键导入：引擎汇编成稿已把整本正文一并回吐、executor 落档 book.md，import 端点据它切条入库（接进现成『添加知识库』流）。
 */
export function createKbCompileRouter(mgr: KbCompileTaskManager, staging?: UploadStagingStore): Router {
  const r = Router();
  const perm = requirePermission('memory');

  r.get('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    // origin＝发起面板（materials＝微信资料整理 / folder-kb＝批量整理知识库）：给了就只返回该面板的任务，
    // 两功能相互独立、各页只见各页的、绝不串页（用户 2026-06-19 拍板「不该共用」）。
    const q = req.query.origin;
    const origin = q === 'materials' || q === 'folder-kb' ? q : undefined;
    res.json({ tasks: mgr.list(a.username, origin) });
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
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as KbCompileTaskInput & { stagingId?: unknown };
    // 公开 / 云端模式：通过域名访问的用户不在服务器本机、没有系统选择框，只能把**自己电脑**里的文件夹
    //   先上传到「上传暂存区」（拿到不透明 stagingId），再来汇编。故云端**只认 stagingId**、
    //   一律**不采信客户端给的任何服务器路径**（dir / sourceDir 全忽略，由服务端按暂存区定），从根上杜绝
    //   「借汇编读走服务器上任意文件夹」的越权（08 篇「绝不外泄服务端文件系统」）。本地桌面模式行为分毫不变。
    if (isPublicMode()) {
      const stagingId = typeof body.stagingId === 'string' ? body.stagingId : '';
      if (!staging || !stagingId) {
        res.status(400).json({ error: '云端模式请先上传要整理的文件夹（缺少上传凭据）' });
        return;
      }
      const owner = a.profileDir || a.username;
      const src = staging.resolveSrc(owner, stagingId);
      const work = staging.resolveWork(owner, stagingId);
      if (!src || !work) {
        res.status(400).json({ error: '上传的文件夹已过期或不存在，请重新上传后再整理' });
        return;
      }
      const st = staging.stats(owner, stagingId);
      if (!st || st.files === 0) {
        res.status(400).json({ error: '还没收到任何文件——请先选择并上传要整理的文件夹' });
        return;
      }
      // 只保留白名单业务字段（kbType / targetWords / title）；dir / sourceDir 一律由服务端按暂存区生成。
      const input: KbCompileTaskInput = {
        dir: work, // 引擎归集 / 抽 md / 落成品的可写工作区（暂存区内，随暂存区一起清理）
        sourceDir: src, // 上传的那个文件夹 → 从它归集、抽 md，再汇编
        origin: 'folder-kb',
        kbType: body.kbType,
        targetWords: body.targetWords,
        title: body.title,
      };
      const t = mgr.start(a.username, a.workspaceKey, owner, input);
      if (!t) {
        res.status(400).json({ error: '进行中的任务数已达上限，请稍后再试' });
        return;
      }
      res.json({ ok: true, task: t });
      return;
    }
    // 本地 / 桌面模式：照旧用客户端给的本机文件夹路径（dir / sourceDir）汇编，行为分毫不变。
    const t = mgr.start(a.username, a.workspaceKey, a.profileDir || a.username, body as KbCompileTaskInput);
    if (!t) {
      const given = (req.body ?? {}) as Record<string, unknown>;
      const wrong = ['dir', 'sourceDir'].map((k) => localPathProblem(remapMissingDrive(String(given[k] ?? '')).path)).find(Boolean);
      res.status(400).json({ error: wrong || '请先告诉我用哪个资料文件夹来汇编（没给资料文件夹），或进行中的任务数已达上限' });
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

  // 继续整理（断点重续）：复用同一条记录、照原参数重跑（归集幂等只补收剩下的、再汇编出新成品 Word）
  r.post('/:id/resume', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const t = mgr.resume(a.username, req.params.id, true); // 手动重续：自动重连账清零（复活的任务拿满额度）
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  // 一键导入知识库：把汇编出的整本正文切条并进当前工作区的知识库（幂等·成品没生成完/正文已清理都友好告知）
  r.post('/:id/import', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const out = await mgr.importToKb(a.username, req.params.id);
    if (!out.ok) {
      res.status(400).json({ error: out.error || '导入失败' });
      return;
    }
    res.json({ ok: true, entries: out.entries || 0, task: mgr.get(a.username, req.params.id) });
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
