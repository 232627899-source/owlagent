import { Router } from 'express';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { GroupChatStore } from './store.js';
import type { GroupMessagesStore } from './messages-store.js';
import type { ModelStore } from '../models/store.js';
import type { PersonaStore } from '../personas/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
import { gatewayAssemble } from '../knowledge/gateway.js';
import { generateGroupReplies, forceCompressSummary, selectRespondingMembers } from './run.js';
// 2026-09-16 群聊补齐三件：技能 / 品牌风格 / 预算仲裁一处收口（assemble.ts），检索窗口取整条回退链。
import { assembleGroupTurn, groupKbQuery } from './assemble.js';
import { chainContextWindow } from '../context/model-window.js';
import type { SkillsStore } from '../skills/store.js';
import { enterBackground } from '../runtime/inflight.js';
import type { MemoryStore } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { engineMediaAccess, mediaAccessFromAuth } from '../media/access.js';
import type { ToolSettingsStore } from '../tools/store.js';
import { runEngineChatText, buildProviders, groupchatWorkspaceRoot } from '../core/engine-run.js';
import { ENGINE_NO_PROGRESS_MS } from '../core/no-progress.js';
import { classifyGroupFastLane } from '../chat/fastlane.js'; // 快通道（2026-09-18·群聊接上·与网页对话 / 外部通道同一套判据）
import { deliverGroupProducts } from './deliver.js'; // 成员回复的文档 / 图片落进房主媒体库挂到回复上、本地模型登记进房主工作区（2026-09-18）
import type { UsageRecorder } from '../usage/store.js'; // T146：六面记账点共用的记账依赖面（唯一真源）
import { mergeUsageBits, type UsageRecordBits } from '../chat/usage-collect.js'; // T146：模型调用维度台账（同一把尺）

/**
 * 工作组（05 篇模块 10 / 权限 group_chat）：房间 CRUD + 成员增删（AI 角色 / 人类）+ 上下文压缩配置
 * + **群聊消息收发与多 AI 协作回复**（引擎接入：发消息 → 后台触发房内各 AI 成员按 persona 轮流回复、看到房间历史，含上下文压缩；前端轮询取回复）。
 * 全部 requirePermission('group_chat')、按用户隔离（getAuth(res)!.username）。
 *
 * 上下文压缩：自动压缩在回复时按阈值进行（run.ts buildContextBase，不改存储）；"手动强制压缩"亦真跑引擎，
 * 把早前讨论即时凝练成摘要返回（同样不改存储），绝不伪造压缩内容。
 */

export function createGroupChatRouter(
  store: GroupChatStore,
  messagesStore?: GroupMessagesStore,
  modelStore?: ModelStore,
  personas?: PersonaStore,
  knowledge?: KnowledgeStore,
  knowledgeVec?: KnowledgeVectorIndex,
  /** T131 用量记账：群聊精炼与 AI 成员回复也是真模型调用，进台账（记在账号头上·工作区键另存一列）。缺省→不记账·零回归。 */
  usage?: UsageRecorder,  // T146：记账入参形状收归 usage/store.ts 一处真源（加列不必六处各改一遍）
  /** 2026-09-16 用户拍板「群聊补齐三件」：技能库（召回已启用技能·订阅了就并入共享库）、记忆库（取品牌风格）、媒体库（反解品牌 LOGO）。
   *  任一缺省＝那一件不补（技能为空 / 品牌不下发），群聊照常回复。 */
  skills?: SkillsStore,
  memory?: MemoryStore,
  media?: MediaStore,
  /** 工具/插件纳管（#437·2026-09-18 补上群聊）：本角色在插件页关掉的工具，群聊成员回复同样不给。缺省＝不减（群聊接不住的那几类照样不给）。 */
  toolSettings?: ToolSettingsStore,
): Router {
  const r = Router();
  const perm = requirePermission('group_chat');
  /** T131 记账小助手：账落到账号（a.username 本就是账号名），工作区键另存一列；记账失败绝不影响群聊。 */
  //   T146：token 列由引擎 usage 事件带回（拿不到就一列都不落，报表如实标「估算（字符数）」，绝不用 0 冒充真值）；
  //   model 以**真正跑的那家**为准（回退换家后不是 providers[0] 了）——要和服务商账单对得上。
  const bill = (username: string, workspaceKey: string, providers: unknown[], text: string, ok: boolean, tok?: UsageRecordBits): void => {
    const { model: realModel, ...cols } = tok || {};
    try {
      usage?.record(username, {
        model: String(realModel || (providers[0] as { model?: unknown })?.model || ''),
        outChars: (text || '').length,
        ok,
        workspaceKey,
        source: 'groupchat',
        ...cols,
      });
    } catch { /* 记账失败绝不影响群聊 */ }
  };

  // 列出该用户全部房间。
  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.list(a.username));
  });

  // 取单个房间。
  r.get('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.get(a.username, req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    res.json({ room });
  });

  // 建房（填名；邀请码后端生成）。
  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.create(a.username, (req.body ?? {}) as Record<string, unknown>);
    if (!room) {
      res.status(400).json({ error: '缺少房间名称（或房间数已达上限）' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  // 改房名。
  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.update(a.username, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  /** 房间私有工作区（成员回复的引擎在这里跑·groupchatWorkspaceRoot）：删房间 / 清空记录时一并清掉（尽力而为·清不掉绝不拦主操作）。 */
  const purgeRoomWorkspace = (username: string, roomId: string): void => {
    const root = groupchatWorkspaceRoot(process.env, username, roomId);
    if (!root) return;
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* 工作区清理绝不连累删房间 / 清记录本身 */
    }
  };

  // 删除房间（连同它的群聊记录、私有工作区一并清掉，避免遗留孤儿消息与中间产物）。
  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = store.remove(a.username, req.params.id);
    if (ok) {
      messagesStore?.clear(a.username, req.params.id);
      purgeRoomWorkspace(a.username, req.params.id);
    }
    res.status(ok ? 200 : 404).json({ ok, ...store.list(a.username) });
  });

  // 邀请 AI 角色进房（body: { profileId, name, description? }）。
  r.post('/:id/ai-members', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.addAiMember(a.username, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!room) {
      res
        .status(400)
        .json({ error: '房间不存在、缺少角色信息、该角色已在房内或成员数已达上限' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  // 移除 AI 角色（按 profileId）。
  r.delete('/:id/ai-members/:profileId', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.removeAiMember(a.username, req.params.id, req.params.profileId);
    if (!room) {
      res.status(404).json({ error: '房间或该角色成员不存在' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  // 邀请人类成员（body: { name }）。
  r.post('/:id/human-members', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.addHumanMember(a.username, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!room) {
      res.status(400).json({ error: '房间不存在、缺少成员名字、同名已存在或成员数已达上限' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  // 移除人类成员（按名字；用 query 传名字以容纳含特殊字符的名字）。
  r.delete('/:id/human-members', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const name = String((req.query.name as string | undefined) ?? '');
    const room = store.removeHumanMember(a.username, req.params.id, name);
    if (!room) {
      res.status(404).json({ error: '房间或该成员不存在' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  // 改上下文压缩配置（部分更新；后端钳到安全区间）。
  r.put('/:id/compress', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.setCompress(a.username, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  // 手动强制压缩：立即把"早前讨论"（除最近 keepRecent 条外）真压成一段摘要返回（引擎真跑，绝不伪造）。
  // 与自动压缩同 philosophy——不改存储（全量历史仍在库），只把早前要点凝练成纪要供随时回看 / 控成本。
  r.post('/:id/compress/force', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const room = store.get(a.username, req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    if (!messagesStore || !modelStore) {
      res.status(503).json({ error: '群聊引擎未就绪' });
      return;
    }
    const history = messagesStore.list(a.username, req.params.id, 1000);
    if (!history.length) {
      res.json({ ok: true, summary: '', olderCount: 0, note: '房间还没有讨论记录，暂无可压缩内容。' });
      return;
    }
    const providers = buildProviders(modelStore, a.username);
    if (!providers.length) {
      res.json({ ok: false, note: '还没配置可用模型，无法生成压缩摘要。' });
      return;
    }
    let compressTok: UsageRecordBits | undefined;  // T146：这一次压缩调用的真 token（引擎没吐就一直是 undefined）
    const fsRoot = groupchatWorkspaceRoot(process.env, a.username, room.id) || undefined; // 与成员回复同一份房间私有工作区
    const result = await forceCompressSummary(history, room.compress, providers, (p) =>
      runEngineChatText(p, { fsRoot, idleMs: ENGINE_NO_PROGRESS_MS }).then((r) => { compressTok = mergeUsageBits(compressTok, r.usage); return r; }));
    // T131（D23-A 全入账）：压缩摘要是真跑了一次模型——只要真去压了（olderCount>0）就记一笔，没压＝没调用＝不记。
    if (result.olderCount) bill(a.username, a.workspaceKey, providers, result.summary || '', !!result.summary, compressTok);
    if (!result.olderCount) {
      res.json({
        ok: true,
        summary: '',
        olderCount: 0,
        keptRecent: result.keptRecent,
        note: '近期对话还很短，没有需要压缩的早前内容。',
      });
      return;
    }
    if (!result.summary) {
      res.json({ ok: false, note: '生成摘要失败，请稍后再试。' });
      return;
    }
    res.json({
      ok: true,
      summary: result.summary,
      olderCount: result.olderCount,
      keptRecent: result.keptRecent,
      note: `已把早前 ${result.olderCount} 条讨论压成摘要（保留最近 ${result.keptRecent} 条原文）。`,
    });
  });

  // 重新生成邀请码（旧码失效）。
  r.post('/:id/invite-code/regenerate', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.regenInviteCode(a.username, req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    res.json({ ok: true, room, ...store.list(a.username) });
  });

  // —— 群聊记录 + 多 AI 协作回复（引擎接入部分）——
  // 取房间消息（前端群聊视图 + 实时刷新轮询用）。
  r.get('/:id/messages', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.get(a.username, req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    res.json({ messages: messagesStore ? messagesStore.list(a.username, req.params.id) : [] });
  });

  // 发一条消息（人类）→ 记录 → **后台**触发房内每个 AI 成员轮流回复（不阻塞 HTTP；前端轮询 /messages 看回复陆续出现）。
  r.post('/:id/messages', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.get(a.username, req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const text = String((req.body as { text?: unknown })?.text ?? '').trim();
    const fromName = (String((req.body as { fromName?: unknown })?.fromName ?? '我').trim() || '我').slice(0, 60);
    if (!text) {
      res.status(400).json({ error: '消息不能为空' });
      return;
    }
    if (!messagesStore || !modelStore || !personas) {
      res.status(503).json({ error: '群聊引擎未就绪' });
      return;
    }
    const human = messagesStore.append(a.username, req.params.id, {
      id: randomUUID(),
      sender: { kind: 'human', name: fromName },
      text,
      ts: Date.now(),
    });
    if (!room.aiMembers.length) {
      res.json({ ok: true, human, note: '这个房间还没有 AI 成员，先去邀请角色进房。' });
      return;
    }
    const providers = buildProviders(modelStore, a.username);
    if (!providers.length) {
      res.json({ ok: true, human, note: '还没配置可用模型，AI 成员没法回复。' });
      return;
    }
    const leave = enterBackground(); // 请求马上就应答，成员在后台一个个回复，全部回完才算完
    void (async () => {
      // ★ 协作群聊接统一知识装配（KB 评审 2026-08-23 主张⑦属实修复）：原先群聊完全绕过知识库——AI 成员对着
      //   用户精心整理的领域资料「看不见」。现与网页端单聊/外部通道**同一条统一知识网关**（gatewayAssemble·阶段1 契约）：
      //   按触发消息检索当前工作区（+本人订阅的共享库）→ 装配块轮前算一次、本轮全 AI 成员共用。
      //   后台异步做（回复本就异步轮询），检索任何异常都吞掉、绝不挡群聊；没配知识库/无命中→空串零影响。
      // 2026-09-16 群聊补齐三件：检索按整条回退链的模型窗口放开条数与总预算（与网页对话 / 外部通道 / 定时任务同口径）。
      const ctxWindow = chainContextWindow(providers);
      // 2026-09-25：「总部在哪」这类短追问，带上这位发言人自己的上一句一起查（与网页对话 / 外部通道同一把尺；别人说的不拼）。
      const kbQuery = groupKbQuery(messagesStore.list(a.username, room.id, 50), fromName, text);
      let knowledgeBlock = '';
      if (knowledge) {
        try {
          knowledgeBlock = (
            await gatewayAssemble({ knowledge, vectorIndex: knowledgeVec }, { account: a.username, workspaceKey: a.workspaceKey, channel: 'groupchat', ctxWindow }, kbQuery)
          ).block;
        } catch {
          /* 检索失败绝不连累群聊回复 */
        }
      }
      // 2026-09-16 群聊补齐三件：已启用技能 + 品牌风格 + 全局预算仲裁（本轮应答成员里最长的人设钉住占位、技能 > 知识按档让位）——
      //   一处收口在 assembleGroupTurn；任何一路失败都回落为空，绝不挡群聊回复。
      const responders = selectRespondingMembers(text, room.aiMembers);
      // 快通道（2026-09-18）：触发这一轮的消息是轻讨论（没沾任何工具信号）→ 成员回复不带工具指南与工具清单，
      //   每位成员每轮少喂模型约 6 万字；上一条 AI 发言用来认「可以 / 回个编号」这类承上的应答（上一轮提过产出就走完整功能）。
      //   误判时模型以「这条需要完整功能」收尾 → 引擎作废半截、自动用完整功能重跑（共用底座 runEngineChatText 认 turn_reset）。
      const prevAiText = [...messagesStore.list(a.username, room.id, 50)].reverse().find((m) => m.sender?.kind === 'ai' && m.text)?.text || '';
      const fastLane = classifyGroupFastLane(text, prevAiText);
      const turn = await assembleGroupTurn(
        { skills, memory, media },
        { account: a.username, workspaceKey: a.workspaceKey },
        text,
        ctxWindow,
        responders.map((m) => personas.get(a.username, m.profileId)?.prompt || ''),
        knowledgeBlock,
      );
      knowledgeBlock = turn.knowledgeBlock;
      // T146：本轮各 AI 成员各自那次调用的真 token（按 profileId 归位）——只做记账，与回复内容零相干。
      const memberTok = new Map<string, UsageRecordBits | undefined>();
      const replies = await generateGroupReplies({
        username: a.username,
        room,
        messages: messagesStore,
        personas,
        providers,
        // 2026-09-18：成员回复在房间私有工作区里跑（不走全机共用的常驻工位·计划 / 草稿绝不串到别人的群聊），
        //   交出来的文档 / 图片落进房主媒体库挂到那条回复上、拉好的本地模型登记进房主当前工作区。
        engineRun: (p) => runEngineChatText({ ...p, mediaAccess: engineMediaAccess(media, mediaAccessFromAuth(media, a)) }, { fsRoot: groupchatWorkspaceRoot(process.env, a.username, room.id) || undefined, idleMs: ENGINE_NO_PROGRESS_MS }),
        deliverProducts: (pr) => deliverGroupProducts(pr, { media, profileDir: a.profileDir || a.username, models: modelStore, workspaceKey: a.workspaceKey }),
        triggerText: text, // @定向：用户这条消息 @了谁就只让谁回（默认@所有人）
        knowledgeBlock,
        skillsBlock: turn.skillsBlock,
        brandStyle: turn.brandStyle,
        roleDisabledTools: toolSettings?.disabledEngineTools(a.workspaceKey), // 本角色在插件页关掉的工具（#437 同口径·此前群聊不认）
        fastLane,
        // T146：某成员那一次调用的真 token 就地收下（按 profileId 归位，绝不事后按下标配对——空产出的成员会被跳过）。
        onUsage: (profileId, u) => { memberTok.set(profileId, mergeUsageBits(memberTok.get(profileId), u)); },
      });
      // T131（D23-A 全入账）：每个 AI 成员的回复各是一次真模型调用——逐条记账，漏记就是少算钱。
      // T146：各自配上自己那次调用的真 token（拿不到的成员这行仍是字符口径，报表如实标「估算」）。
      for (const m of replies) bill(a.username, a.workspaceKey, providers, m.text || '', true, memberTok.get(m.sender.profileId || ''));
    })().catch(() => {
      /* 单成员失败已在 run 内部容错；这里兜底吞掉，绝不让后台异常冒泡 */
    }).finally(leave);
    res.json({ ok: true, human });
  });

  // 单删一条群聊记录。
  r.delete('/:id/messages/:msgId', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.get(a.username, req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const ok = messagesStore ? messagesStore.deleteOne(a.username, req.params.id, req.params.msgId) : false;
    res.status(ok ? 200 : 404).json({ ok });
  });

  // 清空房间记录。
  r.delete('/:id/messages', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const room = store.get(a.username, req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    messagesStore?.clear(a.username, req.params.id);
    purgeRoomWorkspace(a.username, req.params.id); // 记录清空＝从头聊：旧讨论留下的计划 / 草稿一并清掉，绝不带进新一轮
    res.json({ ok: true });
  });

  return r;
}
