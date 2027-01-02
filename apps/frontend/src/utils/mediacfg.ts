import { ui } from '../i18n/ui.js';
/**
 * 媒体模型「全部功能与参数配置」族（2026-08-25 从 ModelManager.vue 状态下沉）：
 * 参数类型判别纯件（isSelectParam/isBoolParam/isNumberParam/isUploadParam/isConfigurableParam/configurableParams/defaultHint·
 * 与引擎 _norm_type/_apply_user_params 跳过口径严格一致的前端镜像）、中转站判定（isRelayBase·灵刻系域名），
 * 及配置面板状态机（useMediaCfg：取 schema 填表单/只认最新一次请求防串台/保存只发真设过的非空基本类型值/清空回落默认）。
 * 组件只剩模板接线；API 面可整面替换以便离线测试（家规：绝不静默回落真网络）。
 */
import { ref, type Ref } from 'vue';
import { apiPost } from '../api/client';
import type { Inventory } from './modelFilter';

export interface MediaParamOpt { label: string; value: string; is_default?: boolean }
export interface MediaParam {
  name: string;
  label: string;
  type: string;
  required?: boolean;
  allow_custom?: boolean;
  description?: string;
  default?: string | number | boolean | null;
  min?: number;
  max?: number;
  options?: MediaParamOpt[];
}
export interface MediaSchema {
  name: string;
  display_name?: string;
  description?: string;
  tags?: string[];
  input_hint?: string;
  params?: MediaParam[];
}

/** 中转站（灵刻系）判定：媒体参数配置只对中转站开放（直连厂商各自参数面不在这配）。 */
export function isRelayBase(baseURL: string): boolean {
  const b = (baseURL || '').toLowerCase();
  return b.includes('lk888.ai') || b.includes('lk666.ai') || b.includes('lingkeai');
}

export function isSelectParam(p: MediaParam): boolean {
  return !!(p.options && p.options.length) || p.type === 'select' || p.type === 'radio' || p.type === 'enum';
}
export function isBoolParam(p: MediaParam): boolean {
  return p.type === 'boolean' || p.type === 'bool' || p.type === 'switch';
}
export function isNumberParam(p: MediaParam): boolean {
  return p.type === 'number' || p.type === 'integer' || p.type === 'int' || p.type === 'float';
}
export function isUploadParam(p: MediaParam): boolean {
  // 上传类（图片/视频/音频/参考文件）——与引擎 _norm_type 同口径：upload / file / image 皆归上传。
  return p.type === 'upload' || p.type === 'file' || p.type === 'image';
}
/**
 * 该参数是否「可在此面板长期配置」——与引擎 _apply_user_params 的跳过口径严格一致（同一逻辑只留一处的前端镜像）：
 * 空名 / prompt（那是每次对话的正文输入，不是配置）/ notify_url（内部回调）/ 下划线开头（引擎内部控制位）/
 * 上传类（每次生成才现填的图片视频音频，不该在这里持久化）一律不显示。只摆「设一次、之后每次生成都生效」的
 * 参数（分辨率、时长、风格、音色…）。
 */
export function isConfigurableParam(p: MediaParam): boolean {
  const n = p.name || '';
  if (!n || n === 'prompt' || n === 'notify_url') return false;
  if (n.startsWith('_')) return false;
  if (isUploadParam(p)) return false;
  return true;
}
/** 过滤出可配置参数（面板 v-for 渲染与初值播种共用同一处口径，防两处漂移）。 */
export function configurableParams(params?: MediaParam[]): MediaParam[] {
  return (params ?? []).filter(isConfigurableParam);
}
/** 参数占位提示：有平台默认值就写「默认 X」，否则「用平台默认」（避免模板里对 unknown 做字符串拼接）。 */
export function defaultHint(p: MediaParam): string {
  return p.default === null || p.default === undefined ? ui('用平台默认') : ui('默认') + ' ' + String(p.default);
}

/** 组件注入：当前用途页签与角色指派（activeMediaModelFor 据它们定位「使用中」的模型）。 */
type Expected = Pick<Inventory, 'workspace' | 'revision'>;
export interface MediaCfgDeps {
  expected?: () => Expected | undefined;
  refreshed?: (info: Inventory) => void;
  conflict?: (e: Error) => void;
  effectiveCat: Ref<string>;
  roles: Ref<Record<string, { providerId?: string; model?: string } | null | undefined>>;
}

/** 媒体参数配置 API 面（生产＝apiPost 真调用；测试整面替换）。 */
export interface MediaCfgApi {
  getSchema(providerId: string, modelId: string, inventory?: Expected): Promise<{ schema: MediaSchema | null; params: Record<string, unknown> }>;
  saveParams(providerId: string, modelId: string, params: Record<string, string | number | boolean>, inventory?: Expected): Promise<{ ok: boolean; inventory?: Inventory }>;
}

const realApi: MediaCfgApi = {
  getSchema: (providerId, modelId, inventory) =>
    apiPost<{ schema: MediaSchema | null; params: Record<string, unknown> }>('/api/models/media-schema', { providerId, modelId, inventory }),
  saveParams: (providerId, modelId, params, inventory) =>
    apiPost<{ ok: boolean; inventory?: Inventory }>('/api/models/media-params', { providerId, modelId, params, inventory }),
};

/** 建一台媒体参数配置控制器（模板照返回件接线）。 */
export function useMediaCfg(deps: MediaCfgDeps, api: MediaCfgApi = realApi) {
  const { effectiveCat, roles } = deps;

  const mediaCfg = ref<{ providerId: string; model: string } | null>(null); // 正在配置参数的那个媒体模型
  const mediaSchema = ref<MediaSchema | null>(null);
  const mediaSchemaLoading = ref(false);
  // 取参数没成的原因（区分开，好给用户一句实话 + 一个「重试」）：
  //   'request'＝请求本身没成（后端多半还在跑没有这个接口的旧版本）——这才是「怎么都没填上」的真凶；
  //   'empty'  ＝请求成了但内置目录里没有这个模型的可配置参数（按默认即可用）。
  const mediaSchemaError = ref<'' | 'request' | 'empty'>('');
  const mediaParamVals = ref<Record<string, string | number | boolean>>({}); // 表单当前值
  const mediaSaveState = ref<'' | 'saving' | 'saved' | 'err'>('');

  /** 当前媒体用途「使用中」的模型若正由该服务商托管，返回其模型 id（供「配置参数」按钮定位；只对中转站开放）。 */
  function activeMediaModelFor(p: { id: string; baseURL?: string }, model?: string): string | null {
    if (!isRelayBase(p.baseURL || '')) return null;
    if (model) {
      return ['image','video','voice','music'].some(t => {
        const assignment = roles.value[t];
        return assignment?.providerId === p.id && assignment.model === model;
      }) ? model : null;
    }
    const t = effectiveCat.value;
    if (t !== 'image' && t !== 'video' && t !== 'voice' && t !== 'music') return null;
    const r = roles.value[t];
    if (!r?.model || r.providerId !== p.id) return null;
    return r.model;
  }
  function isMediaCfgOpen(providerId: string, model: string): boolean {
    return !!mediaCfg.value && mediaCfg.value.providerId === providerId && mediaCfg.value.model === model;
  }
  /**
   * 取某媒体模型的 schema（现由引擎离线内置目录 lingke_catalog 提供，不再联网）+ 已存的值，填进表单。可被「重试」重复调用。
   * 请求本身没成（后端旧版本没这接口）→ mediaSchemaError='request'；
   * 请求成了但目录里没有该模型的可配参数 → 'empty'。两者给用户看不同的实话，别再糊一句含糊的。
   */
  let sequence = 0;
  function reportConflict(e: unknown) {
    if ((e as { status?: number })?.status === 409) deps.conflict?.(e as Error);
  }
  async function loadMediaSchema(providerId: string, model: string) {
    const version = ++sequence;
    mediaSchema.value = null;
    mediaParamVals.value = {};
    mediaSaveState.value = '';
    mediaSchemaError.value = '';
    mediaSchemaLoading.value = true;
    let reqOk = true;
    let r: { schema: MediaSchema | null; params: Record<string, unknown> } | null = null;
    try {
      r = await api.getSchema(providerId, model, deps.expected?.());
    } catch (e) {
      if (sequence === version && isMediaCfgOpen(providerId,model)) reportConflict(e);
      reqOk = false; // 请求没成——和「平台没给参数」严格分开，这才是「怎么都没填上」的真凶
    }
    if (sequence !== version || !isMediaCfgOpen(providerId, model)) return; // 取回前已被切换/收起：只认最新一次请求，防串台
    if (!reqOk) {
      mediaSchemaError.value = 'request';
      mediaSchemaLoading.value = false;
      return;
    }
    mediaSchema.value = r?.schema ?? null;
    if (!mediaSchema.value) mediaSchemaError.value = 'empty'; // 请求成了，但内置目录里没有该模型（schema 为 null）
    // 表单初值：已存的值优先；否则用 schema 的默认。**判定顺序必须与渲染模板、引擎一致——「有 options 即当下拉」优先**
    // （有选项的 bool 也走下拉，绝不当开关塞布尔 false；只有无选项的 bool 才是真开关）。三处口径同一，防串台。
    const vals: Record<string, string | number | boolean> = {};
    const saved = (r?.params ?? {}) as Record<string, unknown>;
    for (const p of configurableParams(mediaSchema.value?.params)) {
      const sv = saved[p.name];
      if (p.name in saved && (typeof sv === 'string' || typeof sv === 'number' || typeof sv === 'boolean')) {
        vals[p.name] = sv;
        continue;
      }
      if (isSelectParam(p)) {
        const def = p.options?.find((o) => o.is_default)?.value ?? (p.default != null ? String(p.default) : '');
        if (def) vals[p.name] = def;
      } else if (isBoolParam(p)) {
        vals[p.name] = p.default === true;
      } else if (typeof p.default === 'string' || typeof p.default === 'number' || typeof p.default === 'boolean') {
        vals[p.name] = p.default;
      }
    }
    mediaParamVals.value = vals;
    mediaSchemaLoading.value = false;
  }
  /** 打开某媒体模型的「全部功能与参数配置」面板：展开后取平台 schema 填表单。再点一次收起。 */
  async function openMediaCfg(providerId: string, model: string) {
    if (isMediaCfgOpen(providerId, model)) {
      mediaCfg.value = null; // 再点＝收起
      mediaSaveState.value = '';
      return;
    }
    mediaCfg.value = { providerId, model };
    await loadMediaSchema(providerId, model);
  }
  /** 保存当前媒体模型的参数（只发用户真设过、非空的基本类型值；引擎侧再按 schema 二次校验，绝不发会被平台拒的值）。 */
  async function persist(clear: boolean) {
    const c = mediaCfg.value;
    if (!c || mediaSaveState.value === 'saving') return;
    const version = sequence;
    mediaSaveState.value = 'saving';
    const params: Record<string, string | number | boolean> = {};
    if (!clear) {
      for (const [k, v] of Object.entries(mediaParamVals.value)) {
        if (v === '' || v == null || (typeof v === 'number' && !Number.isFinite(v))) continue;
        params[k] = v;
      }
    }
    const r = await api.saveParams(c.providerId, c.model, params, deps.expected?.()).catch(e => {
      reportConflict(e);
      return null;
    });
    if (r?.ok && r.inventory) deps.refreshed?.(r.inventory);
    if (sequence !== version || mediaCfg.value !== c) return;
    if (r?.ok && clear) mediaParamVals.value = {};
    mediaSaveState.value = r?.ok ? 'saved' : 'err';
  }
  const saveMediaCfg = () => persist(false);
  const clearMediaCfg = () => persist(true);

  return {
    mediaCfg, mediaSchema, mediaSchemaLoading, mediaSchemaError, mediaParamVals, mediaSaveState,
    activeMediaModelFor, isMediaCfgOpen, loadMediaSchema, openMediaCfg, saveMediaCfg, clearMediaCfg,
  };
}
