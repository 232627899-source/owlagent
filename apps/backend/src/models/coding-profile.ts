import type { ProviderType } from './store.js';

/**
 * 「编程模型」该怎么配（与「对话模型」不同）——把各家官方文档里"用于写代码"的配置规矩，
 * 收敛成一处**单一真源**，并由 test/regression 钉成门禁，谁日后改错当场红。
 *
 * 为什么需要它（用户 2026-06-20）：编程和对话的大模型配置方式不同——温度、推理/思考、
 * 专用接口各家规矩都不一样，而且**互相矛盾**：DeepSeek 代码要 0.0、Kimi 要 0.6、
 * MiniMax 连 0 都不许填、推理模型根本不接受温度。一套"对话参数"发给所有家，
 * 至少三家会出毛病。这里按家分流、各套各的对值，让上层（编程对话链/引擎）拿到就是对的。
 *
 * 设计：纯函数、无副作用、无 I/O、不碰运行中的产品——最安全那一类。区分各家沿用既有
 * 「baseURL 嗅探」法（与 routes.ts 的 pickImageModel 同脉）：同为 'openai-compatible' 的多家
 * 靠 baseURL 认出来。识别不出时一律保守：低温兜底、识别到思考类则不下发温度（绝不踩非法值）。
 *
 * 诚实边界：各家"未来版本号"（gpt-5.7 / claude-opus-4-8 / deepseek-v4 / glm-5.2 / kimi-k2.6 /
 * minimax-m3 / doubao-seed-2.0 等）无法逐一证实，故这里**不按版本号写死**，只钉每家**跨版本稳定**的
 * 配置规律（接口形态、温度规矩、推理/思考、专用口）。温度数值取自各家官方现行说明或稳妥默认，
 * 并在 note 里说清来历（官方表 vs 本系统取的稳妥低温）。
 */

/** 编程模型「家族」——决定按哪套规矩配。 */
export type CodingFamily =
  | 'anthropic' //      Anthropic（API Key）
  | 'openai' //         OpenAI（API Key）
  | 'deepseek'
  | 'glm' //            智谱
  | 'kimi' //           月之暗面
  | 'minimax'
  | 'doubao' //         火山方舟·豆包
  | 'ollama' //         本地
  | 'generic'; //       未知 OpenAI 兼容

export interface CodingProfile {
  family: CodingFamily;
  /** true＝该模型靠「思考/推理强度」控质量、**绝不接受温度**（推理模型）。 */
  reasoning: boolean;
  /**
   * 编程温度：number＝该家"写代码"的稳妥温度（已按各家规矩夹好）；
   * null＝绝不下发 temperature（推理模型，下发会报错或被忽略）。
   */
  temperature: number | null;
  /** 编程比对话更需要"先想清楚再写"：思考类模型建议开思考（对话默认是省额度的轻档，编程不该照搬）。 */
  preferThinking: boolean;
  /** 人话说明（供汇报/日志/前端提示用；绝不把参数写进发给模型的提示语）。 */
  note: string;
}

const has = (s: string, re: RegExp) => re.test(s);

/**
 * 模型名是否「推理/思考」类——这类拒绝温度、改用思考强度。
 * 保守匹配：宁可漏判（仍下发低温、无害）也绝不误判（误判会把正常模型的温度吞掉）。
 */
export function isReasoningModel(model: string): boolean {
  const m = (model || '').toLowerCase();
  if (/reasoner|thinking|qwq|codex/.test(m)) return true; // deepseek-reasoner / *-thinking / QwQ / *-codex
  if (/deepseek-r\d|glm-z\d|[-_/]r1(\b|[^a-z])/.test(m)) return true; // R1 系思考模型
  if (/\bo[134]\b|\bo[134]-/.test(m)) return true; // o1 / o3 / o4-mini 等（注意 gpt-4o 不会误中）
  return false;
}

/**
 * 取某「编程连接」（已解析的 type/baseURL/model）的编程配置档。纯函数。
 * 上层（编程对话链/引擎下发）据此决定下不下发温度、用哪个值、要不要开思考。
 */
export function codingProfile(conn: { type: ProviderType; baseURL: string; model: string }): CodingProfile {
  const url = (conn.baseURL || '').toLowerCase();
  const model = conn.model || '';

  if (conn.type === 'anthropic') {
    return {
      family: 'anthropic',
      reasoning: false,
      temperature: null,
      preferThinking: true,
      note: 'Anthropic（API Key）：Messages 接口，编程开思考预算、靠思考控质量；自带改文件/跑命令工具适合编程。',
    };
  }
  if (conn.type === 'ollama') {
    const r = isReasoningModel(model);
    return {
      family: 'ollama',
      reasoning: r,
      temperature: r ? null : 0,
      preferThinking: r,
      note: r ? '本地思考类模型：用思考、不设温度。' : '本地模型：编程取低温（0）。',
    };
  }

  // 2) 'openai-compatible' 家族——靠 baseURL 认各家（与对话用同一 type、规矩却各不同）。
  if (has(url, /deepseek/)) {
    if (isReasoningModel(model)) {
      return {
        family: 'deepseek',
        reasoning: true,
        temperature: null,
        preferThinking: true,
        note: 'DeepSeek 推理版（reasoner）**不支持工具调用**——编程智能体需要工具，建议改用 deepseek-chat；推理版只设思考、不设温度。',
      };
    }
    return {
      family: 'deepseek',
      reasoning: false,
      temperature: 0,
      preferThinking: false,
      note: 'DeepSeek：官方温度表「代码/数学 = 0.0」；编程用 deepseek-chat（支持工具调用）。',
    };
  }
  if (has(url, /bigmodel|zhipu|z\.ai/)) {
    return {
      family: 'glm',
      reasoning: false,
      temperature: 0,
      preferThinking: true,
      note: '智谱 GLM：建议开思考开关；官方未给代码温度表，本系统取稳妥低温（0）；有 Claude 兼容口可对接编程客户端。',
    };
  }
  if (has(url, /moonshot|kimi/)) {
    return {
      family: 'kimi',
      reasoning: false,
      temperature: 0.6,
      preferThinking: false,
      note: 'Kimi：官方建议编程温度 0.6；本系统走 OpenAI 兼容口，不触发其 Claude 兼容口的「温度×0.6」折算。',
    };
  }
  if (has(url, /minimax/)) {
    return {
      family: 'minimax',
      reasoning: false,
      temperature: 0.1,
      preferThinking: false,
      note: 'MiniMax：温度**必须 > 0**（不能为 0，填 0 会被拒）——编程取 0.1，贴近确定性又不踩非法值。',
    };
  }
  if (has(url, /volces|doubao/)) {
    return {
      family: 'doubao',
      reasoning: false,
      temperature: 0,
      preferThinking: false,
      note: '火山方舟·豆包：温度可设 0；有 /coding 专用口与 doubao-seed-code 代码模型（会看 UI 截图生成代码）。',
    };
  }
  if (has(url, /openai\.com/)) {
    if (isReasoningModel(model)) {
      return {
        family: 'openai',
        reasoning: true,
        temperature: null,
        preferThinking: true,
        note: 'OpenAI 推理 / Codex 模型：不接受温度，用 reasoning.effort（编程建议偏高）。',
      };
    }
    return {
      family: 'openai',
      reasoning: false,
      temperature: 0,
      preferThinking: false,
      note: 'OpenAI（非推理）：编程取低温（0）；推理/Codex 模型走推理强度、不设温度。',
    };
  }

  // 3) 兜底：未知 OpenAI 兼容家族——低温兜底；识别到思考类则不设温度（绝不踩各家非法值）。
  const r = isReasoningModel(model);
  return {
    family: 'generic',
    reasoning: r,
    temperature: r ? null : 0,
    preferThinking: r,
    note: r
      ? '通用 OpenAI 兼容·思考类模型：用思考、不设温度。'
      : '通用 OpenAI 兼容：编程默认低温（0）。注意 MiniMax 类要求温度 > 0，若新增该家请在此登记专属规矩。',
  };
}
