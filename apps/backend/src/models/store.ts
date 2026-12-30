import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { editInventory, inventoryInfo } from './inventory.js';
import { writeJsonAtomic } from '../core/safe-store.js';
import { readModelsJson, rejectModelShape, sharedProviderIdsFrom } from './shape.js';
import type { Vault } from '../core/vault.js';
import { createLogger } from '../core/logger.js';
import { expertRepresentatives, hasRoleModel, modelConnection, canRouteModel, pickRoleModel, resolveChatDefault, resolveTranslationDefault } from './model-kinds.js';
import { isZeroTokenBase, zeroTokenGroupFromModels, zeroTokenProviderName, zeroTokenScope } from './zero-token-catalog.js';

const log = createLogger('models');

// 模型配置类型面已拆到 ./types.ts（2026-08-23·纯声明）；这里整体再导出（消费方 import 路径不变）+ 本地引类要用的。
export * from './types.js';
import {
  CHAT_REASONING, DEFAULT_CHAT_REASONING,
  LOCAL_ROLE_PROVIDER,
  expertRefKey, isKnownProviderType, sameIdSet,
  type ChatReasoning, type ExpertCandidate, type ExpertModeConfig, type ExpertModelRef,
  type ModelRole, type ModelsConfig, type ModelsFile,
  type ProviderConfig, type ProviderType, type PublicExpert, type PublicProvider,
  type ResolvedExpert, type ResolvedExpertProvider, type RoleAssignment, type ShareGrant, type UpsertInput,
} from './types.js';

/**
 * 读盘归一：服务商类型不在白名单里的历史记录（旧版本留下、本版已不支持的接法）整条跳过——它们没有能用的接法，
 * 留在链上只会每轮白试一次。只在内存里跳过，文件原样不动（下次有人改设置时才随新内容写回）；
 * 默认服务商 / 各用途若指向被跳过的记录，一并在内存里回落到剩下的第一家有模型的（与删服务商同款优雅降级）。
 * 返回是否有改动（供日志用）。
 */
export function dropUnknownProviders(d: ModelsFile): number {
  let dropped = 0;
  for (const c of Object.values(d.users || {})) {
    if (!c || !Array.isArray(c.providers)) continue;
    const kept = c.providers.filter((p) => p && isKnownProviderType(p.type));
    if (kept.length === c.providers.length) continue;
    const gone = new Set(c.providers.filter((p) => !kept.includes(p)).map((p) => p.id));
    dropped += gone.size;
    c.providers = kept;
    if (c.defaultProvider && gone.has(c.defaultProvider)) {
      const first = kept.find((p) => p.models.length);
      c.defaultProvider = first?.id;
      c.defaultModel = first?.models[0];
    }
    if (c.roles) {
      for (const k of Object.keys(c.roles) as ModelRole[]) {
        if (c.roles[k] && gone.has(c.roles[k]!.providerId)) delete c.roles[k];
      }
    }
    if (c.expert) {
      const e = c.expert;
      if (Array.isArray(e.moaModels)) {
        e.moaModels = e.moaModels.filter((x) => x && !gone.has(x.providerId));
        if (!e.moaModels.length) delete e.moaModels;
      }
      if (e.synthModel && gone.has(e.synthModel.providerId)) delete e.synthModel;
      if (!e.moaOn && !e.deepOn && !e.moaModels && !e.synthModel) delete c.expert;
    }
  }
  return dropped;
}

export class ModelStore {
  private readonly file: string;
  private readonly vault: Vault;

  constructor(appDataRoot: string, vault: Vault) {
    this.file = path.join(appDataRoot, 'models.json');
    this.vault = vault;
  }

  private load(): ModelsFile {
    // 首响加速⑤：mtime+size 缓存只复用已确认可读的快照；磁盘状态变化后必须重新读取。
    try {
      const st = fs.statSync(this.file);
      if (this.cache && st.mtimeMs === this.cache.mtimeMs && st.size === this.cache.size) return this.cache.data;
    } catch {
      this.cache = null; // 读取器随后区分真正 ENOENT 与其他错误
    }
    // 仅真正 ENOENT 可回空库；合法 JSON 的形状错误同样是事故现场，绝不修补成空壳后保存。
    const raw = readModelsJson(this.file);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.cache = null;
      rejectModelShape(this.file, '顶层必须是对象');
    }
    const candidate = raw as { users?: unknown; shares?: unknown };
    if (!candidate.users || typeof candidate.users !== 'object' || Array.isArray(candidate.users)) {
      this.cache = null;
      rejectModelShape(this.file, 'users 必须是对象');
    }
    if (candidate.shares !== undefined && !Array.isArray(candidate.shares)) {
      this.cache = null;
      rejectModelShape(this.file, 'shares 必须是数组');
    }
    const d = candidate as unknown as ModelsFile;
    const dropped = dropUnknownProviders(d);
    if (dropped && !this.droppedLogged) {
      this.droppedLogged = true;
      log.warn(`模型配置里有 ${dropped} 条本版不支持的服务商记录（旧版本留下），已跳过不用；文件原样保留`);
    }
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data: d };
    } catch {
      this.cache = null;
    }
    return d;
  }
  private droppedLogged = false;

  /** 启动前只读预检：失败时不得执行模型迁移或其他初始化写回。 */
  assertReadable(): void {
    this.load();
  }

  private cache: { mtimeMs: number; size: number; data: ModelsFile } | null = null;
  private save(d: ModelsFile): void {
    // 更新操作可能直接修改了内存里的对象。写入失败后必须从磁盘重新读取。
    this.cache = null;
    writeJsonAtomic(this.file, d, { secret: true });
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data: d }; // 写后即刻刷新缓存（下读免重解析）
    } catch {
      this.cache = null;
    }
  }

  /**
   * 「生效配置」＝自有配置 ＋ 他人共享进来的服务商（按 id 去重、自有在前优先）。
   * 对话/解析/取密钥/判有无模型全走它，故被共享方选用共享模型即真实可用（含外部通道与生图等各类用途）。
   * **零共享铁律**：没有任何授权指向 key 时，原样返回自有配置（连引用都不变）——与自有逐字段等价，
   *   对 99% 不用共享的用户「行为零变化」。任何异常都回落自有配置，绝不连累对话/解析主链路。
   */
  private effective(d: ModelsFile, key: string): ModelsConfig {
    const own = d.users[key] || { providers: [] };
    try {
      const grants = Array.isArray(d.shares) ? d.shares : [];
      if (grants.length === 0) return own; // 全局无共享 → 原样
      const mine = grants.filter((g) => g && g.to === key && g.from && g.from !== key);
      if (mine.length === 0) return own; // 没人共享给我 → 原样
      const seen = new Set(own.providers.map((p) => p.id));
      const merged = [...own.providers];
      for (const g of mine) {
        const c = d.users[g.from];
        if (!c?.providers) continue; // 授权方已无配置（删空）→ 自动无可借，被共享方即时跟随
        // providerIds 缺省＝借全部；有值＝只借所选这几个（按授权方当前配置过滤，删掉的自动消失）。
        const only = Array.isArray(g.providerIds) ? new Set(g.providerIds) : null;
        for (const p of c.providers) {
          if (only && !only.has(p.id)) continue; // 不在所选范围 → 不借
          if (seen.has(p.id)) continue;
          seen.add(p.id);
          merged.push(p);
        }
      }
      if (merged.length === own.providers.length) return own; // 实际无新增 → 原样
      return { ...own, providers: merged };
    } catch {
      return own; // 兜底：任何意外都回落自有配置，主链路绝不受连累
    }
  }

  /** 生效配置（自有＋他人共享）：对话/解析/取密钥/判有无模型的唯一口径。 */
  getConfig(username: string): ModelsConfig {
    return this.effective(this.load(), username);
  }

  /** 仅自有配置（面板编辑/登录复用查重/共享枚举用，绝不含他人共享进来的服务商）。 */
  getOwnConfig(username: string): ModelsConfig {
    return this.load().users[username] || { providers: [] };
  }

  getInventory(workspace: string) {
    const data = this.load();
    return inventoryInfo(data, workspace, key => this.effective(data, key));
  }

  changeInventory(workspace: string, change: Parameters<typeof editInventory>[2]): number {
    const data = this.load();
    const { config, changed } = editInventory(data, workspace, change, key => this.effective(data, key));
    if (changed) this.save({ ...data, users: { ...data.users, [workspace]: config } });
    return changed;
  }

  /** 是否已配置至少一个可用模型（首启分流用）：走生效配置，仅靠他人共享也算"已有模型"。 */
  hasModel(username: string): boolean {
    return this.getConfig(username).providers.some((p) => p.models.length > 0);
  }

  /** 自部署本地大模型（用户 2026-07-31「让 owlagent 自己下载本地大模型、自己部署」）：
   *  把经 Ollama 拉好的模型登记进该用户的 Ollama 服务商（没有就先建），模型进 models[] 即配即用。
   *  幂等：已登记同名的不重复加；绝不碰密钥字段（本地模型免密钥）。 */
  ensureLocalOllama(username: string, model: string): { providerId: string; added: boolean } {
    const d = this.load();
    const c = (d.users[username] ||= { providers: [] });
    const PID = 'ollama-local';
    let p = c.providers.find((x) => x.id === PID);
    if (!p) {
      p = { id: PID, type: 'ollama', name: 'Ollama 本地', baseURL: 'http://127.0.0.1:11434/v1', models: [] };
      c.providers.push(p);
    }
    let added = false;
    if (model && !p.models.includes(model)) {
      p.models.push(model);
      added = true;
    }
    this.save(d);
    return { providerId: PID, added };
  }

  /** 面板列出"自己配置的"服务商（脱敏）：只列自有，他人共享的另由 sharedWithMe 单独只读展示。 */
  listProviders(username: string): PublicProvider[] {
    return this.getOwnConfig(username).providers.map((p) => this.toPublic(p));
  }

  /** 全部配置过模型的用户名（密钥健康巡检用，2026-09-03 T71）。 */
  usernames(): string[] {
    return Object.keys(this.load().users);
  }

  /** 单条服务商脱敏（共享进来的条目同样适用）——给「当前对话模型」这类只需要名字/清单的只读接口用。 */
  publicProvider(p: ProviderConfig): PublicProvider {
    return this.toPublic(p);
  }

  private toPublic(p: ProviderConfig): PublicProvider {
    const zeroGroup = !p.userNamed && !p.zeroTokenCombined && p.name === '零词元大模型' && isZeroTokenBase(p.baseURL)
      ? zeroTokenGroupFromModels(p.models)
      : undefined;
    return {
      id: p.id,
      type: p.type,
      name: zeroGroup
        ? zeroTokenProviderName(zeroGroup)
        : !p.userNamed && p.name === '中转站' && /lk888\.ai|lk666\.ai|lingkeai/i.test(p.baseURL) ? '灵刻大模型' : p.name,
      baseURL: p.baseURL,
      hasKey: !!p.apiKeyEncrypted,
      ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}), // T113：不回显＝前端一保存就把配好的窗口抹了
      ...(p.maxOutputTokens ? { maxOutputTokens: p.maxOutputTokens } : {}), // T112：同理——不回显就等于「配好了也看不见、改不了」
      models: p.models,
    };
  }

  upsertProvider(username: string, input: UpsertInput): PublicProvider {
    // 只复制本次修改的角色，密钥保存或文件写入失败时读者仍然看到完整旧配置。
    const source = this.load();
    const c: ModelsConfig = structuredClone(source.users[username] || { providers: [] });
    const d = { ...source, users: { ...source.users, [username]: c } };
    let p = input.id ? c.providers.find((x) => x.id === input.id) : undefined;
    if (!p) {
      p = {
        id: randomUUID(),
        type: input.type,
        name: input.name,
        baseURL: input.baseURL,
        models: [...input.models],
      };
      c.providers.push(p);
    } else {
      p.type = input.type;
      p.name = input.name;
      p.baseURL = input.baseURL;
      p.models = [...input.models];
    }
    if (!isZeroTokenBase(p.baseURL)) delete p.zeroTokenCombined;
    else if (zeroTokenScope(p.models, input.zeroTokenCombined) === 'all') p.zeroTokenCombined = true;
    // T113 条件写入：面板改模型名时不带该键 → 已配好的上下文窗口分毫不动，绝不被静默抹掉
    if (input.contextWindow !== undefined) p.contextWindow = input.contextWindow;
    // T112 单次最大输出（同一把尺）：只在**显式带了这个字段**时才动它——改模型名那条路径不带它，已存的上限分毫不动；
    //   传 0 ＝ 用户要清空 → 删键回到「不限制」。
    if (input.maxOutputTokens !== undefined) {
      if (input.maxOutputTokens > 0) p.maxOutputTokens = Math.floor(input.maxOutputTokens);
      else delete p.maxOutputTokens;
    }
    if (input.apiKey) p.apiKeyEncrypted = this.vault.encrypt(input.apiKey);
    const defaults = input.assignments || {};
    const chat = defaults.chat || (!c.defaultProvider ? pickRoleModel(p, 'chat') : undefined);
    if (chat) { c.defaultProvider = p.id; c.defaultModel = chat; }
    for (const [role, model] of Object.entries(defaults)) {
      if (role === 'chat' || !model) continue;
      (c.roles ||= {})[role as ModelRole] = { providerId: p.id, model };
    }
    this.save(d);
    return this.toPublic(p);
  }

  /** 巡检传入枚举时的自有通道信息，避免把更新后的密钥配给旧地址，或取到共享的同名 ID。 */
  getApiKey(username: string, providerId: string, expected?: Pick<PublicProvider, 'type' | 'baseURL' | 'name'>): string | undefined {
    const config = expected ? this.getOwnConfig(username) : this.getConfig(username);
    const p = config.providers.find((x) => x.id === providerId);
    if (!p || (expected && (p.type !== expected.type || p.baseURL !== expected.baseURL ||
        this.toPublic(p).name !== expected.name))) return undefined;
    return this.decryptApiKey(p);
  }

  /** 由同一条自有通道生成巡检连接。枚举后通道有改动或无法取得密钥时不再发请求。 */
  resolvePatrolConnection(username: string, provider: PublicProvider) {
    const apiKey = this.getApiKey(username, provider.id, provider);
    return apiKey ? { protocol: provider.type, baseURL: provider.baseURL, apiKey } : undefined;
  }

  /** 从选定的同一份配置中解密。只供后端请求，绝不返回前端。 */
  private decryptApiKey(p: ProviderConfig): string | undefined {
    if (!p.apiKeyEncrypted) return undefined;
    try {
      return this.vault.decrypt(p.apiKeyEncrypted);
    } catch {
      return undefined;
    }
  }

  deleteProvider(username: string, id: string): void {
    const d = this.load();
    const c = d.users[username];
    if (!c) return;
    c.providers = c.providers.filter((p) => p.id !== id);
    if (c.defaultProvider === id) {
      const next = resolveChatDefault(this.effective(d, username));
      c.defaultProvider = next?.provider.id;
      c.defaultModel = next?.model;
    }
    if (c.mediaParams) delete c.mediaParams[id];
    // 删服务商时，清掉所有指向它的用途分配（避免悬空引用，用途自动回退到默认/内置）。
    if (c.roles) {
      for (const k of Object.keys(c.roles) as ModelRole[]) {
        if (c.roles[k]?.providerId === id) delete c.roles[k];
      }
    }
    // 专家模式同样清悬空引用：从参与会诊里剔除指向它的模型、汇总模型若指向它则回落自动；清完全默认就删掉 expert 记录。
    if (c.expert) {
      const e = c.expert;
      if (Array.isArray(e.moaModels)) {
        e.moaModels = e.moaModels.filter((x) => x && x.providerId !== id);
        if (!e.moaModels.length) delete e.moaModels;
      }
      if (e.synthModel && e.synthModel.providerId === id) delete e.synthModel;
      if (!e.moaOn && !e.deepOn && !e.moaModels && !e.synthModel) delete c.expert;
    }
    this.save(d);
  }

  setDefault(username: string, providerId: string, model: string): boolean {
    const d = this.load();
    const provider = this.effective(d, username).providers.find(p => p.id === providerId);
    if (!provider || !hasRoleModel(provider, model, 'chat')) return false;
    // 首次使用别人共享的服务商时，本人可能还没有配置记录。
    const c = (d.users[username] ||= { providers: [] });
    if (c.defaultProvider === providerId && c.defaultModel === model) return true;
    c.defaultProvider = providerId;
    c.defaultModel = model;
    this.save(d);
    return true;
  }

  /** 设/清某用途的指定模型（providerId 或 model 为空＝清除该用途，回退到默认/内置）。 */
  setRole(username: string, role: ModelRole, providerId: string | null, model: string | null): void {
    const d = this.load();
    const c = (d.users[username] ||= { providers: [] });
    c.roles ||= {};
    if (!providerId || !model) delete c.roles[role];
    else c.roles[role] = { providerId, model };
    this.save(d);
  }

  /** 取某用户"自己设定的"用途分配（仅 providerId+model，不含密钥，可回前端）。指派可指向共享进来的服务商 id，解析时 resolveRole 走生效配置即能命中。 */
  getRoles(username: string): Partial<Record<ModelRole, RoleAssignment>> {
    return this.getOwnConfig(username).roles || {};
  }

  /**
   * 取「对话推理强度」（认 reasoning_effort 的兼容通道·目前＝DeepSeek 官方域名）：未设/非法→auto（不带参、按模型默认）。
   */
  getChatReasoning(username: string): ChatReasoning {
    const v = this.getOwnConfig(username).chatReasoning;
    return v && (CHAT_REASONING as readonly string[]).includes(v) ? v : DEFAULT_CHAT_REASONING;
  }

  /** 设「对话推理强度」（非法回落 auto）；返回归一化后的档位。 */
  setChatReasoning(username: string, level: string): ChatReasoning {
    const v: ChatReasoning = (CHAT_REASONING as readonly string[]).includes(String(level || '').trim().toLowerCase())
      ? (String(level).trim().toLowerCase() as ChatReasoning)
      : DEFAULT_CHAT_REASONING;
    const d = this.load();
    const c = (d.users[username] ||= { providers: [] });
    if (v === DEFAULT_CHAT_REASONING) delete c.chatReasoning; // auto＝默认值、不落键（保持 models.json 精简）
    else c.chatReasoning = v;
    this.save(d);
    return v;
  }

  /**
   * 取某中转站媒体模型（生图/视频/语音/音乐）用户存过的「全面参数」（用户 2026-07-03）：键＝providerId→modelId。
   * 只读**自有**配置（各人各存自己的偏好，即便该服务商是别人共享来的，参数也是自己的）；没存过 / 结构异常→undefined
   * （引擎侧按平台默认推断，行为与从前完全一致、零回归）。
   */
  getMediaParams(username: string, providerId: string, modelId: string): Record<string, unknown> | undefined {
    if (!providerId || !modelId) return undefined;
    const v = this.getOwnConfig(username).mediaParams?.[providerId]?.[modelId];
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  }

  /**
   * 存某媒体模型的「全面参数」（用户 2026-07-03「把多模态大模型的所有功能都配置进去」）：
   * 只保留**原始基本类型值**（字符串/数字/布尔），对象/数组/null 一律丢弃——引擎侧再按该模型的平台 schema 逐一校验
   * 规整（选项外/越界的丢弃），双保险绝不发一个会被平台拒的参数。空对象（或清洗后无有效键）＝**清除**该模型这条，
   * 且若该服务商下再无任何模型配置就连服务商层一并删掉、绝不留空壳，保持 models.json 精简。
   */
  setMediaParams(username: string, providerId: string, modelId: string, params: Record<string, unknown>): void {
    if (!providerId || !modelId) return;
    const clean: Record<string, unknown> = {};
    if (params && typeof params === 'object' && !Array.isArray(params)) {
      for (const [k, val] of Object.entries(params)) {
        if (!k) continue;
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') clean[k] = val;
      }
    }
    const d = this.load();
    const c = (d.users[username] ||= { providers: [] });
    const mp = (c.mediaParams ||= {});
    if (Object.keys(clean).length === 0) {
      if (mp[providerId]) {
        delete mp[providerId][modelId];
        if (Object.keys(mp[providerId]).length === 0) delete mp[providerId];
      }
      if (Object.keys(mp).length === 0) delete c.mediaParams;
    } else {
      (mp[providerId] ||= {})[modelId] = clean;
    }
    this.save(d);
  }

  /**
   * 取某用户的火山方舟套餐工具开关（豆包搜索/专业数据集）——用户 2026-07-08。
   * 未设＝都关（{doubaoSearch:false, proDataset:false}）。返回归一化布尔，前端据此回显开关状态。
   */
  getHarness(username: string): { doubaoSearch: boolean; proDataset: boolean } {
    const h = this.getOwnConfig(username).harness;
    return { doubaoSearch: !!h?.doubaoSearch, proDataset: !!h?.proDataset };
  }

  /**
   * 设某个火山方舟套餐工具开关（doubaoSearch/proDataset）的开/关（用户 2026-07-08）：
   * 只存 true（开启），关掉即删该键；两者都关就连 harness 字段一并删、绝不留空壳（models.json 精简）。返回归一化后的全量开关状态。
   */
  setHarness(username: string, tool: 'doubaoSearch' | 'proDataset', on: boolean): { doubaoSearch: boolean; proDataset: boolean } {
    const d = this.load();
    const c = (d.users[username] ||= { providers: [] });
    const h = (c.harness ||= {});
    if (on) h[tool] = true;
    else delete h[tool];
    if (!h.doubaoSearch && !h.proDataset) delete c.harness;
    this.save(d);
    return this.getHarness(username);
  }

  resolveTranslation(workspaceKey: string) {
    const pick = resolveTranslationDefault(this.getConfig(workspaceKey));
    if (!pick) return undefined;
    return modelConnection(pick.provider, pick.model, this.getApiKey(workspaceKey, pick.provider.id));
  }

  /**
   * 解析某用途到「引擎可直接用」的连接（含解密密钥）——未指定、或所指服务商已被删则返回 undefined。
   * 仅供后端引擎调用，绝不返回前端。
   */
  resolveRole(
    username: string,
    role: ModelRole,
  ): { type: ProviderType; baseURL: string; apiKey?: string; model: string; providerId: string } | undefined {
    const c = this.getConfig(username);
    const r = c.roles?.[role];
    if (!r) return undefined;
    const p = c.providers.find((x) => x.id === r.providerId);
    if (!p || !hasRoleModel(p, r.model, role)) return undefined;
    return modelConnection(p, r.model, this.decryptApiKey(p));
  }

  /**
   * 某用途是否被显式钉到「本地」哨兵（用户 2026-07-08）：仅 voice 用得上——
   * 它明确表达"要本地语音合成"，与"清空回落浏览器嗓音"区分开。resolveRole 对本地哨兵必返回 undefined
   * （providers 里没有 id='local' 的真服务商），故上层据本方法改走本地 TTS，而非误判为"未配置"。
   */
  isLocalRole(username: string, role: ModelRole): boolean {
    return this.getConfig(username).roles?.[role]?.providerId === LOCAL_ROLE_PROVIDER;
  }

  // ——————————————————————————————————————————————————————————————
  // 专家模式（用户 2026-07-04）：多模型会诊 + 循环深度思考，按 用户/角色 隔离（存于各自工作区）。
  //   面板/解析都以「生效配置」为准（含他人共享进来的模型，与对话链同源）；选择/开关存在**自有**记录里。
  // ——————————————————————————————————————————————————————————————

  /**
   * 专家模式可选/可解析模型链：从**生效配置**里把每个服务商名下的**每个模型各列一条**——
   * 只列可对话的模型，默认服务商排首位。每家把默认或首个对话模型排最前并标 isDefault，
   * 其余模型按原序跟随（都可单独勾选）。
   * 与对话链同源（含他人共享进来的模型）；withKeys=true 时附解密后的 apiKey（仅 spawn 用）。
   * 这样中转站那种"一家几十个模型"就能被逐个勾选，而不是"选了这家就 52 个全用"。
   */
  private expertModelChain(
    cfg: ModelsConfig,
    key: string,
    withKeys: boolean,
  ): Array<{ providerId: string; name: string; type: ProviderType; baseURL: string; apiKey?: string; model: string; isDefault: boolean }> {
    const out: Array<{ providerId: string; name: string; type: ProviderType; baseURL: string; apiKey?: string; model: string; isDefault: boolean }> = [];
    for (const { provider: p, model: rep } of expertRepresentatives(cfg)) {
      const models = [rep, ...p.models.filter(m => m !== rep && canRouteModel(m, p.type, 'chat', p.baseURL))];
      const apiKey = withKeys ? this.getApiKey(key, p.id) : undefined;
      const name = this.toPublic(p).name;
      for (const model of models) {
        out.push({
          providerId: p.id,
          name,
          type: p.type,
          baseURL: p.baseURL,
          model,
          isDefault: model === rep,
          ...(withKeys ? { apiKey } : {}),
        });
      }
    }
    return out;
  }

  /** 归一一条「服务商+模型」引用：形状不对（缺 providerId/model）→ null。防手改 models.json 混进脏数据。 */
  private normRef(r: unknown): ExpertModelRef | null {
    if (!r || typeof r !== 'object') return null;
    const providerId = (r as { providerId?: unknown }).providerId;
    const model = (r as { model?: unknown }).model;
    return typeof providerId === 'string' && providerId && typeof model === 'string' && model ? { providerId, model } : null;
  }

  /** 专家模式·面板回显（脱敏）：自有开关 + 已选参与会诊「服务商+模型」子集 + 汇总模型（未设→null＝自动）。没设过→全默认。 */
  getExpert(key: string): PublicExpert {
    const e = this.getOwnConfig(key).expert || {};
    const moaModels = Array.isArray(e.moaModels)
      ? e.moaModels.map((r) => this.normRef(r)).filter((r): r is ExpertModelRef => !!r)
      : [];
    return {
      moaOn: !!e.moaOn,
      deepOn: !!e.deepOn,
      moaModels,
      synthModel: this.normRef(e.synthModel),
    };
  }

  /** 专家模式·可选模型（脱敏）：每个服务商的每个模型各一条、默认在前，供前端逐个勾选「参与会诊」与选「汇总模型」。 */
  expertCandidates(key: string): ExpertCandidate[] {
    return this.expertModelChain(this.getConfig(key), key, false).map((e) => ({
      providerId: e.providerId,
      name: e.name,
      model: e.model,
      isDefault: e.isDefault,
    }));
  }

  /**
   * 存专家模式设置（按 用户/角色 隔离）：参与会诊/汇总模型一律按**生效配置**逐条校验——
   *   服务商在、且该模型确属这家（认得共享进来的）才收，非法/不存在的一律剔除、并按 (服务商,模型) 去重。
   * 全默认（两开关都关、无所选、汇总自动）→ 删掉 expert 记录保持文件精简；返回归一后的面板视图。
   */
  setExpert(
    key: string,
    input: { moaOn?: unknown; deepOn?: unknown; moaModels?: unknown; synthModel?: unknown },
  ): PublicExpert {
    // 生效配置里「哪个服务商有哪些模型」——判定一条 (providerId, model) 引用是否合法。
    const valid = new Set<string>();
    for (const { providerId, model } of this.expertCandidates(key)) valid.add(expertRefKey(providerId, model));
    const takeRef = (r: unknown): ExpertModelRef | null => {
      const n = this.normRef(r);
      return n && valid.has(expertRefKey(n.providerId, n.model)) ? n : null;
    };
    const seen = new Set<string>();
    const moaModels: ExpertModelRef[] = [];
    if (Array.isArray(input.moaModels)) {
      for (const r of input.moaModels) {
        const n = takeRef(r);
        if (!n) continue;
        const k = expertRefKey(n.providerId, n.model);
        if (seen.has(k)) continue;
        seen.add(k);
        moaModels.push(n);
      }
    }
    const synthModel = takeRef(input.synthModel) || undefined; // 空/自动/不存在 → 不落此字段＝自动（主模型）
    const expert: ExpertModeConfig = {};
    if (input.moaOn) expert.moaOn = true;
    if (input.deepOn) expert.deepOn = true;
    if (moaModels.length) expert.moaModels = moaModels;
    if (synthModel) expert.synthModel = synthModel;
    const d = this.load();
    const c = (d.users[key] ||= { providers: [] });
    if (!expert.moaOn && !expert.deepOn && !expert.moaModels && !expert.synthModel) delete c.expert;
    else c.expert = expert;
    this.save(d);
    return this.getExpert(key);
  }

  /**
   * 解析专家模式为「引擎可直接用」的负载（含解密密钥，**仅供 spawn 引擎**，绝不回前端）。
   * 没设过专家模式 → 返回 null（不下发，零开销；引擎侧临时口令仍可用对话链兜底）。
   * moaProviders＝所选「服务商+模型」子集；**空选择＝每个服务商各取一个代表模型**（绝不把中转站几十个模型全拉进来；默认在前故主模型天然排首）；
   * synthProvider＝所指汇总模型（找不到/自动→null）。
   */
  resolveExpert(key: string): ResolvedExpert | null {
    const own = this.getOwnConfig(key).expert;
    if (!own) return null;
    const chain = this.expertModelChain(this.getConfig(key), key, true);
    const strip = (e: (typeof chain)[number]): ResolvedExpertProvider => ({
      type: e.type,
      baseURL: e.baseURL,
      apiKey: e.apiKey,
      model: e.model,
    });
    const sel = Array.isArray(own.moaModels)
      ? new Set(
          own.moaModels
            .map((r) => this.normRef(r))
            .filter((r): r is ExpertModelRef => !!r)
            .map((r) => expertRefKey(r.providerId, r.model)),
        )
      : null;
    // 有明确子集→按 (服务商,模型) 精确挑；空/未设→每个服务商只取代表模型（isDefault），绝不 52 个全上。
    const picked = sel && sel.size ? chain.filter((e) => sel.has(expertRefKey(e.providerId, e.model))) : chain.filter((e) => e.isDefault);
    const synthRef = this.normRef(own.synthModel);
    const synthEntry = synthRef ? chain.find((e) => e.providerId === synthRef.providerId && e.model === synthRef.model) : undefined;
    return {
      moaOn: !!own.moaOn,
      deepOn: !!own.deepOn,
      moaProviders: picked.map(strip),
      synthProvider: synthEntry ? strip(synthEntry) : null,
    };
  }

  // ——————————————————————————————————————————————————————————————
  // 共享模型（用户 2026-06-30）：覆盖式·单一真源。下列方法只增删授权台账，绝不拷贝密钥/配置。
  // ——————————————————————————————————————————————————————————————

  /**
   * 共享：把 fromKey 的自有模型共享给一组 toKeys（去重·跳过自己）。
   * providerIds 缺省＝共享**全部**服务商；有值＝只共享所选这几个（密钥+名下全部模型 id 整体一起过去）。
   * **幂等·upsert**：已存在的授权按需更新所选范围（范围变了才写盘），不存在的新增；故面板改「共享哪几个模型」
   *   即时生效，重复保存同一选择不写盘。
   */
  shareModels(fromKey: string, toKeys: string[], providerIds?: string[]): void {
    if (!fromKey || !Array.isArray(toKeys) || toKeys.length === 0) return;
    const d = this.load();
    const grants = Array.isArray(d.shares) ? d.shares : [];
    const now = Date.now();
    // 规范化：undefined＝共享全部（不写 providerIds 字段）；数组＝去重后只共享这些。
    const ids = Array.isArray(providerIds) ? [...new Set(providerIds)] : undefined;
    let changed = false;
    for (const to of toKeys) {
      if (!to || to === fromKey) continue; // 不能共享给自己
      const existing = grants.find((g) => g.from === fromKey && g.to === to);
      if (existing) {
        if (!sameIdSet(existing.providerIds, ids)) {
          if (ids) existing.providerIds = ids;
          else delete existing.providerIds; // 改回「共享全部」就抹掉字段，保持文件干净
          changed = true;
        }
        continue;
      }
      const g: ShareGrant = { from: fromKey, to, createdAt: now };
      if (ids) g.providerIds = ids;
      grants.push(g);
      changed = true;
    }
    if (changed) {
      d.shares = grants;
      this.save(d);
    }
  }

  /**
   * 共享后给被共享方「自动选中」各用途模型（用户 2026-07-01）。
   *
   * 痛点：模型共享过去了，但被共享方常忘记去「对话/编程/生图/视频/语音/音乐」各标签里**选中**模型，
   *   于是对话窗口还是没模型可用，用户以为"没共享成功"。这里在共享发生后，替被共享方把**还空着的**
   *   用途各挑一个合适的、当前已生效的模型自动填上——选完即用、不用对方再手动点。
   *
   * 铁律：
   *   ① **绝不覆盖**被共享方已经选好的用途（对话默认 / 任一用途分配），只补空缺（幂等：填满则不写盘）；
   *   ② 候选＝被共享方的**生效配置**（自有在前、共享在后，与前端 allProviders 同序），口径走 pickRoleModel
   *      （与前端各标签「可选模型」第一项一致）；
   *   ③ 某用途没有可用模型就**留空**，绝不硬塞（如只共享了对话模型，则生图/视频等仍空）；
   *   ④ 分配指向「共享进来的服务商 id」即可——resolveRole / 取默认连接都走生效配置，能即时命中；
   *      授权方日后改/删模型，悬空引用自动失效（与删除自有模型同款优雅降级）。
   *   ⑤ 被共享方原本可能连自有配置记录都没有（纯接收方）→ 这里按需创建其记录再写入。
   */
  autoAssignSharedRoles(toKeys: string[]): void {
    if (!Array.isArray(toKeys) || toKeys.length === 0) return;
    const d = this.load();
    let changed = false;
    for (const key of [...new Set(toKeys)]) {
      if (!key) continue;
      const providers = this.effective(d, key).providers || []; // 自有＋共享（只读视图，自有在前）
      if (!providers.length) continue; // 无任何可用模型 → 没得选
      const c = (d.users[key] ||= { providers: [] }); // 用途/默认写进被共享方**自有**记录（getRoles/getOwnConfig 据此回显）
      // 对话：默认服务商空着、或指向的服务商已不在生效配置里 → 重新挑一个对话模型（首个命中的服务商）。
      const defOk = !!c.defaultProvider && providers.some((p) => p.id === c.defaultProvider);
      if (!defOk) {
        for (const p of providers) {
          const m = pickRoleModel(p, 'chat');
          if (m) {
            c.defaultProvider = p.id;
            c.defaultModel = m;
            changed = true;
            break;
          }
        }
      }
      // 各类用途：各自空着才填，绝不动对方已选的；某用途无可用模型则保持空缺。
      // **向量（embedding）刻意不自动指派**：切云端向量会触发整库重建且按量计费，必须用户自己在面板明确选择。
      for (const role of ['coding', 'image', 'video', 'threed', 'voice', 'asr', 'music'] as const) {
        if (c.roles?.[role]) continue; // 对方已选 → 不碰
        for (const p of providers) {
          const m = pickRoleModel(p, role);
          if (m) {
            (c.roles ||= {})[role] = { providerId: p.id, model: m };
            changed = true;
            break;
          }
        }
      }
    }
    if (changed) this.save(d);
  }

  /** 取消共享：撤回 fromKey 对 toKeys 的共享（toKeys 省略/空＝撤回 fromKey 的全部共享）。只动自己授出的，别人的授权分毫不碰。 */
  revokeShares(fromKey: string, toKeys?: string[]): void {
    if (!fromKey) return;
    const d = this.load();
    const grants = Array.isArray(d.shares) ? d.shares : [];
    if (grants.length === 0) return;
    const before = grants.length;
    const targets = toKeys && toKeys.length ? new Set(toKeys) : null;
    const kept = grants.filter((g) => {
      if (g.from !== fromKey) return true; // 别人授出的：保留
      if (targets) return !targets.has(g.to); // 指定：只撤这些
      return false; // 未指定：撤光 fromKey 授出的全部
    });
    if (kept.length === before) return; // 无变化不写盘
    if (kept.length === 0) delete d.shares; // 台账空了就删键（保持文件干净）
    else d.shares = kept;
    this.save(d);
  }

  /** fromKey 当前共享给了哪些 toKey（供面板回显"已共享"状态）。 */
  listSharesFrom(fromKey: string): string[] {
    const grants = this.load().shares;
    if (!Array.isArray(grants)) return [];
    return grants.filter((g) => g.from === fromKey).map((g) => g.to);
  }

  /**
   * fromKey 当前共享的是哪几个服务商 id（供面板回显「共享哪几个模型」勾选态）。
   * 还没共享 → 返回全部自有 id（面板默认全选＝共享全部，最常见）；
   * 任一授权为「共享全部」(providerIds 缺省) → 等价全部自有；
   * 否则取各授权所选 id 的并集、与当前自有取交集、按自有顺序输出（已删服务商自动消失）。
   */
  sharedProviderIdsFrom(fromKey: string): string[] {
    return sharedProviderIdsFrom(this.load(), fromKey);
  }

  /** 谁共享给了 key（含其自有服务商的脱敏视图，供面板「他人共享给我」只读展示）。零共享→[]。 */
  sharedWithMe(key: string): Array<{ from: string; providers: PublicProvider[] }> {
    const d = this.load();
    const grants = Array.isArray(d.shares) ? d.shares : [];
    if (grants.length === 0) return [];
    const mine = grants.filter((g) => g.to === key && g.from !== key);
    const out: Array<{ from: string; providers: PublicProvider[] }> = [];
    const seenFrom = new Set<string>();
    for (const g of mine) {
      if (seenFrom.has(g.from)) continue; // (from,to) 本就唯一，稳妥起见同一授权方只取一条
      seenFrom.add(g.from);
      const c = d.users[g.from];
      if (!c?.providers?.length) continue;
      // providerIds 缺省＝展示全部；有值＝只展示所选这几个（被授权方删掉的自动消失）。
      const only = Array.isArray(g.providerIds) ? new Set(g.providerIds) : null;
      const provs = only ? c.providers.filter((p) => only.has(p.id)) : c.providers;
      if (!provs.length) continue; // 所选服务商都已被授权方删空 → 不展示空条目
      out.push({ from: g.from, providers: provs.map((p) => this.toPublic(p)) });
    }
    return out;
  }
}
