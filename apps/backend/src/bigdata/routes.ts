import { Router } from 'express';
import { createHash } from 'node:crypto';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { assertPublicEndpoint, JX_DEFAULT_BASE, type BigDataStore } from './store.js';

import { clampStr } from '../core/strbits.js'; // 单一真源（engineerin-08·2026-09-12）
/**
 * AI 大数据·销售线索（05 篇模块 15 / 权限 ai_big_data，默认关）：对接**精准线索（jingxiansuo）** B2B 线索接口，
 * 按地区/行业/关键词查企业、再按企业取联系方式（KP），用于获客。
 * 全部端点要求 requirePermission('ai_big_data')。按用户隔离；密钥存入即加密，配置只回脱敏结构。
 *
 * 鉴权（精准线索官方约定，两请求头）：
 *  - Authorization    = Base64("sassApi:" + 开放账户ID(open_cid) + ":" + 时间戳)
 *  - AuthorizationMD5 = 大写MD5("sassApi" + 密钥(open_secret) + 时间戳)
 *  - 时间戳格式 yyyyMMddHHmmss，开放账号固定 "sassApi"（设其它值会鉴权失败）。
 *
 * 诚实边界：未配置（缺开放账户ID/密钥）时如实提示先配置，绝不伪造线索；已配置则真去调精准线索，
 * 业务状态码（401鉴权失败/402令牌过期/403用量不足等）如实回传，成功才累加查询次数。
 */

/** 精准线索固定开放账号。 */
const OPEN_ACCOUNT = 'sassApi';

/** 联系方式号码类型码 → 中文标签（精准线索 contactType）。 */
const CONTACT_TYPE_LABEL: Record<string, string> = {
  '1': '手机',
  '2': '固话',
  '3': '邮箱',
  '4': '传真',
  '5': 'QQ',
  '6': '其他',
  '7': '微信',
};

/** 业务状态码 → 中文原因（精准线索文档约定）。 */
function jxBizError(status: number, message?: string): string {
  const m: Record<number, string> = {
    300: '参数错误',
    401: '鉴权失败，请检查开放账户ID与密钥是否正确',
    402: '授权令牌已过期，请重试',
    403: '账户查询用量不足，请联系精准线索充值',
    410: '该线索在精准线索库中已不存在',
  };
  return m[status] || `精准线索返回状态 ${status}${message ? `：${message}` : ''}`;
}



/** 去掉接口返回里的高亮标签（如关键词命中的 <strong>），保证落库/展示是纯文本。 */
function stripTags(v: unknown): string {
  if (typeof v === 'string') return v.replace(/<[^>]+>/g, '');
  return v == null ? '' : String(v);
}

/** 当前时间戳，格式 yyyyMMddHHmmss（本地时区，与官方 Demo 一致）。 */
function jxTs(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 构造精准线索两请求头（每次现算时间戳，24h 内有效）。绝不落日志。 */
function jxAuthHeaders(appId: string, secret: string): Record<string, string> {
  const t = jxTs();
  const authorization = Buffer.from(`${OPEN_ACCOUNT}:${appId}:${t}`, 'utf8').toString('base64');
  const md5 = createHash('md5').update(`${OPEN_ACCOUNT}${secret}${t}`).digest('hex').toUpperCase();
  return { Authorization: authorization, AuthorizationMD5: md5 };
}

/** 带超时的 fetch（纯标准库 AbortController）。 */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 调精准线索一次：拼鉴权头 + 发请求 + 解析 JSON。返回 { status(HTTP), json }。 */
async function jxFetch(
  base: string,
  path: string,
  method: 'GET' | 'POST',
  body: unknown,
  appId: string,
  secret: string,
  timeoutMs = 15000,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const url = `${base.replace(/\/+$/, '')}${path}`;
  const resp = await fetchWithTimeout(
    url,
    {
      method,
      headers: { 'Content-Type': 'application/json', ...jxAuthHeaders(appId, secret) },
      body: method === 'POST' && body !== undefined ? JSON.stringify(body) : undefined,
    },
    timeoutMs,
  );
  const text = await resp.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    // 代理登录页或空正文也可能返回 HTTP 200。解析失败时不能验证凭据、记成功或写缓存。
    if (resp.status === 200) throw new Error('响应格式不正确，未收到有效的 JSON 数据');
    json = text ? { raw: text.slice(0, 2000) } : null;
  }
  return { status: resp.status, json };
}

/** 数组字段（曾用名等）转成顿号分隔的可读串；非数组原样转字符串。 */
function joinList(v: unknown): string {
  if (Array.isArray(v)) return v.map((x) => stripTags(x)).filter(Boolean).join('、');
  return stripTags(v);
}

/**
 * 把精准线索搜索记录映射成对齐 LEAD_FIELDS 的行（保留 id 供二次「查联系方式/工商详情」）。
 * 映射**全部搜索接口直接返回**的字段；detail 类字段（经营范围/实缴资本等）搜索不返回、由 /detail 补。
 * 注意：搜索接口用 companyStatus 表经营状态（详情接口用 businessStatus），此处统一成 businessStatus。
 */
function mapSearchRecord(r: Record<string, unknown>): Record<string, unknown> {
  const province = stripTags(r.province);
  const city = stripTags(r.city);
  const region = [province, city].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' ');
  return {
    id: r.id ?? '',
    companyName: stripTags(r.companyName),
    legalPerson: stripTags(r.juridicalPerson),
    businessStatus: stripTags(r.companyStatus ?? r.businessStatus),
    registeredCapital: stripTags(r.registeredCapital),
    establishTime: stripTags(r.establishTime),
    creditNumber: stripTags(r.creditNumber),
    address: stripTags(r.address),
    region,
    products: stripTags(r.products),
    historyNames: joinList(r.historyNames),
  };
}

/** 把精准线索工商详情映射成对齐 LEAD_FIELDS detail 字段的对象（点「查工商详情」时合并进该行）。 */
function mapDetailRecord(d: Record<string, unknown>): Record<string, unknown> {
  const province = stripTags(d.province);
  const city = stripTags(d.belongCity ?? d.city);
  const region = [province, city].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' ');
  return {
    // 详情也回填核心字段（更准/更全），与搜索行合并。
    companyName: stripTags(d.companyName),
    legalPerson: stripTags(d.juridicalPerson),
    businessStatus: stripTags(d.businessStatus),
    registeredCapital: stripTags(d.registeredCapital),
    establishTime: stripTags(d.establishTime),
    creditNumber: stripTags(d.creditNumber),
    address: stripTags(d.regitAddress ?? d.address),
    region,
    products: stripTags(d.products),
    historyNames: joinList(d.historyNames),
    // detail 专属字段：
    contributedCapital: stripTags(d.contributedCapital),
    companyType: stripTags(d.companyType),
    companyIndustry: stripTags(d.companyIndustry),
    staffNumber: stripTags(d.staffNumber),
    businessScope: stripTags(d.businessScope),
    licenseNumber: stripTags(d.licenseNumber),
    orgCode: stripTags(d.orgCode),
    issuingAuthority: stripTags(d.issuingAuthority),
    approveDate: stripTags(d.approveDate),
    businessPeriod: stripTags(d.businessPeriod),
    annualTurnover: stripTags(d.annualTurnover),
    socialSecurityNum: stripTags(d.socialSecurityNum),
    companyProfile: stripTags(d.companyProfile),
  };
}

/** 取精准线索返回里的 records 数组（兼容 data.records）。 */
function pickRecords(json: Record<string, unknown> | null): Record<string, unknown>[] {
  const data = json?.data as Record<string, unknown> | undefined;
  const recs = data?.records;
  return Array.isArray(recs) ? (recs as Record<string, unknown>[]) : [];
}

/** 业务状态：非 200 即视为业务错误（精准线索 status 字段）。 */
function bizFailed(json: Record<string, unknown> | null): number | null {
  const s = json?.status;
  return typeof s === 'number' && s !== 200 ? s : null;
}

export function createBigDataRouter(store: BigDataStore): Router {
  const r = Router();
  const perm = requirePermission('ai_big_data');

  // 线索字段目录：fields＝工商表格列（表头用）；catalog＝镜像「字段权限配置」页的 19 类 114 字段（类目级返回字段选择器用，含单价/默认勾选）。
  r.get('/fields', requireAuth, perm, (_req, res) => {
    res.json({ fields: store.leadFields(), catalog: store.fieldCatalog() });
  });

  // 脱敏配置（绝不含明文密钥，只回 hasSecret + 指纹）。
  r.get('/config', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ config: store.get(a.username) });
  });

  // 保存配置（密钥加密落盘；secret 留空＝不修改）。接入地址可留空＝用精准线索默认地址。
  r.put('/config', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.save_(a.username, (req.body ?? {}) as Record<string, unknown>);
    if (!c) {
      res.status(400).json({ error: '保存失败' });
      return;
    }
    res.json({ ok: true, config: c });
  });

  // 测连通：真去精准线索做一次最小鉴权查询（pageSize=1），能 200 即说明【凭据有效 + 接口可达】；
  //         未配诚实提示。比裸 HEAD 更可信（真正验证了开放账户ID/密钥）。
  r.post('/test', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res)!;
    const rt = store.getRuntime(a.username);
    if (!rt) {
      res.json({ ok: false, reason: '请先填写开放账户ID与密钥' });
      return;
    }
    const base = rt.endpoint || JX_DEFAULT_BASE;
    const guard = assertPublicEndpoint(base);
    if (!guard.ok) {
      res.json({ ok: false, reason: guard.error });
      return;
    }
    try {
      const { status, json } = await jxFetch(
        base,
        '/DataService/api/v3/company/list/multiple',
        'POST',
        { pageIndex: 1, pageSize: 1, condition: JSON.stringify({ must: [{ businessLocation: [{ in: ['北京市'] }] }] }) },
        rt.appId,
        rt.secret,
        10000,
      );
      const biz = bizFailed(json);
      if (status === 200 && !biz) {
        res.json({ ok: true, status, reason: '凭据有效，精准线索接口可达' });
        return;
      }
      if (biz) {
        res.json({ ok: false, status, reason: jxBizError(biz, json?.message as string) });
        return;
      }
      res.json({ ok: false, status, reason: `精准线索接口返回 HTTP ${status}` });
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? '连接超时（10 秒）' : (e as Error).message;
      res.json({ ok: false, reason: `无法连接精准线索接口：${msg}` });
    }
  });

  // 查询线索：按关键词/地区/行业搜企业。有关键词→list/filter（按名称+条件）；无关键词→list/multiple（多条件）。
  //          返回对齐 LEAD_FIELDS 的 records（含 id 供二次取联系方式），成功 queryCount++。绝不伪造数据。
  r.post('/query', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const rt = store.getRuntime(a.username);
    if (!rt) {
      res.status(400).json({ ok: false, error: '请先在上方配置开放账户ID与密钥后再查询' });
      return;
    }
    const base = rt.endpoint || JX_DEFAULT_BASE;
    const guard = assertPublicEndpoint(base);
    if (!guard.ok) {
      res.status(400).json({ ok: false, error: guard.error });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const cond =
      body.conditions && typeof body.conditions === 'object'
        ? (body.conditions as Record<string, unknown>)
        : body;
    const keyword = clampStr(cond.keyword, 100);
    const region = clampStr(cond.region, 60);
    const industry = clampStr(cond.industry, 60);
    let limit = Number(cond.limit);
    if (!Number.isFinite(limit) || limit <= 0) limit = 20;
    limit = Math.min(50, Math.max(1, Math.floor(limit)));
    // 行业用关键词查（用户定调：「查询行业还是要用关键词查询的」）——把"行业"并入综合搜索关键词，
    // 不再做严格 companyIndustry 筛选（自由文本如"机械制造/饲料"对不上国民经济门类会查空）。综合搜索广搜
    // 企业名/产品/业务范围，搜"饲料"即能搜到经营饲料的企业。地区仍作 businessLocation 条件。
    const searchKeyword = [keyword, industry].filter(Boolean).join(' ').trim();
    if (!searchKeyword && !region) {
      res.status(400).json({ ok: false, error: '请至少填写关键词/行业或地区再查询' });
      return;
    }
    // 缓存命中（省 API 费用，用户）：同关键词/地区/条数查过 → 直接返缓存、不调接口、不计费。
    const cacheKey = `search:${searchKeyword}|${region}|${limit}`;
    const hit = store.cacheGet(a.username, cacheKey);
    if (hit) {
      res.json({ ok: true, ...(hit.data as Record<string, unknown>), cached: true, cachedAt: hit.queriedAt });
      return;
    }
    try {
      let result: { status: number; json: Record<string, unknown> | null };
      if (searchKeyword) {
        // 综合搜索：关键词（含行业词）+ 地区条件。
        const condition: Record<string, unknown> = {};
        if (region) condition.businessLocation = [region];
        result = await jxFetch(
          base,
          '/DataService/api/v3/company/list/comprehensiveSearch',
          'POST',
          { keywords: searchKeyword, pageIndex: 1, pageSize: limit, condition: JSON.stringify(condition) },
          rt.appId,
          rt.secret,
        );
      } else {
        // 只有地区、无任何关键词：按地区找线索。
        result = await jxFetch(
          base,
          '/DataService/api/v3/company/list/multiple',
          'POST',
          { pageIndex: 1, pageSize: limit, condition: JSON.stringify({ must: [{ businessLocation: [{ in: [region] }] }] }) },
          rt.appId,
          rt.secret,
        );
      }
      const { status, json } = result;
      if (status !== 200) {
        res.status(502).json({ ok: false, error: `精准线索接口返回 HTTP ${status}`, data: json });
        return;
      }
      const biz = bizFailed(json);
      if (biz) {
        res.status(200).json({ ok: false, error: jxBizError(biz, json?.message as string) });
        return;
      }
      const records = pickRecords(json).map(mapSearchRecord);
      const payload = { data: { records }, total: records.length };
      store.cacheSet(a.username, cacheKey, 'search', `查企业·${(searchKeyword || region || '').slice(0, 40)}`, payload);
      const updated = store.recordCall(a.username, 'search');
      res.json({
        ok: true,
        ...payload,
        queryCount: updated?.queryCount ?? 0,
        lastQueryAt: updated?.lastQueryAt,
      });
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? '查询超时（15 秒）' : (e as Error).message;
      res.status(502).json({ ok: false, error: `调用精准线索接口失败：${msg}` });
    }
  });

  // 取某企业联系方式（KP）：给企业 id，返回联系人/号码/职务列表（获客关键）。成功 queryCount++。
  r.post('/contacts', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const rt = store.getRuntime(a.username);
    if (!rt) {
      res.status(400).json({ ok: false, error: '请先配置开放账户ID与密钥' });
      return;
    }
    const base = rt.endpoint || JX_DEFAULT_BASE;
    const guard = assertPublicEndpoint(base);
    if (!guard.ok) {
      res.status(400).json({ ok: false, error: guard.error });
      return;
    }
    const id = clampStr((req.body as Record<string, unknown>)?.id, 64);
    // 精准线索企业 id 是 24 位十六进制（Mongo ObjectId）；严格白名单防注入。
    if (!id || !/^[a-f0-9]{12,32}$/i.test(id)) {
      res.status(400).json({ ok: false, error: '缺少有效的企业 ID' });
      return;
    }
    const cName = clampStr((req.body as Record<string, unknown>)?.name, 80);
    const cacheKey = `contacts:${id}`;
    const hit = store.cacheGet(a.username, cacheKey);
    if (hit) {
      res.json({ ok: true, ...(hit.data as Record<string, unknown>), cached: true, cachedAt: hit.queriedAt });
      return;
    }
    try {
      // 带KP的精准联系方式：比普通 contactlist 多返回 numberIdentifications（活跃号/推荐/三星/二星等质量标识）
      // 与 comeFromArr（来源数组），更利于判断该号码值不值得打——获客质量优先（用户指定）。
      const { status, json } = await jxFetch(
        base,
        `/DataService/api/v3/company/contactlistWithKp/${id}`,
        'POST',
        { pageSize: 20, pageIndex: 1, type: '0', inTellingAssoc: true },
        rt.appId,
        rt.secret,
      );
      if (status !== 200) {
        res.status(502).json({ ok: false, error: `精准线索接口返回 HTTP ${status}` });
        return;
      }
      const biz = bizFailed(json);
      if (biz) {
        res.status(200).json({ ok: false, error: jxBizError(biz, json?.message as string) });
        return;
      }
      const contacts = pickRecords(json).map((c) => ({
        typeLabel: CONTACT_TYPE_LABEL[String(c.contactType)] || '其他',
        detail: stripTags(c.contactDetail),
        person: stripTags(c.contactPerson),
        position: stripTags(c.contactPosition),
        // KP 质量标识（活跃号/推荐/三星/二星…）；最多留 6 个，纯字符串数组。
        marks: Array.isArray(c.numberIdentifications)
          ? (c.numberIdentifications as unknown[]).map((x) => stripTags(x)).filter(Boolean).slice(0, 6)
          : [],
        // 来源：KP 版是数组 comeFromArr；老字段 comeFrom 兜底。
        from: Array.isArray(c.comeFromArr)
          ? (c.comeFromArr as unknown[]).map((x) => stripTags(x)).filter(Boolean).join('、')
          : stripTags(c.comeFrom),
      }));
      store.cacheSet(a.username, cacheKey, 'contacts', `决策人联系方式·${cName || id}`, { contacts });
      store.recordCall(a.username, 'contacts');
      res.json({ ok: true, contacts });
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? '查询超时（15 秒）' : (e as Error).message;
      res.status(502).json({ ok: false, error: `获取联系方式失败：${msg}` });
    }
  });

  // 取某企业工商详情：给企业 id，返回全量工商字段（实缴资本/经营范围/企业类型/所属行业/员工人数…），
  // 供面板「查工商详情」把搜索表格里需详情才有的列补齐。成功 queryCount++。
  r.post('/detail', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const rt = store.getRuntime(a.username);
    if (!rt) {
      res.status(400).json({ ok: false, error: '请先配置开放账户ID与密钥' });
      return;
    }
    const base = rt.endpoint || JX_DEFAULT_BASE;
    const guard = assertPublicEndpoint(base);
    if (!guard.ok) {
      res.status(400).json({ ok: false, error: guard.error });
      return;
    }
    const id = clampStr((req.body as Record<string, unknown>)?.id, 64);
    if (!id || !/^[a-f0-9]{12,32}$/i.test(id)) {
      res.status(400).json({ ok: false, error: '缺少有效的企业 ID' });
      return;
    }
    const cName = clampStr((req.body as Record<string, unknown>)?.name, 80);
    const cacheKey = `detail:${id}`;
    const hit = store.cacheGet(a.username, cacheKey);
    if (hit) {
      res.json({ ok: true, ...(hit.data as Record<string, unknown>), cached: true, cachedAt: hit.queriedAt });
      return;
    }
    try {
      const { status, json } = await jxFetch(
        base,
        `/DataService/api/v3/company/detail/${id}`,
        'GET',
        undefined,
        rt.appId,
        rt.secret,
      );
      if (status !== 200) {
        res.status(502).json({ ok: false, error: `精准线索接口返回 HTTP ${status}` });
        return;
      }
      const biz = bizFailed(json);
      if (biz) {
        res.status(200).json({ ok: false, error: jxBizError(biz, json?.message as string) });
        return;
      }
      const data = (json?.data ?? {}) as Record<string, unknown>;
      const detail = mapDetailRecord(data);
      store.cacheSet(a.username, cacheKey, 'detail', `工商详情·${cName || id}`, { detail });
      store.recordCall(a.username, 'detail');
      res.json({ ok: true, detail });
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? '查询超时（15 秒）' : (e as Error).message;
      res.status(502).json({ ok: false, error: `获取工商详情失败：${msg}` });
    }
  });

  // 股东信息（1.4，0.02元/次）：给企业 id，返回股东/持股比例/认缴出资等。成功 recordCall('shareholder')。
  r.post('/shareholder', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const rt = store.getRuntime(a.username);
    if (!rt) {
      res.status(400).json({ ok: false, error: '请先配置开放账户ID与密钥' });
      return;
    }
    const base = rt.endpoint || JX_DEFAULT_BASE;
    const guard = assertPublicEndpoint(base);
    if (!guard.ok) {
      res.status(400).json({ ok: false, error: guard.error });
      return;
    }
    const id = clampStr((req.body as Record<string, unknown>)?.id, 64);
    if (!id || !/^[a-f0-9]{12,32}$/i.test(id)) {
      res.status(400).json({ ok: false, error: '缺少有效的企业 ID' });
      return;
    }
    const cName = clampStr((req.body as Record<string, unknown>)?.name, 80);
    const cacheKey = `shareholder:${id}`;
    const hit = store.cacheGet(a.username, cacheKey);
    if (hit) {
      res.json({ ok: true, ...(hit.data as Record<string, unknown>), cached: true, cachedAt: hit.queriedAt });
      return;
    }
    try {
      const { status, json } = await jxFetch(
        base,
        `/DataService/api/v3/company/shareholder/${id}?pageIndex=0&pageSize=50`,
        'GET',
        undefined,
        rt.appId,
        rt.secret,
      );
      if (status !== 200) {
        res.status(502).json({ ok: false, error: `精准线索接口返回 HTTP ${status}` });
        return;
      }
      const biz = bizFailed(json);
      if (biz) {
        res.status(200).json({ ok: false, error: jxBizError(biz, json?.message as string) });
        return;
      }
      const shareholders = pickRecords(json).map((s) => ({
        name: stripTags(s.name),
        type: stripTags(s.type),
        ratio: stripTags(s.shareholdingRatio),
        subscribed: stripTags(s.planPayedNumber),
        paid: stripTags(s.payedNumber),
        mode: stripTags(s.planPayedMode),
      }));
      store.cacheSet(a.username, cacheKey, 'shareholder', `股东信息·${cName || id}`, { shareholders });
      store.recordCall(a.username, 'shareholder');
      res.json({ ok: true, shareholders });
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? '查询超时（15 秒）' : (e as Error).message;
      res.status(502).json({ ok: false, error: `获取股东信息失败：${msg}` });
    }
  });

  // 主营业务（1.11，0.02元/次）：给企业 id，返回 {大类:{小类:[产品...]}} 嵌套树 → 拍平成可读分组。成功 recordCall('mainBusiness')。
  r.post('/mainbusiness', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const rt = store.getRuntime(a.username);
    if (!rt) {
      res.status(400).json({ ok: false, error: '请先配置开放账户ID与密钥' });
      return;
    }
    const base = rt.endpoint || JX_DEFAULT_BASE;
    const guard = assertPublicEndpoint(base);
    if (!guard.ok) {
      res.status(400).json({ ok: false, error: guard.error });
      return;
    }
    const id = clampStr((req.body as Record<string, unknown>)?.id, 64);
    if (!id || !/^[a-f0-9]{12,32}$/i.test(id)) {
      res.status(400).json({ ok: false, error: '缺少有效的企业 ID' });
      return;
    }
    const cName = clampStr((req.body as Record<string, unknown>)?.name, 80);
    const cacheKey = `mainBusiness:${id}`;
    const hit = store.cacheGet(a.username, cacheKey);
    if (hit) {
      res.json({ ok: true, ...(hit.data as Record<string, unknown>), cached: true, cachedAt: hit.queriedAt });
      return;
    }
    try {
      const { status, json } = await jxFetch(
        base,
        `/DataService/api/v3/company/mainBusiness/${id}`,
        'GET',
        undefined,
        rt.appId,
        rt.secret,
      );
      if (status !== 200) {
        res.status(502).json({ ok: false, error: `精准线索接口返回 HTTP ${status}` });
        return;
      }
      const biz = bizFailed(json);
      if (biz) {
        res.status(200).json({ ok: false, error: jxBizError(biz, json?.message as string) });
        return;
      }
      // data 不存在＝该公司无主营业务数据（官方：这种不计费）。拍平 {大类:{小类:[产品]}} 成分组。
      const data = json?.data;
      const groups: Array<{ category: string; items: string[] }> = [];
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [category, sub] of Object.entries(data as Record<string, unknown>)) {
          const items: string[] = [];
          if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
            for (const arr of Object.values(sub as Record<string, unknown>)) {
              if (Array.isArray(arr)) for (const p of arr) items.push(stripTags(p));
            }
          } else if (Array.isArray(sub)) {
            for (const p of sub) items.push(stripTags(p));
          }
          groups.push({ category: stripTags(category), items: items.filter(Boolean).slice(0, 60) });
        }
      }
      // 有 data 才算调用成功计费（与官方一致）；同时写缓存，下次同公司直接命中、免费。
      if (groups.length) {
        store.cacheSet(a.username, cacheKey, 'mainBusiness', `主营业务·${cName || id}`, { groups });
        store.recordCall(a.username, 'mainBusiness');
      }
      res.json({ ok: true, groups });
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? '查询超时（15 秒）' : (e as Error).message;
      res.status(502).json({ ok: false, error: `获取主营业务失败：${msg}` });
    }
  });

  // 缓存查看（用户 2026-06-12）：列出该用户全部查询缓存（新→旧），供面板展示"查过哪些数据" + 前端导出 Excel。
  r.get('/cache', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    const entries = store.cacheList(a.username);
    res.json({ ok: true, entries, count: entries.length });
  });
  // 清空缓存（清完后下次查询会重新调 API 并重新缓存）。
  r.post('/cache/clear', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    const cleared = store.cacheClear(a.username);
    res.json({ ok: true, cleared });
  });

  return r;
}
