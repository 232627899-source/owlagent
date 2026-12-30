import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { ModelStore, ProviderType } from './store.js';
import type { PersonaStore } from '../personas/store.js';
import type { AccountStore } from '../auth/accounts.js';
import { isPublicMode } from '../config/paths.js';
import { assertOutboundEndpoint, outboundPolicyFor } from '../core/outbound.js';
import { createLogger } from '../core/logger.js';
import * as alerts from '../core/alerts.js'; // T143：本人相关的系统告警随 providers 一起回（面板红徽章的真数据源）
import { smartFetch } from '../core/proxy.js';
import { embedRemote } from '../knowledge/embedder.js';
import { preflightCodingProviders, summarizeCodingPreflight } from '../core/coding-preflight.js';
import { runEngineMediaSchema } from '../core/engine-run.js';
import { forgetProviderHealth, keyHealthStatus, patrolKeys, startKeyHealthPatrol } from './health.js';
import { normalizeBaseURL, providerBaseURL, probeModelList } from './model-list.js';
import { blockedChatChoice, canRouteModel, hasRoleModel, type UsageRole, modelFitsRole, modelRouteIssue, pickRoleModel, resolveChatDefault } from './model-kinds.js';
import { routingRevision, selectionConflict } from './selection.js';
import { InventoryError, validModelId, verifyInventory } from './inventory.js';
import { effectiveReasoningLevel, reasoningProfileFor } from './reasoning.js';
import { isZeroTokenBase, zeroTokenScope, zeroTokenProviderName } from './zero-token-catalog.js';

const log = createLogger('models');

const VALID_TYPES: ProviderType[] = ['openai-compatible', 'anthropic', 'ollama'];

export { normalizeBaseURL, providerBaseURL };

/** 测连通：调 OpenAI 兼容 /models（或 Ollama /api/tags），拿到模型列表即视为通。 */
async function testConnection(
  type: ProviderType,
  baseURL: string,
  apiKey?: string,
  role?: string,
): Promise<{ ok: boolean; models?: string[]; error?: string }> {
  const result = await probeModelList({ protocol: type, baseURL, apiKey }, outboundPolicyFor(role));
  return result.ok ? result : { ok: false, error: result.error };
}

/**
 * 向量(嵌入)模型「真的能算出向量吗」自测（用户「配置好后你都要真实测试一下是否可用」——编程模型早有此待遇，向量模型现补齐）：
 * 光 ping /models 只证明「连得上、有这些模型名」，证明不了这个模型走 /embeddings 真能吐出向量——而向量模型正是云端并发分流的承重件，
 * 配错(模型名不对/该地址根本没有 /embeddings/填的是对话模型)只会在检索时**静默回落关键词**，用户以为摊给云端了其实没有。
 * 这里复用生产同一条 embedRemote（真发一次最小 /embeddings·同一套代理路由与错误处理），算出向量＝真可用并给维度，算不出＝如实报原因。
 * 只认 OpenAI 兼容（embedRemote 打的就是 OpenAI 式 /embeddings；Ollama 另有 /api/embeddings，不在此路，交由调用方跳过）。
 */
async function probeEmbedding(
  baseURL: string,
  apiKey: string | undefined,
  model: string,
  role?: string,
): Promise<{ ok: boolean; dim?: number; error?: string }> {
  try {
    const vecs = await embedRemote({ baseURL: normalizeBaseURL(baseURL), apiKey, model }, ['连通性测试'], 12000, 0, outboundPolicyFor(role));
    const dim = vecs[0]?.length ?? 0;
    if (!dim) return { ok: false, error: '返回了空向量' };
    return { ok: true, dim };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}


/**
 * 公开模式下的「出站地址」护栏（2026-10-18 审查发现）：/test、/providers/ark-test 都吃用户填的 baseURL
 * 并把状态码原样回显——不挡就是一台现成的内网端口探测器（SSRF）。
 * 本机与管理员保留内网模型；普通公开用户默认拒绝，确要内网网关时用 OWLAGENT_ALLOW_PRIVATE_ENDPOINTS=1 明确放行。
 */
/** 只依赖「能回状态码和 JSON」的最小形状：Express 的 Response 天然满足，单测也不必强转类型。 */
export function guardOutboundEndpoint(
  baseURL: string,
  res: { status: (n: number) => { json: (b: unknown) => unknown } },
  role?: string,
): boolean {
  const g = assertOutboundEndpoint(String(baseURL || ''), outboundPolicyFor(role));
  if (!g.ok) {
    res.status(400).json({ ok: false, error: g.error + '（云端部署默认不允许普通用户探测内网；确有内网模型网关，请由管理员配置或设 OWLAGENT_ALLOW_PRIVATE_ENDPOINTS=1）' });
    return false;
  }
  return true;
}

export function createModelsRouter(
  store: ModelStore,
  personas?: PersonaStore,
  accounts?: AccountStore,
): Router {
  const r = Router();
  r.use(requireAuth, requirePermission('models'));

  /** 某用户自己全部「工作区键＋可读名」：默认角色（键＝用户名，名＝默认助手名）＋ 各角色（键＝r:&lt;id&gt;，名＝角色名）。 */
  const userWorkspaceKeys = (username: string): Array<{ key: string; label: string }> => {
    if (personas) {
      try {
        const { personas: list, defaultRole } = personas.list(username);
        const out: Array<{ key: string; label: string }> = [
          { key: username, label: defaultRole?.name || '默认助手' },
        ];
        for (const p of list) if (p.workspaceKey) out.push({ key: p.workspaceKey, label: p.name });
        return out;
      } catch {
        /* 角色解析异常 → 退回仅默认角色 */
      }
    }
    return [{ key: username, label: '默认助手' }];
  };

  /** 把「工作区键」反解成可读名（用户名·角色名），供「他人共享给我」展示。找不到→原样返回键。 */
  const labelForWorkspaceKey = (key: string): string => {
    if (accounts) {
      const direct = accounts.findByUsername(key); // 键＝用户名 → 该用户的默认助手
      if (direct) {
        try {
          return `${key} · ${personas?.list(key).defaultRole?.name || '默认助手'}`;
        } catch {
          return key;
        }
      }
      if (personas) {
        for (const acc of accounts.list()) {
          try {
            for (const p of personas.list(acc.username).personas) {
              if (p.workspaceKey === key) return `${acc.username} · ${p.name}`;
            }
          } catch {
            /* 跳过解析异常的用户 */
          }
        }
      }
    }
    return key;
  };

  /** 其他可作为共享对象的用户（排除自己 / 已禁用 / 已过期）。 */
  const shareableAccounts = (selfUsername: string): string[] => {
    if (!accounts) return [];
    const now = Date.now();
    return accounts
      .list()
      .filter((acc) => acc.username !== selfUsername && !acc.disabled && !(acc.expiresAt && acc.expiresAt < now))
      .map((acc) => acc.username);
  };

  r.get('/state', (_req, res) => {
    const a = getAuth(res)!;
    const hasModel = store.hasModel(a.workspaceKey);
    // 新手引导裁决（唯一口径·三处入口——登录/首启/代登——都吃它，用户 2026-07-22 拍板）：
    //   **只看当前工作区有无可用模型**（自有或他人共享下发的都算「配置过」）：
    //     有 → 绝不弹配置引导（配置过大模型的账号/角色不再出现引导流程）；
    //     没有 → 弹五步向导（没配置过大模型的账号/空角色该被引导）。
    //   不再看 onboardedAt 落账标记（它会遮蔽「有模型的用户切到空角色」这条新规则——
    //   空角色该弹还得弹）；POST /auth/onboarded 仍照常记录完成/跳过、只是不再参与裁决。
    const needsOnboarding = !hasModel;
    // T102：公开模式（云服务器）下、当前就是内置 admin、且初始密码文件还在 → 前端先走「改密」再进首页。
    //   本地桌面模式恒 false（单机使用绝不被打断，改密提醒留在设置页温和提示）。
    const mustChangePassword = isPublicMode() && a.username === 'admin' && !!accounts?.hasInitialPasswordFile();
    res.json({ hasModel, needsOnboarding, mustChangePassword });
  });

  // 管理页携带载入时的工作区与版本。保留原接口，便于其他配置入口和旧客户端继续使用。
  r.post(['/default', '/roles', '/providers', '/providers/ark-autosetup', '/harness', '/media-schema', '/media-params', '/expert', '/share', '/share/revoke'], (req, res, next) => {
    const scope = req.body?.workspace;
    const expected = req.body?.inventory;
    if (scope === undefined && expected === undefined) return next();
    const key = getAuth(res)!.workspaceKey;
    if ((scope !== undefined && scope !== key) || (expected !== undefined && expected?.workspace !== key)) {
      res.status(409).json({ ok: false, code: 'MODEL_SCOPE_CHANGED', error: '当前角色已切换，请重新打开模型配置。' });
      return;
    }
    if (expected !== undefined && expected?.revision !== store.getInventory(key).revision) {
      res.status(409).json({ ok: false, code: 'MODEL_CHANGED', error: '模型配置已在别处更改，请核对刷新后的列表。' });
      return;
    }
    next();
  });

  function removeOwnedProvider(key: string, id: unknown, info = store.getInventory(key)) {
    const own = store.getOwnConfig(key);
    if (typeof id !== 'string' || !own.providers.some(p => p.id === id)) {
      throw new InventoryError('只能删除自有服务商。', 403);
    }
    if (info.inUseElsewhere.some(r => r.providerId === id)) {
      throw new InventoryError('其他用户或角色还在使用这家服务商，请先更换对应的模型。', 409);
    }
    const removedEmbedding = own.roles?.embedding?.providerId === id;
    store.deleteProvider(key, id);
    forgetProviderHealth(key, id);
    if (removedEmbedding) forgetProviderHealth(key, 'embedding');
  }

  r.post('/inventory', (req, res) => {
    const key = getAuth(res)!.workspaceKey;
    const input = req.body ?? {};
    try {
      let changed: number;
      if (input.action === 'delete-provider') {
        const info = store.getInventory(key);
        verifyInventory(info, input);
        removeOwnedProvider(key, input.providerId, info);
        changed = 1;
      } else {
        changed = store.changeInventory(key, input);
      }
      res.json({ ok: true, changed });
    } catch (e) {
      if (!(e instanceof InventoryError)) throw e;
      res.status(e.status).json({ ok: false, error: e.message, code: input.workspace !== key ? 'MODEL_SCOPE_CHANGED' : 'MODEL_INVENTORY' });
    }
  });

  r.get('/providers', (_req, res) => {
    const a = getAuth(res)!;
    // 可编辑列表限本人。对话默认值同时考虑仍然可用的共享模型。
    const cfg = store.getConfig(a.workspaceKey);
    const head = resolveChatDefault(cfg);
    // 他人共享给我的（只读展示）：脱敏服务商 + 可读来源名；零共享→[]（对不用共享的用户响应不变）。
    const shared = store
      .sharedWithMe(a.workspaceKey)
      .map((s) => ({ from: s.from, label: labelForWorkspaceKey(s.from), providers: s.providers }));
    res.json({
      providers: store.listProviders(a.workspaceKey),
      inventory: store.getInventory(a.workspaceKey),
      activeRoleId: a.workspaceKey === a.username ? '' : personas?.list(a.username).activeId,
      // ★T143：本人相关的系统告警（密钥失效 / 嵌入模型用不了）——面板据此给对应行亮红徽章。
      //   只给本人的（按 a.username 过滤），云端多客户互不可见；公开的 /api/health 只报计数不报明细。
      issues: alerts.issues({ to: a.username }).map((i) => ({ key: i.key, level: i.level, text: i.text, at: i.at })),
      blockedChat: blockedChatChoice(cfg),
      defaultProvider: head?.provider.id,
      defaultModel: head?.model,
      // 用途分配（七类模型·选中即用）：生图/编程/视频/语音→{providerId,model}；对话＝default、向量＝内置。
      roles: store.getRoles(a.workspaceKey),
      // 火山方舟套餐工具开关（豆包搜索/专业数据集）：前端「搜索」标签的「搜索引擎 / 数据集」子页据此回显开/关（用户 2026-07-08）。
      harness: store.getHarness(a.workspaceKey),
      // 他人共享给我的模型（只读，可在对话/用途里选用；本工作区无人共享时为空数组）。
      sharedWithMe: shared,
    });
  });

  // 切换成功时和打开选择器时共用当前选择。切换只回必需的字段，不再请求整份目录。
  function pickerChoice(workspace: string, cfg = store.getConfig(workspace)) {
    const head = resolveChatDefault(cfg);
    const profile = head ? reasoningProfileFor(head.provider, head.model) : reasoningProfileFor({ type: 'none' }, '');
    const level = effectiveReasoningLevel(profile.levels, store.getChatReasoning(workspace));
    return {
      workspace, routing: routingRevision(workspace, cfg),
      blockedChat: blockedChatChoice(cfg),
      current: head
        ? { providerId: head.provider.id, providerName: store.publicProvider(head.provider).name, model: head.model }
        : null,
      reasoning: { kind: profile.kind, label: profile.label, note: profile.note, level, levels: profile.levels },
    };
  }

  r.get('/chat-picker', (_req, res) => {
    const a = getAuth(res)!;
    const cfg = store.getConfig(a.workspaceKey);
    const groups = cfg.providers
      .map((p) => ({
        id: p.id,
        name: store.publicProvider(p).name,
        type: p.type,
        models: p.models.filter((m) => canRouteModel(m, p.type, 'chat', p.baseURL)),
      }))
      .filter((g) => g.models.length > 0);
    res.json({
      ...pickerChoice(a.workspaceKey, cfg),
      activeRoleId: a.workspaceKey === a.username ? '' : personas?.list(a.username).activeId,
      groups,
    });
  });

  r.post(['/default', '/reasoning'], (req, res, next) => {
    // 旧页面仍可调用旧接口。新版选择器同时提交打开时看到的角色与模型，仅用于核对。
    const expected = req.body?.expected;
    if (expected === undefined) return next();
    const a = getAuth(res)!;
    const cfg = store.getConfig(a.workspaceKey);
    const code = selectionConflict(expected, a.workspaceKey, resolveChatDefault(cfg), routingRevision(a.workspaceKey, cfg));
    if (code) {
      res.status(409).json({ ok: false, code, error: code === 'MODEL_SCOPE_CHANGED'
        ? '账号或角色已切换，请刷新页面后再选择。' : '模型设置已更改，请核对后重新选择。' });
      return;
    }
    next();
  });

  // 推理档位必须在当前模型支持的列表中。
  r.post('/reasoning', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { level?: string };
    const level = String(b.level ?? '').trim().toLowerCase();
    const head = resolveChatDefault(store.getConfig(a.workspaceKey));
    const profile = head ? reasoningProfileFor(head.provider, head.model) : reasoningProfileFor({ type: 'none' }, '');
    if (!profile.levels.length) {
      res.status(400).json({ ok: false, error: '当前模型没有可调的推理档位（' + profile.note + '）' });
      return;
    }
    if (!profile.levels.some((l) => l.key === level)) {
      res.status(400).json({ ok: false, error: '推理档位无效' });
      return;
    }
    const saved = store.setChatReasoning(a.workspaceKey, level);
    res.json({ ok: true, kind: profile.kind, level: saved, ...(req.body.expected ? { choice: pickerChoice(a.workspaceKey) } : {}) });
  });

  r.post('/test', async (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { type?: string; baseURL?: string; apiKey?: string; probeEmbedding?: boolean; model?: string };
    const type = (b.type ?? 'openai-compatible') as ProviderType;
    if (!b.baseURL) {
      res.status(400).json({ ok: false, error: '请填写接入地址' });
      return;
    }
    if (!guardOutboundEndpoint(b.baseURL, res, a.role)) return;
    const result = await testConnection(type, b.baseURL, b.apiKey, a.role);
    // 向量模型多走一步「真的能算出向量吗」：真发一次最小 /embeddings（复用生产 embedRemote），
    // 让配错当场暴露，而不是等检索时静默回落关键词、用户以为摊给云端了其实没有（用户「配置好后真实测试是否可用」）。
    // 只对 OpenAI 兼容且给了模型名时探；Ollama 走另一条嵌入端点、不在此路，跳过（保持 result 原样·零回归）。
    if (b.probeEmbedding && b.model && type !== 'ollama') {
      // 零词元按密钥分组授权。两次请求之间权限可能已变，不向未返回或非向量的型号发送探测。
      if (isZeroTokenBase(b.baseURL) && (!result.ok || !validModelId(b.model) ||
          !hasRoleModel({ type, baseURL: b.baseURL, models: result.models || [] }, b.model, 'embedding'))) {
        res.json(result);
        return;
      }
      const probe = await probeEmbedding(b.baseURL, b.apiKey, b.model, a.role);
      res.json({ ...result, embedOk: probe.ok, embedDim: probe.dim, embedError: probe.error });
      return;
    }
    res.json(result);
  });

  // 密钥健康巡检（T71·2026-09-03）：最近一轮巡检结果（管理员）；带 refresh=1 立即真巡一轮。
  r.get('/key-health', async (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可看密钥健康巡检' }); return; }
    if (req.query.refresh === '1') {
      const results = await patrolKeys(store, (username) => accounts?.findByUsername(username)?.role);
      res.json({ ok: true, at: Date.now(), results });
      return;
    }
    res.json({ ok: true, results: keyHealthStatus() });
  });

  // 编程大模型「真实可用」自测（用户 2026-06-20：「配置好后，你都要真实测试一下是否可用」）：
  // 不是简单 ping /models，而是按编程链**逐家真发一次最小请求**（走真引擎路径、连编程参数一起下发），
  // 连得上能回话＝可用，报错/超时/空回＝不可用并给原因。让系统替用户验，而不是让用户挨个手测。
  r.post('/coding/preflight', async (_req, res) => {
    const a = getAuth(res)!;
    try {
      const report = await preflightCodingProviders(store, a.workspaceKey);
      log.info(`用户 ${a.username} 编程模型自测：${report.okCount}/${report.total} 家可用`);
      res.json({ report, summary: summarizeCodingPreflight(report) });
    } catch (e) {
      // 自测本身出意外也绝不 500：兜底如实告知，绝不让诊断动作把页面打挂。
      res.status(200).json({ report: { configured: false, total: 0, okCount: 0, results: [] }, summary: `自测未能完成：${(e as Error).message}` });
    }
  });

  // 同一地址可以开通多个独立账号。同一账号再次导入才合并目录，显式编辑仍按指定 ID。
  function importTarget(workspace: string, type: ProviderType, base: string, apiKey?: string, group?: string) {
    return store.getOwnConfig(workspace).providers.find(p =>
      p.type === type && normalizeBaseURL(p.baseURL) === base &&
      (!group || zeroTokenScope(p.models, p.zeroTokenCombined) === group) &&
      (apiKey ? store.getApiKey(workspace, p.id) === apiKey : !p.apiKeyEncrypted));
  }

  const VALID_ROLES = ['image', 'coding', 'video', 'threed', 'voice', 'asr', 'music', 'embedding', 'translate'] as const;
  r.post('/providers', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as {
      id?: string;
      type?: string;
      name?: string;
      baseURL?: string;
      apiKey?: string;
      models?: string[];
      zeroTokenCombined?: boolean;
      contextWindow?: number;
      maxOutputTokens?: number;
      assignments?: Partial<Record<UsageRole, string>>;
    };
    const type = (b.type ?? 'openai-compatible') as ProviderType;
    if (!VALID_TYPES.includes(type) || typeof b.baseURL !== 'string' || !b.baseURL.trim() ||
        (b.apiKey != null && typeof b.apiKey !== 'string') || (b.id != null && typeof b.id !== 'string') ||
        typeof b.name !== 'string' || !b.name.trim()) {
      res.status(400).json({ error: '服务商信息不完整' });
      return;
    }
    if (!guardOutboundEndpoint(b.baseURL, res, a.role)) return;
    const baseURL = providerBaseURL(type, b.baseURL);
    if (b.models != null && (!Array.isArray(b.models) || !b.models.every(validModelId))) {
      res.status(400).json({ ok: false, error: '请填写有效的模型 ID，每个最多 512 个字符。' });
      return;
    }
    const models = [...new Set((b.models ?? []).map(m => m.trim()))];
    // 任一用途不匹配则整体拒绝。只允许本次选择的型号，不能借合并目录顺带指定其他模型。
    const defaults = b.assignments;
    if (defaults !== undefined && (!defaults || typeof defaults !== 'object' || Array.isArray(defaults) ||
        Object.entries(defaults).some(([role, model]) => (role !== 'chat' && !(VALID_ROLES as readonly string[]).includes(role)) ||
          typeof model !== 'string' || !hasRoleModel({ type, baseURL, models }, model, role as UsageRole)))) {
      res.status(400).json({ ok: false, error: '默认用途与本次选中的模型不匹配，未保存任何改动。' });
      return;
    }
    let connectionChanged = false;
    const own = b.id || defaults?.embedding ? store.getOwnConfig(a.workspaceKey) : undefined;
    const previousEmbedding = own?.roles?.embedding;
    if (b.id) {
      const current = own?.providers.find(p => p.id === b.id);
      if (!current) {
        res.status(409).json({ ok: false, error: '这个服务商已移除或不属于当前角色，请刷新后重试。' });
        return;
      }
      connectionChanged = current.type !== type || current.baseURL !== baseURL ||
        (!!b.apiKey && store.getApiKey(a.workspaceKey, current.id) !== b.apiKey);
      const info = store.getInventory(a.workspaceKey);
      const next = new Set(models);
      const prev = new Set(current.models);
      if ([...info.inUseElsewhere, ...info.reserved, ...info.params].some(ref =>
        ref.providerId === b.id && prev.has(ref.model) && !next.has(ref.model))) {
        res.status(409).json({ ok: false, error: '新清单会移除正在使用或已配置参数的型号，请先调整分配和参数。' });
        return;
      }
    }
    const zeroGroup = isZeroTokenBase(baseURL) && models.length
      ? zeroTokenScope(models, !b.id && b.zeroTokenCombined === true) : undefined;
    const existingZero = !b.id && zeroGroup
      ? importTarget(a.workspaceKey, type, baseURL, b.apiKey, zeroGroup)
      : undefined;
    const provider = store.upsertProvider(a.workspaceKey, {
      id: b.id || existingZero?.id,
      zeroTokenCombined: zeroGroup === 'all' ? true : undefined,
      assignments: defaults,
      type,
      // 重新导入一个分组时只补充型号，保留服务商的自定义名称。
      name: existingZero?.name ?? (zeroGroup && b.name.trim() === '零词元大模型' ? zeroTokenProviderName(zeroGroup) : b.name.trim()),
      // 存成规范基地址：削掉误粘的完整端点后缀与首尾空白，避免下游拼出 .../images/generations/images/generations 这类错地址。
      baseURL,
      apiKey: b.apiKey,
      // T113 上下文窗口（token·可不填）：正整数才收、上限一千万挡手滑；**不带该键就完全不动已存值**（与 store 的条件写入配套）
      ...(Number.isFinite(Number(b.contextWindow)) && Number(b.contextWindow) > 0
        ? { contextWindow: Math.min(Math.floor(Number(b.contextWindow)), 10_000_000) }
        : {}),
      // T112 单次最大输出（token·可不填）：**只在请求真带了这个键时**才透下去（不带＝保留已存值）；
      //   传 0/负数/非数字＝要清空 → 传 0 让 store 删键回到「不限制」。上限一百万挡手滑。
      ...(b.maxOutputTokens === undefined
        ? {}
        : {
            maxOutputTokens: Math.min(
              Math.max(Math.floor(Number(b.maxOutputTokens)) || 0, 0),
              1_000_000,
            ),
          }),
      // Re-adding one group may import a subset. Existing defaults and the other IDs must survive.
      models: existingZero ? [...new Set([...existingZero.models, ...models])] : models,
    });
    // 在旧一轮的枚举之后才新建的带密钥通道，也需要让显式刷新等待新一轮。
    if (connectionChanged || (!b.id && !existingZero && provider.hasKey)) forgetProviderHealth(a.workspaceKey, provider.id);
    if ((connectionChanged && previousEmbedding?.providerId === provider.id) ||
        (defaults?.embedding && (previousEmbedding?.providerId !== provider.id || previousEmbedding?.model !== defaults.embedding))) {
      forgetProviderHealth(a.workspaceKey, 'embedding');
    }
    log.info(`用户 ${a.username} 已保存服务商配置`);
    res.json({ ok: true, provider, ...(defaults ? { assignments: defaults } : {}) });
  });

  r.delete('/providers/:id', (req, res) => {
    const a = getAuth(res)!;
    try {
      removeOwnedProvider(a.workspaceKey, req.params.id);
      res.json({ ok: true });
    } catch (e) {
      if (!(e instanceof InventoryError)) throw e;
      res.status(e.status).json({ ok: false, error: e.message });
    }
  });

  // 拉取这把 ark 密钥下的可用模型清单（GET /models·OpenAI 兼容格式，实测同一把密钥能拉全量清单）——
  // 「一键配置」与「测试连通」共用同一份逻辑（一处改两处生效，绝不各写一套）。
  const arkFetchModels = async (
    apiKey: string,
    baseInput: string,
    role?: string,
  ): Promise<{ ok: true; alive: string[] } | { ok: false; error: string; status: number }> => {
    const base = normalizeBaseURL((baseInput || '').trim() || 'https://ark.cn-beijing.volces.com/api/v3');
    type M = { id?: string; status?: string };
    let list: M[];
    try {
      const resp = await smartFetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15_000),
      }, outboundPolicyFor(role));
      if (resp.status === 401 || resp.status === 403) {
        return { ok: false, error: '这把密钥无效或没有权限——到火山方舟控制台核对后再试', status: 400 };
      }
      if (!resp.ok) {
        return { ok: false, error: `没连上火山方舟（${resp.status}），稍后再试`, status: 502 };
      }
      const j = (await resp.json()) as { data?: M[] };
      if (!Array.isArray(j?.data)) return { ok: false, error: '服务商未返回有效的模型清单，原配置已保留。', status: 502 };
      list = j.data;
    } catch (e) {
      return { ok: false, error: '连不上火山方舟（' + (e as Error).message + '）——检查网络后重试', status: 502 };
    }
    const ids = new Set<string>();
    for (const item of list) {
      if (validModelId(item?.id) && !/^shutdown$/i.test(String(item.status ?? '').trim())) ids.add(item.id.trim());
    }
    const alive = [...ids];
    if (!alive.length) {
      return { ok: false, error: '这把密钥下没有可用模型——到火山方舟控制台确认已开通模型服务', status: 400 };
    }
    return { ok: true, alive };
  };

  // —— 测试连通（用户 2026-08-15「火山方舟一键配置也要有测试连通的功能」）——
  // 只验证这把密钥真能连上并看到模型，**不保存任何配置**；回执给「可用模型数 + 对话类几个」。
  r.post('/providers/ark-test', async (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { apiKey?: string; baseURL?: string };
    const apiKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
    if (!apiKey) {
      res.status(400).json({ error: '请把火山方舟的 API 密钥填上（ark- 开头那串，在火山方舟控制台「API Key」页创建）' });
      return;
    }
    if (b.baseURL != null && typeof b.baseURL !== 'string') {
      res.status(400).json({ ok: false, error: '请填写有效的服务地址。' });
      return;
    }
    if (b.baseURL && !guardOutboundEndpoint(b.baseURL, res, a.role)) return;
    const r = await arkFetchModels(apiKey, b.baseURL || '', a.role);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    const chatCount = r.alive.filter((m) => canRouteModel(m, 'openai-compatible', 'chat', b.baseURL || 'https://ark.cn-beijing.volces.com/api/v3')).length;
    log.info(`用户 ${a.username} 火山方舟密钥测试连通：${r.alive.length} 个模型可用`);
    res.json({ ok: true, modelCount: r.alive.length, chatCount });
  });

  // —— 火山方舟一键配置（用户 2026-08-15「我要的是一个火山方舟的密钥自动配置好所有的多模态模型」）——
  // 一把 ark 密钥 → GET /models（火山方舟支持·OpenAI 兼容格式，实测同一把密钥能拉全量清单）→ 按模型名
  // 自动归类（与全系统同一口径 modelFitsRole）→ 建/更新「火山方舟」服务商（模型全量入清单）→
  // 各用途自动选上最新型号（对话默认/生图/视频/3D/语音合成/语音识别，清单正序取末位＝最新版）。
  // 铁律：①只填空缺的用途，**绝不覆盖**用户已指定的选择；②向量(embedding)也一并自动配好（用户 2026-08-15
  // 明确「向量大模型如果有的话就一起配置好」；实测这把密钥清单有 8 个 embedding 模型——语音/音乐类清单里
  // 没有、没有就不配；仍只填空缺）；③密钥只存服务商条目、绝不回传前端；④语音识别/合成走火山套餐（AgentPlan）
  // 接口：订阅没开通/过期时对话里会如实提示并落本机兜底。
  r.post('/providers/ark-autosetup', async (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { apiKey?: string; baseURL?: string };
    const apiKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
    if (b.baseURL != null && typeof b.baseURL !== 'string') {
      res.status(400).json({ ok: false, error: '请填写有效的服务地址。' });
      return;
    }
    const base = normalizeBaseURL((b.baseURL || '').trim() || 'https://ark.cn-beijing.volces.com/api/v3');
    if (!apiKey) {
      res.status(400).json({ error: '请把火山方舟的 API 密钥填上（ark- 开头那串，在火山方舟控制台「API Key」页创建）' });
      return;
    }
    if (!guardOutboundEndpoint(base, res, a.role)) return;
    // 取清单与「测试连通」共用 arkFetchModels（同一逻辑只留一处）。
    const revision = store.getInventory(a.workspaceKey).revision;
    const fetched = await arkFetchModels(apiKey, base, a.role);
    if (!fetched.ok) {
      res.status(fetched.status).json({ error: fetched.error });
      return;
    }
    if (store.getInventory(a.workspaceKey).revision !== revision) {
      res.status(409).json({ ok: false, code: 'MODEL_CHANGED', error: '读取模型期间配置有变化，请刷新后重试。' });
      return;
    }
    const alive = fetched.alive;
    // 分类（同一口径 modelFitsRole；type 按 openai 兼容走正则）
    const chatModels = alive.filter((m) => canRouteModel(m, 'openai-compatible', 'chat', base));
    const candidate = { type: 'openai-compatible', baseURL: base, models: alive };
    const ownBefore = store.getOwnConfig(a.workspaceKey);
    const existing = importTarget(a.workspaceKey, 'openai-compatible', base, apiKey);
    const merged = [...new Set([...(existing?.models || []), ...alive])];
    const defaults: Partial<Record<UsageRole, string>> = {};
    const assigned: Record<string, string> = {};
    if (!ownBefore.defaultProvider && chatModels.length) {
      const seed = chatModels.filter(m => /^doubao-seed-\d/i.test(m));
      const m = pickRoleModel({ ...candidate, models: seed.length ? seed : chatModels }, 'chat')!;
      defaults.chat = m;
      assigned['对话'] = m;
    }
    const ROLE_KEYS: Array<{ role: 'image' | 'video' | 'threed' | 'voice' | 'asr' | 'music' | 'embedding'; label: string }> = [
      { role: 'image', label: '生图' },
      { role: 'video', label: '视频' },
      { role: 'threed', label: '生3D' },
      { role: 'voice', label: '语音合成' },
      { role: 'asr', label: '语音识别' },
      { role: 'music', label: '音乐' },
      // 向量也自动配好（用户 2026-08-15「向量大模型如果有的话就一起配置好」）：只填空缺、绝不覆盖你已指定的选择；
      // 这把密钥实测有 8 个 embedding 模型（清单里没有语音/音乐类，没有就不配、如实说明）。
      { role: 'embedding', label: '向量' },
    ];
    for (const { role, label } of ROLE_KEYS) {
      if (ownBefore.roles?.[role]) continue; // 你已指定，绝不覆盖
      const m = pickRoleModel(candidate, role);
      if (m) {
        defaults[role] = m;
        assigned[label] = m;
      }
    }
    const saved = store.upsertProvider(a.workspaceKey, {
      id: existing?.id,
      type: 'openai-compatible',
      name: existing?.name || '火山方舟',
      baseURL: base,
      apiKey,
      models: merged, assignments: defaults,
    });
    if (!existing && saved.hasKey) forgetProviderHealth(a.workspaceKey, saved.id);
    if (defaults.embedding) forgetProviderHealth(a.workspaceKey, 'embedding');
    // 各用途自动选型（只填空缺；以**自有**配置的已设项为准，绝不覆盖你指定的选择；清单末位＝最新型号）
    const embedCount = alive.filter((m) => /embedding|embed/i.test(m)).length;
    log.info(`用户 ${a.username} 火山方舟一键配置：${alive.length} 个模型（对话 ${chatModels.length}），自动选中 ${Object.keys(assigned).join('、') || '无空缺可填'}`);
    res.json({
      ok: true,
      provider: { id: saved.id, name: saved.name, baseURL: saved.baseURL },
      modelCount: alive.length,
      addedCount: merged.length - (existing?.models.length || 0),
      chatCount: chatModels.length,
      assigned,
      embedCount,
    });
  });

  r.post('/default', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { providerId?: string; model?: string };
    if (typeof b.providerId !== 'string' || !b.providerId.trim() || typeof b.model !== 'string' || !b.model.trim()) {
      res.status(400).json({ error: '参数不完整' });
      return;
    }
    if (!store.setDefault(a.workspaceKey, b.providerId, b.model)) {
      res.status(409).json({ ok: false, error: '该对话模型已不可用，请刷新列表后重新选择。' });
      return;
    }
    res.json({
      ok: true,
      ...(req.body.expected ? { choice: pickerChoice(a.workspaceKey) } : {}),
      ...(req.body.inventory ? { inventory: store.getInventory(a.workspaceKey) } : {}),
    });
  });

  // 模型用途分配（选中即用）：给某用途(生图/编程/视频/生3D/语音合成/语音识别/向量)指定具体模型；providerId/model 为空＝清除该用途。
  // threed＝生3D（用户 2026-07-10 新增，生图页「3D图」分栏用它）：清除＝无 3D 能力；指派＝用所选 3D 模型（火山方舟 seed3d/hyper3d/hitem3d）。
  // asr＝语音识别（用户 2026-07-08 新增，麦克风语音输入用它）：清除＝回本机免费识别；指派＝用所选云端识别模型（火山方舟豆包）。
  // embedding＝知识库向量模型（用户 2026-07-03 可切换）：清除＝回内置本地中文向量；指派＝用所选云端嵌入模型。
  r.post('/roles', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { role?: string; providerId?: string | null; model?: string | null };
    if (!b.role || !(VALID_ROLES as readonly string[]).includes(b.role)) {
      res.status(400).json({ error: '用途参数无效' });
      return;
    }
    if ((b.providerId !== null || b.model !== null) &&
        (typeof b.providerId !== 'string' || !b.providerId.trim() || typeof b.model !== 'string' || !b.model.trim())) {
      res.status(400).json({ ok: false, error: '请选择服务商和模型。' });
      return;
    }
    if (b.providerId && b.model && !(b.role === 'voice' && b.providerId === 'local')) {
      const p = store.getConfig(a.workspaceKey).providers.find(p => p.id === b.providerId);
      if (!p || !p.models.includes(b.model) || !modelFitsRole(b.model, p.type, b.role as (typeof VALID_ROLES)[number], p.baseURL)) {
        res.status(409).json({ ok: false, error: '该型号已不可用或不支持此用途，请重新选择。' });
        return;
      }
      const issue = modelRouteIssue(b.model, b.role as (typeof VALID_ROLES)[number], p.baseURL);
      if (issue) {
        res.status(409).json({ ok: false, error: issue });
        return;
      }
    }
    const before = b.role === 'embedding' ? store.getRoles(a.workspaceKey).embedding : undefined;
    store.setRole(a.workspaceKey, b.role as (typeof VALID_ROLES)[number], b.providerId ?? null, b.model ?? null);
    if (b.role === 'embedding' && (before?.providerId !== (b.providerId ?? undefined) || before?.model !== (b.model ?? undefined))) {
      forgetProviderHealth(a.workspaceKey, 'embedding');
    }
    res.json({ ok: true, roles: store.getRoles(a.workspaceKey), ...(req.body.inventory ? { inventory: store.getInventory(a.workspaceKey) } : {}) });
  });

  // 火山方舟套餐工具开关（豆包搜索/专业数据集）：用户 2026-07-08「可以在搜索引擎/数据集选项卡里开启和关闭」。
  // 只记「开/关」意图并持久化；真正生效还需已配好火山方舟套餐专属密钥（前端如实提示这一前提，功能层用时再校验）。
  const VALID_HARNESS = ['doubaoSearch', 'proDataset'] as const;
  r.post('/harness', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { tool?: string; on?: boolean };
    if (!b.tool || !(VALID_HARNESS as readonly string[]).includes(b.tool)) {
      res.status(400).json({ ok: false, error: '未知的工具开关' });
      return;
    }
    const harness = store.setHarness(a.workspaceKey, b.tool as (typeof VALID_HARNESS)[number], !!b.on);
    res.json({ ok: true, harness });
  });

  // —— 中转站多模态「全面参数配置 + 选中即备注功能用法」（用户 2026-07-03「把多模态大模型的所有功能都配置进去」）——
  // 选中某媒体模型（生图/视频/语音/音乐）→ 取回其平台完整功能与参数定义（schema）+ 用户已存的参数值，前端据此渲染配置面板并备注用法。
  r.post('/media-schema', async (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { providerId?: string; modelId?: string };
    const providerId = String(b.providerId || '').trim();
    const modelId = String(b.modelId || '').trim();
    if (!providerId || !modelId) {
      res.status(400).json({ error: '参数不完整' });
      return;
    }
    // 从生效配置里找这个服务商（含他人共享进来的），取基地址与解密后的密钥喂引擎去问平台。找不到＝该服务商已删。
    const p = store.getConfig(a.workspaceKey).providers.find((x) => x.id === providerId);
    if (!p) {
      res.status(400).json({ error: '找不到该服务商' });
      return;
    }
    const saved = store.getMediaParams(a.workspaceKey, providerId, modelId) || {};
    let schema: unknown = null;
    try {
      const out = await runEngineMediaSchema(
        { baseURL: p.baseURL, apiKey: store.getApiKey(a.workspaceKey, providerId), model: modelId },
        { timeoutMs: 25000 },
      );
      schema = out.data ?? null; // 非中转站/取不到＝null（合法）：前端退回静态说明，绝不编造参数
    } catch {
      schema = null; // 取 schema 本身出意外也绝不 500：面板照常打开、只是没有平台参数可配（如实退回）
    }
    res.json({ schema, params: saved });
  });

  // 保存某媒体模型的「全面参数」（只存用户显式设过的基本类型值；空对象＝清除该模型这条配置，回落平台默认）。
  r.post('/media-params', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { providerId?: string; modelId?: string; params?: Record<string, unknown> };
    const providerId = String(b.providerId || '').trim();
    const modelId = String(b.modelId || '').trim();
    if (!providerId || !modelId) {
      res.status(400).json({ error: '参数不完整' });
      return;
    }
    const params =
      b.params && typeof b.params === 'object' && !Array.isArray(b.params) ? (b.params as Record<string, unknown>) : {};
    if (!store.getConfig(a.workspaceKey).providers.some(p => p.id === providerId && p.models.includes(modelId))) {
      res.status(409).json({ ok: false, error: '该型号已不可用，请核对最新模型清单。' });
      return;
    }
    store.setMediaParams(a.workspaceKey, providerId, modelId, params);
    res.json({ ok: true, params: store.getMediaParams(a.workspaceKey, providerId, modelId) || {},
      ...(req.body.inventory ? { inventory: store.getInventory(a.workspaceKey) } : {}) });
  });

  // —— 专家模式（用户 2026-07-04）：多模型会诊 + 循环深度思考，按 用户/角色 隔离 ——
  // 面板回显：当前开关 + 已选参与会诊/汇总模型 + 可选模型清单（每个服务商的每个模型各一条、默认在前，含共享进来的）。
  function expertState(key: string) {
    const { workspace, revision } = store.getInventory(key);
    return { ...store.getExpert(key), candidates: store.expertCandidates(key), inventory: { workspace, revision } };
  }
  r.get('/expert', (_req, res) => {
    const a = getAuth(res)!;
    res.json(expertState(a.workspaceKey));
  });

  // 保存专家模式设置：开关(moaOn/deepOn) + 参与会诊的「服务商+模型」子集 + 汇总模型（空/自动＝主模型汇总）。
  // 全默认（都关、无所选、汇总自动）→ store 侧自动删记录、保持文件精简；每条「服务商+模型」一律按生效配置校验，非法剔除。
  r.post('/expert', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as {
      moaOn?: unknown;
      deepOn?: unknown;
      moaModels?: unknown;
      synthModel?: unknown;
    };
    store.setExpert(a.workspaceKey, b);
    res.json({ ok: true, ...expertState(a.workspaceKey) });
  });

  // —— 共享模型（用户 2026-06-30）：把当前角色已配置的模型，借给自己的其他角色 / 其他用户的所有角色；可随时取消 ——
  //   覆盖式·单一真源：只记授权台账，被共享方实时叠加我的当前配置（我改/删模型，对方即时跟随；绝不拷贝密钥）。

  // 共享对象清单 + 已共享状态：myRoles＝我的其他角色（逐个可选）；otherUsers＝其他用户（按"该用户全部角色"为单位）。
  r.get('/share/targets', (_req, res) => {
    const a = getAuth(res)!;
    const sharedTo = new Set(store.listSharesFrom(a.workspaceKey));
    const myRoles = userWorkspaceKeys(a.username)
      .filter((k) => k.key !== a.workspaceKey) // 排除当前角色（不能共享给自己）
      .map((k) => ({ key: k.key, label: k.label, shared: sharedTo.has(k.key) }));
    const otherUsers = shareableAccounts(a.username).map((username) => {
      const keys = userWorkspaceKeys(username).map((k) => k.key);
      // 「该用户已共享」＝其当前全部角色都已覆盖（部分覆盖显示未共享，再点即补齐）。
      const shared = keys.length > 0 && keys.every((k) => sharedTo.has(k));
      return { username, shared };
    });
    // 当前共享的是哪几个服务商 id（面板回显「共享哪几个模型」勾选态；还没共享时＝全部自有＝默认全选）。
    const sharedProviderIds = store.sharedProviderIdsFrom(a.workspaceKey);
    res.json({ myRoles, otherUsers, sharedProviderIds });
  });

  // 发起共享：roleKeys＝我的其他角色工作区键；usernames＝其他用户（展开成其全部角色键）。
  r.post('/share', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { roleKeys?: unknown; usernames?: unknown; providerIds?: unknown };
    const reqRoleKeys = Array.isArray(b.roleKeys) ? b.roleKeys.map(String) : [];
    const reqUsernames = Array.isArray(b.usernames) ? b.usernames.map(String) : [];
    // 校验角色键：必须是「我自己的、且非当前角色」的工作区键（杜绝越权共享到任意键）。
    const myKeys = new Set(userWorkspaceKeys(a.username).map((k) => k.key));
    const okRoleKeys = reqRoleKeys.filter((k) => myKeys.has(k) && k !== a.workspaceKey);
    // 校验用户名：必须是真实、未禁用、未过期的其他用户；展开成其全部角色键。
    const shareable = new Set(shareableAccounts(a.username));
    const expanded: string[] = [];
    for (const u of reqUsernames) {
      if (!shareable.has(u)) continue;
      for (const k of userWorkspaceKeys(u)) expanded.push(k.key);
    }
    const toKeys = [...new Set([...okRoleKeys, ...expanded])].filter((k) => k !== a.workspaceKey);
    if (toKeys.length === 0) {
      res.status(400).json({ error: '没有可共享的有效对象' });
      return;
    }
    // 所选服务商：缺省＝共享全部；给了数组＝只共享「确属我自有」的那几个（杜绝借不存在/别人的服务商）。
    //   密钥与名下全部模型 id 随服务商整体一起共享，无需逐 id 列举。
    let providerIds: string[] | undefined;
    if (Array.isArray(b.providerIds)) {
      const ownIds = new Set(store.getOwnConfig(a.workspaceKey).providers.map((p) => p.id));
      providerIds = [...new Set(b.providerIds.map(String))].filter((id) => ownIds.has(id));
      if (providerIds.length === 0) {
        res.status(400).json({ error: '请至少选择一个要共享的模型（或所选模型已不存在）' });
        return;
      }
    }
    store.shareModels(a.workspaceKey, toKeys, providerIds);
    // 共享成功后，替被共享方「自动选中」还空着的各用途模型（对话/编程/生图/视频/语音/音乐）——
    //   只补空缺、绝不覆盖对方已选，免得"共享了却没选模型、对话窗口用不了"（用户 2026-07-01）。
    store.autoAssignSharedRoles(toKeys);
    log.info(`用户 ${a.username} 共享模型给 ${toKeys.length} 个工作区（已为被共享方自动选中空缺用途）`);
    res.json({ ok: true, sharedTo: store.listSharesFrom(a.workspaceKey) });
  });

  // 取消共享：all=true 撤回全部；否则按 roleKeys / usernames（展开角色键）精确撤回。只撤我自己授出的。
  r.post('/share/revoke', (req, res) => {
    const a = getAuth(res)!;
    const b = (req.body ?? {}) as { roleKeys?: unknown; usernames?: unknown; all?: unknown };
    if (b.all === true) {
      store.revokeShares(a.workspaceKey);
      res.json({ ok: true, sharedTo: store.listSharesFrom(a.workspaceKey) });
      return;
    }
    const reqRoleKeys = Array.isArray(b.roleKeys) ? b.roleKeys.map(String) : [];
    const reqUsernames = Array.isArray(b.usernames) ? b.usernames.map(String) : [];
    const toKeys: string[] = [...reqRoleKeys];
    for (const u of reqUsernames) for (const k of userWorkspaceKeys(u)) toKeys.push(k.key);
    if (toKeys.length === 0) {
      res.status(400).json({ error: '未指定取消对象' });
      return;
    }
    store.revokeShares(a.workspaceKey, [...new Set(toKeys)]);
    res.json({ ok: true, sharedTo: store.listSharesFrom(a.workspaceKey) });
  });

  // 密钥健康巡检随路由装配启动（90 秒首巡·每 6 小时一轮；重复调用内部有防叠）——T71·2026-09-03
  startKeyHealthPatrol(store, (username) => accounts?.findByUsername(username)?.role);

  return r;
}
