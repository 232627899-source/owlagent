/**
 * 「推理强度」通道判定与档位表 —— 输入栏那枚「推理」芯片的**唯一真源**（2026-10-17 用户：
 * 「这些所有模型都帮我实际生效模型的推理强度」）。
 *
 * 病根：各家推理参数字段名、取值、粒度都不一样——
 *   ① OpenAI 兼容各家的「模型原生参数」   → 见下表（DeepSeek/Kimi 的 reasoning_effort、GLM/豆包/千问的 thinking、Qwen 的 enable_thinking…）；
 *   ② 认不出型号的兼容通道               → 通用 reasoning_effort（低/中/高），认不认由上游决定、不认由引擎自动退回默认档。
 * 输入栏只有一格位置，却要跟着当前模型换档位——于是「这个模型属于哪一档、有哪些档、选了要下发什么」必须收口成一处。
 *
 * 这张表里的每条参数都是**按各家官方文档**写的，并尽量在真机上验过（2026-10-17 实发请求）：
 *   · DeepSeek 官方通道：reasoning_effort=low/high/max 真生效（低档 38 vs 高档 57 reasoning tokens）；
 *   · 中转站：deepseek-v4-pro / kimi-k3 的 reasoning_effort、glm-5.3 的 thinking+reasoning_effort、qwen3.8-max 的 enable_thinking 全部 200，
 *     且低/高档的思考量确有差别（deepseek 97→139 字符、kimi 51→78 tokens、qwen 关→开 0→229 字符）；
 *   · MiniMax M3：reasoning_effort=high 200（官方文档 M3.1 起支持 low/medium/high/xhigh/max）；
 *   · 智谱（当天套餐额度用尽 429）、火山方舟（当天账号下这些模型 404 无权限）没法实测，按官方文档写；
 *     万一哪家不认，引擎会摘掉参数原样重发并记住这家（绝不把本来能用的通道打死，见 agent._one_openai_call）。
 *
 * 诚实边界：这里只**决定发什么**，不保证每家上游都照做（中转站尤其）。所以界面上的说明必须如实：
 * 认不认由那家上游决定，不认会自动退回默认档，绝不让用户以为「点了 Max 就一定想得更久」。
 */
import type { ProviderType } from './types.js';

/** 推理档位的「通道家族」：决定用哪套档位表、下发哪组参数。none＝没有可调档位；fixed＝模型始终思考、没有开关。 */
export type ReasoningKind =
  | 'deepseek'
  | 'kimi-k3'
  | 'kimi-thinking'
  | 'glm-effort'
  | 'glm-toggle'
  | 'qwen-toggle'
  | 'doubao-toggle'
  | 'minimax'
  | 'openai-effort'
  | 'generic'
  | 'fixed'
  | 'none';

/** 一个可选档位（回给前端渲染；label 是给人看的中文，hint 是选中后的一句说明）。 */
export interface ReasoningLevel {
  key: string;
  label: string;
  hint: string;
}

/** 一条通道的完整档案：谁、有哪些档、选了发什么。 */
export interface ReasoningProfile {
  kind: ReasoningKind;
  /** 通道名（浮层顶部那一句的开头，如「DeepSeek 官方通道」）。 */
  label: string;
  /** 浮层顶部整句说明（说明这家的参数与边界）。 */
  note: string;
  levels: ReasoningLevel[];
  /**
   * 该档要随请求下发的参数片段（引擎原样并进 payload）；null/undefined＝这一档不下发参数。
   * 只对 OpenAI 兼容通道有意义。
   */
  params?: (level: string, model: string) => Record<string, unknown> | null;
}

/** 系统统一档位（各通道是它的子集）：auto＝不单独指定，其余从快到深。 */
export const REASONING_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

const lv = (key: string, label: string, hint: string): ReasoningLevel => ({ key, label, hint });

/** 统一的「默认」档：不单独指定，跟随系统/模型自己的档。 */
const AUTO: ReasoningLevel = lv('auto', '默认', '跟随系统自动档（不单独指定）');

/** 「开/关思考」这一档的说明（GLM / 豆包 / Qwen 这类只给开关、没有分级的通道）。 */
const toggleLevels = (onHint: string, offHint: string): ReasoningLevel[] => [
  AUTO,
  lv('low', '关思考', offHint),
  lv('high', '开思考', onHint),
];

/** DeepSeek / Kimi K3 这类「低-高-Max」三档（官方 reasoning_effort）。 */
const effort3 = (hintLow: string, hintHigh: string, hintMax: string): ReasoningLevel[] => [
  AUTO,
  lv('low', '低', hintLow),
  lv('high', '高', hintHigh),
  lv('max', 'Max', hintMax),
];

const r3 = (level: string): Record<string, unknown> | null =>
  level === 'low' || level === 'high' || level === 'max' ? { reasoning_effort: level } : null;

const isModel = (model: string, re: RegExp): boolean => re.test(String(model || '').toLowerCase());

/**
 * 认一认「这个模型是哪家的、能怎么调」。
 *
 * 判定顺序：先看通道类型（本地 Ollama），再按**模型名**认厂商
 * （同一家的模型无论挂在官方域名还是中转站，原生参数都一样；中转站只是把请求体透传上游），
 * 最后按通道类型兜底（OpenAI 兼容＝通用 reasoning_effort，本地 Ollama＝不动）。
 */
export function reasoningProfileFor(
  p: { type: ProviderType | string; baseURL?: string },
  model = '',
): ReasoningProfile {
  const m = String(model || '').toLowerCase();
  // 本地 Ollama 先兜住：它走的是自己的 think 开关、不是厂商 API，我们不能把厂商参数硬塞给本地运行时。
  if (p.type === 'ollama') {
    return {
      kind: 'none',
      label: '本地模型',
      note: '本地模型（Ollama）没有统一的推理档参数：各家模型自己的开关不一样，本系统不乱发它不认识的字段。',
      levels: [],
    };
  }

  // —— 模型原生参数（官方文档口径；中转站同样按模型名命中）——
  if (isModel(m, /^deepseek/)) {
    return {
      kind: 'deepseek',
      label: 'DeepSeek 通道',
      note: 'DeepSeek 官方 reasoning_effort（low/high/max）· 默认不额外指定',
      levels: effort3('少想 · 最快、最省（闲聊 / 简单问答够用）', '常规思考 · 稳而不过慢', '想最多 · 复杂难题更稳，但更慢、更耗 token'),
      params: (level) => r3(level),
    };
  }
  if (isModel(m, /kimi-k3|kimi\/kimi-k3/)) {
    return {
      kind: 'kimi-k3',
      label: 'Kimi K3',
      note: 'Kimi K3 官方 reasoning_effort（low/high/max，默认 max）',
      levels: effort3('轻量推理 · 更快、更省', '增强推理 · 默认档', '深度推理 · 最稳，但更慢、更耗'),
      params: (level) => r3(level),
    };
  }
  if (isModel(m, /kimi-k2\.7-code|k2\.7-code/)) {
    return {
      kind: 'fixed',
      label: 'Kimi K2.7 Code',
      note: '这个模型**始终思考**、也关不掉（官方只接受 thinking.type=enabled），没有可调档位。',
      levels: [],
    };
  }
  if (isModel(m, /kimi-k2\.6|kimi-k2-thinking|kimi.*thinking/)) {
    return {
      kind: 'kimi-thinking',
      label: 'Kimi 思考模型',
      note: 'Kimi 思考模型 · 官方只提供「开/关思考」',
      levels: toggleLevels('先想再答 · 复杂任务更稳', '直接作答 · 最快、最省'),
      params: (level) =>
        level === 'low' ? { thinking: { type: 'disabled' } } : level === 'high' ? { thinking: { type: 'enabled' } } : null,
    };
  }
  if (isModel(m, /^glm-/)) {
    // GLM-5.2 起官方支持 reasoning_effort（5.3 只认 low/high/max、且**不再允许关闭思考**）；更早的只给 thinking 开关。
    if (isModel(m, /glm-5\.[23]|glm-5\.3|glm-5-3/)) {
      return {
        kind: 'glm-effort',
        label: '智谱 GLM（5.2+）',
        note: '智谱 GLM 5.2+ 官方 reasoning_effort（5.3 只认 low/high/max，且不能关思考）',
        levels: effort3('轻度推理 · 更快', '增强推理 · 默认', '深度推理 · 最稳，但更慢'),
        params: (level) => (level === 'low' || level === 'high' || level === 'max'
          ? { thinking: { type: 'enabled' }, reasoning_effort: level }
          : null),
      };
    }
    return {
      kind: 'glm-toggle',
      label: '智谱 GLM',
      note: '智谱 GLM（5.1 及更早）· 官方只提供「开/关深度思考」',
      levels: toggleLevels('开深度思考 · 复杂任务更稳', '关深度思考 · 最快'),
      params: (level) =>
        level === 'low' ? { thinking: { type: 'disabled' } } : level === 'high' ? { thinking: { type: 'enabled' } } : null,
    };
  }
  if (isModel(m, /^qwen/)) {
    return {
      kind: 'qwen-toggle',
      label: '通义千问',
      note: '通义千问（百炼 OpenAI 兼容）· 官方 enable_thinking 开/关',
      levels: toggleLevels('先思考再答 · 复杂任务更稳', '不思考直接答 · 最快'),
      params: (level) => (level === 'low' ? { enable_thinking: false } : level === 'high' ? { enable_thinking: true } : null),
    };
  }
  if (isModel(m, /^doubao/)) {
    return {
      kind: 'doubao-toggle',
      label: '火山方舟·豆包',
      note: '火山方舟豆包 · 官方 thinking.type 开/关（部分新型号支持分级，这里只发开/关，绝不乱发它不认的值）',
      levels: toggleLevels('开思考 · 复杂任务更稳', '关思考 · 最快、最省'),
      params: (level) =>
        level === 'low' ? { thinking: { type: 'disabled' } } : level === 'high' ? { thinking: { type: 'enabled' } } : null,
    };
  }
  if (isModel(m, /^minimax/)) {
    return {
      kind: 'minimax',
      label: 'MiniMax',
      note: 'MiniMax 官方 reasoning_effort（M3.1 起支持 low/medium/high/xhigh/max；旧型号不认会自动退回默认）',
      levels: [
        AUTO,
        lv('low', '低', '思考较少 · 最快'),
        lv('medium', '中', '适中 · 速度与质量平衡'),
        lv('high', '高', '思考较多 · 更稳'),
        lv('max', 'Max', '思考最多 · 最稳，但更慢、更耗'),
      ],
      params: (level) =>
        level === 'low' || level === 'medium' || level === 'high' || level === 'max' || level === 'xhigh'
          ? { reasoning_effort: level }
          : null,
    };
  }
  if (isModel(m, /^gpt-5|^o[134](\b|-)/)) {
    return {
      kind: 'openai-effort',
      label: 'OpenAI 推理模型',
      note: 'OpenAI 推理模型 · 官方 reasoning_effort（低/中/高/超高）',
      levels: [
        AUTO,
        lv('low', '低', '思考较少 · 最快、最省'),
        lv('medium', '中', '适中 · 平衡'),
        lv('high', '高', '思考较多 · 更稳（官方默认）'),
        lv('xhigh', '超高', '思考最多 · 更慢（仅部分新模型支持）'),
      ],
      params: (level) =>
        level === 'low' || level === 'medium' || level === 'high' || level === 'xhigh'
          ? { reasoning_effort: level }
          : null,
    };
  }

  // —— 兜底 ——
  if (p.type === 'openai-compatible') {
    // 认不出型号的兼容通道（含中转站里那些只有代号、看不出厂商的模型）：发通用 reasoning_effort（低/中/高）。
    // 认不认由上游决定；不认时引擎摘掉参数原样重发并记住这家——绝不把本来能用的通道打死。
    return {
      kind: 'generic',
      label: '兼容通道',
      note: '通用 reasoning_effort（低/中/高）· 认不认由这家上游决定；不认会自动退回默认档，对话照常',
      levels: [
        AUTO,
        lv('low', '低', '少想 · 更快'),
        lv('medium', '中', '适中'),
        lv('high', '高', '多想 · 更稳（OpenAI 兼容的通用三档）'),
      ],
      params: (level) =>
        level === 'low' || level === 'medium' || level === 'high' ? { reasoning_effort: level } : null,
    };
  }
  return {
    kind: 'none',
    label: '该通道',
    note: '这家通道没有开放推理档位（可调的是 DeepSeek / Kimi / 智谱 / 通义 / 豆包 / MiniMax / OpenAI 系模型）。',
    levels: [],
  };
}

/**
 * 把「用户存的档」落到当前模型的档位表上：存的值不在表里就按**最接近**的档显示/下发
 * （例：之前在 DeepSeek 选了 Max，切到只会开关思考的千问 → 按「开思考」算，不假装有 Max）。
 * auto 永远在表里；表为空（不可调）返回 'auto'。
 */
export function effectiveReasoningLevel(levels: ReasoningLevel[], stored: string): string {
  const v = String(stored || '').trim().toLowerCase();
  if (!levels.length) return 'auto';
  if (levels.some((l) => l.key === v)) return v;
  if (v === 'auto') return 'auto';
  const want = REASONING_ORDER.indexOf(v as (typeof REASONING_ORDER)[number]);
  if (want < 0) return 'auto';
  let best = 'auto';
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const l of levels) {
    const at = REASONING_ORDER.indexOf(l.key as (typeof REASONING_ORDER)[number]);
    if (at < 0) continue;
    const d = Math.abs(at - want);
    // 距离相同取**更高**那一档（xhigh→Max、medium→高）：宁可多想一点，也别把用户往低调。
    if (d <= bestDiff) { best = l.key; bestDiff = d; }
  }
  return best;
}

/**
 * 该模型、该档位要随请求下发的参数片段。
 * · auto（不单独指定）：返回 undefined，一个参数都不多带（与改动前逐字节一致）；
 * · 其余按 profile.params 生成；生成不出来（例如切成不认识的档）也不带。
 */
export function reasoningParamsFor(
  p: { type: ProviderType | string; baseURL?: string },
  model: string,
  level: string | undefined,
): Record<string, unknown> | undefined {
  const profile = reasoningProfileFor(p, model);
  if (profile.kind === 'none' || profile.kind === 'fixed') {
    return undefined;
  }
  const lvKey = effectiveReasoningLevel(profile.levels, String(level || 'auto'));
  if (lvKey === 'auto') return undefined;
  const params = profile.params?.(lvKey, model);
  return params && Object.keys(params).length ? params : undefined;
}

/**
 * 往链条目上「按需」挂 reasoningParams（后端算好、引擎原样并进请求体）：
 * 支持且真选了非默认档才挂，否则一个键都不加。
 * 用展开式而不是 `reasoningParams: undefined`——后者会让既有测试里对链条目的深比较平白多出一个键（零行为变化是硬要求）。
 */
export function reasoningParamsField(
  p: { type: ProviderType | string; baseURL?: string },
  model: string,
  level: string | undefined,
): { reasoningParams?: Record<string, unknown> } {
  const v = reasoningParamsFor(p, model, level);
  return v ? { reasoningParams: v } : {};
}
