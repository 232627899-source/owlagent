import { apiGet, apiPost, apiPut } from './client';

/**
 * AI 大数据·销售线索（05 篇模块 15 / 权限 ai_big_data，默认关）：对接外部 B2B 线索接口查企业/线索。
 * 密钥在后端加密落盘、对外只回指纹（绝不回显明文）。默认需管理员开权限后可见。
 */
export interface LeadField {
  key: string;
  label: string;
  /** true＝该字段搜索接口不直接返回、需对单家「查工商详情」拉取。 */
  detail?: boolean;
}
/** 返回字段目录（镜像精准线索「字段权限配置」页：19 类 144 字段，各带计费单价）。 */
export interface JxField {
  /** 平台编号（如 1.1 / 4.2.2.1 / 19.1-kp），稳定 key（＝勾选状态的键）。 */
  id: string;
  /** 一级类目（如 1.基本信息）。 */
  cat: string;
  /** 字段名。 */
  name: string;
  /** 计费单价（元/次）。 */
  price: number;
  /** 默认勾选（用户已开放的 6 项）。 */
  default?: boolean;
  /** 已接入查询能力（仅默认项有）；无则平台可开通、暂未接入。 */
  capability?: 'search' | 'detail' | 'shareholder' | 'mainBusiness' | 'contacts';
}
export interface BigDataConfig {
  endpoint: string;
  appId: string;
  hasSecret: boolean;
  secretFingerprint?: string;
  fields: Record<string, boolean>;
  enabled: boolean;
  queryCount: number;
  /** 各能力调用次数（供「调用统计」）。 */
  callStats?: Record<string, number>;
  /** 估算累计消费（元）。 */
  estimatedCost?: number;
  lastQueryAt?: number;
  updatedAt: number;
}

/** 精准线索各能力目录（与后端 JX_CAPABILITIES 一致），供「调用统计」显示标签与单价。 */
export const JX_CAPABILITIES: ReadonlyArray<{ key: string; label: string; price: number }> = [
  { key: 'search', label: '查企业（综合搜索）', price: 0.02 },
  { key: 'detail', label: '工商详情', price: 0.02 },
  { key: 'shareholder', label: '股东信息', price: 0.02 },
  { key: 'mainBusiness', label: '主营业务', price: 0.02 },
  { key: 'contacts', label: '联系方式（决策人）', price: 0.2 },
];
export interface BigDataConfigInput {
  endpoint?: string;
  appId?: string;
  /** 密钥明文：留空＝不修改（沿用已存的）。 */
  secret?: string;
  fields?: Record<string, boolean>;
  enabled?: boolean;
}

export function listLeadFields() {
  return apiGet<{ fields: LeadField[]; catalog: JxField[] }>('/api/bigdata/fields');
}
export function getBigDataConfig() {
  return apiGet<{ config: BigDataConfig }>('/api/bigdata/config');
}
export function saveBigDataConfig(input: BigDataConfigInput) {
  return apiPut<{ ok: boolean; config: BigDataConfig }>('/api/bigdata/config', input);
}
export function testBigData() {
  return apiPost<{ ok: boolean; status?: number; reason?: string }>('/api/bigdata/test');
}
export function queryBigData(conditions: Record<string, unknown>) {
  return apiPost<{
    ok: boolean;
    data?: unknown;
    error?: string;
    queryCount?: number;
    lastQueryAt?: number;
  }>('/api/bigdata/query', { conditions });
}

/** 企业联系方式（KP）：联系人/号码/职务 + 质量标识。 */
export interface LeadContact {
  typeLabel: string;
  detail: string;
  person: string;
  position: string;
  from: string;
  /** KP 质量标识：活跃号/推荐/三星/二星等（带KP接口返回），帮判断值不值得打。 */
  marks?: string[];
}
/** 按企业 ID 取其联系方式（获客关键，二次查询）。name＝企业名（仅用于缓存标签更可读）。 */
export function getLeadContacts(id: string, name?: string) {
  return apiPost<{ ok: boolean; contacts?: LeadContact[]; error?: string; cached?: boolean }>(
    '/api/bigdata/contacts',
    { id, name },
  );
}

/** 按企业 ID 取其工商详情（实缴资本/经营范围/企业类型/所属行业等需详情才有的字段）。 */
export function getCompanyDetail(id: string, name?: string) {
  return apiPost<{ ok: boolean; detail?: Record<string, unknown>; error?: string; cached?: boolean }>(
    '/api/bigdata/detail',
    { id, name },
  );
}

/** 企业股东信息：姓名/类型/持股比例/认缴/实缴。 */
export interface Shareholder {
  name: string;
  type: string;
  ratio: string;
  subscribed: string;
  paid: string;
  mode: string;
}
/** 按企业 ID 取股东信息。 */
export function getShareholders(id: string, name?: string) {
  return apiPost<{ ok: boolean; shareholders?: Shareholder[]; error?: string; cached?: boolean }>(
    '/api/bigdata/shareholder',
    { id, name },
  );
}

/** 主营业务分组：大类 + 该类下的产品清单。 */
export interface MainBusinessGroup {
  category: string;
  items: string[];
}
/** 按企业 ID 取主营业务（品类树拍平成分组）。 */
export function getMainBusiness(id: string, name?: string) {
  return apiPost<{ ok: boolean; groups?: MainBusinessGroup[]; error?: string; cached?: boolean }>(
    '/api/bigdata/mainbusiness',
    { id, name },
  );
}

/** 一条查询缓存：type＝类别、label＝公司名/关键词、data＝当时查到的结果、queriedAt＝查询时刻。 */
export interface BigDataCacheEntry {
  key: string;
  type: string;
  label: string;
  data: unknown;
  queriedAt: number;
}
/** 取该用户全部查询缓存（新→旧），供「缓存查看/导出 Excel」。 */
export function getBigDataCache() {
  return apiGet<{ ok: boolean; entries: BigDataCacheEntry[]; count: number }>('/api/bigdata/cache');
}
/** 清空查询缓存。 */
export function clearBigDataCache() {
  return apiPost<{ ok: boolean; cleared: number }>('/api/bigdata/cache/clear', {});
}
