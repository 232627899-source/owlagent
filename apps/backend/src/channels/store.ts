import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { writeJsonAtomic } from '../core/safe-store.js';
import { readJsonStrict } from '../storage/revision-store.js';
/** 外部通道网关共用节奏件（钉钉/飞书/企业微信三网关同款·2026-08-25 归一）：去重台账 TTL、重连退避基数与上限。 */
export const DEDUP_TTL_MS = 600_000;
export const RECONNECT_BASE_MS = 3_000;
export const RECONNECT_MAX_MS = 60_000;

import type { Vault } from '../core/vault.js';

/**
 * 外部通道（05 篇模块 9 / 权限 channels）：把 AI 助手接入微信/企业微信/飞书/钉钉/QQ/Telegram 等
 * 外部聊天平台，让它在那些平台里直接当客服/助手用。
 *
 * 本 store 是**管理层**：按用户隔离地保存"接入了哪些平台、各通道是否已配置/已连接、归属哪个角色、
 * 响应行为如何"。凭据（企业微信 Secret、Telegram BotToken 等）一律经保险库 AES-256-GCM 加密落盘，
 * 对外只暴露**指纹**与 hasCredentials，绝不回显明文（对齐文档 159/163："不泄露明文凭据、诊断端点
 * 返回凭据指纹而非明文"）。
 *
 * 真正的"扫码登录 / 实时收发消息"由**引擎层网关常驻进程**完成（06/18 篇）：本层只负责配置与状态，
 * 网关回连后通过 setStatus 更新"连接状态"。微信类的真实协议接入需选型与真机联调，故扫码端点先返回
 * 诚实的"网关未接入"占位，绝不伪造二维码。
 */

export type ChannelAuthMethod = 'scan' | 'credentials';
export type ChannelPlatform =
  | 'wechat'
  | 'wecom'
  | 'feishu'
  | 'dingtalk'
  | 'qq'
  | 'telegram'
  | 'discord'
  | 'slack'
  | 'whatsapp';
/** unconfigured 待配置 → configured 已配置未连 → connecting 连接中 → connected 已连接 → error 出错 */
export type ChannelStatus = 'unconfigured' | 'configured' | 'connecting' | 'connected' | 'error';

export interface CredentialField {
  key: string;
  label: string;
  /** 是否敏感（敏感值在 UI 用密码框、永不回显）。 */
  secret: boolean;
  placeholder?: string;
}
export interface PlatformMeta {
  platform: ChannelPlatform;
  label: string;
  authMethod: ChannelAuthMethod;
  /** 凭据类平台需要用户填写的字段；扫码类为空。 */
  credentialFields: CredentialField[];
  /** 接入说明（一句话）。 */
  note: string;
}

/** 平台目录（文档 155：覆盖微信/企业微信/飞书/钉钉/QQ/Telegram/Discord/Slack/WhatsApp）。 */
export const PLATFORMS: PlatformMeta[] = [
  {
    platform: 'wechat',
    label: '个人微信',
    authMethod: 'scan',
    credentialFields: [],
    note: '扫码登录：显示二维码，手机微信扫码确认后即接入（需网关与协议联调）。',
  },
  // 企业微信/飞书/钉钉/QQ：用户 2026-06-13 定方向「官方接入（干净、仍可扫码授权）」——各走平台官方 API + 官方应用凭据。
  //  · 企业微信：官方扫码授权（扫码成功自动取 BOT_ID/SECRET）→ authMethod=scan。
  //  · 飞书/钉钉/QQ：在各自开放平台创建官方应用、填官方凭据 → authMethod=credentials。
  // 运行时网关逐个接、需真机联调；接入前 /:id/qrcode 与状态走诚实占位（绝不伪造二维码/连接）。
  {
    // 用户 2026-06-13 定：企业微信走「扫码接入」。官方 AI快连(work.weixin.qq.com/ai/qc)扫码授权→自动取得 bot 凭据→openws 长连接收发。
    // authMethod=scan：前端显示「扫码登录」、不显示凭据表单；credentialFields 仅作内部存储用——扫码成功取得的 botId/secret 经
    // encodeCredentials 加密落盘（前端 scan 平台不渲染表单、不会让用户手填），wecom-gateway 照常 getCredentials 读取连接。
    platform: 'wecom',
    label: '企业微信',
    authMethod: 'scan',
    credentialFields: [
      { key: 'botId', label: '机器人 BotID', secret: false },
      { key: 'secret', label: '机器人 Secret', secret: true },
    ],
    note: '扫码登录：由企业微信管理员扫码授权即接入（官方 AI快连，无需手填凭据）。接入的是一个独立的「AI 助手」机器人——您的客户/联系人与它对话，它就照您的知识库自动一对一回复（选了技能再叠加技能），群聊不打扰。',
  },
  {
    platform: 'feishu',
    label: '飞书',
    authMethod: 'credentials',
    credentialFields: [
      { key: 'appId', label: 'App ID', secret: false },
      { key: 'appSecret', label: 'App Secret', secret: true },
    ],
    note: '在飞书开放平台创建企业自建应用，填入 App ID / App Secret（官方长连接事件订阅；运行时对接中）。',
  },
  {
    platform: 'dingtalk',
    label: '钉钉',
    authMethod: 'credentials',
    credentialFields: [
      { key: 'agentId', label: 'AgentId', secret: false },
      { key: 'clientId', label: 'AppKey（ClientId）', secret: false },
      { key: 'clientSecret', label: 'AppSecret（ClientSecret）', secret: true },
    ],
    note: '在钉钉开放平台创建应用（Stream 模式），填入 AgentId / AppKey（ClientId）/ AppSecret（ClientSecret）（官方 Stream 长连接；AgentId 供后续主动推送用）。',
  },
  {
    platform: 'qq',
    label: 'QQ',
    authMethod: 'credentials',
    credentialFields: [
      { key: 'appId', label: 'AppID', secret: false },
      { key: 'token', label: 'Token', secret: true },
      { key: 'appSecret', label: 'AppSecret', secret: true },
    ],
    note: '在 QQ 开放平台创建机器人，填入 AppID / Token / AppSecret（官方接入；运行时对接中）。',
  },
  {
    platform: 'telegram',
    label: 'Telegram',
    authMethod: 'credentials',
    credentialFields: [{ key: 'botToken', label: 'Bot Token', secret: true }],
    note: '通过 @BotFather 创建机器人，填入 Bot Token 即可接入。',
  },
  {
    platform: 'discord',
    label: 'Discord',
    authMethod: 'credentials',
    credentialFields: [
      { key: 'botToken', label: 'Bot Token', secret: true },
      { key: 'applicationId', label: 'Application ID', secret: false },
    ],
    note: '在 Discord 开发者门户创建应用与机器人，填入 Bot Token。',
  },
  {
    platform: 'slack',
    label: 'Slack',
    authMethod: 'credentials',
    credentialFields: [
      { key: 'botToken', label: 'Bot Token（xoxb-）', secret: true },
      { key: 'appToken', label: 'App Token（xapp-）', secret: true },
      { key: 'signingSecret', label: 'Signing Secret', secret: true },
    ],
    note: '在 Slack 创建 App（开启 Socket Mode），填入应用与机器人凭据。',
  },
  {
    platform: 'whatsapp',
    label: 'WhatsApp',
    authMethod: 'credentials',
    credentialFields: [
      { key: 'phoneNumberId', label: 'Phone Number ID', secret: false },
      { key: 'accessToken', label: 'Access Token', secret: true },
      { key: 'verifyToken', label: 'Verify Token', secret: true },
    ],
    note: '通过 Meta 商业平台配置 WhatsApp Cloud API，填入号码 ID 与访问令牌。',
  },
];

const PLATFORM_MAP = new Map<ChannelPlatform, PlatformMeta>(PLATFORMS.map((p) => [p.platform, p]));

export function platformMeta(p: string): PlatformMeta | undefined {
  return PLATFORM_MAP.get(p as ChannelPlatform);
}

/** 内部存储结构（含加密凭据，绝不出 store）。 */
interface Channel {
  id: string;
  platform: ChannelPlatform;
  name: string;
  /** 归属角色（跟随角色，文档 143/292）。 */
  profileId?: string;
  status: ChannelStatus;
  enabled: boolean;
  /** 整个凭据对象 JSON 经 Vault 加密；扫码类无凭据。 */
  credentialsEncrypted?: string;
  /** 明文凭据 JSON 的 sha256 前 12 位，用于"诊断端点返回指纹而非明文"。 */
  credentialFingerprint?: string;
  /** 响应行为（文档 160）：是否需 @提及 才响应（群里只在被 @ 时说话）。 */
  requireMention: boolean;
  /** 微信扫码登录后保存的会话（含 token）JSON 经 Vault 加密；收发消息用，不出 store。 */
  sessionEncrypted?: string;
  /** 最近会话对端标识（如飞书 chat_id）：供定时任务产出主动推回本通道；非密、明文存，跨重启不丢。 */
  lastPeer?: string;
  /** ★T147：最近会话对端的记录时刻（ms）——企微主动推有 20h 窗口，重启后要靠它判窗口是否还开着。 */
  lastPeerAt?: number;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

/** 对外脱敏结构：绝不含明文凭据，只标 hasCredentials + 指纹。 */
export interface PublicChannel {
  id: string;
  platform: ChannelPlatform;
  platformLabel: string;
  authMethod: ChannelAuthMethod;
  name: string;
  profileId?: string;
  status: ChannelStatus;
  enabled: boolean;
  hasCredentials: boolean;
  credentialFingerprint?: string;
  requireMention: boolean;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

interface UserChannels {
  list: Channel[];
}
interface ChannelsFile {
  users: Record<string, UserChannels>;
}

const MAX_CHANNELS = 50;
const MAX_NAME = 40;

function empty(): UserChannels {
  return { list: [] };
}

export interface ChannelInput {
  platform?: unknown;
  name?: unknown;
  profileId?: unknown;
  requireMention?: unknown;
  /** 凭据对象（键由各平台 credentialFields 决定）；存入即加密。 */
  credentials?: Record<string, unknown>;
}

export class ChannelsStore {
  private readonly file: string;
  private readonly vault: Vault;

  constructor(appDataRoot: string, vault: Vault) {
    this.file = path.join(appDataRoot, 'channels.json');
    this.vault = vault;
  }

  private load(): ChannelsFile {
    // 仅真正 ENOENT 可回空库；损坏或读取失败必须阻止网关同步与后续配置写回。
    return readJsonStrict<ChannelsFile>(this.file, { users: {} });
  }

  /** 启动前只读预检：失败时不得创建网关运行时或安装同步 timer。 */
  assertReadable(): void {
    this.load();
  }

  private save(d: ChannelsFile): void {
    writeJsonAtomic(this.file, d, { secret: true });
  }

  /** 平台目录（接入方式 + 凭据字段说明），供前端渲染"新建通道"表单。 */
  platforms(): PlatformMeta[] {
    return PLATFORMS;
  }

  private toPublic(c: Channel): PublicChannel {
    const meta = PLATFORM_MAP.get(c.platform);
    return {
      id: c.id,
      platform: c.platform,
      platformLabel: meta?.label || c.platform,
      authMethod: meta?.authMethod || 'credentials',
      name: c.name,
      profileId: c.profileId,
      status: c.status,
      enabled: c.enabled,
      hasCredentials: !!c.credentialsEncrypted,
      credentialFingerprint: c.credentialFingerprint,
      requireMention: c.requireMention,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      lastError: c.lastError,
    };
  }

  list(username: string): { channels: PublicChannel[] } {
    const u = this.load().users[username] || empty();
    return { channels: u.list.map((c) => this.toPublic(c)) };
  }

  /**
   * ⑧ 网关用：列出所有「有通道的工作区键」（默认角色＝用户名、其余＝r:<id>），供后台收发循环遍历各角色的通道。
   * 取代「按用户名遍历」——否则非默认角色（r:<id>）下接入的通道不会被网关拾起收发。
   */
  allKeys(): string[] {
    return Object.keys(this.load().users);
  }

  get(username: string, id: string): PublicChannel | undefined {
    const c = this.load().users[username]?.list.find((x) => x.id === id);
    return c ? this.toPublic(c) : undefined;
  }

  /** 把凭据对象规整为「仅保留该平台已知字段、值为非空字符串」并加密；返回 {enc, fp} 或 null（无有效凭据）。 */
  private encodeCredentials(
    platform: ChannelPlatform,
    raw?: Record<string, unknown>,
  ): { enc: string; fp: string } | null {
    const meta = PLATFORM_MAP.get(platform);
    if (!meta || meta.credentialFields.length === 0 || !raw) return null;
    const clean: Record<string, string> = {};
    for (const f of meta.credentialFields) {
      const v = clampStr(raw[f.key], 4000);
      if (v) clean[f.key] = v;
    }
    if (Object.keys(clean).length === 0) return null;
    const json = JSON.stringify(clean);
    return {
      enc: this.vault.encrypt(json),
      fp: createHash('sha256').update(json).digest('hex').slice(0, 12),
    };
  }

  create(username: string, input: ChannelInput): PublicChannel | null {
    if (!username) return null;
    const platform = clampStr(input.platform, 24) as ChannelPlatform;
    const meta = PLATFORM_MAP.get(platform);
    if (!meta) return null;
    const name = clampStr(input.name, MAX_NAME) || meta.label;
    const d = this.load();
    const u = (d.users[username] ||= empty());
    if (u.list.length >= MAX_CHANNELS) return null;
    const now = Date.now();
    const cred = this.encodeCredentials(platform, input.credentials);
    const c: Channel = {
      id: randomUUID(),
      platform,
      name,
      profileId: clampStr(input.profileId, 64) || undefined,
      // 凭据类填了凭据即"已配置"；扫码类与未填凭据者为"待配置"。
      status: cred ? 'configured' : 'unconfigured',
      enabled: true,
      credentialsEncrypted: cred?.enc,
      credentialFingerprint: cred?.fp,
      requireMention: input.requireMention === undefined ? true : !!input.requireMention,
      createdAt: now,
      updatedAt: now,
    };
    u.list.unshift(c);
    this.save(d);
    return this.toPublic(c);
  }

  update(username: string, id: string, patch: ChannelInput): PublicChannel | null {
    const d = this.load();
    const c = d.users[username]?.list.find((x) => x.id === id);
    if (!c) return null;
    if (patch.name !== undefined) {
      const n = clampStr(patch.name, MAX_NAME);
      if (n) c.name = n;
    }
    if (patch.profileId !== undefined) c.profileId = clampStr(patch.profileId, 64) || undefined;
    if (patch.requireMention !== undefined) c.requireMention = !!patch.requireMention;
    // 仅当本次显式带了 credentials 才更新凭据（避免编辑名字时把凭据清空）。
    // **合并语义**：未填写的字段保留原值（前端 secret 占位「留空＝不修改」即此意）——
    //   只覆盖本次填了的字段。否则"编辑只补一个字段"会把其余已存字段清掉（如加 AgentId 却丢了 AppKey/AppSecret）。
    if (patch.credentials !== undefined) {
      let existing: Record<string, unknown> = {};
      if (c.credentialsEncrypted) {
        try {
          existing = JSON.parse(this.vault.decrypt(c.credentialsEncrypted)) as Record<string, unknown>;
        } catch {
          existing = {};
        }
      }
      const merged: Record<string, unknown> = { ...existing };
      for (const [k, v] of Object.entries(patch.credentials as Record<string, unknown>)) {
        const s = clampStr(v, 4000);
        if (s) merged[k] = s; // 仅非空才覆盖；留空＝沿用原值
      }
      const cred = this.encodeCredentials(c.platform, merged);
      if (cred) {
        c.credentialsEncrypted = cred.enc;
        c.credentialFingerprint = cred.fp;
        if (c.status === 'unconfigured') c.status = 'configured';
      }
    }
    c.updatedAt = Date.now();
    this.save(d);
    return this.toPublic(c);
  }

  setEnabled(username: string, id: string, enabled: boolean): PublicChannel | null {
    const d = this.load();
    const c = d.users[username]?.list.find((x) => x.id === id);
    if (!c) return null;
    c.enabled = enabled;
    c.updatedAt = Date.now();
    this.save(d);
    return this.toPublic(c);
  }

  /** 网关回连后更新连接状态（仅内部/网关用，error 一并记录）。
   *  ★T93 少写盘（升级方案 2026-09-04）：状态与「裁剪后的错误文案」都没变 → 直接回当前视图，不写盘、不改 updatedAt。
   *  网关重连风暴/心跳期每秒重复置同一状态，此前每次都整库落盘（撞杀软扫描＝EPERM 高发源）。
   *  注意：仍返回 toPublic(c)（**非 null**）——null 的语义永远只有「通道不存在」，调用方判空逻辑分毫不变。
   *  load() 每次从盘上重读，比的是真值：上一次写盘若抛错，盘上仍是旧状态，下次必判为「变了」并重写，不存在永久漏写窗口。 */
  setStatus(username: string, id: string, status: ChannelStatus, error?: string): PublicChannel | null {
    const d = this.load();
    const c = d.users[username]?.list.find((x) => x.id === id);
    if (!c) return null;
    const nextLastError = status === 'error' ? clampStr(error, 500) || '连接出错' : undefined;
    if (c.status === status && c.lastError === nextLastError) return this.toPublic(c); // 一字未变＝零写盘
    c.status = status;
    c.lastError = nextLastError;
    c.updatedAt = Date.now();
    this.save(d);
    return this.toPublic(c);
  }

  remove(username: string, id: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const i = u.list.findIndex((c) => c.id === id);
    if (i < 0) return false;
    u.list.splice(i, 1);
    this.save(d);
    return true;
  }

  /** 解密取出某通道的凭据明文对象（仅供引擎/网关调用，绝不返回前端）。 */
  getCredentials(username: string, id: string): Record<string, string> | undefined {
    const c = this.load().users[username]?.list.find((x) => x.id === id);
    if (!c?.credentialsEncrypted) return undefined;
    try {
      return JSON.parse(this.vault.decrypt(c.credentialsEncrypted)) as Record<string, string>;
    } catch {
      return undefined;
    }
  }

  /** 微信扫码登录成功后保存会话（含 token），Vault 加密落盘。 */
  setSession(username: string, id: string, session: Record<string, string>): PublicChannel | null {
    const d = this.load();
    const c = d.users[username]?.list.find((x) => x.id === id);
    if (!c) return null;
    c.sessionEncrypted = this.vault.encrypt(JSON.stringify(session));
    c.updatedAt = Date.now();
    this.save(d);
    return this.toPublic(c);
  }

  /** 解密取出登录会话（仅供引擎/网关收发用，绝不返回前端）。 */
  getSession(username: string, id: string): Record<string, string> | undefined {
    const c = this.load().users[username]?.list.find((x) => x.id === id);
    if (!c?.sessionEncrypted) return undefined;
    try {
      return JSON.parse(this.vault.decrypt(c.sessionEncrypted)) as Record<string, string>;
    } catch {
      return undefined;
    }
  }

  /** 记下某通道「最近会话对端」（如飞书 chat_id）——持久化，供定时任务产出跨重启也能主动推回本通道。不动 updatedAt（非用户编辑）。 */
  setLastPeer(username: string, id: string, peer: string, at?: number): void {
    const p = (peer || '').trim();
    if (!p) return;
    const d = this.load();
    const c = d.users[username]?.list.find((x) => x.id === id);
    if (!c) return;
    // ★T147：带 at 的调用（企微·推送窗口判据）——对端没变但时刻旧了 ≥10 分钟也要刷新时刻；
    //   不带 at 的调用（飞书）与改前逐字节同义：没变就不写盘（避免每条消息都落盘）。
    const peerSame = c.lastPeer === p;
    const atStale = at !== undefined && (!c.lastPeerAt || at - c.lastPeerAt >= 600_000);
    if (peerSame && !atStale) return;
    c.lastPeer = p;
    if (at !== undefined) c.lastPeerAt = at;
    this.save(d);
  }

  /** 取某通道「最近会话对端」（飞书 chat_id 等）；无则 undefined。 */
  getLastPeer(username: string, id: string): string | undefined {
    return this.load().users[username]?.list.find((x) => x.id === id)?.lastPeer || undefined;
  }

  /** ★T147：取某通道「最近会话对端」的记录时刻（ms）；无则 undefined（企微跨重启判 20h 推送窗口用）。 */
  getLastPeerAt(username: string, id: string): number | undefined {
    return this.load().users[username]?.list.find((x) => x.id === id)?.lastPeerAt || undefined;
  }
}
