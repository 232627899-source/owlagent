/**
 * 用户分析路由（2026-08-30 第三阶段·真机使用画像驱动；晚间「运行分析」并入本面板、独立页退役）：
 * 用户用 OwlAgent 给十来家工业企业做品牌全案（软翼/世昌/有机白菜/匠星…每个客户一个账号），
 * 品牌定位/LOGO/VI/海报批/宣传文案/线索 Excel 全散在各账号的几十个对话里。这里把**既有数据**
 * （会话库消息里的产出字段：assistant.images / docs / videos + 用量库按模型/按天记账）聚合成「用户分析」视图：
 *   · GET /projects/overview —— 一眼看全所有用户：资产数量（对话/图/文档/音频/视频）+ 算力消耗
 *     （调用数/成功率/出字量）+ 主用模型（Top2）+ 最近活动；管理员看全部用户、普通账号只看自己；
 *   · GET /projects/detail/:user —— 某用户的详情：完整按模型分布 + 最近 14 天 + 项目时间线
 *     （= 交付台账），点「打开对话」即续接项目（异账号由前端自动代登）。
 * 纯只读聚合（不写任何库）；权限：管理员可看任意用户、普通账号只能看自己（越权 403）；
 * 用量数据沿用 usage 权限闸（无该权限的普通账号只拿资产数、不带算力）。
 */
import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import type { ConversationStore } from './conversations.js';
import type { UsageStore } from '../usage/store.js';
import type { AccountStore } from '../auth/accounts.js';
import type { CustomerStore } from '../customers/store.js';
import { usernameForWorkspaceKey } from '../core/workspace-key.js'; // T131 折算器：角色工作区键 → 拥有者账号（与 /api/usage 同一把尺）

const log = createLogger('chat-projects');

interface ConvDocEntry { name: string; url: string }

/** 从一条会话的消息里收「AI 产出的文档产物」清单与音频计数。
 *  真源对账（2026-08-30 用户质疑「📄 0 份文档」、真机数据核实）：文档产物记在 **assistant 消息的 docs 数组**
 *  （{url,name,mime,ext}——全库 428 份全在这里）；files 字段只出现在 **user 消息上（用户上传的输入，绝不能当交付物）**。
 *  音频产物（语音合成/克隆音色）也在 docs 里、按 mime audio/* 拆出来单独计（文档数不含音频）。
 *  assistant.files 旧形态兜底一并收（实测全库为零，防漂移）。按 url 去重。只读、绝不抛。 */
function docsAndAudioOfConv(messages: unknown[]): { docs: ConvDocEntry[]; audioCount: number } {
  const out: ConvDocEntry[] = [];
  const seen = new Set<string>();
  let audioCount = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    const msg = m as { role?: string; docs?: Array<{ name?: string; url?: string; mime?: string }>; files?: Array<{ name?: string; url?: string; mime?: string }> } | undefined;
    if (!msg || msg.role !== 'assistant') continue;
    for (const arr of [msg.docs, msg.files]) {
      if (!Array.isArray(arr)) continue;
      for (const f of arr) {
        const name = (f?.name || '').trim();
        const url = (f?.url || '').trim();
        if (!name || !url || seen.has(url)) continue;
        seen.add(url);
        if ((f?.mime || '').startsWith('audio/')) { audioCount++; continue; }
        out.push({ name, url });
      }
    }
  }
  return { docs: out.slice(0, 50), audioCount }; // 单对话文档清单上限（防超长对话把响应撑爆）
}

/** 图/视频产物计数：真源 assistant.images / assistant.videos（字符串 URL 数组）。
 *  同一真源对账：产物记录库（chat-outputs.json）会多计已删对话/已删消息里的图（栏目账号 228 vs 对话里实际 215）——
 *  「台账数 = 打开对话实际看得到的数」才是对的口径，且图/文档/视频同一处统计、不再各拿各的。 */
function mediaCountsOf(messages: unknown[]): { imgs: number; videos: number } {
  let imgs = 0;
  let videos = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    const msg = m as { role?: string; images?: unknown[]; videos?: unknown[] } | undefined;
    if (!msg || msg.role !== 'assistant') continue;
    if (Array.isArray(msg.images)) imgs += msg.images.length;
    if (Array.isArray(msg.videos)) videos += msg.videos.length;
  }
  return { imgs, videos };
}

export function createProjectsRouter(
  convStore: ConversationStore,
  usage?: UsageStore,
  accounts?: AccountStore,
  customers?: CustomerStore,
  /** T131 折算器依赖（C16 复核补）：外部通道的账落在 `r:<id>` 角色键上，读侧要折回拥有者账号——
   *  与 /api/usage 的 /all、/report **同一把尺**（usernameForWorkspaceKey）。缺省（老调用/测试）＝只读账号键，
   *  与本参数加入前逐字节一致。 */
  personas?: { ownerOfWorkspaceKey(k: string): string },
): Router {
  const r = Router();
  // 折算器：反查不到拥有者（角色已删）→ 原样保留成它自己那一组（绝不过滤、绝不丢账）。
  const resolveOwner = (k: string): string => usernameForWorkspaceKey(k, { personas });
  /** 这个账号名下的全部记账键（账号键 + 它各角色的工作区键）。没有用量库/查不到就退回账号键本身。 */
  const keysOf = (owner: string): string[] => usage?.keysByAccount(resolveOwner).get(owner) ?? [owner];

  /** 总览名单＝**在册账号**（2026-08-30 用户真机反馈：已删除的用户还在卡片墙上——
   *  会话库/用量库的数据残留（账号删除不清数据·数据无损铁律）不该冒充在册用户。
   *  在册但零数据的账号（如新建的「翡翠」）照常显示 0——「所有用户的情况一眼看全」含他们。
   *  accounts 缺省（老调用/测试）时退回会话库名单，行为与旧版一致。 */
  const roster = (): string[] => {
    if (accounts) {
      try {
        return accounts.list().map((a) => a.username).filter(Boolean);
      } catch { /* 账号库读不出退回旧口径，面板绝不空 */ }
    }
    return convStore.usernames();
  };

  /** 单用户的聚合行（overview 与 detail 共用一处统计口径）。 */
  const summarize = (user: string) => {
    const convs = convStore.list(user);
    let imgCount = 0;
    let docCount = 0;
    let audioCount = 0;
    let videoCount = 0;
    const timeline = convs.slice(0, 100).map((c) => {
      const messages = (((c as { messages?: unknown[] }).messages || []) as unknown[]);
      const media = mediaCountsOf(messages);
      const da = docsAndAudioOfConv(messages);
      imgCount += media.imgs;
      videoCount += media.videos;
      docCount += da.docs.length;
      audioCount += da.audioCount;
      return {
        id: c.id,
        title: c.title || '未命名对话',
        updatedAt: c.updatedAt || 0,
        msgCount: messages.length,
        imgCount: media.imgs,
        audioCount: da.audioCount,
        videoCount: media.videos,
        docs: da.docs,
      };
    });
    const lastActive = convs.reduce((mx, c) => Math.max(mx, c?.updatedAt || 0), 0);
    return {
      user,
      convCount: convs.length,
      imgCount,
      docCount,
      audioCount,
      videoCount,
      lastActive,
      latest: timeline[0] ? { id: timeline[0].id, title: timeline[0].title, updatedAt: timeline[0].updatedAt } : null,
      timeline,
    };
  };

  /** 用量（算力）附加：沿用 usage 权限闸——管理员恒可、普通账号需有 usage 权限（与已退役的独立页同口径）。
   *  零调用的账号不带算力行（0 次调用·成功率 — 是噪声；卡片上的资产 0 已经把话说清了）。 */
  const usageOf = (callerCanUsage: boolean, user: string) => {
    if (!usage || !callerCanUsage) return undefined;
    try {
      // ★C16 复核·两处口径必须一致：这里原先只读 username 这一个键，而月度成本报表读的是
      //   keysByAccount(折算) 后的全部键 → 同一个用户在详情页与月报上看到的是两个不同的数
      //   （实测：网页对话记在 'wang'、外部通道记在 'r:p1' 时，详情页 98%、月报 49%）。
      //   现在两处走同一把尺；折算不到拥有者的键仍保留成独立一组，绝不丢账。
      const s = usage.summaryOf(keysOf(user));
      if (!s.total.count) return undefined;
      return {
        count: s.total.count,
        ok: s.total.ok,
        outChars: s.total.outChars,
        // C16：token 概览往外带一份。summaryOf 早就把 aggregateTokens 算进 total 了，只是这条读口没往外带，
        //   于是面板上一个 token 都看不见。tokRealCalls/modelCalls 一并带出——面板据此判「这行能不能当事实用」
        //   （不等就是含估算行，命中率一律显示 —，绝不拿两个口径不同的分子分母硬除出个看着像真的百分比）。
        inTok: s.total.inTok,
        outTok: s.total.outTok,
        cachedTok: s.total.cachedTok,
        cacheWriteTok: s.total.cacheWriteTok,
        reasoningTok: s.total.reasoningTok,
        modelCalls: s.total.modelCalls,
        tokRealCalls: s.total.tokRealCalls,
        // C16：口径不明的调用数一并带出——少送这一列，面板就会拿老账（cached 是 input 子集的记法）
        //   照样算出一个看着像真的命中率。展示侧的判据是「这一列在不在、是不是 0」。
        cacheUnknownCalls: s.total.cacheUnknownCalls,
        topModels: s.byModel.slice(0, 2).map((m) => ({ model: m.model, count: m.count })),
        byModel: s.byModel,
        byDay: s.byDay,
      };
    } catch {
      return undefined; // 用量库读不出不拖垮整个面板
    }
  };

  r.get('/projects/overview', requireAuth, requirePermission('chat'), (_req, res) => {
    const a = getAuth(res)!;
    try {
      const isAdmin = a.role === 'admin';
      const canUsage = isAdmin || !!(a.permissions as Record<string, unknown> | undefined)?.usage;
      const users = isAdmin ? roster() : [a.username];
      // T81（2026-09-04）：行带客户名（账号→customerId→档案名）——用户分析即客户台账
      const custName = (u: string): string => {
        if (!accounts || !customers) return '';
        const cid = accounts.findByUsername(u)?.customerId;
        return cid ? (customers.byId(cid)?.name || '') : '';
      };
      const clients = users.filter(Boolean).map(summarize).map(({ timeline, ...head }) => {
        const u = usageOf(canUsage, head.user);
        // 总览不带时间线/完整分布（按需 detail 再取），算力只带轻量行
        return { ...head, customerName: custName(head.user), usage: u ? { count: u.count, ok: u.ok, outChars: u.outChars, topModels: u.topModels } : undefined };
      });
      clients.sort((x, y) => y.lastActive - x.lastActive); // 最近活跃的在前；零数据的新账号沉底
      res.json({ ok: true, isAdmin, clients });
    } catch (e) {
      log.warn('项目总览失败：' + (e as Error).message);
      res.status(500).json({ error: '汇总没成功，请稍后重试' });
    }
  });

  r.get('/projects/detail/:user', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const user = String(req.params.user || '');
    if (!user) return res.status(400).json({ error: '缺少用户名' });
    if (a.role !== 'admin' && user !== a.username) {
      return res.status(403).json({ error: '只能查看自己的项目（管理员可看全部用户）' });
    }
    try {
      const canUsage = a.role === 'admin' || !!(a.permissions as Record<string, unknown> | undefined)?.usage;
      const d = summarize(user);
      const u = usageOf(canUsage, user);
      const { topModels: _drop, ...uFull } = u || { topModels: undefined }; // C16：详情要全套（含 token 概览）；topModels 只给总览卡片用
      res.json({ ok: true, ...d, usage: u ? uFull : undefined });
    } catch (e) {
      log.warn('项目详情失败：' + (e as Error).message);
      res.status(500).json({ error: '汇总没成功，请稍后重试' });
    }
  });

  return r;
}
