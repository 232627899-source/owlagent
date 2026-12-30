import type { ModelStore } from '../models/store.js';
import { mediaForTurn } from '../chat/mediaresolve.js';
import { resolveChatDefault } from '../models/model-kinds.js';

/**
 * 创作台·智能能力探测（开发计划 第二期 2.1「能力探测与前端灰显」·降级先行）。
 *
 * 纯函数：只读当前用户的模型配置，如实算出「各用途是否已配置可用」，**绝不返回任何密钥**（只回布尔 + 人话提示）。
 * 前端据此把没配好用途的智能功能置灰、并给诚实降级提示，避免用户点了才发现用不了。
 *
 * 铁律——探测口径必须与真正调用时**完全一致**（同一逻辑只留一处），否则会出现「探测说能用、真点又报错」的假象：
 *   · 对话推理 = 存在「适配对话用途」的模型（resolveChatDefault，与全系统按用途识别模型同源）——
 *     刻意不用 buildProviders 非空，因为那只光配了张生图模型也算「非空」，会把对话推理误报成已就绪（不诚实）；
 *   · 平面生图 = resolveImageGen 非空（与 /cover、/poster 真调用同源）；
 *   · 语音识别/语音合成/音乐 = modelStore.resolveRole 命中（与各处按用途取模型同源）；
 *   · 视觉理解无独立用途——识图由所选对话模型兼任（/analyze 只下发 buildProviders），故其就绪＝对话推理就绪，
 *     并如实注明「模型若看不懂画面，智能理解自动降级为只按语音/光标」（绝不假装一定能识图）。
 */

export type StudioRoleKey = 'dialogue' | 'vision' | 'asr' | 'voice' | 'image' | 'music';

/** 一个「用途」的就绪情况（供前端灰显与诚实提示；不含任何密钥）。 */
export interface StudioRoleCap {
  key: StudioRoleKey;
  /** 用途中文名（对齐开发计划：对话推理/视觉理解/语音识别/语音合成/平面生图/音乐生成）。 */
  label: string;
  /** 是否已配置可用——如实据模型配置计算。 */
  ready: boolean;
  /** 这个用途在创作台里解锁哪些智能能力（人话，给非专业用户看）。 */
  unlocks: string;
  /** 没配置 / 会降级时的诚实指引（未配置不阻塞基础剪辑与出片）。 */
  hint: string;
  /** 视觉理解由对话模型兼任、无独立用途——据此前端如实标注（非单独去配一项）。 */
  ridesOnDialogue?: boolean;
}

/** 按「智能功能」汇总的可用性（前端直接据此 gate 按钮，不再各自从 roles 推导——同一逻辑只留一处）。 */
export interface StudioFeatureFlags {
  /** 智能封面 / 智能海报 ← 平面生图。 */
  smartCover: boolean;
  /** 智能字幕·从录音识别 ← 语音识别（手动分段字幕不需要它，一直可用）。 */
  smartSubtitle: boolean;
  /** 智能理解（逐帧识图 + 语音对齐）← 对话推理。 */
  smartUnderstand: boolean;
  /** 智能剪辑（对话模型出剪辑清单）← 对话推理；未配置时降级到「光标空闲段 / 剪停顿」。 */
  smartEdit: boolean;
  /** 智能解说配音（第三期）← 语音合成。 */
  narration: boolean;
  /** 智能配乐（第三期）← 音乐生成。 */
  bgm: boolean;
}

export interface StudioCapabilities {
  roles: StudioRoleCap[];
  features: StudioFeatureFlags;
}

/**
 * 探测某用户当前创作台可用的智能能力。纯函数、无副作用（只读模型配置），可单测。
 * @param workspaceKey 与真正调用时一致的属主键（getAuth().workspaceKey）。
 */
export function studioCapabilities(modelStore: ModelStore, workspaceKey: string): StudioCapabilities {
  // 对话推理：只要配了任一「适配对话用途」的模型即算就绪（排除纯生图/语音/音乐等专用模型）。
  const cfg = modelStore.getConfig(workspaceKey);
  const dialogue = !!resolveChatDefault(cfg);
  const image = mediaForTurn(modelStore, workspaceKey).routing().image != null;
  const asr = modelStore.resolveRole(workspaceKey, 'asr') != null;
  const voice = modelStore.resolveRole(workspaceKey, 'voice') != null;
  const music = modelStore.resolveRole(workspaceKey, 'music') != null;

  const roles: StudioRoleCap[] = [
    {
      key: 'dialogue',
      label: '对话推理',
      ready: dialogue,
      unlocks: '智能理解、智能剪辑',
      hint: dialogue
        ? '已就绪：智能理解与智能剪辑用它来做决策。'
        : '去「模型」里配置一个对话大模型（如 DeepSeek、豆包、通义千问），智能理解 / 智能剪辑才能工作；未配置时这两项会置灰，基础剪辑与导出不受影响。',
    },
    {
      key: 'vision',
      label: '视觉理解',
      ready: dialogue,
      ridesOnDialogue: true,
      unlocks: '逐帧识图（智能理解的一部分）',
      hint: dialogue
        ? '识图由所选对话模型兼任：模型支持看图时，智能理解会结合画面内容；不支持时自动降级为只按语音与光标判断，仍能出片。'
        : '识图由对话模型兼任——先配置对话大模型即可；模型若看不懂画面，智能理解会自动降级为只按语音 / 光标判断。',
    },
    {
      key: 'asr',
      label: '语音识别',
      ready: asr,
      unlocks: '从录音自动出字幕',
      hint: asr
        ? '已就绪：可把录音自动转成带时间的字幕。'
        : '去「模型 → 语音识别」配置识别模型（如豆包语音识别），才能把录音自动转成带时间的字幕；未配置时可改用手动分段字幕。',
    },
    {
      key: 'voice',
      label: '语音合成',
      ready: voice,
      unlocks: '智能解说配音（第三期）',
      hint: voice
        ? '已就绪：可用于第三期的智能解说配音。'
        : '去「模型 → 语音合成」配置配音模型，用于第三期的智能解说配音；未配置不影响剪辑与出片。',
    },
    {
      key: 'image',
      label: '平面生图',
      ready: image,
      unlocks: '智能封面、智能海报',
      hint: image
        ? '已就绪：可生成智能封面与智能海报。'
        : '去「模型 → 生图」配置图像模型（如火山方舟 doubao-seedream），才能生成封面 / 海报。',
    },
    {
      key: 'music',
      label: '音乐生成',
      ready: music,
      unlocks: '智能配乐（第三期）',
      hint: music
        ? '已就绪：可用于第三期的智能配乐。'
        : '去「模型 → 音乐」配置音乐模型，用于第三期的智能配乐；未配置不影响剪辑与出片。',
    },
  ];

  const features: StudioFeatureFlags = {
    smartCover: image,
    smartSubtitle: asr,
    smartUnderstand: dialogue,
    smartEdit: dialogue,
    narration: voice,
    bgm: music,
  };

  return { roles, features };
}

/**
 * 把「能力探测」的用途就绪表，压成一键成片编排引擎要的布尔能力图 {对话/视觉/语音识别/语音合成/生图/音乐}。
 * 刻意从**同一份 roles** 派生（studioCapabilities 已按与真正调用一致的口径算好），绝不在这里另立第二套判定——
 * 否则会重演「探测说能用、真点又报错」。缺哪路模型对应位就是 false，引擎据此把那一步诚实跳过（绝不编造）。
 */
export function studioEngineCapabilityMap(caps: StudioCapabilities): Record<StudioRoleKey, boolean> {
  const map: Record<StudioRoleKey, boolean> = {
    dialogue: false,
    vision: false,
    asr: false,
    voice: false,
    image: false,
    music: false,
  };
  for (const role of caps.roles) map[role.key] = role.ready;
  return map;
}
