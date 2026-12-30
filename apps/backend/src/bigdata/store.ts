import path from 'node:path';
import { createHash } from 'node:crypto';
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import type { Vault } from '../core/vault.js';
import { JX_FIELD_CATALOG, type JxField } from './fields-catalog.js';
import { assertPublicEndpoint } from '../core/outbound.js';
export { assertPublicEndpoint } from '../core/outbound.js';

/**
 * AI 大数据·销售线索（05 篇模块 15 / 权限 ai_big_data，默认关）：对接**外部 B2B 销售线索接口**，
 * 让 AI 助手按地区/行业/关键词查询企业与销售线索（获客）。本模块是垂直业务接入层：
 * 按用户隔离地保存"接入地址、应用 ID、密钥、要返回哪些字段、是否启用、查询次数"。
 *
 * 密钥（secret）一律经保险库 AES-256-GCM 加密落盘，对外只暴露**指纹**与 hasSecret，绝不回显明文
 * （对齐通道模块"诊断端点返回凭据指纹而非明文"）。真实查询由 routes 层 fetch 外部 endpoint 完成，
 * 透传结果；**绝不伪造线索数据**：未配置则诚实提示先配置，配了打不通则如实报错。
 */

/**
 * 精准线索（jingxiansuo）正式环境默认接入地址。用户在配置里留空「接入地址」时回落到此，
 * 这样只填【开放账户ID(open_cid)】+【密钥(open_secret)】即可用（地址极少需要改）。
 */
export const JX_DEFAULT_BASE = 'https://api3.jingxiansuo.com';

/**
 * 可勾选返回的工商字段（对齐**精准线索** API 文档全量字段，用户要求"全部字段都可勾选"）。
 * detail:true 的字段搜索接口不直接返回、需对单家「查工商详情」拉取；其余字段搜索接口直接返回。
 * 默认只开 5 个核心字段（companyName/legalPerson/businessStatus/registeredCapital/establishTime），其余点「更多字段」展开勾选。
 * 注：联系人/手机/固话/邮箱等不在此列——它们由「查联系方式(KP)」单独展开，不是搜索表格列。
 */
export const LEAD_FIELDS: ReadonlyArray<{ key: string; label: string; detail?: boolean }> = [
  // —— 默认 5 个核心字段（搜索直接返回）——
  { key: 'companyName', label: '企业名称' },
  { key: 'legalPerson', label: '法定代表人' },
  { key: 'businessStatus', label: '经营状态' },
  { key: 'registeredCapital', label: '注册资本' },
  { key: 'establishTime', label: '成立日期' },
  // —— 其余搜索可直接返回的字段 ——
  { key: 'creditNumber', label: '统一社会信用代码' },
  { key: 'address', label: '注册地址' },
  { key: 'region', label: '所在地区' },
  { key: 'products', label: '主要经营产品' },
  { key: 'historyNames', label: '曾用名' },
  // —— 需「查工商详情」才有的字段（搜索不返回，点详情拉取）——
  { key: 'contributedCapital', label: '实缴资本', detail: true },
  { key: 'companyType', label: '企业类型', detail: true },
  { key: 'companyIndustry', label: '所属行业', detail: true },
  { key: 'staffNumber', label: '员工人数', detail: true },
  { key: 'businessScope', label: '经营范围', detail: true },
  { key: 'licenseNumber', label: '注册号', detail: true },
  { key: 'orgCode', label: '组织机构代码', detail: true },
  { key: 'issuingAuthority', label: '登记机关', detail: true },
  { key: 'approveDate', label: '核准日期', detail: true },
  { key: 'businessPeriod', label: '营业期限', detail: true },
  { key: 'annualTurnover', label: '年营业额', detail: true },
  { key: 'socialSecurityNum', label: '参保人数', detail: true },
  { key: 'companyProfile', label: '企业简介', detail: true },
];

export type LeadFieldKey = string;
const LEAD_FIELD_KEYS = new Set<string>(LEAD_FIELDS.map((f) => f.key));

/**
 * 默认返回字段开关（用户 2026-06-12 改版）：键＝字段目录编号（如 '1.1' 工商信息、'1.4' 股东…），
 * 镜像精准线索「字段权限配置」页——**默认只勾用户已开放的那几项**（JX_FIELD_CATALOG 里 default:true 的 6 个，
 * 即 工商信息/股东/主营业务/查企业/byServiceScope/KP联系方式），其余默认关、点「更多字段」展开勾选。
 */
function defaultFields(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const f of JX_FIELD_CATALOG) out[f.id] = !!f.default;
  return out;
}

/**
 * 精准线索各能力（接口）调用单价（元/次），用于「调用统计」估算消费（用户要求做进面板）。
 * 价格依官方文档标注：查企业/工商详情/股东/主营业务 0.02 元，带KP联系方式 0.2 元。
 */
export const JX_CAPABILITIES: ReadonlyArray<{ key: string; label: string; price: number }> = [
  { key: 'search', label: '查企业（综合搜索）', price: 0.02 },
  { key: 'detail', label: '工商详情', price: 0.02 },
  { key: 'shareholder', label: '股东信息', price: 0.02 },
  { key: 'mainBusiness', label: '主营业务', price: 0.02 },
  { key: 'contacts', label: '联系方式（决策人）', price: 0.2 },
];
const CAP_PRICE = new Map<string, number>(JX_CAPABILITIES.map((c) => [c.key, c.price]));
function estimateCost(stats: Record<string, number> | undefined): number {
  if (!stats) return 0;
  let sum = 0;
  for (const [k, n] of Object.entries(stats)) sum += (CAP_PRICE.get(k) || 0) * (n || 0);
  return Math.round(sum * 100) / 100;
}

/** 内部存储结构（含加密密钥，绝不出 store）。 */
interface BigDataConfig {
  /** 外部线索接口地址（如 https://api.example.com/lead/query）。 */
  endpoint: string;
  /** 应用 ID（明文，非敏感，用于接口鉴权标识）。 */
  appId: string;
  /** 密钥 JSON 经 Vault 加密；空表示未配密钥。 */
  secretEncrypted?: string;
  /** 明文密钥的 sha256 前 12 位，用于"返回指纹而非明文"。 */
  secretFingerprint?: string;
  /** 字段开关（要返回哪些线索字段）。 */
  fields: Record<string, boolean>;
  /** 是否启用本模块（默认关）。 */
  enabled: boolean;
  /** 累计查询次数。 */
  queryCount: number;
  /** 各能力（接口）调用次数：{ search, detail, shareholder, mainBusiness, contacts }。供「调用统计」。 */
  callStats?: Record<string, number>;
  /** 最近一次查询时间（毫秒）。 */
  lastQueryAt?: number;
  updatedAt: number;
}

/** 对外脱敏结构：绝不含明文密钥，只标 hasSecret + 指纹。 */
export interface PublicBigDataConfig {
  endpoint: string;
  appId: string;
  hasSecret: boolean;
  secretFingerprint?: string;
  fields: Record<string, boolean>;
  enabled: boolean;
  queryCount: number;
  /** 各能力调用次数（供「调用统计」展示）。 */
  callStats: Record<string, number>;
  /** 估算累计消费（元）＝Σ 各能力次数×单价。 */
  estimatedCost: number;
  lastQueryAt?: number;
  updatedAt: number;
}

interface BigDataFile {
  users: Record<string, BigDataConfig>;
}

const MAX_ENDPOINT = 2000;
const MAX_APPID = 200;
const MAX_SECRET = 4000;


/**
 * AI 驱动内置浏览器导航的 SSRF 收口（用户 2026-08-11）：与 assertPublicEndpoint 同源判定，但**放行环回**
 * （127.0.0.1/localhost/::1）——AI 跑编程工作台要真开本地 dev server 验证，且 AI 本就持后端内部令牌、开环回
 * 不多给任何能力；仍拦私网 LAN(10/172.16-31/192.168)、运营商 NAT(100.64)、链路本地/云元数据(169.254)、组播保留，
 * 防被网页里的注入指令诱导去探测内网服务。此同步导航守卫只看 URL 字面；统一 HTTP 出站另做 DNS 与真实连接检查。
 * file:/// 另由引擎 fsafety 读闸守，不走这里。
 */
export function assertAgentNavigable(rawUrl: string): { ok: true } | { ok: false; error: string } {
  return assertPublicEndpoint(rawUrl, { allowLoopback: true });
}

function emptyConfig(): BigDataConfig {
  return { endpoint: '', appId: '', fields: defaultFields(), enabled: false, queryCount: 0, callStats: {}, updatedAt: 0 };
}

export interface BigDataConfigInput {
  endpoint?: unknown;
  appId?: unknown;
  /** 密钥明文：未传或空字符串＝不修改（沿用已存的）；传值则加密覆盖。 */
  secret?: unknown;
  /** 字段开关（仅识别已知字段键）。 */
  fields?: Record<string, unknown>;
  enabled?: unknown;
}

/** 一条查询缓存：key＝查询签名，type＝查询类别，label＝人话标签（公司名/关键词），data＝当时查到的结果，queriedAt＝查询时刻。 */
export interface BigDataCacheEntry {
  key: string;
  type: string;
  label: string;
  data: unknown;
  queriedAt: number;
}
interface BigDataCacheFile {
  users: Record<string, BigDataCacheEntry[]>;
}

export class BigDataStore {
  private readonly file: string;
  private readonly cacheFile: string;
  private readonly vault: Vault;

  constructor(appDataRoot: string, vault: Vault) {
    this.file = path.join(appDataRoot, 'bigdata.json');
    // 查询结果缓存（非机密：只是查到的工商/线索数据，**不含密钥**）→ 独立明文文件，省钱用：重复查先命中缓存、不再调 API。
    this.cacheFile = path.join(appDataRoot, 'bigdata-cache.json');
    this.vault = vault;
    // 去抖窗口内进程退出：最后再冲一次，别把这一两秒的缓存丢掉（正常退出路径；硬杀仍会丢，缓存可再生）。
    process.once('exit', () => this.flushCache());
  }

  private load(): BigDataFile {
    return readJsonSafe<BigDataFile>(this.file, { users: {} });
  }
  private save(d: BigDataFile): void {
    writeJsonAtomic(this.file, d, { secret: true });
  }

  // —— 查询缓存（用户 2026-06-12：省 API 费用 + 可查看/导出已查数据）——
  private cacheLoad(): BigDataCacheFile {
    // 先去抖快照：还没落盘的这几百毫秒里，读也必须看到自己刚写的（否则后一条 set 会把前一条冲掉）。
    if (this.cachePending) return this.cachePending;
    return readJsonSafe<BigDataCacheFile>(this.cacheFile, { users: {} });
  }
  /** 待写快照：同一文件高频写会撞 Windows 占用（EPERM）并同步退避，阻塞主线程→前端看到「后端连接中断」。 */
  private cachePending: BigDataCacheFile | null = null;
  private cacheTimer: NodeJS.Timeout | null = null;
  private readonly cacheDebounceMs = Math.max(500, Number(process.env.OWLAGENT_BIGDATA_CACHE_DEBOUNCE_MS || 2000));
  private cacheSave(d: BigDataCacheFile): void {
    // 2026-10-22（真机：bigdata-cache.json 每秒 EPERM 重试，健康探针超时→前端刷「后端连接中断」）：
    //   写盘改成**合并 + 去抖**——内存里立刻生效，盘上最多滞后 cacheDebounceMs 写一次；进程退出前再冲一次。
    //   缓存本身就是可再生数据，丢一秒不影响正确性；换来的是主线程不再被同步退避卡住。
    this.cachePending = d;
    if (this.cacheTimer) return;
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = null;
      this.flushCache();
    }, this.cacheDebounceMs);
    this.cacheTimer.unref?.();
  }
  /** 立刻把待写快照落盘（去抖窗口到期 / 进程退出前调用）。
   *  第一次构造写 t.id 需在 env 里，测试可按 OWLAGENT_BIGDATA_CACHE_DEBOUNCE_MS 调小。 */
  flushCache(): void {
    const d = this.cachePending;
    this.cachePending = null;
    if (!d) return;
    // 缓存文件只给 1 次退避：宁可这次不写（可再生），也绝不为了它把主线程卡上秒级（真机上正是这样把健康探针拖挂的）。
    try { writeJsonAtomic(this.cacheFile, d, { retries: 1, baseMs: 20 }); } catch { /* 落盘失败不连累调用方（缓存可再生） */ }
  }
  /** 命中缓存返回该条；没有返回 undefined。key＝查询签名（如 detail:公司id、search:关键词|地区）。 */
  cacheGet(username: string, key: string): BigDataCacheEntry | undefined {
    if (!username || !key) return undefined;
    const arr = this.cacheLoad().users[username];
    return Array.isArray(arr) ? arr.find((e) => e.key === key) : undefined;
  }
  /** 写入/更新缓存一条（同 key 覆盖、置顶为最新）；按用户封顶 5000 条防无界增长。 */
  cacheSet(username: string, key: string, type: string, label: string, data: unknown): void {
    if (!username || !key) return;
    const d = this.cacheLoad();
    const arr = (d.users[username] ||= []);
    const idx = arr.findIndex((e) => e.key === key);
    const entry: BigDataCacheEntry = { key, type, label, data, queriedAt: Date.now() };
    if (idx >= 0) arr.splice(idx, 1);
    arr.unshift(entry);
    if (arr.length > 5000) arr.length = 5000;
    this.cacheSave(d);
  }
  /** 查询缓存文件的绝对路径（明文）。供聊天注入引擎 payload.bigdata.cacheFile——引擎里 KP 工具据此**只读**命中缓存，省 API 费。 */
  cacheFilePath(): string {
    return this.cacheFile;
  }
  /** 列出某用户全部缓存条（新→旧），供「缓存查看」与导出。 */
  cacheList(username: string): BigDataCacheEntry[] {
    const arr = this.cacheLoad().users[username];
    return Array.isArray(arr) ? arr : [];
  }
  /** 清空某用户缓存。返回清掉的条数。 */
  cacheClear(username: string): number {
    const d = this.cacheLoad();
    const n = (d.users[username] || []).length;
    delete d.users[username];
    this.cacheSave(d);
    return n;
  }

  /** 工商表格列目录（搜索结果表显示哪些工商列；detail:true＝需查工商详情才有）。「工商信息」类目勾选时这些列按需呈现。 */
  leadFields(): { key: string; label: string; detail?: boolean }[] {
    return LEAD_FIELDS.map((f) => ({ key: f.key, label: f.label, ...(f.detail ? { detail: true } : {}) }));
  }

  /**
   * 返回字段目录（用户 2026-06-12）：镜像精准线索「字段权限配置」页——19 类共 114 个字段，
   * 各带计费单价（0.02/0.08/0.2），default:true 的是用户已开放且已接入的 6 项。供前端渲染**类目级**返回字段选择器。
   */
  fieldCatalog(): JxField[] {
    return JX_FIELD_CATALOG.map((f) => ({ ...f }));
  }

  /** 把存储结构脱敏为对外结构（绝不含明文密钥）。 */
  private toPublic(c: BigDataConfig): PublicBigDataConfig {
    // 字段开关（键＝目录编号 1.1/1.4/…）：以字段目录为准补全（缺则回落默认），过滤未知键。
    const fields: Record<string, boolean> = {};
    const def = defaultFields();
    for (const f of JX_FIELD_CATALOG) {
      fields[f.id] = typeof c.fields?.[f.id] === 'boolean' ? c.fields[f.id] : def[f.id];
    }
    const callStats = c.callStats && typeof c.callStats === 'object' ? { ...c.callStats } : {};
    return {
      endpoint: c.endpoint,
      appId: c.appId,
      hasSecret: !!c.secretEncrypted,
      secretFingerprint: c.secretFingerprint,
      fields,
      enabled: c.enabled,
      queryCount: c.queryCount,
      callStats,
      estimatedCost: estimateCost(callStats),
      lastQueryAt: c.lastQueryAt,
      updatedAt: c.updatedAt,
    };
  }

  /** 读取某用户的脱敏配置（无则返回默认空配置）。含一次性字段 schema 迁移。 */
  get(username: string): PublicBigDataConfig {
    const d = this.load();
    const c = d.users[username];
    if (!c) return this.toPublic(emptyConfig());
    // 字段 schema 迁移（用户 2026-06-12 改类目级）：旧版键是工商列名(companyName/legalPerson/…)或更早(mobile/contactName)，
    // 新版键是字段目录编号(1.1/1.4/…)。检测到旧键、或缺新版编号键('1.1')→视为旧 schema，**一次性重置为新默认（已开放6项）**。迁移后不再触发。
    const f = c.fields || {};
    const isOldSchema = 'companyName' in f || 'mobile' in f || 'contactName' in f || !('1.1' in f);
    if (isOldSchema) {
      c.fields = defaultFields();
      c.updatedAt = Date.now();
      this.save(d);
    }
    return this.toPublic(c);
  }

  /** 保存/更新配置（密钥即时加密；空密钥不改）。返回脱敏配置。 */
  save_(username: string, input: BigDataConfigInput): PublicBigDataConfig | null {
    if (!username) return null;
    const d = this.load();
    const c = (d.users[username] ||= emptyConfig());
    if (input.endpoint !== undefined) c.endpoint = clampStr(input.endpoint, MAX_ENDPOINT);
    if (input.appId !== undefined) c.appId = clampStr(input.appId, MAX_APPID);
    if (input.enabled !== undefined) c.enabled = !!input.enabled;
    // 字段开关（键＝字段目录编号 1.1/1.4/…）：仅识别目录里的已知编号，逐项更新。
    if (input.fields && typeof input.fields === 'object') {
      for (const f of JX_FIELD_CATALOG) {
        const v = input.fields[f.id];
        if (typeof v === 'boolean') c.fields[f.id] = v;
      }
    }
    // 密钥：仅当显式带了非空 secret 才加密覆盖（留空＝不改），绝不把明文落盘。
    if (input.secret !== undefined) {
      const secret = clampStr(input.secret, MAX_SECRET);
      if (secret) {
        c.secretEncrypted = this.vault.encrypt(secret);
        c.secretFingerprint = createHash('sha256').update(secret).digest('hex').slice(0, 12);
      }
    }
    c.updatedAt = Date.now();
    this.save(d);
    return this.toPublic(c);
  }

  /** 是否已具备查询所需的配置（开放账户ID + 密钥；接入地址留空回落精准线索默认地址）。 */
  isConfigured(username: string): boolean {
    const c = this.load().users[username];
    return !!(c && c.appId && c.secretEncrypted);
  }

  /** 解密取出密钥明文（仅供 routes 层调用外部接口，绝不返回前端）。 */
  getSecret(username: string): string | undefined {
    const c = this.load().users[username];
    if (!c?.secretEncrypted) return undefined;
    try {
      return this.vault.decrypt(c.secretEncrypted);
    } catch {
      return undefined;
    }
  }

  /**
   * 取出查询所需的运行时配置（含解密密钥与开启的字段），仅供 routes 层用。
   * 接入地址留空时回落精准线索默认地址，故只要求【开放账户ID + 密钥】齐备。
   */
  getRuntime(
    username: string,
  ): { endpoint: string; appId: string; secret: string; fields: string[] } | undefined {
    const c = this.load().users[username];
    if (!c || !c.appId || !c.secretEncrypted) return undefined;
    let secret: string;
    try {
      secret = this.vault.decrypt(c.secretEncrypted);
    } catch {
      return undefined;
    }
    const fields = LEAD_FIELDS.filter((f) => c.fields?.[f.key]).map((f) => f.key);
    return { endpoint: c.endpoint || JX_DEFAULT_BASE, appId: c.appId, secret, fields };
  }

  /** 取已配置的接入地址（测连通用，不解密密钥）；留空回落精准线索默认地址。 */
  getEndpoint(username: string): string | undefined {
    const c = this.load().users[username];
    return c?.endpoint || JX_DEFAULT_BASE;
  }

  /** 一次成功查询后累加计数并记录时间。返回最新脱敏配置。 */
  recordQuery(username: string): PublicBigDataConfig | null {
    return this.recordCall(username, 'search');
  }

  /**
   * 记一次某能力（接口）的成功调用：累加总次数 + 该能力次数（供「调用统计」与消费估算）。
   * capability ∈ search/detail/shareholder/mainBusiness/contacts。返回最新脱敏配置。
   */
  recordCall(username: string, capability: string): PublicBigDataConfig | null {
    const d = this.load();
    const c = d.users[username];
    if (!c) return null;
    c.queryCount = (c.queryCount || 0) + 1;
    c.callStats ||= {};
    c.callStats[capability] = (c.callStats[capability] || 0) + 1;
    c.lastQueryAt = Date.now();
    this.save(d);
    return this.toPublic(c);
  }
}

export { LEAD_FIELD_KEYS };
