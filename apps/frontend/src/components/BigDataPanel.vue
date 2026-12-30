<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { formatFullTimeMin as fmtTime } from '../utils/datetime'; // 全量时间戳到分钟（归一·2026-08-25）
import { ref, computed, onMounted } from 'vue';
import { copyText } from '../utils/clipboard';
import {
  listLeadFields,
  getBigDataConfig,
  saveBigDataConfig,
  testBigData,
  queryBigData,
  getLeadContacts,
  getCompanyDetail,
  getShareholders,
  getMainBusiness,
  getBigDataCache,
  clearBigDataCache,
  JX_CAPABILITIES,
  type BigDataConfig,
  type LeadField,
  type JxField,
  type LeadContact,
  type Shareholder,
  type MainBusinessGroup,
  type BigDataCacheEntry,
} from '../api/bigdata';
import { ICONS } from '../utils/icons';

/**
 * AI 大数据·销售线索（05 篇模块 15 / 权限 ai_big_data，默认关）：对接外部 B2B 线索接口查企业/线索。
 * 密钥在后端加密落盘、对外只回指纹（绝不回显明文）。未配置则诚实提示先配置，绝不伪造线索。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const fields = ref<LeadField[]>([]); // 工商表格列目录（表头用）
const catalog = ref<JxField[]>([]); // 返回字段目录（144 项，镜像用户「字段权限配置」页）
const config = ref<BigDataConfig | null>(null);
const loading = ref(true);
const error = ref('');
const busy = ref(false);

// 配置表单
const fEndpoint = ref('');
const fAppId = ref('');
const fSecret = ref('');
const showFSecret = ref(false); // 显示/隐藏密钥：open_secret 是粘贴来的长串，能核对一眼、少配错
const fFields = ref<Record<string, boolean>>({});
const fEnabled = ref(false);
const saveMsg = ref('');

// 测连通
const testing = ref(false);
const testMsg = ref('');
const testOk = ref<boolean | null>(null);

// 查询区
const qKeyword = ref('');
const qRegion = ref('');
const qIndustry = ref('');
const qLimit = ref('20');
const querying = ref(false);
const queryMsg = ref('');
const rows = ref<Record<string, unknown>[]>([]);
const rawResult = ref('');

// 每行「查联系方式（KP）」的二次查询状态（按企业 id 隔离）：展开/加载/结果/报错。
interface ContactState {
  open: boolean;
  loading: boolean;
  items?: LeadContact[];
  error?: string;
}
const contactsById = ref<Record<string, ContactState>>({});

async function loadContacts(id: string) {
  if (!id) return;
  const cur = contactsById.value[id];
  // 已展开 → 收起；已加载过 → 直接展开不重复请求。
  if (cur?.open) {
    contactsById.value[id] = { ...cur, open: false };
    return;
  }
  if (cur?.items) {
    contactsById.value[id] = { ...cur, open: true };
    return;
  }
  contactsById.value[id] = { open: true, loading: true };
  try {
    const r = await getLeadContacts(id, coName(id));
    if (r.ok) {
      contactsById.value[id] = { open: true, loading: false, items: r.contacts || [] };
      refreshStats();
    } else {
      contactsById.value[id] = { open: true, loading: false, error: r.error || uiText('获取失败') };
    }
  } catch (e) {
    contactsById.value[id] = { open: true, loading: false, error: (e as Error).message };
  }
}
// 每行「查股东」状态。
interface ShState {
  open: boolean;
  loading: boolean;
  items?: Shareholder[];
  error?: string;
}
const shById = ref<Record<string, ShState>>({});
async function loadShareholders(id: string) {
  if (!id) return;
  const cur = shById.value[id];
  if (cur?.open) {
    shById.value[id] = { ...cur, open: false };
    return;
  }
  if (cur?.items) {
    shById.value[id] = { ...cur, open: true };
    return;
  }
  shById.value[id] = { open: true, loading: true };
  try {
    const r = await getShareholders(id, coName(id));
    shById.value[id] = r.ok
      ? { open: true, loading: false, items: r.shareholders || [] }
      : { open: true, loading: false, error: r.error || uiText('获取失败') };
    if (r.ok && config.value) refreshStats();
  } catch (e) {
    shById.value[id] = { open: true, loading: false, error: (e as Error).message };
  }
}

// 每行「查主营业务」状态。
interface MbState {
  open: boolean;
  loading: boolean;
  groups?: MainBusinessGroup[];
  error?: string;
}
const mbById = ref<Record<string, MbState>>({});
async function loadMainBusiness(id: string) {
  if (!id) return;
  const cur = mbById.value[id];
  if (cur?.open) {
    mbById.value[id] = { ...cur, open: false };
    return;
  }
  if (cur?.groups) {
    mbById.value[id] = { ...cur, open: true };
    return;
  }
  mbById.value[id] = { open: true, loading: true };
  try {
    const r = await getMainBusiness(id, coName(id));
    mbById.value[id] = r.ok
      ? { open: true, loading: false, groups: r.groups || [] }
      : { open: true, loading: false, error: r.error || uiText('获取失败') };
    if (r.ok && config.value) refreshStats();
  } catch (e) {
    mbById.value[id] = { open: true, loading: false, error: (e as Error).message };
  }
}

/** 任一计费调用后刷新「调用统计」（重新拉 config 取最新 callStats/estimatedCost）。 */
async function refreshStats() {
  try {
    const cf = await getBigDataConfig();
    if (config.value) {
      config.value.callStats = cf.config.callStats;
      config.value.estimatedCost = cf.config.estimatedCost;
      config.value.queryCount = cf.config.queryCount;
    }
  } catch {
    /* 统计刷新失败不影响主流程 */
  }
}

/** 调用统计展示行：能力标签 + 次数 + 单价 + 小计（按目录顺序，0 次也列出）。 */
const statRows = computed(() =>
  JX_CAPABILITIES.map((cap) => {
    const n = config.value?.callStats?.[cap.key] || 0;
    return { label: uiText(cap.label), n, price: cap.price, subtotal: Math.round(n * cap.price * 100) / 100 };
  }),
);

function rowId(row: Record<string, unknown>): string {
  return typeof row.id === 'string' ? row.id : '';
}
/** 按 id 在当前结果里找企业名（仅用于缓存标签更可读）。 */
function coName(id: string): string {
  const r = rows.value.find((row) => rowId(row) === id);
  return r ? String(r.companyName || '') : '';
}

// —— 查询缓存（用户 2026-06-12：省 API 费用 + 可查看/导出已查数据）——
const cacheEntries = ref<BigDataCacheEntry[]>([]);
const cacheBusy = ref(false);
const CACHE_TYPE_LABEL: Record<string, string> = {
  get search() { return uiText('查企业'); },
  get detail() { return uiText('工商详情'); },
  get shareholder() { return uiText('股东信息'); },
  get mainBusiness() { return uiText('主营业务'); },
  get contacts() { return uiText('决策人联系方式'); },
  // T124b 负缓存：接口明说「没搜到这家公司」时也记一条，24 小时内不再重复花钱去查（超时自动重查）。
  // 这里给它一个人话名字——别让面板里冒出个看不懂的英文键。
  get miss() { return uiText('未查到（24 小时内不重复查）'); },
};
// 老缓存里标签前缀存的是「KP联系方式·」，显示时统一改成「决策人联系方式·」——别让用户看到看不懂的 KP（用户 2026-07-07）。
function displayLabel(s: string): string {
  return (s || '').replace(/^KP联系方式·/, '决策人联系方式·');
}
async function loadCache() {
  try {
    const r = await getBigDataCache();
    if (r.ok) cacheEntries.value = r.entries || [];
  } catch (e) {
    // 刷新失败别静默——用户分不清「没缓存」还是「加载失败」（面板现成错误位报一声）
    error.value = uiText('缓存没读出来：') + ((e as Error).message || uiText('网络或服务异常'));
  }
}
/** 清空缓存：一键清掉全部已付费查询缓存（下次同样的查询要重新扣费）——先确认再动手。 */
const cacheConfirmClear = ref(false);
async function clearCache() {
  cacheBusy.value = true;
  try {
    await clearBigDataCache();
    cacheEntries.value = [];
    cacheConfirmClear.value = false;
  } catch (e) {
    error.value = uiText('清空缓存失败：') + (e as Error).message;
  }
  cacheBusy.value = false;
}
/** 导出缓存为 Excel（客户端生成；xlsx 漏洞只在"解析"恶意文件时触发，此处是"写"自有数据、安全）。 */
async function exportCacheExcel() {
  if (!cacheEntries.value.length) return;
  cacheBusy.value = true;
  try {
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    const summary = cacheEntries.value.map((e) => ({
      类型: CACHE_TYPE_LABEL[e.type] || e.type,
      标签: e.label,
      查询时间: fmtTime(e.queriedAt),
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary), '缓存汇总');
    const contacts: Record<string, unknown>[] = [];
    const companies: Record<string, unknown>[] = [];
    for (const e of cacheEntries.value) {
      const d = e.data as Record<string, unknown>;
      const cs = (d?.contacts ?? []) as Array<Record<string, unknown>>;
      const recs = ((d?.data as Record<string, unknown>)?.records ?? []) as Array<Record<string, unknown>>;
      if (e.type === 'contacts' && Array.isArray(cs)) {
        for (const c of cs)
          contacts.push({
            公司: e.label.replace(/^(?:决策人联系方式|KP联系方式)·/, ''),
            联系人: c.person,
            职务: c.position,
            号码: c.detail,
            质量标识: Array.isArray(c.marks) ? (c.marks as string[]).join('/') : '',
            来源: c.from,
            查询时间: fmtTime(e.queriedAt),
          });
      } else if (e.type === 'search' && Array.isArray(recs)) {
        for (const r of recs)
          companies.push({
            企业名: r.companyName,
            法人: r.legalPerson,
            经营状态: r.businessStatus,
            注册资本: r.registeredCapital,
            成立日期: r.establishTime,
            关键词: e.label.replace(/^查企业·/, ''),
            查询时间: fmtTime(e.queriedAt),
          });
      }
    }
    if (contacts.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(contacts), '决策人联系方式');
    if (companies.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(companies), '查企业结果');
    XLSX.writeFile(wb, `AI大数据缓存_${fmtTime(Date.now()).replace(/[: ]/g, '-')}.xlsx`);
  } catch (e) {
    error.value = uiText('导出失败：') + (e as Error).message;
  }
  cacheBusy.value = false;
}

// 结果表显示哪些工商列：勾了「工商信息」(1.1) → 显示工商搜索列（非 detail 的那批）；否则只显示企业名称。
//   detail 列（实缴资本/经营范围…）由每行「查工商详情」补齐，不在基础表直接出。
const enabledFieldKeys = computed(() =>
  fFields.value['1.1'] ? fields.value.filter((f) => !f.detail).map((f) => f.key) : ['companyName'],
);
// 勾了「工商信息」(1.1) → 显示每行「查工商详情」入口（补齐实缴资本/经营范围等 detail 列）。
const anyDetailFieldOn = computed(() => !!fFields.value['1.1']);

// 返回字段选择器（用户 2026-06-12）：镜像「字段权限配置」页——按 19 类分组、各带单价。
//   默认（折叠）只显示**已勾选的字段**（默认 6 项 + 用户自己勾的）；点「更多字段」展开全部 144 项可勾。
const showAllFields = ref(false);
const catalogGroups = computed(() => {
  const map = new Map<string, JxField[]>();
  for (const f of catalog.value) {
    if (!showAllFields.value && !(f.default || fFields.value[f.id])) continue;
    if (!map.has(f.cat)) map.set(f.cat, []);
    map.get(f.cat)!.push(f);
  }
  return [...map.entries()].map(([cat, fs]) => ({ cat, fields: fs }));
});
/** 已勾选字段总数（给「更多字段」按钮显计数）。 */
const checkedFieldCount = computed(() => catalog.value.filter((f) => fFields.value[f.id]).length);

// 每行「查工商详情」状态（按企业 id）：拉取详情字段并合并进该行。
const detailLoadingById = ref<Record<string, boolean>>({});
const detailDoneById = ref<Record<string, boolean>>({});
async function loadDetail(row: Record<string, unknown>) {
  const id = rowId(row);
  if (!id || detailLoadingById.value[id] || detailDoneById.value[id]) return;
  detailLoadingById.value = { ...detailLoadingById.value, [id]: true };
  try {
    const r = await getCompanyDetail(id, String(row.companyName || ''));
    if (r.ok && r.detail) {
      // 合并详情字段进该行（保留 id）；Vue 响应式：直接改 rows 里的对象引用。
      Object.assign(row, r.detail);
      detailDoneById.value = { ...detailDoneById.value, [id]: true };
      refreshStats();
    } else {
      queryMsg.value = r.error || uiText('获取工商详情失败');
    }
  } catch (e) {
    queryMsg.value = (e as Error).message;
  }
  const next = { ...detailLoadingById.value };
  delete next[id];
  detailLoadingById.value = next;
}

// KP 质量标识配色：推荐/活跃号＝醒目绿，三星＝金，二星＝橙，其余＝中性。
function markClass(mk: string): string {
  if (/活跃|推荐/.test(mk)) return 'mk-hot';
  if (/三星/.test(mk)) return 'mk-gold';
  if (/二星|一星/.test(mk)) return 'mk-amber';
  return 'mk-plain';
}

// 一键复制联系方式号码（获客闭环：拿到号码即可去打电话/加微信）。复制成功短暂高亮该号。
const copiedDetail = ref('');
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
async function copyDetail(s: string) {
  const v = (s || '').trim();
  if (!await copyText(v)) return; // 没复制成时不显示「已复制」
  copiedDetail.value = v;
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copiedDetail.value = ''), 1500);
}

async function load() {
  try {
    const [fl, cf] = await Promise.all([listLeadFields(), getBigDataConfig()]);
    fields.value = fl.fields;
    catalog.value = fl.catalog || [];
    applyConfig(cf.config);
    void loadCache(); // 顺带载入查询缓存（不阻塞主加载）
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
function applyConfig(c: BigDataConfig) {
  config.value = c;
  // 接入地址 + 开放账户ID **不回填明文**（用户：不要明文显示）——置空，靠下方"已设置"提示与占位说明，
  // 留空＝不改（沿用已存的）。仅在用户主动输入新值时才覆盖。
  fEndpoint.value = '';
  fAppId.value = '';
  fSecret.value = '';
  fEnabled.value = c.enabled;
  const next: Record<string, boolean> = {};
  for (const f of catalog.value) next[f.id] = !!c.fields[f.id];
  fFields.value = next;
}
onMounted(load);

async function save() {
  busy.value = true;
  error.value = '';
  saveMsg.value = '';
  const payload = {
    fields: { ...fFields.value },
    enabled: fEnabled.value,
    // 接入地址 / 开放账户ID / 密钥 一律「留空＝不改」（沿用已存的）；只有填了新值才提交覆盖。
    ...(fEndpoint.value.trim() ? { endpoint: fEndpoint.value.trim() } : {}),
    ...(fAppId.value.trim() ? { appId: fAppId.value.trim() } : {}),
    ...(fSecret.value.trim() ? { secret: fSecret.value.trim() } : {}),
  };
  try {
    const r = await saveBigDataConfig(payload);
    applyConfig(r.config);
    saveMsg.value = uiText('已保存');
    setTimeout(() => (saveMsg.value = ''), 2400);
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

async function runTest() {
  testing.value = true;
  testMsg.value = '';
  testOk.value = null;
  try {
    const r = await testBigData();
    testOk.value = r.ok;
    testMsg.value = r.reason || (r.ok ? uiText('接口可达') : uiText('不可达'));
  } catch (e) {
    testOk.value = false;
    testMsg.value = (e as Error).message;
  }
  testing.value = false;
}

async function runQuery() {
  querying.value = true;
  queryMsg.value = '';
  rows.value = [];
  rawResult.value = '';
  contactsById.value = {}; // 新查询：清掉上一批「联系方式」展开态
  detailLoadingById.value = {};
  detailDoneById.value = {}; // 新查询：清掉上一批「工商详情」加载态
  shById.value = {};
  mbById.value = {}; // 新查询：清掉上一批「股东/主营业务」展开态
  const conditions: Record<string, unknown> = {};
  if (qKeyword.value.trim()) conditions.keyword = qKeyword.value.trim();
  if (qRegion.value.trim()) conditions.region = qRegion.value.trim();
  if (qIndustry.value.trim()) conditions.industry = qIndustry.value.trim();
  const lim = parseInt(qLimit.value, 10);
  if (Number.isFinite(lim) && lim > 0) conditions.limit = lim;
  try {
    const r = await queryBigData(conditions);
    if (!r.ok) {
      queryMsg.value = r.error || uiText('查询失败');
    } else {
      if (config.value && typeof r.queryCount === 'number') config.value.queryCount = r.queryCount;
      refreshStats();
      const extracted = extractRows(r.data);
      if (extracted.length) {
        rows.value = extracted;
        queryMsg.value = uiText('共 {0} 条结果', [extracted.length]);
      } else {
        rawResult.value = JSON.stringify(r.data, null, 2);
        queryMsg.value = uiText('接口已返回（下方为原始结果）');
      }
    }
  } catch (e) {
    queryMsg.value = (e as Error).message;
  }
  querying.value = false;
}

/** 从外部接口返回里尽量取出"线索列表"（兼容常见包装：data.list / data.items / data / 直接数组）。 */
function extractRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    for (const k of ['list', 'items', 'rows', 'records', 'leads', 'data', 'result']) {
      const v = d[k];
      if (Array.isArray(v)) return v as Record<string, unknown>[];
      if (v && typeof v === 'object') {
        const inner = extractRows(v);
        if (inner.length) return inner;
      }
    }
  }
  return [];
}

function cellFull(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
/** 表格单元：长文本（经营范围/简介）截断显示，完整值靠 title 悬浮看。空值显示「—」。 */
function cell(row: Record<string, unknown>, key: string): string {
  const s = cellFull(row, key);
  if (!s) return '—';
  return s.length > 36 ? s.slice(0, 36) + '…' : s;
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="big-data" role="dialog" aria-modal="true" aria-label="AI 大数据" class="panel">
      <header class="ph">
        <strong>AI 大数据 · 销售线索</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">
        已对接「精准线索」企业数据，按地区 / 行业 / 关键词查企业，再对单家企业「查联系方式」拿到联系人与号码（获客）。
        只需填【开放账户 ID】与【密钥】（精准线索线下发你的 open_cid / open_secret），接入地址留空即用官方正式环境；密钥加密保存、只显示指纹，绝不外泄，按你的账号隔离。本功能默认需管理员开通权限。
      </div>
      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <!-- 配置表单 -->
        <section class="card">
          <div class="ctitle">接入配置</div>
          <div class="frow">
            <label>接入地址</label>
            <input
              v-model="fEndpoint"
              class="in"
              maxlength="2000"
              :placeholder="config && config.endpoint ? '已设置，留空＝不改' : '留空＝用官方正式环境'"
              autocomplete="off"
            />
            <div class="fp">{{ config && config.endpoint ? '已设置 · 留空＝不改' : '未设置 · 留空即用官方正式环境' }}</div>
          </div>
          <div class="frow">
            <label>开放账户 ID（open_cid）</label>
            <input
              v-model="fAppId"
              class="in"
              maxlength="200"
              :placeholder="config && config.appId ? '已设置，留空＝不改' : '精准线索发给你的 open_cid'"
              autocomplete="off"
            />
            <div v-if="config && config.appId" class="fp">已设置 · 留空＝不改</div>
          </div>
          <div class="frow">
            <label>密钥（open_secret）</label>
            <div class="key-wrap">
              <input
                v-model="fSecret"
                class="in"
                :type="showFSecret ? 'text' : 'password'"
                maxlength="4000"
                :placeholder="config && config.hasSecret ? '留空＝不改（已保存）' : '精准线索发给你的 open_secret'"
                autocomplete="off"
              />
              <button
                type="button"
                class="key-toggle"
                :aria-label="showFSecret ? '隐藏密钥' : '显示密钥'"
                @click="showFSecret = !showFSecret"
              >
                {{ showFSecret ? '隐藏' : '显示' }}
              </button>
            </div>
            <div v-if="config && config.hasSecret" class="fp">密钥已保存 · 指纹 {{ config.secretFingerprint }}</div>
          </div>

          <div class="frow">
            <label>返回字段（勾选要查询返回的线索字段）· 共 {{ catalog.length }} 项 · 镜像「字段权限配置」</label>
            <div class="catgroups">
              <div v-for="g in catalogGroups" :key="g.cat" class="catgroup">
                <div class="cathead">{{ g.cat }}</div>
                <div class="fgrid">
                  <label
                    v-for="f in g.fields"
                    :key="f.id"
                    class="fchk"
                    :class="{ locked: !f.capability }"
                    :title="f.capability ? '已接入' : '平台未开通 / 暂未接入，勾选先记录、开通后即用'"
                  >
                    <input type="checkbox" v-model="fFields[f.id]" />
                    <span class="fname">{{ f.name }}</span>
                    <span class="fprice">{{ f.price }}元/次</span>
                    <span v-if="!f.capability" class="ftag">需开通</span>
                  </label>
                </div>
              </div>
            </div>
            <button type="button" class="morebtn" @click="showAllFields = !showAllFields">
              {{ showAllFields ? '收起（只看已勾选）' : `更多字段（展开全部 ${catalog.length} 项 · 已勾 ${checkedFieldCount}）` }}
            </button>
          </div>

          <label class="chk"><input type="checkbox" v-model="fEnabled" /> 启用本模块（默认关）</label>

          <!-- 一屏只留一个蓝色主按钮：没配好时是「保存配置」，配好后让给「查询线索」。 -->
          <div class="factions" :class="{ quiet: config?.hasSecret }">
            <button class="mini ok" :disabled="busy" @click="save">保存配置</button>
            <button class="mini" :disabled="testing" @click="runTest">{{ testing ? '测试中…' : '测试连通' }}</button>
            <span v-if="saveMsg" class="okmsg">{{ saveMsg }}</span>
            <span v-if="testMsg" class="tmsg" :class="{ bad: testOk === false, good: testOk === true }">{{ testMsg }}</span>
          </div>
        </section>

        <!-- 查询区 -->
        <section class="card">
          <div class="ctitle">
            线索查询
            <span class="qc" v-if="config">累计查询 {{ config.queryCount }} 次</span>
          </div>
          <div class="qgrid">
            <input v-model="qKeyword" class="in" placeholder="关键词（公司名 / 产品 / 业务）" />
            <input v-model="qRegion" class="in" placeholder="地区（如 无锡市）" />
            <input v-model="qIndustry" class="in" placeholder="行业关键词（如 饲料 / 光伏）" />
            <input v-model="qLimit" class="in narrow" placeholder="条数" inputmode="numeric" />
          </div>
          <div class="factions" :class="{ quiet: !config?.hasSecret }">
            <button class="mini ok" :disabled="querying" @click="runQuery">{{ querying ? '查询中…' : '查询线索' }}</button>
            <span v-if="queryMsg" class="qmsg">{{ queryMsg }}</span>
          </div>
          <p v-if="rows.length && anyDetailFieldOn" class="detailhint">
            勾选了「实缴资本 / 经营范围 / 企业类型」等需详情的字段——这些列需对单家点「查工商详情」拉取后才显示（按需取、省查询额度）。
          </p>

          <div v-if="rows.length" class="tablewrap">
            <table class="tbl">
              <thead>
                <tr>
                  <th v-for="k in enabledFieldKeys" :key="k">{{ fields.find((f) => f.key === k)?.label || k }}</th>
                  <th class="actcol">操作</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="(row, i) in rows" :key="i">
                  <tr>
                    <td v-for="k in enabledFieldKeys" :key="k" :title="cellFull(row, k)">{{ cell(row, k) }}</td>
                    <td class="actcell">
                      <template v-if="rowId(row)">
                        <button
                          class="mini ck"
                          :disabled="contactsById[rowId(row)]?.loading"
                          @click="loadContacts(rowId(row))"
                        >
                          {{ contactsById[rowId(row)]?.loading ? '查询中…' : contactsById[rowId(row)]?.open ? '收起' : '查联系方式' }}
                        </button>
                        <button
                          v-if="anyDetailFieldOn"
                          class="mini ck"
                          :disabled="detailLoadingById[rowId(row)] || detailDoneById[rowId(row)]"
                          @click="loadDetail(row)"
                        >
                          {{ detailLoadingById[rowId(row)] ? '加载中…' : detailDoneById[rowId(row)] ? '详情已加载' : '查工商详情' }}
                        </button>
                        <button
                          class="mini ck"
                          :disabled="shById[rowId(row)]?.loading"
                          @click="loadShareholders(rowId(row))"
                        >
                          {{ shById[rowId(row)]?.loading ? '查询中…' : shById[rowId(row)]?.open ? '收起股东' : '查股东' }}
                        </button>
                        <button
                          class="mini ck"
                          :disabled="mbById[rowId(row)]?.loading"
                          @click="loadMainBusiness(rowId(row))"
                        >
                          {{ mbById[rowId(row)]?.loading ? '查询中…' : mbById[rowId(row)]?.open ? '收起主营' : '查主营业务' }}
                        </button>
                      </template>
                      <span v-else class="muted">—</span>
                    </td>
                  </tr>
                  <tr v-if="rowId(row) && contactsById[rowId(row)]?.open" class="contactrow">
                    <td :colspan="enabledFieldKeys.length + 1">
                      <div v-if="contactsById[rowId(row)]?.error" class="cmsg bad">{{ contactsById[rowId(row)]?.error }}</div>
                      <div v-else-if="contactsById[rowId(row)]?.items && contactsById[rowId(row)]!.items!.length" class="clist">
                        <div v-for="(c, ci) in contactsById[rowId(row)]!.items" :key="ci" class="citem">
                          <span class="ctype">{{ c.typeLabel }}</span>
                          <button
                            v-if="c.detail"
                            type="button"
                            class="cdetail"
                            :class="{ copied: copiedDetail === c.detail.trim() }"
                            :title="'点击复制：' + c.detail"
                            @click="copyDetail(c.detail)"
                          >
                            {{ c.detail }}<span class="copytag">{{ copiedDetail === c.detail.trim() ? '已复制' : '复制' }}</span>
                          </button>
                          <span v-if="c.person" class="cmeta">{{ c.person }}</span>
                          <span v-if="c.position" class="cmeta">{{ c.position }}</span>
                          <span v-for="(mk, mi) in (c.marks || [])" :key="mi" class="cmark" :class="markClass(mk)">{{ mk }}</span>
                          <span v-if="c.from" class="cfrom">{{ c.from }}</span>
                        </div>
                      </div>
                      <div v-else-if="!contactsById[rowId(row)]?.loading" class="cmsg">这家企业暂无可展示的联系方式。</div>
                    </td>
                  </tr>
                  <tr v-if="rowId(row) && shById[rowId(row)]?.open" class="contactrow">
                    <td :colspan="enabledFieldKeys.length + 1">
                      <div v-if="shById[rowId(row)]?.error" class="cmsg bad">{{ shById[rowId(row)]?.error }}</div>
                      <div v-else-if="shById[rowId(row)]?.items && shById[rowId(row)]!.items!.length" class="clist">
                        <div v-for="(s, si) in shById[rowId(row)]!.items" :key="si" class="citem">
                          <span class="cdetail" style="cursor: default">{{ s.name }}</span>
                          <span v-if="s.type" class="cmeta">{{ s.type }}</span>
                          <span v-if="s.ratio" class="cmark mk-hot">持股 {{ s.ratio }}</span>
                          <span v-if="s.subscribed" class="cmeta">认缴 {{ s.subscribed }}</span>
                        </div>
                      </div>
                      <div v-else-if="!shById[rowId(row)]?.loading" class="cmsg">这家企业暂无可展示的股东信息。</div>
                    </td>
                  </tr>
                  <tr v-if="rowId(row) && mbById[rowId(row)]?.open" class="contactrow">
                    <td :colspan="enabledFieldKeys.length + 1">
                      <div v-if="mbById[rowId(row)]?.error" class="cmsg bad">{{ mbById[rowId(row)]?.error }}</div>
                      <div v-else-if="mbById[rowId(row)]?.groups && mbById[rowId(row)]!.groups!.length" class="mblist">
                        <div v-for="(g, gi) in mbById[rowId(row)]!.groups" :key="gi" class="mbgroup">
                          <span class="mbcat">{{ g.category }}</span>
                          <span class="mbitems">{{ g.items.join('、') }}</span>
                        </div>
                      </div>
                      <div v-else-if="!mbById[rowId(row)]?.loading" class="cmsg">这家企业暂无可展示的主营业务数据。</div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <pre v-else-if="rawResult" class="raw">{{ rawResult }}</pre>
        </section>

        <!-- 调用统计 -->
        <section class="card">
          <div class="ctitle">
            调用统计
            <span class="qc" v-if="config">累计 {{ config.queryCount }} 次 · 估算消费 ¥{{ (config.estimatedCost || 0).toFixed(2) }}</span>
          </div>
          <div class="tablewrap">
            <table class="tbl costs">
              <thead>
                <tr><th>能力（接口）</th><th>调用次数</th><th>单价</th><th>小计</th></tr>
              </thead>
              <tbody>
                <tr v-for="s in statRows" :key="s.label">
                  <td>{{ s.label }}</td>
                  <td>{{ s.n }}</td>
                  <td>¥{{ s.price.toFixed(2) }}</td>
                  <td>¥{{ s.subtotal.toFixed(2) }}</td>
                </tr>
                <tr class="stattotal">
                  <td>合计</td>
                  <td>{{ config?.queryCount || 0 }}</td>
                  <td>—</td>
                  <td>¥{{ (config?.estimatedCost || 0).toFixed(2) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="detailhint">
            消费为按官方单价的估算（查企业 / 工商详情 / 股东 / 主营业务 0.02 元/次，决策人联系方式 0.2 元/次），仅供参考、实际以精准线索账户为准。
          </p>
        </section>

        <!-- 查询缓存（用户 2026-06-12）：看"查过哪些数据" + 导出 Excel + 清空；重复查命中缓存、不再调 API、省钱。 -->
        <section class="card">
          <div class="ctitle">
            查询缓存
            <span class="qc">共 {{ cacheEntries.length }} 条 · 重复查询命中缓存、不再调 API（省钱）</span>
          </div>
          <div class="cacheops">
            <button class="mini" :disabled="cacheBusy" @click="loadCache">刷新</button>
            <button class="mini ok" :disabled="cacheBusy || !cacheEntries.length" @click="exportCacheExcel">导出 Excel</button>
            <template v-if="cacheConfirmClear">
              <span class="cq">清掉全部缓存？下次同样的查询要重新扣费</span>
              <button class="mini" :disabled="cacheBusy" @click="cacheConfirmClear = false">取消</button>
              <button class="mini danger go" :disabled="cacheBusy" @click="clearCache">确认清空</button>
            </template>
            <button v-else class="mini danger" :disabled="cacheBusy || !cacheEntries.length" @click="cacheConfirmClear = true">清空缓存</button>
          </div>
          <div v-if="!cacheEntries.length" class="empty sm">
            还没有缓存——查过企业 / 联系方式 / 股东 / 主营业务后，这里会记下来；重复查同一个就<strong>直接命中、免费</strong>，不再扣费。
          </div>
          <ul v-else class="cachelist">
            <li v-for="e in cacheEntries.slice(0, 200)" :key="e.key" class="cacheitem">
              <span class="ctype">{{ CACHE_TYPE_LABEL[e.type] || e.type }}</span>
              <span class="clabel" :title="displayLabel(e.label)">{{ displayLabel(e.label) }}</span>
              <span class="ctime">{{ fmtTime(e.queriedAt) }}</span>
            </li>
          </ul>
        </section>
      </template>
    </div>
  </div>
</template>

<style scoped>
.panel { width: min(774px, 100%); }
.card { margin-bottom: 14px; padding: 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.card:last-child { margin-bottom: 0; }
.ctitle {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 12px;
  margin-bottom: 14px;
  color: var(--fg);
  font-size: 15px;
  font-weight: 600;
}
.qc { font-size: var(--font-caption); font-weight: 400; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.frow > label { display: block; margin-bottom: 6px; }
.in { width: 100%; }
.key-wrap { position: relative; }
.panel .key-wrap .in { padding-right: 60px; } /* 给“显示/隐藏”按钮留位，长密钥才不会和按钮上的字叠在一起 */
.key-toggle {
  position: absolute;
  right: 5px;
  top: 50%;
  transform: translateY(-50%);
  min-height: 28px;
  padding: 3px 9px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--action-ink);
  font-size: var(--font-caption);
  cursor: pointer;
}
.key-toggle:hover { background: var(--chip-bg); }
.fp { margin-top: 6px; font-size: var(--font-caption); color: var(--fg-dim); }
/* 返回字段分类勾选，每项带单价，未接入的标“需开通” */
.catgroups:empty { display: none; } /* 一项都没勾时，上下两道线会贴成一条粗线 */
.catgroups { max-height: 340px; overflow-y: auto; border-top: 1px solid var(--line-soft); border-bottom: 1px solid var(--line-soft); }
.catgroup { padding: 12px 0; }
.catgroup + .catgroup { border-top: 1px solid var(--line-soft); }
.cathead { margin-bottom: 8px; font-size: var(--font-caption); font-weight: 600; color: var(--fg-dim); }
.fgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px 18px; }
.fchk, .chk { display: flex; align-items: center; gap: 8px; font-size: var(--font-caption); color: var(--fg); cursor: pointer; }
.chk { min-height: 32px; margin-bottom: 12px; font-size: var(--font-control); }
.chk input { flex: none; margin: 0; }
/* 名称可换行，单价和标签靠右不断行 */
.fchk { align-items: flex-start; }
.fchk > input[type='checkbox'] { flex: 0 0 auto; margin: 3px 0 0; }
.fchk .fname { flex: 1 1 auto; min-width: 0; line-height: 1.5; word-break: break-word; }
.fchk .fprice { flex: 0 0 auto; color: var(--fg-dim); font-size: 12px; line-height: 1.6; white-space: nowrap; font-variant-numeric: tabular-nums; }
.fchk .ftag { flex: 0 0 auto; padding: 0 8px; border-radius: 999px; background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); font-size: 12px; line-height: 1.6; white-space: nowrap; }
.fchk.locked .fname { color: var(--fg-dim); }
.morebtn { min-height: 32px; margin-top: 8px; padding: 4px 0; border: 0; background: transparent; color: var(--action-ink); font-size: var(--font-caption); cursor: pointer; }
.factions { align-items: center; }
.panel .factions.quiet .mini.ok { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 14%, transparent); }
.panel .factions.quiet .mini.ok:not(:disabled):hover { color: var(--fg); background: var(--chip-hover); }
.factions > :is(.okmsg, .tmsg, .qmsg) { order: -1; margin-right: auto; }
.okmsg, .qmsg, .tmsg { font-size: var(--font-caption); color: var(--fg-dim); }
.tmsg.good { color: var(--ok); }
.tmsg.bad { color: var(--danger); }
.mini:disabled { opacity: 0.5; cursor: default; }
.detailhint { margin: 12px 0 0; font-size: var(--font-caption); line-height: 1.6; color: var(--fg-dim); }
.qgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; margin-bottom: 12px; }
.in.narrow { max-width: 100%; }
/* 表格：表头小字灰色，行间只有一条细线 */
.tablewrap { margin-top: 12px; overflow-x: auto; }
.ctitle + .tablewrap { margin-top: 0; }
.tbl { width: 100%; border-collapse: collapse; font-size: var(--font-caption); }
.tbl :is(th, td) { padding: 11px 14px 11px 0; border-bottom: 1px solid var(--line-soft); text-align: left; }
.tbl :is(th, td):last-child { padding-right: 0; }
.tbl th { padding-block: 6px 8px; color: var(--fg-dim); font-size: 12px; font-weight: 500; white-space: nowrap; }
.tbl td { color: var(--fg); line-height: 1.5; vertical-align: middle; }
.tbl tr:last-child td { border-bottom: none; }
/* 四个按钮排成两行两列。挤成一行会把公司名压成三四行、日期从中间断开。 */
.tbl:not(.costs) :is(th, td) { min-width: 7em; }
.tbl:not(.costs) :is(th, td):first-child { min-width: 11em; }
.tbl:not(.costs) .actcell { min-width: 230px; }
/* 列多了要横着滚，操作这一列一直停在右边，不用滚到头去找。窄屏放不下，照旧跟着滚。 */
@media (min-width: 701px) {
  .tbl :is(.actcol, .actcell) { position: sticky; right: 0; padding-left: 14px; background: var(--tile-bg); box-shadow: inset 1px 0 0 var(--line-soft); }
}
.actcell .mini { width: 104px; margin: 3px 4px 3px 0; padding-inline: 4px; }
.costs { font-variant-numeric: tabular-nums; }
.costs :is(th, td):not(:first-child) { text-align: right; }
.stattotal td { font-weight: 600; }
.muted { color: var(--fg-dim); }
.tbl .contactrow td { padding: 4px 0 14px 14px; }
.clist, .mblist { display: flex; flex-direction: column; gap: 8px; }
.citem, .mbgroup { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; font-size: var(--font-caption); }
.ctype { flex: 0 0 auto; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.cdetail {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 3px 12px;
  border: 0;
  border-radius: 999px;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 600;
  cursor: pointer;
}
button.cdetail:hover { background: var(--chip-hover); }
.cdetail .copytag { font-size: 12px; font-weight: 400; color: var(--fg-dim); }
.cdetail.copied, .cdetail.copied .copytag { color: var(--ok); }
.cmeta { color: var(--fg-dim); }
.cfrom { color: var(--fg-dim); font-size: 12px; }
.cmark { flex: 0 0 auto; padding: 1px 9px; border-radius: 999px; font-size: 12px; font-weight: 500; line-height: 1.6; }
.cmark.mk-hot { background: color-mix(in srgb, var(--ok) 11%, transparent); color: var(--ok); }
.cmark:is(.mk-gold, .mk-amber) { background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); }
.cmark.mk-plain { background: var(--chip-bg); color: var(--fg-dim); }
.cmsg { font-size: var(--font-caption); color: var(--fg-dim); }
.cmsg.bad { color: var(--danger); }
.mbcat { flex: 0 0 auto; font-weight: 600; color: var(--fg); }
.mbitems { color: var(--fg-dim); }
.raw {
  margin: 14px 0 0;
  padding: 12px;
  border-radius: 10px;
  background: var(--chip-bg);
  color: var(--fg);
  font-family: var(--ui-mono);
  font-size: 12px;
  line-height: 1.6;
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
/* 查询缓存：操作行和条目列表 */
.cacheops { display: flex; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; align-items: center; }
.cq { font-size: var(--font-caption); color: var(--danger); }
.cachelist { list-style: none; margin: 0; padding: 0; max-height: 260px; overflow-y: auto; }
.cacheitem { display: flex; align-items: center; gap: 10px; min-height: 40px; padding: 6px 0; font-size: var(--font-caption); }
.cacheitem + .cacheitem { border-top: 1px solid var(--line-soft); }
.cacheitem .clabel { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg); }
.cacheitem .ctime { flex: 0 0 auto; color: var(--fg-dim); font-size: 12px; font-variant-numeric: tabular-nums; }
.empty.sm { padding: 12px 6px; font-size: var(--font-caption); line-height: 1.6; }
@media (hover: none), (max-width: 700px) {
  .key-toggle, .morebtn, .chk, .cdetail { min-height: 40px; }
}
@media (max-width: 520px) {
  .cacheitem { flex-wrap: wrap; gap: 2px 10px; padding-block: 9px; }
  .cacheitem .clabel { order: 1; flex-basis: 100%; white-space: normal; overflow-wrap: anywhere; }
  .cacheitem .ctime { margin-left: auto; }
  .qgrid { grid-template-columns: 1fr; }
  .costs :is(th, td) { padding-right: 8px; white-space: normal; overflow-wrap: anywhere; }
  .costs th { text-wrap: balance; }
}
</style>
