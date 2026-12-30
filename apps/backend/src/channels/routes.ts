import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { platformMeta, type ChannelsStore } from './store.js';
import type { ChannelMessagesStore } from './messages-store.js';
import { getLiveSession, abortLiveSession } from './progress.js'; // 实时进度 + 停止生成
import type { ChannelAttachments } from './gateway-reply.js'; // ★网页输入框附件（与主对话同款）
import type { MediaStore } from '../media/store.js'; // ★画布改图产物落库（image-save）
import { fetchWeixinQrcode, pollWeixinStatus } from './wechat-ilink.js';
import { fetchWecomQrcode, pollWecomScan } from './wecom-qc.js';
import type { GatewayAccessStore, GatewayAccessMode } from './gateway-access.js';
import { channelOutageSince } from '../gateways/outage-watch.js'; // 「外部通道」页面叠实时断线状态（2026-09-18）

/** 网关启停钩子：登录成功即拉起收发循环、停用/删除即停掉（由 bootstrap 注入 WechatGateway）。 */
export interface WechatGatewayHooks {
  startLoop(username: string, channelId: string): void;
  stopLoop(username: string, channelId: string): void;
  /** 网页端「外部通道」输入框：网页输入一条 → 引擎生成回复 → 同步发到微信 + 落 'out' 记录。 */
  replyFromWeb?(
    username: string,
    channelId: string,
    text: string,
    attachments?: ChannelAttachments,
    minimal?: boolean,
    skillIds?: string[],
  ): Promise<{ ok: boolean; error?: string }>;
  /** ★重新生成/编辑重发（2026-08-28·与主对话右键同款）：截断重跑（个人微信路）。 */
  rerunFromWeb?(
    username: string,
    channelId: string,
    opts: { truncateFrom?: string; newText?: string; fromName?: string },
  ): Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
}

/** 通用「凭据制网关」启停钩子（钉钉/企业微信等：凭据保存/启用即连、停用/删除即断；按工作区隔离）。 */
export interface GatewayLoopHooks {
  startLoop(workspaceKey: string, channelId: string): void;
  stopLoop(workspaceKey: string, channelId: string): void;
  /** 网页端「外部通道」输入框：网页输入一条 → 引擎生成回复 → 落 in/out 记录（企微/飞书/钉钉等非微信通道；修"输入框用不了"）。 */
  replyFromWeb?(
    workspaceKey: string,
    channelId: string,
    text: string,
    attachments?: ChannelAttachments,
    minimal?: boolean,
    skillIds?: string[],
  ): { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  /** ★重新生成/编辑重发（2026-08-28·与主对话右键同款）：截断重跑（官方网关路）。 */
  rerunFromWeb?(
    workspaceKey: string,
    channelId: string,
    opts: { truncateFrom?: string; newText?: string; fromName?: string },
  ): { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
}

/**
 * 外部通道管理（05 篇模块 9 / 权限 channels）：增删改查 + 启用/禁用 + 平台目录 + 扫码/状态查询。
 * 按用户隔离。凭据存入即加密，列表只回脱敏结构（hasCredentials + 指纹）。
 *
 * 诚实边界：微信类的"扫码登录、实时收发"由引擎层网关常驻进程完成（待协议选型与真机联调）；
 * 在网关接入前，/:id/qrcode 返回 { ready:false } 占位，绝不伪造二维码（体验第一 + 不糊弄）。
 */
export function createChannelsRouter(
  store: ChannelsStore,
  messagesStore: ChannelMessagesStore,
  gateway?: WechatGatewayHooks,
  dingtalk?: GatewayLoopHooks,
  wecom?: GatewayLoopHooks,
  feishu?: GatewayLoopHooks,
  media?: MediaStore,
  access?: GatewayAccessStore,
): Router {
  const r = Router();
  const perm = requirePermission('channels');
  /**
   * 叠上实时断线状态（2026-09-18·真机：个人微信通道断了一整夜，这页还挂着绿色「已连接」——通道记录里存的状态断网时不会变）：
   * 断线看守记着的「从什么时候开始连不上」满 2 分钟就随列表带上（重连的一两下不闪红），页面据此如实显示「连接异常」。
   * 只读、绝不改通道记录（个人微信收消息的循环只认记录里的「已连接」，改了会把它停掉）。
   */
  const listFor = (workspaceKey: string) => {
    const l = store.list(workspaceKey);
    const now = Date.now();
    return {
      ...l,
      channels: l.channels.map((c) => {
        const since = channelOutageSince(c.platform, workspaceKey, c.id);
        return since !== undefined && now - since >= 2 * 60_000 ? { ...c, outage: { since } } : c;
      }),
    };
  };
  /** 访问闸支持的平台（防止把任意字符串当平台写进闸配置）。 */
  const ACCESS_PLATFORMS = new Set(['wechat', 'dingtalk', 'wecom', 'feishu']);
  const readAccessState = (workspaceKey: string, platform: string) => {
    const cfg = access!.getConfig(workspaceKey, platform);
    return { mode: cfg.mode, allowed: cfg.allowed, seen: access!.listSeen(workspaceKey, platform) };
  };

  // 平台目录（接入方式 + 凭据字段说明），供前端渲染"新建通道"表单。
  r.get('/platforms', requireAuth, perm, (_req, res) => {
    res.json({ platforms: store.platforms() });
  });

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(listFor(a.workspaceKey));
  });

  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.create(a.workspaceKey, (req.body ?? {}) as Record<string, unknown>);
    if (!c) {
      res.status(400).json({ error: '平台不支持或通道数已达上限' });
      return;
    }
    // 钉钉（官方凭据制）：创建即带凭据 → 立即拉起官方 Stream 连接（个人微信走扫码、不在此触发）。
    if (c.platform === 'dingtalk' && c.hasCredentials) dingtalk?.startLoop(a.workspaceKey, c.id);
    if (c.platform === 'wecom' && c.hasCredentials) wecom?.startLoop(a.workspaceKey, c.id);
    if (c.platform === 'feishu' && c.hasCredentials) feishu?.startLoop(a.workspaceKey, c.id);
    res.json({ ok: true, channel: c, ...listFor(a.workspaceKey) });
  });

  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.update(a.workspaceKey, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    // 钉钉：凭据可能已更新 → 先断后连，用新凭据重连（仅启用且有凭据时）。
    if (c.platform === 'dingtalk') {
      dingtalk?.stopLoop(a.workspaceKey, c.id);
      if (c.enabled && c.hasCredentials) dingtalk?.startLoop(a.workspaceKey, c.id);
    }
    if (c.platform === 'wecom') {
      wecom?.stopLoop(a.workspaceKey, c.id);
      if (c.enabled && c.hasCredentials) wecom?.startLoop(a.workspaceKey, c.id);
    }
    if (c.platform === 'feishu') {
      feishu?.stopLoop(a.workspaceKey, c.id);
      if (c.enabled && c.hasCredentials) feishu?.startLoop(a.workspaceKey, c.id);
    }
    res.json({ ok: true, channel: c, ...listFor(a.workspaceKey) });
  });

  r.post('/:id/enabled', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    const c = store.setEnabled(a.workspaceKey, req.params.id, enabled);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    // 停用即停循环；重新启用且已连接则拉起（防回环/止损）。
    if (c.platform === 'wechat') {
      if (!enabled) gateway?.stopLoop(a.workspaceKey, c.id);
      else if (c.status === 'connected') gateway?.startLoop(a.workspaceKey, c.id);
    } else if (c.platform === 'dingtalk') {
      if (enabled && c.hasCredentials) dingtalk?.startLoop(a.workspaceKey, c.id);
      else dingtalk?.stopLoop(a.workspaceKey, c.id);
    } else if (c.platform === 'wecom') {
      if (enabled && c.hasCredentials) wecom?.startLoop(a.workspaceKey, c.id);
      else wecom?.stopLoop(a.workspaceKey, c.id);
    } else if (c.platform === 'feishu') {
      if (enabled && c.hasCredentials) feishu?.startLoop(a.workspaceKey, c.id);
      else feishu?.stopLoop(a.workspaceKey, c.id);
    }
    res.json({ ok: true, channel: c, ...listFor(a.workspaceKey) });
  });

  // 连接状态（前端轮询用）。
  r.get('/:id/status', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    res.json({ status: c.status, enabled: c.enabled, lastError: c.lastError });
  });

  // 对话记录（任务A）：查看该通道收发的文本（只读，绝不含 token/凭据）。
// 实时进度：通道长任务进行中的最新阶段（等回复时前端轮询·内存态·不落盘）
  r.get('/:id/progress', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ls = getLiveSession(a.workspaceKey, req.params.id);
    res.json(ls);
  });

  // ★SSE 真实时流式（2026-08-28·毫秒级推送·200ms 间隔）：直播会话数据有变即推·结束即关。
  r.get('/:id/stream', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ws = a.workspaceKey;
    const ch = req.params.id;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(':ok\n\n');
    let closed = false;
    let endTimer: ReturnType<typeof setTimeout> | null = null;
    const tick = setInterval(() => {
      if (closed) return;
      const ls = getLiveSession(ws, ch);
      try { res.write(`data: ${JSON.stringify(ls)}\n\n`); } catch { cleanup(); return; }
      if (!ls.active) {
        if (!endTimer) endTimer = setTimeout(cleanup, 3000);
      } else if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    }, 200);
    // 5 分钟安全兜底（2026-10-18 审查 P1-10）：原先这个 setTimeout 既没存句柄也没 unref、cleanup 里也不清自己——
    // 每条 SSE 断开后仍残留一个最长 5 分钟的定时器与整段闭包。现在存成变量，cleanup 里一并 clear。
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(tick);
      if (endTimer) clearTimeout(endTimer);
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
      try { res.end(); } catch { /* already closed */ }
    };
    req.on('close', cleanup);
    fallbackTimer = setTimeout(cleanup, 5 * 60 * 1000);
    fallbackTimer.unref?.(); // 不拖住进程退出
  });

    r.get('/:id/messages', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    res.json({ messages: messagesStore.list(a.workspaceKey, req.params.id) });
  });

  // 清空某通道的对话记录（任务A）。
  r.delete('/:id/messages', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    messagesStore.clear(a.workspaceKey, req.params.id);
    res.json({ ok: true });
  });

  // 删除某通道里的一条记录（用户：每条输入/输出可右键单独删除）。
  r.delete('/:id/messages/:msgId', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const ok = messagesStore.deleteOne(a.workspaceKey, req.params.id, req.params.msgId);
    res.status(ok ? 200 : 404).json({ ok });
  });

  // ★回复反馈（2026-08-28·与主对话同款·13 篇五）：👍/👎 + 踩的可选原因——随消息持久化（幂等·原地更新）。
  //   rating 传 ''＝撤销反馈。原因 ≤200 字（一句话即可·不上限滥用）。
  r.post('/:id/messages/:msgId/feedback', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const rating = (req.body as { rating?: unknown })?.rating;
    if (rating !== 'up' && rating !== 'down' && rating !== '') {
      res.status(400).json({ error: 'rating 只能是 up / down / 空串（撤销）' });
      return;
    }
    const reason = String((req.body as { reason?: unknown })?.reason ?? '').trim().slice(0, 200) || undefined;
    const ok = messagesStore.update(a.workspaceKey, req.params.id, req.params.msgId, rating === '' ? { feedback: undefined } : { feedback: { rating, reason, at: Date.now() } });
    res.status(ok ? 200 : 404).json({ ok });
  });

  // 网页端「外部通道」输入框（用户）：网页输入一条 → 引擎生成回复 → 同步发到微信 + 落记录。
  // 引擎生成在网关里后台异步进行，这里校验后即返回；网页端靠对话记录实时刷新看到回复。
  r.post('/:id/reply', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const text = String((req.body as { text?: unknown })?.text ?? '').trim();
    if (!text) {
      res.status(400).json({ error: '消息不能为空（外部通道发附件请配一句话）' });
      return;
    }
    // ★网页输入框附件（2026-08-28·与主对话同款）：图片 dataUrl（≤8 张·必须 data:image/）+ 文档（≤8 份·text/dataUrl 至少其一）
    //   + 音视频（2026-08-29 放行：mediaUrl 必须是本服务同源 /api/media/ 引用——后端转写成文字再进引擎·断点续传·转完删源）。
    const raw = req.body as { images?: unknown; files?: unknown };
    // 音视频带了非同源 mediaUrl → 显式拒收（绝不静默丢弃：外链/滥用一眼看清原因）。
    if (Array.isArray(raw.files)) {
      const badMedia = raw.files.find((x) => {
        if (!x || typeof x !== 'object') return false;
        const f = x as { mime?: unknown; mediaUrl?: unknown };
        const isMedia = typeof f.mime === 'string' && (f.mime.startsWith('audio/') || f.mime.startsWith('video/'));
        return isMedia && typeof f.mediaUrl === 'string' && !f.mediaUrl.startsWith('/api/media/');
      });
      if (badMedia) {
        res.status(400).json({ error: '音视频附件只认本服务上传的媒体引用（请重新上传该文件）' });
        return;
      }
    }
    let attachments: ChannelAttachments | undefined;
    const images = Array.isArray(raw.images)
      ? raw.images.filter((x): x is string => typeof x === 'string' && x.startsWith('data:image/') && x.length < 12_000_000).slice(0, 8)
      : [];
    const files = Array.isArray(raw.files)
      ? raw.files.filter((x): x is { name?: unknown; mime?: unknown; text?: unknown; dataUrl?: string; mediaUrl?: string } => {
          if (!x || typeof x !== 'object') return false;
          const f = x as { text?: unknown; dataUrl?: unknown; mime?: unknown; mediaUrl?: unknown };
          const hasText = typeof f.text === 'string' && f.text.trim();
          const hasData = typeof f.dataUrl === 'string' && f.dataUrl.startsWith('data:') && f.dataUrl.length < 24_000_000;
          // 音视频：只认本服务同源媒体引用（防 SSRF/外链滥用），转写由后端做
          const isMedia = typeof f.mime === 'string' && (f.mime.startsWith('audio/') || f.mime.startsWith('video/'));
          const hasMediaUrl = typeof f.mediaUrl === 'string' && f.mediaUrl.startsWith('/api/media/') && f.mediaUrl.length < 500;
          if (isMedia) return hasMediaUrl; // 音视频必须走 mediaUrl（dataUrl 直传体积不经济）
          if (!hasText && !hasData && !hasMediaUrl) return false;
          return true;
        }).map((f) => ({
          name: typeof (f as { name?: unknown }).name === 'string' ? String((f as { name?: unknown }).name).slice(0, 200) : undefined,
          mime: typeof (f as { mime?: unknown }).mime === 'string' ? String((f as { mime?: unknown }).mime).slice(0, 120) : undefined,
          ...(typeof (f as { text?: unknown }).text === 'string' ? { text: String((f as { text?: unknown }).text).slice(0, 400_000) } : {}),
          ...(typeof f.dataUrl === 'string' ? { dataUrl: f.dataUrl } : {}),
          ...(typeof (f as { mediaUrl?: unknown }).mediaUrl === 'string' ? { mediaUrl: (f as { mediaUrl: string }).mediaUrl } : {}),
        })).slice(0, 8)
      : [];
    if (images.length || files.length) attachments = { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
    // ★极简模式（2026-08-29·与主对话同款）：开着则本轮跳过技能/记忆/知识库自动加注+推理档压底——极速直答（能力工具全开不砍）。
    const minimal = (req.body as { minimal?: unknown })?.minimal === true;
    // ★手动选用技能（2026-08-29·与主对话同款）：本轮点名要用的技能 id（≤10·与 chat/routes 同注入位）。
    const skillIds = (Array.isArray((req.body as { skillIds?: unknown })?.skillIds)
      ? (req.body as { skillIds?: unknown[] }).skillIds!.filter((x): x is string => typeof x === 'string' && !!x).slice(0, 10)
      : undefined) || undefined;
    // 按平台分发到对应网关的 replyFromWeb（个人微信→wechat；企微/飞书/钉钉→各自网关。修用户"非微信通道输入框用不了"）。
    let result: { ok: boolean; error?: string };
    if (c.platform === 'wechat') {
      if (!gateway?.replyFromWeb) {
        res.status(503).json({ error: '微信网关未就绪' });
        return;
      }
      result = await gateway.replyFromWeb(a.workspaceKey, req.params.id, text, attachments, minimal, skillIds);
    } else {
      const g =
        c.platform === 'wecom' ? wecom : c.platform === 'feishu' ? feishu : c.platform === 'dingtalk' ? dingtalk : undefined;
      if (!g?.replyFromWeb) {
        res.status(503).json({ error: '该通道暂不支持网页端输入' });
        return;
      }
      result = await g.replyFromWeb(a.workspaceKey, req.params.id, text, attachments, minimal, skillIds);
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  // ★重新生成（2026-08-28·与主对话 ↻ 同款）：从指定 out 消息（缺省＝最后一条）起截断，
  //   取截断后最后一条用户输入重跑（不新增 in 记录）。生成中不许重跑（先停或等完成·防同通道双开引擎）。
  r.post('/:id/regenerate', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const ls = getLiveSession(a.workspaceKey, req.params.id);
    if (ls.active && ls.generating) {
      res.status(409).json({ error: '正在生成中——先停止或等它完成，再重新生成' });
      return;
    }
    const msgId = String((req.body as { msgId?: unknown })?.msgId ?? '').trim() || undefined;
    const g = c.platform === 'wechat' ? gateway : c.platform === 'wecom' ? wecom : c.platform === 'feishu' ? feishu : c.platform === 'dingtalk' ? dingtalk : undefined;
    if (!g?.rerunFromWeb) {
      res.status(503).json({ error: '该通道暂不支持重新生成' });
      return;
    }
    const result = await g.rerunFromWeb(a.workspaceKey, req.params.id, { truncateFrom: msgId });
    res.status(result.ok ? 200 : 400).json(result);
  });

  // ★编辑并重发（2026-08-28·与主对话右键同款）：从指定 in 消息起截断、落一条改写后的新 in（保留原来源标识）、重跑。
  r.post('/:id/edit-resend', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const ls = getLiveSession(a.workspaceKey, req.params.id);
    if (ls.active && ls.generating) {
      res.status(409).json({ error: '正在生成中——先停止或等它完成，再编辑重发' });
      return;
    }
    const msgId = String((req.body as { msgId?: unknown })?.msgId ?? '').trim();
    const text = String((req.body as { text?: unknown })?.text ?? '').trim();
    if (!msgId || !text) {
      res.status(400).json({ error: '缺少消息 id 或新文本' });
      return;
    }
    // 原消息的来源标识（微信/企微那边谁发的）截断前先取出来，新 in 沿用（不把外部用户消息改标成「网页」）。
    const orig = messagesStore.list(a.workspaceKey, req.params.id).find((m) => m.id === msgId);
    if (!orig || orig.direction !== 'in') {
      res.status(404).json({ error: '只能编辑你发出的消息' });
      return;
    }
    const g = c.platform === 'wechat' ? gateway : c.platform === 'wecom' ? wecom : c.platform === 'feishu' ? feishu : c.platform === 'dingtalk' ? dingtalk : undefined;
    if (!g?.rerunFromWeb) {
      res.status(503).json({ error: '该通道暂不支持编辑重发' });
      return;
    }
    const result = await g.rerunFromWeb(a.workspaceKey, req.params.id, { truncateFrom: msgId, newText: text, fromName: orig.fromName });
    res.status(result.ok ? 200 : 400).json(result);
  });

  // ★停止生成（2026-08-28·与主对话停止键同款·用户「外部通道要和对话窗口一样」）：
  //   杀掉该通道在跑的引擎子进程（网页输入/企微等外部消息触发的生成都能停），立即释放算力/额度。
  //   已生成的部分内容照常落记录（诚实保留，绝不白等白烧）；等待自动重试期间被停也不再重试。
  //   幂等：没有在跑的生成也返回 ok（前端 fire-and-forget）。
  r.post('/:id/cancel', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const stopped = abortLiveSession(a.workspaceKey, req.params.id);
    res.json({ ok: true, stopped });
  });

  // ★产物落库（2026-08-29 第十二轮泛化）：画布改图（image）+ PPT 在线编辑等文档（file·带原文件名）→
  //   记一条 out 图片消息（带「画布改图」标注与重绘说明）——通道消息由后端权威落库，前端轮询即见。
  //   b64 必须是 image/*（白名单收紧·≤12MB）；media 未注入（旧装配）→ 503 如实说明。
  r.post('/:id/image-save', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    if (!media) {
      res.status(503).json({ error: '媒体库未就绪，暂不能保存改图结果' });
      return;
    }
    const body = req.body as { b64?: unknown; mime?: unknown; note?: unknown; fileName?: unknown };
    const b64 = typeof body.b64 === 'string' ? body.b64 : '';
    const rawMime = typeof body.mime === 'string' ? body.mime : '';
    const isImage = rawMime.startsWith('image/');
    const mime = isImage ? rawMime : rawMime || 'application/octet-stream';
    const fileName = typeof body.fileName === 'string' ? body.fileName.trim().slice(0, 200) : '文件';
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
    if (!b64 || b64.length > 24_000_000) {
      res.status(400).json({ error: '缺少数据或超出大小限制' });
      return;
    }
    try {
      // 图片走图床（空图防线）；文档（PPT 在线编辑产物等）走文件库·带原文件名。
      const url = isImage
        ? media.save(a.workspaceKey, b64, mime)
        : media.saveFileB64(a.workspaceKey, b64, (fileName.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin', mime, fileName);
      messagesStore.append(a.workspaceKey, req.params.id, {
        id: randomUUID(),
        direction: 'out',
        text: isImage ? `[画布改图]${note ? ' ' + note : ''}` : `[在线编辑] ${fileName}`,
        ts: Date.now(),
        kind: isImage ? 'image' : 'file',
        url,
        ...(isImage ? {} : { fileName }),
        mime,
      });
      res.json({ ok: true, url });
    } catch (e) {
      res.status(500).json({ error: '保存失败：' + (e as Error).message });
    }
  });

  // 微信扫码登录：真调 iLink 协议取二维码（个人微信，已实测匿名可取码 ret:0）。
  r.get('/:id/qrcode', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const meta = platformMeta(c.platform);
    if (meta?.authMethod !== 'scan') {
      res.status(400).json({ error: '该平台不使用扫码登录，请填写凭据' });
      return;
    }
    try {
      if (c.platform === 'wechat') {
        const qr = await fetchWeixinQrcode();
        res.json({ ready: true, qrcode: qr.qrcode, qrcodeUrl: qr.qrcodeUrl });
      } else if (c.platform === 'wecom') {
        // 企业微信官方 AI快连：取码（scode 用于轮询，auth_url 渲染成二维码）。
        const qr = await fetchWecomQrcode();
        res.json({ ready: true, qrcode: qr.scode, qrcodeUrl: qr.authUrl });
      } else {
        res.json({ ready: false, qrcode: null, reason: '该平台扫码方式待接入。' });
      }
    } catch (e) {
      res.status(502).json({ ready: false, error: (e as Error).message });
    }
  });

  // 微信扫码状态轮询：扫码确认后拿到账号 token，存为会话、通道置为已连接。
  r.get('/:id/login-status', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const qrcode = String(req.query.qrcode || '');
    if (!qrcode) {
      res.status(400).json({ error: '缺少 qrcode' });
      return;
    }
    // 企业微信：轮询官方 AI快连扫码状态；确认后把扫码取得的 bot 凭据加密落盘 + 启 openws 长连接网关。
    if (c.platform === 'wecom') {
      const wr = await pollWecomScan(qrcode);
      if (wr.phase === 'confirmed' && wr.botId && wr.secret) {
        store.update(a.workspaceKey, c.id, { credentials: { botId: wr.botId, secret: wr.secret } });
        store.setStatus(a.workspaceKey, c.id, 'connected');
        wecom?.startLoop(a.workspaceKey, c.id);
      }
      res.json({ phase: wr.phase, nickname: wr.nickname });
      return;
    }
    const st = await pollWeixinStatus(qrcode);
    if (st.phase === 'confirmed' && st.token) {
      // 平台给这个账号的业务服务地址一并记进加密会话（之后收发消息、要上传地址都以它为准；没给就用默认地址）；
      //   baseChecked 记「这次登录核过有没有给」，好和此前版本没核过的老登录分开说。
      store.setSession(a.workspaceKey, c.id, { token: st.token, nickname: st.nickname || '', baseChecked: '1', ...(st.baseUrl ? { baseUrl: st.baseUrl } : {}) });
      store.setStatus(a.workspaceKey, c.id, 'connected');
      // 登录成功即拉起收发循环（无需等下一轮定时扫描）。
      gateway?.startLoop(a.workspaceKey, c.id);
    }
    res.json({ phase: st.phase, nickname: st.nickname });
  });

  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    // 删除前先停掉收发循环（避免对已删通道继续轮询）。
    gateway?.stopLoop(a.workspaceKey, req.params.id);
    dingtalk?.stopLoop(a.workspaceKey, req.params.id);
    wecom?.stopLoop(a.workspaceKey, req.params.id);
    feishu?.stopLoop(a.workspaceKey, req.params.id);
    const ok = store.remove(a.workspaceKey, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...listFor(a.workspaceKey) });
  });

  // —— 网关访问闸（06 篇 §五「配对/审批」）：决定「某平台上谁能驱动本角色机器人」，防陌生人白嫖额度 ——
  //    全部按调用者的角色工作区(a.workspaceKey) + 路径平台隔离；默认 all（全放行、零回归），仅拥有者切 allowlist 才拦。
  const requireAccess = (res: import('express').Response, platform: string): boolean => {
    if (!access) {
      res.status(501).json({ error: '访问闸未启用' });
      return false;
    }
    if (!ACCESS_PLATFORMS.has(platform)) {
      res.status(400).json({ error: '不支持的平台' });
      return false;
    }
    return true;
  };

  // 读取某平台访问闸现状：模式 + 白名单 + 求聊清单（被拦下的陌生人，供拥有者审阅放行）。
  r.get('/access/:platform', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const platform = req.params.platform;
    if (!requireAccess(res, platform)) return;
    res.json(readAccessState(a.workspaceKey, platform));
  });

  // 切换模式：all（全放行）/ allowlist（仅白名单可聊）。
  r.put('/access/:platform/mode', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const platform = req.params.platform;
    if (!requireAccess(res, platform)) return;
    const mode = (req.body ?? {}).mode as GatewayAccessMode;
    if (mode !== 'all' && mode !== 'allowlist') {
      res.status(400).json({ error: 'mode 必须是 all 或 allowlist' });
      return;
    }
    access!.setMode(a.workspaceKey, platform, mode);
    res.json(readAccessState(a.workspaceKey, platform));
  });

  // 放行某发信人（加入白名单，并从求聊清单移除）。
  r.post('/access/:platform/allow', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const platform = req.params.platform;
    if (!requireAccess(res, platform)) return;
    const senderId = String((req.body ?? {}).senderId || '').trim();
    if (!senderId) {
      res.status(400).json({ error: '缺少 senderId' });
      return;
    }
    const added = access!.allow(a.workspaceKey, platform, senderId);
    res.json({ added, ...readAccessState(a.workspaceKey, platform) });
  });

  // 移出白名单（不再放行）。
  r.post('/access/:platform/disallow', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const platform = req.params.platform;
    if (!requireAccess(res, platform)) return;
    const senderId = String((req.body ?? {}).senderId || '').trim();
    if (!senderId) {
      res.status(400).json({ error: '缺少 senderId' });
      return;
    }
    const removed = access!.disallow(a.workspaceKey, platform, senderId);
    res.json({ removed, ...readAccessState(a.workspaceKey, platform) });
  });

  // 清空求聊清单（senderId 省略＝清全部；指定＝只清那一个）。
  r.post('/access/:platform/clear-seen', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const platform = req.params.platform;
    if (!requireAccess(res, platform)) return;
    const senderId = String((req.body ?? {}).senderId || '').trim() || undefined;
    access!.clearSeen(a.workspaceKey, platform, senderId);
    res.json(readAccessState(a.workspaceKey, platform));
  });

  return r;
}
