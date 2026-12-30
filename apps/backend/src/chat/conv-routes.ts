import { Router } from 'express';
import type { RequestHandler, Response } from 'express';
import * as fs from 'node:fs';
import { existsSync, readFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { canViewReplyModel } from '../models/selection.js';
import { resolveAppDataRoot } from '../config/paths.js';
import { journalName, sha256 } from '../core/strbits.js';
import type { MediaStore } from '../media/store.js';
import { ConversationRevisionError, conversationMeta, conversationRevision } from './conversations.js';
import type { ConversationStore, StoredConversation } from './conversations.js';

// 回复来源由引擎记录。旧会话和冲突重读按当前权限返回，浏览器回存不能伪造或覆盖来源。
function withoutReplyModels(conv: StoredConversation): StoredConversation {
  if (!Array.isArray(conv?.messages) || !conv.messages.some(m => m?.replyModel !== undefined)) return conv;
  return {
    ...conv,
    messages: conv.messages.map(m => {
      if (m?.replyModel === undefined) return m;
      const { replyModel: _source, ...message } = m;
      return message;
    }),
  };
}

function revisionETag(revision: number): string {
  return `"${revision}"`;
}

function parseIfMatch(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  const match = /^(?:W\/)?"([0-9]+)"$|^([0-9]+)$/.exec(raw.trim());
  const value = Number(match?.[1] ?? match?.[2]);
  return match && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function collectionETag(convs: StoredConversation[]): string {
  const state = convs.map((c) => [c.id, conversationRevision(c)]);
  return `"${sha256(JSON.stringify(state)).slice(0, 32)}"`;
}

// 角色可以在另一个窗口切换。拒绝旧页面的读取、写回和领取后台结果。
export const requireConversationScope: RequestHandler = (req, res, next) => {
  const scope = req.get('X-Owl-Conversation-Scope');
  const user = getAuth(res);
  if (scope && user && scope !== sha256(user.workspaceKey).slice(0, 24)) {
    res.status(409).json({ code: 'WORKSPACE_CHANGED', error: '工作区已切换，请刷新后再操作' });
    return;
  }
  next();
};

/**
 * 会话路由族（/conversations 列表·整批覆盖·单条 upsert·删除 + /journal 事件流 + /fork 分叉 + /conversations/search）——
 * 2026-08-22 从 chat/routes.ts 等价拆出（方案 7.7 第三片）：逐字节未动·原位挂载（r.use）·注册顺序不变。
 */
export function createConvRouter(convStore: ConversationStore | undefined, media: MediaStore | undefined): Router {
  const r = Router();
  r.use(['/conversations', '/journal', '/fork'], requireConversationScope);
  const confirmWrite = async (res: Response, workspace: string): Promise<boolean> => {
    if (await convStore?.commitWorkspace(workspace)) return true;
    res.status(503).json({ ok: false, code: 'CONVERSATION_SAVE_FAILED', error: '对话未能写入磁盘，请检查剩余空间和写入权限后重试。' });
    return false;
  };
  const sendRevisionError = (res: Response, error: ConversationRevisionError): void => {
    res.set('ETag', revisionETag(error.currentRevision));
    res.status(error.status).json({
      ok: false,
      code: error.code,
      error: error.status === 428 ? '整量保存必须带 If-Match 或每条会话的 revision' : '会话已更新，请基于最新版本重放本次修改',
      convId: error.convId,
      currentRevision: error.currentRevision,
      ...(error.deleted ? { deleted: true } : {}),
      ...(error.status === 409 && error.conversation ? {
        conversation: canViewReplyModel(getAuth(res)) ? error.conversation : withoutReplyModels(error.conversation),
      } : {}),
    });
  };

  // —— 会话历史（服务端权威存储；浏览器只缓存）。⑧ 按「当前角色的工作区」隔离（每个角色一套独立对话；
  //    默认角色＝既有数据），换机/换浏览器/上云都不丢。——
  r.get('/conversations', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    if (req.query.meta === '1' && req.query.limit !== undefined) {
      const page = await convStore?.historyPage(a.workspaceKey, {
        limit: Number(req.query.limit),
        cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
        include: typeof req.query.include === 'string' ? req.query.include : undefined,
      });
      res.json({ conversations: page?.items || [], nextCursor: page?.nextCursor, total: page?.total || 0,
        scope: sha256(a.workspaceKey).slice(0, 24), customRole: a.workspaceKey !== a.username });
      return;
    }
    const convs = convStore ? convStore.list(a.workspaceKey, a.profileDir) : []; // 2026-08-23：带 profileDir（内联图迁移转存按账号媒体目录·云端属主闸口径）
    // meta 与全量列表的每一项都带自己的 revision；集合 ETag 只用于缓存校验，不代替单会话 CAS。
    res.set('ETag', collectionETag(convs));
    if (req.query.meta === '1') {
      res.json({ conversations: convs.map(conversationMeta) });
      return;
    }
    res.json({ conversations: canViewReplyModel(a) ? convs : convs.map(withoutReplyModels) });
  });


  // —— ⭐ 会话日志（仅追加事件流·用户 2026-08-15 目标「每一次运行都有迹可循」）——
  //    模型看到的一切（系统提示词/上下文注入/用户输入）与做的一切（工具调用与结果/方案选择/过程）
  //    都在 journals/<convId>.ndjson 里按序留痕；按来源查看、检索共用这一份事件流。⑧ 只读本人（工作区）对话的日志。
  r.get('/journal', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const convId = typeof req.query.convId === 'string' ? req.query.convId : '';
    const q = (typeof req.query.q === 'string' ? req.query.q : '').trim().toLowerCase();
    const limit = Math.max(100, Math.min(parseInt(String(req.query.limit || ''), 10) || 2000, 10_000));
    if (!convId || !convStore?.getOne(a.workspaceKey, convId, a.profileDir)) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    try {
      const file = path.join(resolveAppDataRoot(), 'journals', `${journalName(a.workspaceKey, convId)}.ndjson`);
      const raw = existsSync(file) ? readFileSync(file, 'utf-8') : '';
      let events = raw.split('\n').filter(Boolean).map((l) => {
        try {
          return JSON.parse(l) as { ts?: number; seq?: number; kind?: string; source?: string; data?: unknown };
        } catch {
          return null;
        }
      }).filter(Boolean) as Array<{ ts?: number; seq?: number; kind?: string; source?: string; data?: unknown }>;
      if (q) events = events.filter((e) => JSON.stringify(e).toLowerCase().includes(q));
      res.json({ events: events.slice(-limit), total: events.length });
    } catch (e) {
      res.status(500).json({ error: '会话日志读取失败：' + (e as Error).message });
    }
  });

  // —— ⭐ 会话分叉（用户 2026-08-15「恢复、分叉、检索与回放共享同一份事件流」）：把一条对话连同其事件流
  //    复制成新对话（标题标「分叉自…」；日志文件一并复制，新对话从分叉点继续累积自己的事件）。⑧ 只分叉本人对话。
  r.post('/fork', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { convId?: string; uptoIndex?: number };
    const convId = String(body.convId || '');
    const src = convStore?.getOne(a.workspaceKey, convId, a.profileDir);
    if (!convStore || !src) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    try {
      const nid = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const copy = JSON.parse(JSON.stringify(src)) as typeof src;
      if (typeof body.uptoIndex === 'number' && Number.isFinite(body.uptoIndex) && body.uptoIndex >= 0) {
        copy.messages = (copy.messages || []).slice(0, Math.floor(body.uptoIndex) + 1);
      }
      copy.id = nid;
      copy.title = `分叉·${src.title || '未命名对话'}`;
      copy.updatedAt = Date.now();
      copy.pinned = false;
      copy.revision = 0;
      delete copy.messageTombstones;
      const written = convStore.upsert(a.workspaceKey, copy);
      if (!await confirmWrite(res, a.workspaceKey)) return;
      // 事件流一并分叉（存在才拷；新对话的日志继续追加在副本上）
      try {
        const dir = path.join(resolveAppDataRoot(), 'journals');
        const from = path.join(dir, `${journalName(a.workspaceKey, convId)}.ndjson`);
        if (existsSync(from)) copyFileSync(from, path.join(dir, `${journalName(a.workspaceKey, nid)}.ndjson`));
      } catch {
        /* 日志副本失败不拦分叉（消息已复制成功） */
      }
      res.set('ETag', revisionETag(written?.revision ?? 0));
      res.json({ ok: true, id: nid, title: copy.title, revision: written?.revision ?? 0 });
    } catch (e) {
      res.status(500).json({ error: '分叉没成功：' + (e as Error).message });
    }
  });
  // 会话检索（06 篇 §四「会话检索：在历史会话里搜索」）：在本人历史会话里按关键词搜（标题 + 正文），
  // 服务端权威搜索——供智能体「找找我之前聊过 X 那次对话」走这条；也可被前端复用。⑧ 按当前角色工作区隔离、只读。
  // 放在 :id 参数路由之前，避免 "search" 被当成某条会话 id 吞掉。
  r.get('/conversations/search', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limRaw = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : NaN;
    if (req.query.page === '1') {
      const page = await convStore?.historyPage(a.workspaceKey, {
        query: q, limit: limRaw || 40, cancelled: () => res.destroyed,
        cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
      });
      res.json({ hits: page?.items || [], nextCursor: page?.nextCursor, scope: sha256(a.workspaceKey).slice(0, 24) });
      return;
    }
    const hits = convStore
      ? convStore.search(a.workspaceKey, q, Number.isFinite(limRaw) ? { limit: limRaw } : undefined)
      : [];
    res.json({ hits });
  });

  // —— T55 单会话取全量（消息体懒加载）：revision 同时放在 body 与强 ETag 中。 ——
  r.get('/conversations/:id', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const conv = convStore?.getOne(a.workspaceKey, String(req.params.id || ''), a.profileDir);
    if (!conv) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    const revision = conversationRevision(conv);
    res.set('ETag', revisionETag(revision));
    res.json({ conversation: canViewReplyModel(a) ? conv : withoutReplyModels(conv), revision });
  });
  // 整批逐条合并：每条 body.revision 是自己的前置条件；单条数字 If-Match 也可用于同 revision 的小批次。
  r.put('/conversations', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { conversations?: StoredConversation[] };
    const expected = parseIfMatch(req.get('If-Match'));
    if (expected === null) {
      res.status(400).json({ ok: false, code: 'CONVERSATION_INVALID_PRECONDITION', error: 'If-Match 必须是非负整数 revision ETag' });
      return;
    }
    if (!convStore || !Array.isArray(body.conversations)) {
      res.json({ ok: true, revisions: {} });
      return;
    }
    const expectedRevisions = Object.create(null) as Record<string, number | undefined>;
    for (const conv of body.conversations) {
      if (!conv?.id) continue;
      const bodyRevision = conv.revision;
      if (expected === undefined && bodyRevision !== undefined &&
        (typeof bodyRevision !== 'number' || !Number.isSafeInteger(bodyRevision) || bodyRevision < 0)) {
        res.status(400).json({ ok: false, code: 'CONVERSATION_INVALID_PRECONDITION', error: '会话 revision 必须是非负安全整数', convId: conv.id });
        return;
      }
      expectedRevisions[conv.id] = expected ?? bodyRevision;
    }
    try {
      const written = convStore.replaceAll(a.workspaceKey, body.conversations.map(withoutReplyModels), a.profileDir, {
        expectedRevisions,
        requirePrecondition: true,
      });
      if (!await confirmWrite(res, a.workspaceKey)) return;
      res.json({ ok: true, revisions: Object.fromEntries(written.map((x) => [x.id, x.revision])) });
    } catch (e) {
      if (e instanceof ConversationRevisionError) {
        sendRevisionError(res, e);
        return;
      }
      throw e;
    }
  });
  // 单条整量保存：已有会话缺 If-Match 由存储判 428；If-Match 0 只匹配不存在或老数据，新建落盘从 revision 1 开始。
  r.put('/conversations/:id', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const conv = (req.body ?? {}) as StoredConversation;
    const expected = parseIfMatch(req.get('If-Match'));
    if (expected === null) {
      res.status(400).json({ ok: false, code: 'CONVERSATION_INVALID_PRECONDITION', error: 'If-Match 必须是非负整数 revision ETag' });
      return;
    }
    if (!convStore || !conv || conv.id !== req.params.id) {
      res.status(400).json({ ok: false, error: '会话 id 与路径不一致' });
      return;
    }
    try {
      const written = convStore.upsert(a.workspaceKey, withoutReplyModels(conv), a.profileDir, {
        expectedRevision: expected,
        requirePrecondition: true,
      });
      if (!written) {
        res.status(400).json({ ok: false, error: '会话写入失败' });
        return;
      }
      if (!await confirmWrite(res, a.workspaceKey)) return;
      res.set('ETag', revisionETag(written.revision));
      res.json({ ok: true, id: written.id, revision: written.revision });
    } catch (e) {
      if (e instanceof ConversationRevisionError) {
        sendRevisionError(res, e);
        return;
      }
      throw e;
    }
  });
  // 删除若干会话（按 id）。删对话时连带清掉「仅这几条会话引用」的媒体文件副本（图/视频/文档/音频），
  //   不留长期占盘（用户②）；被留存会话仍引用的文件绝不删。文件属主按 profileDir、会话按 workspaceKey。
  r.post('/conversations/delete', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const ids = ((req.body ?? {}) as { ids?: string[] }).ids;
    let purged = 0;
    if (convStore && Array.isArray(ids) && ids.length) {
      // 先找候选文件。删除记录写入成功后，再检查等待期间是否有其他对话引用。
      const candidates = media ? convStore.mediaUrlsToPurge(a.workspaceKey, ids, 'candidates') : [];
      const removed = convStore.remove(a.workspaceKey, ids);
      if (!await confirmWrite(res, a.workspaceKey)) return;
      if (media && candidates.length) {
        purged = await convStore.purgeUnusedMedia(candidates, url => media.deleteByUrl(a.profileDir, url).deleted);
      }
      // 删除会话连带清各自的工作区（workspace/conv-<id>·引擎 FS 根的中间产物/断点）——此前只清了媒体
      // 引用与事件日志、唯独漏了工作区，真机体检出 1949 个只增不减的残留目录（2026-08-30 补齐）。
      // 尽力而为：清不掉绝不拦删除本身（与 journals 同一道理）。
      for (const { id } of removed) {
        try {
          convStore.purgeWorkspaceOf(String(id), a.workspaceKey);
        } catch {
          /* 工作区清理绝不连累删除 */
        }
      }
      // 删除会话连带清它的事件流日志（journals/<id>.ndjson）——否则日志只增不减、删除的会话留下孤儿文件
      // （2026-08-22 收口·与「媒体文件随会话清除」同一道理）。分叉副本是独立文件（fork 时已拷走），不受影响。
      // 尽力而为：清不掉绝不拦删除本身。
      try {
        const jdir = path.join(resolveAppDataRoot(), 'journals');
        for (const { id } of removed) {
          const jf = path.join(jdir, `${journalName(a.workspaceKey, String(id))}.ndjson`);
          try {
            fs.unlinkSync(jf);
          } catch {
            /* 不存在/被占用——跳过 */
          }
        }
      } catch {
        /* 日志清理绝不连累删除 */
      }
    }
    res.json({ ok: true, purged });
  });

  return r;
}
