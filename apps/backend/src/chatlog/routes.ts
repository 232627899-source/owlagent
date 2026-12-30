import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { isPublicMode } from '../config/paths.js';
import type { ChatlogTaskManager } from './executor.js';
import { resourceOwner } from '../runtime/resource-owner.js';
import type { ChatlogTaskInput } from './store.js';

/**
 * 「聊天记录整理→Word 原始档案（可下载 / 一键导入知识库）」路由（权限 memory，与知识库同口径）：
 *  POST /            新建并开跑（platform + scope(all|range)；range 需给 since/until 之一；chat/sender/targetWords/baseTitle 可选）
 *  GET  /            列出我的任务
 *  GET  /:id         查某任务进度 / 产出清单（前端轮询）
 *  POST /:id/cancel  中止
 *  POST /:id/import  把整理好的内容一键导入知识库（按 ≤195 万字切条入库）
 *  DELETE /:id       删除记录（连同任务目录的纯文本档案；已下载的 Word 不动）
 *
 * 下载：成品 Word 已落媒体目录、走同源静态托管（/api/media/...），前端直接用 task.files[].url 下载，无需本路由再开下载端点。
 */
export function createChatlogRouter(mgr: ChatlogTaskManager): Router {
  const r = Router();
  const perm = requirePermission('memory');

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ tasks: mgr.list(a.username) });
  });

  r.get('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    // RWR-S01：先过统一所有权闸（不存在与不是你的同一句 404，不泄漏存在性；拒绝已审计）。
    const own = resourceOwner.require({
      subject: a.username,
      action: 'read',
      resourceType: 'chatlog-task',
      resourceId: req.params.id,
      owner: mgr.ownerOf(req.params.id),
    });
    if (!own.ok) {
      res.status(own.status).json({ error: own.error });
      return;
    }
    const t = mgr.get(a.username, req.params.id);
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ task: t });
  });

  r.post('/', requireAuth, perm, (req, res) => {
    // 公开/云端模式：本任务会 spawn 引擎去**定位、解密、抽取服务器本机上的微信聊天数据库**、整理成一本**可下载**的聊天档案 Word
    //   （成品落媒体目录、走 /api/media 下载）。云服务器部署版常跑在一台常开办公电脑上，那台机器可能装着运营者本人的微信——
    //   任意登录用户（memory 默认开）都能借此把运营者的私人聊天解出来、下载走（越权读取并外泄服务端私密数据）。这是本机桌面版专属
    //   功能：云端一律婉拒、绝不 spawn 引擎、绝不取钥解密。本地/桌面模式行为分毫不变（08 篇「绝不外泄服务端文件系统 / 私密数据」）。
    if (isPublicMode()) {
      res.status(403).json({ error: '云端模式不支持整理服务器上的聊天记录（这是本机桌面版功能）' });
      return;
    }
    const a = getAuth(res)!;
    const t = mgr.start(a.username, a.workspaceKey, a.profileDir || a.username, (req.body ?? {}) as ChatlogTaskInput);
    if (!t) {
      res.status(400).json({ error: '请检查平台和日期范围。开始日期不能晚于结束日期，且运行中的任务不能超过上限。' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.post('/:id/cancel', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const own = resourceOwner.require({
      subject: a.username,
      action: 'stop',
      resourceType: 'chatlog-task',
      resourceId: req.params.id,
      owner: mgr.ownerOf(req.params.id),
    });
    if (!own.ok) {
      res.status(own.status).json({ error: own.error });
      return;
    }
    const t = mgr.cancel(a.username, req.params.id);
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.post('/:id/import', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const own = resourceOwner.require({
      subject: a.username,
      action: 'import',
      resourceType: 'chatlog-task',
      resourceId: req.params.id,
      owner: mgr.ownerOf(req.params.id),
    });
    if (!own.ok) {
      res.status(own.status).json({ error: own.error });
      return;
    }
    const out = await mgr.importToKb(a.username, req.params.id);
    if (!out.ok) {
      res.status(400).json({ error: out.error });
      return;
    }
    res.json({ ok: true, entries: out.entries });
  });

  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const own = resourceOwner.require({
      subject: a.username,
      action: 'delete',
      resourceType: 'chatlog-task',
      resourceId: req.params.id,
      owner: mgr.ownerOf(req.params.id),
    });
    if (!own.ok) {
      res.status(own.status).json({ error: own.error });
      return;
    }
    const ok = mgr.remove(a.username, req.params.id);
    if (!ok) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true });
  });

  return r;
}
