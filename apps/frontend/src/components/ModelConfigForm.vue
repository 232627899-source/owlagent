<script setup lang="ts">
import { onEnter, onEscape } from '../utils/panelStack';
import { ui } from '../i18n/ui';
import { importChoice, planImport } from '../utils/modelImport';
import { hasRoleModel, pickRoleModel } from '../utils/modelkinds';
import { ref, shallowRef, computed, watch, onBeforeUnmount } from 'vue';
import ModelNameField from './models/ModelNameField.vue';
import ImportChoices from './models/ImportChoices.vue';
import { describePurpose, modelPurposes, type Purpose } from '../utils/modelFilter';
import { apiPost } from '../api/client';
import { relayMediaIds, RELAY_CHAT_IDS } from '../data/relayCatalog';
import {
  ZERO_TOKEN_BASE_URL, ZERO_TOKEN_DOCS_URL, ZERO_TOKEN_REGISTER_URL, ZERO_TOKEN_GROUP_LABELS,
  zeroTokenDefaults, zeroTokenGroupModels, zeroTokenModelIds, zeroTokenProviderName,
  zeroTokenScopes, type ZeroTokenScope,
} from '../data/zeroTokenCatalog';

/** category：从哪个用途标签点"添加X模型"进来的——据此只列能干 X 的服务商，并把所配模型自动归到该用途。 */
const props = defineProps<{ category?: Purpose; workspace?: string; revision?: string; configured?: boolean; onboarding?: boolean }>();
const emit = defineEmits<{
  (e: 'saved', warning?: string): void; (e: 'imported'): void; (e: 'busy', active: boolean): void;
  (e: 'conflict'): void; (e: 'again'): void;
}>();

// 用途识别（与 ModelManager 同口径）。
const CAT_LABEL: Record<string, string> = {
  chat: '对话',
  coding: '编程',
  translate: '翻译',
  image: '生图',
  video: '视频',
  threed: '3D',
  voice: '语音合成',
  asr: '语音识别',
  music: '音乐生成',
  embedding: '向量',
};
const catLabel = computed(() => (props.category ? ui(CAT_LABEL[props.category] || '') : ''));

// 多模态走「OpenAI 兼容」手动添加时，默认与提示要按用途给——绝不能沿用对话模型的 gpt-4o-mini，
// 否则用户在「生图/视频/声音」标签下照着填出来的还是个对话模型，根本配不出多模态模型（用户反馈的体验断点）。
// 各能力的接入端点与模型 ID 都和对话模型不同（生图 /images/generations、语音 /audio/speech …）。
const CAT_OPENAI_DEFAULTS: Record<string, { model: string; examples: string; note: string }> = {
  image: {
    model: 'gpt-image-1',
    examples: 'gpt-image-1、dall-e-3',
    note: '接入地址只填到基地址（如 …/v1）即可，系统画图时会自动补 /images/generations；模型 ID 与对话模型不同',
  },
  video: {
    model: '',
    examples: '如 sora 等视频模型 ID',
    note: '视频模型与对话模型不同，请填你所用服务的视频模型 ID 与接入地址',
  },
  voice: {
    model: 'gpt-4o-mini-tts',
    examples: 'gpt-4o-mini-tts、tts-1、tts-1-hd',
    note: '接入地址只填到基地址（如 …/v1）即可，系统合成时会自动补 /audio/speech；模型 ID 与对话模型不同',
  },
  music: {
    model: '',
    examples: '你所用音乐服务的模型 ID',
    note: 'OpenAI 暂无音乐生成模型，请填你所用兼容服务的接入地址与音乐模型 ID',
  },
  embedding: {
    model: '',
    examples: 'text-embedding-3-large、bge-large-zh、doubao-embedding 等',
    note: '向量(嵌入)模型与对话模型不同，接入地址只填到基地址（如 …/v1）即可，系统需要算向量时会自动补 /embeddings',
  },
};
// 当前选中的是「通用 OpenAI 兼容」式手填（非锁定、无内置模型清单）。
function isGenericCompat(p: Preset | null): boolean {
  return !!p && p.type === 'openai-compatible' && !p.lockConfig && !(p.presetModels || []).length;
}

interface Preset {
  key: string;
  name: string;
  desc: string;
  kind: 'apikey' | 'ark';
  type?: 'openai-compatible' | 'ollama';
  baseURL?: string;
  defaultModel?: string;
  /** 预置模型清单（如火山方舟一站式：对话+生图一起带上）；选中预设即填入，省去手动加。 */
  presetModels?: string[];
  keyHint?: string;
  /** 领 API Key 的官网地址（用户 2026-07-03：每家服务商都把获取 Key 的网址放上去、做成一眼可点的链接、新标签页打开）。
   *  只放有明确官方领 Key 页的厂商；Ollama 本地免 Key、通用兼容没有固定官网——如实不放。 */
  keyUrl?: string;
  needKey?: boolean;
  /** 锁定配置：接入地址与模型清单已由系统按官方套餐配好，表单只露 API Key，免得用户改错（用户：万一改错了呢）。 */
  lockConfig?: boolean;
  /** 官方一键预置的默认用途模型：填好密钥保存即把这些用途一次配好、选中即用（用户：填好密钥后对话/编程默认 glm-5.1、生图默认 seedream）。 */
  presetDefaults?: { chat?: string; coding?: string; image?: string; video?: string; threed?: string; voice?: string; asr?: string; music?: string };
}

const presets: Preset[] = [
  {
    key: 'deepseek',
    name: 'DeepSeek',
    desc: '对话与编程 · 国内直连',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-v4-pro',
    // 用户 2026-07-03：像火山方舟一样，只填一个密钥就把对话/编程配好。
    // 按 DeepSeek 官方 API 文档（2026-07 现行）用 V4 正式模型 ID：
    //   · deepseek-v4-pro＝旗舰（对话/编程最强，默认用它）；deepseek-v4-flash＝更快更省（含思考/非思考两模式）。
    //   （旧名 deepseek-chat / deepseek-reasoner 官方将于 2026-07-24 下线，故不再预置、免得配了很快失效。）
    // DeepSeek 是纯文本大模型、不提供生图/视频/语音/音乐，故只配对话与编程两用途（如实不虚配）。
    presetModels: ['deepseek-v4-pro', 'deepseek-v4-flash'],
    presetDefaults: { chat: 'deepseek-v4-pro', coding: 'deepseek-v4-pro' },
    keyUrl: 'https://platform.deepseek.com/api_keys',
    needKey: true,
    lockConfig: true, // 接入地址与模型清单系统已按官方文档配好，只让用户粘密钥，免得改错
  },
  {
    key: 'qwen',
    name: '通义千问',
    desc: '阿里云百炼 · 对话与编程',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    // 用户 2026-07-03：像火山方舟一样，只填一个密钥就把对话/编程配好。
    // 取百炼 OpenAI 兼容口的通义千问旗舰稳定别名（长期有效、始终指向最新稳定快照）：
    //   · qwen-max＝能力最强（默认编程）；qwen-plus＝均衡（默认对话）；qwen-turbo＝快而省。
    // 通义的生图/视频/语音在百炼是另一套独立接口、非本 OpenAI 兼容口，且无现成密钥核对，
    //   故此处稳妥只配对话与编程两用途（如实不虚配，不写没把握的模型 ID）。
    presetModels: ['qwen-max', 'qwen-plus', 'qwen-turbo'],
    presetDefaults: { chat: 'qwen-plus', coding: 'qwen-max' },
    keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key',
    needKey: true,
    lockConfig: true, // 接入地址与模型清单系统已按官方文档配好，只让用户粘密钥，免得改错
  },
  {
    key: 'kimi',
    name: 'Kimi · 月之暗面',
    desc: 'Kimi Code 编程套餐',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://api.kimi.com/coding/v1',
    defaultModel: 'k3',
    // 用户 2026-08-16：按 Kimi Code 官方文档（kimi.com/code/docs/kimi-code/models.html）一键配置。
    //   官方 Model ID：k3＝最强旗舰（1M 上下文·默认对话）；k3-256k＝256k 版本；
    //   kimi-for-coding＝K2.7 Code 编程专款（默认编程）；kimi-for-coding-highspeed＝高速版。
    //   端点用官方 OpenAI 兼容口 https://api.kimi.com/coding/v1（国内直连、不走代理白名单）。
    presetModels: ['k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed'],
    presetDefaults: { chat: 'k3', coding: 'kimi-for-coding' },
    keyHint: '在 Kimi Code 控制台创建 API Key（kimi.com/code/console）',
    keyUrl: 'https://www.kimi.com/code/console',
    needKey: true,
    lockConfig: true, // 接入地址与模型清单按官方文档配好，只让用户粘密钥，免得改错
  },
  {
    key: 'zhipu',
    name: '智谱 GLM Coding Plan',
    desc: '智谱编程套餐',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
    defaultModel: 'glm-5.2',
    // 用户 2026-08-16：他买的是 GLM Coding Plan（编程套餐）——套餐密钥必须走**专属 Coding 端点**
    //   /api/coding/paas/v4（官方接入文档 docs.bigmodel.cn/cn/coding-plan/tool/*：「请确保配置的模型提供商
    //   端点为 Coding 端点」）。真机踩坑实录：套餐密钥打到标准端点 /api/paas/v4 会报 429「余额不足或无可用
    //   资源包」（那条端点按量计费、套餐额度在那边不算数）——故本卡锁死 Coding 端点。
    //   套餐内模型按官方文档现行口径：GLM-5.2（旗舰·默认对话/编程）、GLM-5-Turbo（更快）、GLM-4.7；
    //   官方明示「请勿选择其它模型（Flash/FlashX 等）以免造成扣费」，故只列这三款。
    presetModels: ['glm-5.2', 'glm-5-turbo', 'glm-4.7'],
    presetDefaults: { chat: 'glm-5.2', coding: 'glm-5.2' },
    keyHint: '在智谱开放平台「编程套餐 > 套餐概览」新建 API Key（注意与平台其他 Key 不通用）',
    keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    needKey: true,
    lockConfig: true,
  },
  {
    key: 'volces',
    // 用户 2026-08-15 改名「火山方舟月订Plan」：与「⚡ 方舟一键配置」区分开——这边是**月订套餐(plan)地址**
    //   ＋系统预置清单的锁定式配置（走 /api/plan/v3 订阅额度）；那边是自动拉取账号实有模型的按量 API。
    name: '火山方舟月订Plan',
    desc: '月订套餐 · 对话、编程、生图、视频、3D、语音',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    defaultModel: 'glm-5.2',
    // 选「火山方舟」填一个 Key 即把截图里「能用这个 ark 密钥跑」的整套模型一次配齐（用户「全部自动配置好」）。
    // 2026-06-26 按用户截图更新模型 ID：glm-5.1→glm-5.2、新增 kimi-k2.7-code；
    //   下架 deepseek-v3.2、doubao-seedance-2.0/2.0-fast（套餐已不在列，避免配了报 UnsupportedModel）。
    // 【2026-07-08 语音归队·一把方舟密钥配到底】用户明确：生图/视频/语音都是这一把火山方舟密钥一次配好、无需单独配。
    //   火山「语音」（豆包 seed-tts/seed-asr）虽在另一台主机 openspeech.bytedance.com 上、鉴权头也叫 X-Api-Key，
    //   但官方文档给的就是同一套「计划(plan)」体系的单密钥——引擎 volcvoice.py 认到火山地址即把语音流量内部改打
    //   openspeech，用的还是这把方舟密钥当 X-Api-Key。故语音合成/识别一并进本预设的默认用途，跟着密钥一次配好。
    //   （若某账号点朗读/识别报 401，多半是这个方舟套餐还没包含「豆包语音」，到方舟控制台确认套餐含语音即可，不是换另一把钥匙。）
    // 状态如实标注（不假装能用）：
    //   · 向量 doubao-embedding-vision：接口可用，但知识库检索默认走「内置本地中文向量」(数据不出本机·零额度·维度不一致不可混用)，远程向量需重建知识库+数据上传火山，故默认不切。
    //   · 视频 doubao-seedance-1.5-pro：可渲出 .mp4，但视频生成管线本身 Phase3 接入中。
    presetModels: [
      'deepseek-v4-pro', 'deepseek-v4-flash',
      'doubao-seed-2.0-pro', 'doubao-seed-2.0-lite', 'doubao-seed-2.0-mini', 'doubao-seed-2.0-code',
      'glm-5.2', 'kimi-k2.7-code', 'kimi-k2.6', 'minimax-m3', 'minimax-m2.7', 'ark-code-latest',
      'doubao-seedream-5.0-lite',
      'doubao-seedance-1.5-pro',
      // 生3D（用户 2026-07-10）：与生图/视频共用这把火山方舟密钥、同一条异步 contents/generations/tasks 端点。
      //   只放火山方舟已上线、经官方文档核实的「豆包 Seed3D 1.0」（图生3D：先有一张图再建模）；
      //   不预列未经证实的 3D 模型 ID（净室不编造，避免选了报「模型不存在」）。
      'doubao-seed3d-1-0-250928',
      'doubao-seed-tts-2.0', 'doubao-seed-asr-2.0',
      'doubao-embedding-vision',
    ],
    // 填好密钥保存即把默认用途一次配好（用户指定·一把密钥配到底）：对话/编程＝glm-5.2、生图＝seedream-5.0-lite、
    // 视频＝seedance-1.5-pro、3D＝doubao-seed3d、语音合成＝seed-tts-2.0、语音识别＝seed-asr-2.0（语音由引擎内部改打 openspeech、复用这把密钥）。
    presetDefaults: { chat: 'glm-5.2', coding: 'glm-5.2', image: 'doubao-seedream-5.0-lite', video: 'doubao-seedance-1.5-pro', threed: 'doubao-seed3d-1-0-250928', voice: 'doubao-seed-tts-2.0', asr: 'doubao-seed-asr-2.0' },
    keyHint: '在火山方舟控制台开通 agent plan、获取专属 API Key（注意用 /api/plan/v3，别用 /api/v3 会额外收费）',
    keyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    needKey: true,
    lockConfig: true, // 接入地址(/api/plan/v3)与整套模型清单系统已配好，只让用户粘密钥，免得改错
  },
  {
    // ⚡ 方舟一键配置（用户 2026-08-15：把一键配置放进「添加模型」页，替换原「火山语音·豆包」备用卡）。
    //   贴一把火山方舟 API 密钥 → 后端真调方舟 /models 拉取你账号下的全部在架模型 → 按能力自动归类并各选最新型号，
    //   一次配齐 对话/编程/生图/视频/3D/语音识别/语音合成（只补空缺、不动你已指定的选择）。
    //   与上面「火山方舟」预设的分工：那边是「套餐(plan)地址＋系统预置清单」的锁定式配置；这边是「自动拉取你账号实有模型」的活清单。
    //   （原「火山语音·豆包」备用卡退役：语音已随方舟密钥自动配好、无需单列；确实只有语音控制台 App ID:Access Token
    //    旧凭据的少数用户，可走「自定义语音模型」（OpenAI 兼容）手填 openspeech 地址，引擎 volcvoice 照样接管。）
    key: 'arksetup',
    name: '火山方舟一键配置',
    desc: '按账号可用模型自动配置多种用途',
    kind: 'ark',
  },
  {
    key: 'minimax',
    name: 'MiniMax · 海螺',
    desc: '生图、视频、语音和音乐',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://api.minimaxi.com/v1',
    defaultModel: 'image-01',
    // 多模态接口的型号不一定出现在对话清单中，音乐权限需另行确认。
    presetModels: [
      'image-01', // 生图
      'MiniMax-Hailuo-2.3', 'MiniMax-Hailuo-02', // 视频（海螺）
      'speech-2.6-hd', 'speech-2.6-turbo', 'speech-02-hd', // 语音合成（TTS）
      'music-3.0', 'music-2.6', // 音乐生成
    ],
    presetDefaults: { image: 'image-01', video: 'MiniMax-Hailuo-2.3', voice: 'speech-2.6-hd' },
    keyHint: '在 MiniMax 开放平台获取 API Key。音乐等功能以账号开通权限为准。',
    keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    needKey: true,
    lockConfig: true, // 接入地址与多模态模型清单系统已配好，只让用户粘密钥
  },
  {
    key: 'relay',
    name: '灵刻大模型',
    desc: '对话、编程、生图、视频、语音和音乐',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://api.lk888.ai/v1',
    defaultModel: 'gpt-5.5',
    // 用户 2026-07-03：新增「中转站」服务商——像火山方舟一样，只填一个密钥就把各类型大模型一次配齐。
    // 平台＝灵刻聚合站（api.lk888.ai 主 / api.lk666.ai 备，同一家；引擎媒体协议 lingke 适配器早已接通）。
    // 保留历史默认项，再合并 2026-12-12 的平台开放 API 目录。下列实测说明仅适用于列出的旧型号。
    //   · 对话/编程走标准 /chat/completions（gpt-5.5、glm-5.2、豆包 2.1 Pro 均真跑出字）；
    //   · claude / gemini 系：文档标注它们原生是另两套协议（Anthropic Messages / generateContent），
    //     但实测平台给它们也做了 OpenAI 兼容包装——opus-4-8/4-7、sonnet-4-6、haiku-4-5、gemini-3.1-pro、
    //     gemini-3.5-flash 走 /chat/completions 非流式＋流式全部真跑出字（用户 2026-07-03 追问后实测放行）；
    //   · 生图/视频/语音/音乐走平台统一媒体协议（引擎按域名自动分路；gpt-image-2 真出图、doubao-tts-2.0 真出声）。
    // 媒体清单统一取自 relayCatalog，与 ModelManager 的分类同一份数据。
    presetModels: [...new Set([
      // 对话/编程（OpenAI 协议）
      'gpt-5.5', 'gpt-5.4', 'doubao-seed-2-1-pro-260628', 'glm-5.2', 'qwen3.7-max',
      'kimi-k2.6', 'deepseek-v4-pro', 'grok-4.3',
      // 对话/编程（claude / gemini 系·经平台 OpenAI 兼容包装·均实测出字）
      'claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001',
      'gemini-3.1-pro-preview', 'gemini-3.5-flash',
      ...RELAY_CHAT_IDS,
      // 生图 / 视频 / 语音 / 音乐
      ...relayMediaIds(),
    ])],
    // 填好密钥保存即把六个用途一次配好（选中即用）：对话/编程＝gpt-5.5、生图＝gpt-image-2、
    // 视频＝sora-2、语音＝doubao-tts-2.0、音乐＝suno-v4.5。
    presetDefaults: { chat: 'gpt-5.5', coding: 'gpt-5.5', image: 'gpt-image-2', video: 'sora-2', voice: 'doubao-tts-2.0', music: 'suno-v4.5' },
    keyHint: '在 git.lk666.ai 注册获取 API Key（一个密钥全部类型通用 · 按算力计费）',
    keyUrl: 'https://git.lk666.ai/',
    needKey: true,
    lockConfig: true, // 接入地址与模型清单系统已按官方文档配好，只让用户粘密钥，免得改错
  },
  {
    key: 'zerotoken',
    name: '零词元大模型',
    desc: '按密钥分组选择模型和用途',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: ZERO_TOKEN_BASE_URL,
    defaultModel: '',
    presetModels: zeroTokenModelIds(),
    keyHint: '按零词元文档创建 API Key；可用模型由密钥分组决定',
    keyUrl: ZERO_TOKEN_REGISTER_URL,
    needKey: true,
    lockConfig: true,
  },
  {
    key: 'openai',
    name: 'OpenAI 兼容',
    desc: '自填接入地址、密钥和模型 ID',
    kind: 'apikey',
    type: 'openai-compatible',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    keyHint: '填入你的密钥与接入地址',
    needKey: true,
  },
  {
    key: 'ollama',
    name: '本地 Ollama',
    desc: '使用本机模型，无需密钥',
    kind: 'apikey',
    type: 'ollama',
    baseURL: 'http://localhost:11434',
    defaultModel: '',
    keyHint: '本地运行，无需 API Key',
    needKey: false,
  },
];

/** 该预设能否用于某用途：对话/编程任意服务商都行；生图要图像能力；视频/语音目前主要火山方舟/自定义。 */
function presetFits(p: Preset, role: Purpose): boolean {
  if (p.kind === 'ark') return true;
  if (isGenericCompat(p)) return !['threed', 'asr'].includes(role);
  if (p.type === 'ollama') return ['chat', 'coding', 'translate'].includes(role);
  return !!pickRoleModel({ type: p.type || 'openai-compatible', baseURL: p.baseURL, models: p.presetModels || [] }, role);
}
const providerQuery = ref('');
const search = ref<HTMLInputElement>();
const cards = ref<HTMLElement>();
const heading = ref<HTMLElement>();
const visiblePresets = computed(() => {
  const list = props.category ? presets.filter((p) => presetFits(p, props.category!)) : presets;
  const q = providerQuery.value.trim().toLowerCase();
  // 展示名称随语言切换，保存时仍使用服务商原名。切换后同一搜索条件应继续命中。
  return q ? list.filter(p => [p.key, p.name, p.desc, presetName(p), presetDesc(p)].join(' ').toLowerCase().includes(q)) : list;
});
function clearQuery() {
  providerQuery.value = '';
  search.value?.focus();
}

// 多模态用途里，通用「OpenAI 兼容」这张卡要按用途改名成「自定义生图/视频/语音/音乐模型」——
// 否则用户会以为多模态也走 OpenAI 那套接口而误填（用户 2026-06-26：其他多模态不该出现 OpenAI 兼容、应是自定义X的选项）。
// 对话/编程仍叫「OpenAI 兼容」（那两类绝大多数厂商确实兼容 /chat/completions）。
function isCustomMedia(p: Preset): boolean {
  return p.key === 'openai' && !!props.category && !!CAT_OPENAI_DEFAULTS[props.category];
}
function presetName(p: Preset): string {
  return isCustomMedia(p) ? ui('自定义{0}模型', [catLabel.value]) : ui(p.name);
}
function presetDesc(p: Preset): string {
  return isCustomMedia(p)
    ? ui('手动填接入地址与模型 ID · 适配各家{0}接口', [catLabel.value])
    : ui(p.desc);
}
// 表单标题用同一套改名（进了「自定义生图模型」表单，标题就别再写 OpenAI 兼容）。
const headerName = computed(() => selected.value?.key === 'zerotoken' && discoveredModels.value.length
  ? ui('零词元大模型-{0}', [ui(ZERO_TOKEN_GROUP_LABELS[zeroGroup.value])])
  : (selected.value ? presetName(selected.value) : ''));

/** 取领 Key 官网的域名做链接文案——一眼看出点开去的是哪家官网（完整地址挂在 title 悬停可见）。 */
function keyUrlHost(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
}

const selected = ref<Preset | null>(null);
watch(selected, (p, previous) => {
  if (!props.onboarding) return;
  // 列表和表单相互替换时，键盘焦点跟着走。触屏上不主动弹出输入法。
  const target = p ? heading.value : cards.value?.querySelector<HTMLButtonElement>('[data-provider="' + previous?.key + '"]');
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: p ? 'center' : 'nearest', behavior: 'instant' });
}, { flush: 'post' });
const discoveredModels = ref<string[]>([]);
const zeroGroup = ref<ZeroTokenScope>('all');
const zeroGroupOptions = computed(() => {
  const labels: Record<ZeroTokenScope, string> = {
    all: ui('全部可用'), claude: 'Claude', openai: 'OpenAI', cn: ui('国产模型'),
    google: 'Google', grok: 'Grok', auto: ui('智能路由'), other: ui('其他模型'),
  };
  return zeroTokenScopes(discoveredModels.value).map(value => ({ value, label: labels[value] }));
});
const activePresetDefaults = computed(() => selected.value?.key === 'zerotoken'
  ? zeroTokenDefaults(models.value, zeroGroup.value)
  : selected.value?.presetDefaults);

// 多模态手填的引导语：进了「生图/视频/声音」标签又选「OpenAI 兼容」时，提醒接入地址/模型 ID 与对话模型不同。
const catGuide = computed(() => {
  const c = props.category;
  if (!c || !isGenericCompat(selected.value)) return '';
  const d = CAT_OPENAI_DEFAULTS[c];
  if (!d) return '';
  return ui('{0}模型的接入地址与模型 ID 和对话模型不一样：{1}。常见：{2}。', [catLabel.value, ui(d.note), ui(d.examples)]);
});
// 模型输入框的占位提示：多模态手填时给该用途的示例 ID，而非对话模型默认值。
const modelPlaceholder = computed(() => {
  const c = props.category;
  if (c && CAT_OPENAI_DEFAULTS[c] && isGenericCompat(selected.value)) return ui(CAT_OPENAI_DEFAULTS[c].examples);
  return selected.value?.defaultModel || '';
});
// 用户在「OpenAI 兼容」里手填了某些「不是 OpenAI 协议」的多模态厂商地址 → 提醒改用其专属预设，
// 否则地址/模型/协议对不上，配了也用不了（用户真机踩坑：拿 OpenAI 兼容填 MiniMax 地址画不出图）。
const vendorHint = computed(() => {
  if (!isGenericCompat(selected.value)) return '';
  const u = baseURL.value || '';
  if (/minimaxi\.com|minimax\.io/i.test(u))
    return ui('MiniMax（海螺）是自家协议，不是 OpenAI 风格——请点「返回」改用「MiniMax · 海螺」预设：一个密钥即配齐生图/视频/语音/音乐，无需手填接口地址与模型 ID。');
  if (/volces\.com/i.test(u))
    return ui('火山方舟是自家协议——请点「返回」改用「火山方舟月订Plan」（月订套餐）或「火山方舟一键配置」（按量 API·自动拉取你的模型）：一个密钥配齐，无需手填地址与模型。');
  return '';
});

// —— API Key 表单状态 ——
const baseURL = ref('');
const apiKey = ref('');
const showKey = ref(false); // 显示/隐藏密钥：API Key 又长又是粘贴来的，能核对一眼、少配错（配错＝AI 用不了）
const chosenModel = ref('');
const models = ref<string[]>([]);
const included = shallowRef(new Set<string>());
// 仅在用户调整勾选时留一份初始选择。测试连通后自动推荐的型号不算手动修改。
const originalChoice = shallowRef<{ ids: Set<string>; model: string }>();
const assignDefaults = ref(!props.configured);
const preferredByUser = ref(false);
const includeOffline = ref(false);
const presetOnly = computed(() => {
  if (!discoveredModels.value.length || !selected.value?.lockConfig || selected.value.key === 'zerotoken') return [];
  const listed = new Set(discoveredModels.value);
  return (selected.value.presetModels || []).filter(id => !listed.has(id));
});
function chooseFor(list: string[]) {
  const p = selected.value;
  const role = props.category || 'chat';
  return importChoice({ type: p?.type || 'openai-compatible', baseURL: baseURL.value, models: list },
    role, activePresetDefaults.value?.[role as keyof NonNullable<Preset['presetDefaults']>] || p?.defaultModel)
    || (p?.key === 'zerotoken' ? '' : list[0] || '');
}
watch(models, list => { included.value = new Set(list); }, { flush: 'sync' });
function setIncluded(ids: Set<string>) {
  // 筛选、排序和勾选顺序都不能改写服务商的回退顺序。首选只通过“设为首选”调整。
  const ordered = new Set(models.value.filter(id => ids.has(id)));
  included.value = ordered;
  if (!ordered.has(chosenModel.value) && (models.value.includes(chosenModel.value) || !preferredByUser.value)) {
    preferredByUser.value = false;
    chosenModel.value = chooseFor([...ordered]);
  }
}
// 只保存用户手动改过的勾选。切换分组后不重选用户已取消的型号，也不把隐藏的分组带入保存。
let zeroIncluded: Set<string> | undefined;
let zeroPreferred = '';
function rememberZeroChoices() {
  if (selected.value?.key !== 'zerotoken') return;
  zeroIncluded ??= new Set(discoveredModels.value);
  for (const id of models.value) {
    if (included.value.has(id)) zeroIncluded.add(id);
    else zeroIncluded.delete(id);
  }
  if (!zeroIncluded.has(zeroPreferred)) zeroPreferred = '';
}
function editIncluded(ids: Set<string>) {
  if (props.onboarding) originalChoice.value ??= { ids: included.value, model: chosenModel.value };
  setIncluded(ids);
  rememberZeroChoices();
}
function prefer(id: string) {
  if (selected.value?.key === 'zerotoken') {
    if (!models.value.includes(id)) return;
    zeroPreferred = id;
  }
  preferredByUser.value = !!id.trim();
  chosenModel.value = id;
  if (models.value.includes(id) && !included.value.has(id)) {
    setIncluded(new Set([...included.value, id]));
    rememberZeroChoices();
  }
}
const canChoose = computed(() => !!models.value.length && (selected.value?.key !== 'zerotoken' || !!discoveredModels.value.length));
const importList = computed(() => {
  const ids = new Set(included.value);
  const custom = chosenModel.value.trim();
  if (custom && !selected.value?.lockConfig && !models.value.includes(custom)) ids.add(custom);
  return [...ids].filter(Boolean);
});
const zeroNotices = computed(() => {
  if (selected.value?.key !== 'zerotoken') return [];
  const roles = new Set(importList.value.flatMap(id => modelPurposes(id, 'openai-compatible', ZERO_TOKEN_BASE_URL)));
  const notes: string[] = [];
  if (roles.has('image')) notes.push(ui('图片生成和编辑接口仅向 OpenAI、Grok 平台分组开放。'));
  if (roles.has('embedding')) notes.push(ui('向量接口仅向 OpenAI 平台分组开放，建议单独测试向量输出。'));
  if (roles.has('video') || roles.has('threed') || roles.has('voice') || roles.has('music') || roles.has('asr')) {
    notes.push(ui('视频、3D 和音频需要专用接口，请确认密钥已开通对应权限。'));
  }
  return notes;
});

const planned = computed(() => planImport({
  models: importList.value, type: selected.value?.type || 'openai-compatible', baseURL: baseURL.value,
}, chosenModel.value.trim(), props.category, activePresetDefaults.value, !!props.configured));
const planRows = computed(() => Object.entries(planned.value).map(([role, id]) => ({ role, id, label: ui(CAT_LABEL[role]) })));
const missingChat = computed(() => props.onboarding && !props.configured && importList.value.length > 0 &&
  !pickRoleModel({ type: selected.value?.type || 'openai-compatible', baseURL: baseURL.value, models: importList.value }, 'chat'));

function toggleOffline() {
  const keep = new Set(included.value);
  includeOffline.value = !includeOffline.value;
  models.value = includeOffline.value ? [...discoveredModels.value, ...presetOnly.value] : [...discoveredModels.value];
  setIncluded(keep);
}

function resetConnection() {
  error.value = okMsg.value = '';
  if (selected.value?.key === 'zerotoken') {
    clearZeroResults();
    return;
  }
  if (discoveredModels.value.length) {
    originalChoice.value = undefined;
    const fromList = models.value.includes(chosenModel.value);
    includeOffline.value = false;
    discoveredModels.value = [];
    models.value = selected.value?.presetModels ? [...selected.value.presetModels] : [];
    if (fromList) {
      preferredByUser.value = false;
      chosenModel.value = chooseFor(models.value);
    }
  }
}
// T113 上下文窗口（token·可不填）：只对「对话/编程」两类有意义（媒体类不跑主循环、不做上下文压缩）。
// 空＝保存时不带该键＝后端分毫不动已存值；填了就按它换算压缩阈值（1M 模型别再按 8 万字裁）。
const contextWindow = ref('');
// T112 单次最大输出（token·可不填）：只对「对话/编程」两类有意义，且**只对能收这个参数的通道**下发。
// 空＝保存时不带该键＝后端分毫不动已存值；填了也绝不丢字——写到上限引擎会自动接着写完。
const maxOut = ref('');
const showContextWindow = computed(
  () => !!selected.value && !selected.value.lockConfig && (!props.category || props.category === 'chat' || props.category === 'coding' || props.category === 'translate'),
);
const testing = ref(false);
const saving = ref(false);
// 本地提示保留词条和参数，渲染时随语言切换。远端返回的原文始终按原样展示。
function notice(source: string, values?: readonly unknown[]) { return { source, values }; }
type FormNotice = string | ReturnType<typeof notice>;
function noticeText(value: FormNotice) {
  return typeof value === 'string' ? value : ui(value.source, value.values);
}
const error = shallowRef<FormNotice>('');
const okMsg = shallowRef<FormNotice>('');

// —— ⚡ 方舟一键配置状态 ——（用户 2026-08-15：从模型管理头部挪进「添加模型」页，替换原「火山语音·豆包」备用卡）
const arkKey = ref('');
const arkBusy = ref(false);
const arkErr = shallowRef<FormNotice>('');
const arkResult = ref<{ modelCount: number; addedCount: number; chatCount: number; assigned: Record<string, string>; embedCount: number } | null>(null);
// 测试连通（用户 2026-08-15「火山方舟一键配置也要有测试连通的功能」）：先验证这把密钥真能用，再决定是否一键配置。
const arkTesting = ref(false);
const arkTestMsg = shallowRef<FormNotice>('');
watch([testing, saving, arkBusy, arkTesting], states => emit('busy', states.some(Boolean)), { flush: 'sync' });

// 连通测试不写配置，可以随时停止。保存请求仍须等待服务器确认。
let pendingTest: AbortController | undefined;
function startTest() {
  const controller = new AbortController();
  pendingTest = controller;
  const signal = typeof AbortSignal.any === 'function'
    ? AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]) : undefined;
  return { controller, signal };
}
function stopTest() {
  pendingTest?.abort();
  pendingTest = undefined;
  testing.value = arkTesting.value = false;
}
onBeforeUnmount(stopTest);

async function runArkTest() {
  if (arkTesting.value || arkBusy.value) return;
  const key = arkKey.value.trim();
  if (!key) {
    arkTestMsg.value = '';
    arkErr.value = notice('请把火山方舟的 API 密钥填上（ark- 开头那串，控制台「API Key」页创建）');
    return;
  }
  arkTesting.value = true;
  const { controller, signal } = startTest();
  arkTestMsg.value = '';
  arkErr.value = '';
  try {
    const r = await apiPost<{ ok?: boolean; error?: string; modelCount?: number; chatCount?: number }>(
      '/api/models/providers/ark-test',
      { apiKey: key },
      { signal },
    );
    if (controller.signal.aborted) return;
    if (!r.ok) {
      arkErr.value = r.error || notice('测试没通过，请核对密钥后重试');
    } else {
      arkTestMsg.value = notice('已读取 {0} 个型号，其中对话类 {1} 个。', [r.modelCount || 0, r.chatCount || 0]);
    }
  } catch (e) {
    if (!controller.signal.aborted) arkErr.value = (e as Error).message || notice('测试没通过，稍后再试');
  } finally {
    if (pendingTest === controller) stopTest();
  }
}
const ARK_ROLE_LABEL: Record<string, string> = {
  chat: '对话', coding: '编程', image: '生图', video: '视频', threed: '3D', voice: '语音合成', asr: '语音识别', music: '音乐',
};
const ARK_KEY_URL = 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey';
async function runArk() {
  if (arkBusy.value || arkTesting.value) return;
  const key = arkKey.value.trim();
  if (!key) {
    arkErr.value = notice('请把火山方舟的 API 密钥填上（ark- 开头那串，控制台「API Key」页创建）');
    return;
  }
  arkBusy.value = true;
  arkErr.value = '';
  arkTestMsg.value = '';
  arkResult.value = null;
  try {
    const r = await apiPost<{
      ok?: boolean;
      error?: string;
      modelCount?: number;
      addedCount?: number;
      chatCount?: number;
      assigned?: Record<string, string>;
      embedCount?: number;
    }>('/api/models/providers/ark-autosetup', {
      workspace: props.workspace, apiKey: key,
      inventory: props.revision ? { workspace: props.workspace, revision: props.revision } : undefined,
    });
    if (!r.ok) {
      arkErr.value = r.error || notice('配置没成功，请核对密钥后重试');
    } else {
      arkResult.value = {
        modelCount: r.modelCount || 0,
        addedCount: r.addedCount ?? r.modelCount ?? 0,
        chatCount: r.chatCount || 0,
        assigned: r.assigned || {},
        embedCount: r.embedCount || 0,
      };
      emit('imported');
      arkKey.value = ''; // 用完即清，密钥不留输入框
    }
  } catch (e) {
    arkErr.value = (e as Error).message || notice('配置没成功，稍后再试');
    if ((e as { status?: number }).status === 409) emit('conflict');
  } finally {
    arkBusy.value = false;
  }
}

function choose(p: Preset) {
  showKey.value = false;
  error.value = '';
  okMsg.value = '';
  assignDefaults.value = !props.configured;
  originalChoice.value = undefined;
  selected.value = p;
  preferredByUser.value = includeOffline.value = false;
  discoveredModels.value = [];
  if (p.kind === 'ark') {
    // 方舟一键配置：专属视图（贴密钥→测试连通/一键配置→回执），不走通用 API Key 表单。
    arkKey.value = '';
    arkErr.value = '';
    arkTestMsg.value = '';
    arkResult.value = null;
    return;
  }
  baseURL.value = p.baseURL || '';
  apiKey.value = '';
  contextWindow.value = '';
  maxOut.value = '';
  if (p.key === 'zerotoken') {
    clearZeroResults();
    return;
  }
  models.value = p.presetModels ? [...p.presetModels] : [];
  const role = props.category;
  chosenModel.value = isGenericCompat(p) && role && CAT_OPENAI_DEFAULTS[role] ? CAT_OPENAI_DEFAULTS[role].model
    : models.value.length ? chooseFor(models.value) : p.defaultModel || '';
}

function clearZeroResults() {
  originalChoice.value = undefined;
  zeroGroup.value = 'all';
  zeroIncluded = undefined;
  zeroPreferred = '';
  preferredByUser.value = includeOffline.value = false;
  discoveredModels.value = [];
  models.value = [];
  chosenModel.value = '';
}

function showZeroModels(group: ZeroTokenScope) {
  zeroGroup.value = group;
  models.value = zeroTokenGroupModels(discoveredModels.value, group);
  if (zeroIncluded) included.value = new Set(models.value.filter(id => zeroIncluded!.has(id)));
  preferredByUser.value = !!zeroPreferred && included.value.has(zeroPreferred);
  chosenModel.value = preferredByUser.value ? zeroPreferred : chooseFor([...included.value]);
}

function setZeroGroup(group: ZeroTokenScope) {
  if (group === zeroGroup.value || testing.value || saving.value) return;
  showZeroModels(group);
  error.value = '';
  okMsg.value = '';
}

const hasChanges = computed(() => {
  const p = selected.value;
  if (!props.onboarding || !p || arkResult.value) return false;
  if (p.kind === 'ark') return !!arkKey.value;
  const defaultsChanged = props.configured ? assignDefaults.value : !assignDefaults.value;
  if (apiKey.value || contextWindow.value || maxOut.value || baseURL.value !== (p.baseURL || '') ||
      preferredByUser.value || includeOffline.value || defaultsChanged) return true;
  const before = originalChoice.value;
  if (!before) return false;
  if (before.model !== chosenModel.value || before.ids.size !== included.value.size) return true;
  for (const id of before.ids) if (!included.value.has(id)) return true;
  return false;
});
function canLeave() {
  return !hasChanges.value || window.confirm(ui('本步填写的模型配置尚未保存。要放弃修改吗？'));
}
defineExpose({ canLeave, hasChanges });
function back() {
  if (!canLeave()) return;
  const imported = !!arkResult.value;
  showKey.value = false;
  apiKey.value = '';
  selected.value = null;
  arkKey.value = '';
  arkErr.value = '';
  arkTestMsg.value = '';
  arkResult.value = null;
  error.value = '';
  okMsg.value = '';
  if (imported) emit('again');
}

async function test() {
  if (!selected.value || saving.value || testing.value) return;
  error.value = '';
  okMsg.value = '';
  const zero = selected.value.key === 'zerotoken';
  if ((props.onboarding || zero) && selected.value.needKey && !apiKey.value.trim()) {
    error.value = notice('请先填写 API Key。');
    return;
  }
  testing.value = true;
  const { controller, signal } = startTest();
  try {
    // 向量(嵌入)模型：光 ping /models 证明不了「这个模型真能算出向量」——多带一步真实探测，
    // 让配错当场暴露、别等检索时静默回落关键词（用户「配置好后真实测试是否可用」）。需已选定模型名才能探。
    const probeModel = chosenModel.value.trim();
    const wantEmbedProbe = props.category === 'embedding' && !!chosenModel.value.trim() &&
      (!zero || hasRoleModel({ type: selected.value.type || 'openai-compatible', baseURL: baseURL.value, models: importList.value }, probeModel, 'embedding'));
    const r = await apiPost<{
      ok: boolean;
      models?: string[];
      error?: string;
      embedOk?: boolean;
      embedDim?: number;
      embedError?: string;
    }>('/api/models/test', {
      type: selected.value.type,
      baseURL: baseURL.value.trim(),
      apiKey: apiKey.value.trim(),
      probeEmbedding: wantEmbedProbe,
      model: chosenModel.value.trim(),
    }, { signal });
    if (controller.signal.aborted) return;
    if (r.ok) {
      const returned = [...new Set((r.models || []).filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
      if (zero) {
        const scopes = zeroTokenScopes(returned);
        if (!scopes.length) {
          clearZeroResults();
          error.value = notice('当前密钥未返回可用型号，请核对密钥和分组。');
          return;
        }
        discoveredModels.value = returned;
        if (zeroIncluded) zeroIncluded = new Set(returned.filter(id => zeroIncluded!.has(id)));
        if (!returned.includes(zeroPreferred)) zeroPreferred = '';
        showZeroModels(scopes.includes(zeroGroup.value) ? zeroGroup.value : scopes[0]);
        if (wantEmbedProbe && !models.value.includes(probeModel)) {
          error.value = notice('当前密钥已不再返回所选型号，请重新选择。');
          return;
        }
      } else {
        const previous = discoveredModels.value.length ? new Set(included.value) : undefined;
        const manual = preferredByUser.value && !models.value.includes(chosenModel.value) && !selected.value.lockConfig;
        discoveredModels.value = returned;
        includeOffline.value = false;
        models.value = returned.length ? [...returned] : [...(selected.value.presetModels || [])];
        if (!manual && !r.embedOk && (!preferredByUser.value || !models.value.includes(chosenModel.value))) {
          preferredByUser.value = false;
          chosenModel.value = chooseFor(models.value);
        }
        if (r.embedOk === true && probeModel) prefer(probeModel);
        if (previous) setIncluded(previous);
        else if (!selected.value.lockConfig && models.value.length) setIncluded(new Set([chosenModel.value]));
      }
      okMsg.value = returned.length
        ? notice('服务商返回 {0} 个型号。实际调用权限以服务商为准。', [returned.length])
        : models.value.length ? notice('服务商未返回型号。当前为内置预设，调用权限尚未验证。') : notice('服务商未返回型号，请手动填写模型 ID。');
    } else {
      // 拿不到在线模型列表 ≠ 密钥不可用：火山方舟 agent plan 压根不提供 /models（404 属正常）；
      // 中转站等平台偶发网络抖动（TLS 握手超时）也会让这一步失败。
      // 只要不是鉴权类错误(401/403/密钥无效)，就回退到内置「已实测可用清单」，避免把好密钥误报成"连不上"。
      const e = r.error || '';
      const authFail = /401|403|unauthorized|forbidden|无权限|无效|invalid|api.?key/i.test(e);
      if (zero) clearZeroResults();
      if (!zero && selected.value.presetModels?.length && !authFail && !discoveredModels.value.length) {
        models.value = [...selected.value.presetModels];
        if (!models.value.includes(chosenModel.value)) chosenModel.value = models.value[0] || '';
        error.value = notice('未获取到在线清单。当前为内置预设，密钥及调用权限尚未验证。');
      } else {
        error.value = e ? notice('连不上：{0}', [e]) : notice('连不上：未知错误');
      }
    }
    // 向量模型以「真的算出向量了吗」为最终结论（比只看 /models 更贴近检索真正会走的那条路）：
    //   算出来了＝真可用（即便上面 /models 没列出也算通过）；算不出＝如实报原因，别让用户以为摊给云端了其实在走关键词。
    if (r.embedOk === true) {
      error.value = '';
      okMsg.value = notice('已验证 {0}（{1} 维）。', [probeModel, r.embedDim]);
    } else if (r.embedOk === false) {
      okMsg.value = '';
      error.value = notice('连得上，但这个向量模型算不出向量：{0}。请核对模型名是否填的是向量(嵌入)模型，或换一个', [r.embedError || ui('未知原因')]);
    } else if (props.category === 'embedding' && !wantEmbedProbe && !error.value) {
      // 向量模型但这次没验「能不能算出向量」（点测试时还没填模型名 → #485 真测被跳过）。绝不让「连通成功」
      // 给人"这向量模型就能用了"的错觉（连得上≠能算向量·正是 #485 要防的）——如实说清、指路补上模型名再测一次才走真测。
      okMsg.value = notice('还没验证能否算出向量。请确认向量型号，再点一次「测试连通」。');
    }
  } catch (e) {
    if (!controller.signal.aborted) {
      if (zero) clearZeroResults();
      error.value = (e as Error).message;
    }
  } finally {
    if (pendingTest === controller) stopTest();
  }
}

async function save() {
  if (!selected.value || saving.value || testing.value) return;
  okMsg.value = '';
  if (selected.value.needKey && !apiKey.value.trim()) {
    error.value = notice('请先填写 API Key。');
    return;
  }
  const finalModels = importList.value;
  if (selected.value.key === 'zerotoken' && (!discoveredModels.value.length ||
    finalModels.some(id => !models.value.includes(id) || !discoveredModels.value.includes(id)))) {
    error.value = notice('请先测试连通，加载当前密钥可用的型号后再保存。');
    return;
  }
  const model = finalModels.includes(chosenModel.value.trim()) ? chosenModel.value.trim() : finalModels[0];
  if (!model) {
    error.value = canChoose.value ? notice('请至少选择一个要导入的型号。') : notice('请先测试连通或填一个模型名');
    return;
  }
  saving.value = true;
  error.value = '';
  try {
    // 确保用户填/选的模型一定在保存清单里（视频/语音手填的模型名也不丢）。

    const assignments = assignDefaults.value && planRows.value.length ? planned.value : undefined;
    const saved = await apiPost<{ provider?: { id: string; models: string[] }; assignments?: Partial<Record<Purpose, string>> }>('/api/models/providers', {
      workspace: props.workspace,
      inventory: props.revision ? { workspace: props.workspace, revision: props.revision } : undefined,
      type: selected.value.type,
      name: selected.value.key === 'zerotoken' ? zeroTokenProviderName(zeroGroup.value) : selected.value.name,
      // 组合分组仅勾选一家时仍复用该组合，避免和同密钥下独立导入的分组相互覆盖。
      zeroTokenCombined: selected.value.key === 'zerotoken' && zeroGroup.value === 'all' ? true : undefined,
      baseURL: baseURL.value.trim(),
      apiKey: apiKey.value.trim() || undefined,
      // 空/非正数＝不带该键（后端据此完全不动已存值，绝不把配好的窗口静默抹掉）
      contextWindow: Number(contextWindow.value) > 0 ? Number(contextWindow.value) : undefined,
      // 同一把尺：空/非正数＝不带该键（后端完全不动已存值）
      maxOutputTokens: Number(maxOut.value) > 0 ? Number(maxOut.value) : undefined,
      models: finalModels, assignments,
    });
    if (!saved?.provider?.id) throw new Error(ui('服务商保存结果异常，请先刷新模型列表。'));
    const incomplete = assignments && (Object.keys(assignments) as Purpose[]).some(role => assignments[role] !== saved.assignments?.[role]);
    emit('saved', incomplete ? ui('服务商已保存，未能确认默认用途。请刷新后核对。') : '');
  } catch (e) {
    error.value = (e as Error).message;
    if ((e as { status?: number }).status === 409) emit('conflict');
  } finally {
    saving.value = false;
  }
}

</script>

<template>
  <div class="cfg" :data-editing="!!selected">
    <!-- 选服务商（按"添加X模型"的类别只列能干 X 的服务商） -->
    <div v-if="!selected" class="providers-view">
      <div v-if="catLabel" class="cat-head">选择{{ catLabel }}模型的服务商</div>
      <div v-if="onboarding" class="provider-search">
        <input ref="search" v-model="providerQuery" type="search" aria-label="查找服务商或用途" placeholder="搜索服务商或用途，如生图"
          autocomplete="off" spellcheck="false" @keydown.esc="onEscape($event, clearQuery)" />
        <button v-if="providerQuery" type="button" @click="clearQuery">清空</button>
      </div>
      <p v-if="onboarding && !visiblePresets.length" role="status" class="no-matches">没有匹配的服务商。请换个关键词，或清空搜索查看全部。</p>
      <div ref="cards" class="providers">
        <button v-for="p in visiblePresets" :key="p.key" :data-provider="p.key" class="prov" @click="choose(p)">
          <span class="prov-name">{{ presetName(p) }}</span>
          <span class="prov-desc">{{ presetDesc(p) }}</span>
        </button>
      </div>
    </div>

    <!-- ⚡ 方舟一键配置（一把密钥自动配齐全部多模态；用户 2026-08-15 替换原「火山语音·豆包」备用卡） -->
    <div v-else-if="selected.kind === 'ark'" class="form">
      <div class="form-head">
        <h2 ref="heading" tabindex="-1">火山方舟一键配置</h2>
        <span>读取服务商清单，只补全尚未指定的用途。</span>
      </div>
      <a class="key-link" :href="ARK_KEY_URL" target="_blank" rel="noopener noreferrer" :title="ARK_KEY_URL">
        获取 API Key · {{ keyUrlHost(ARK_KEY_URL) }}&nbsp;↗
      </a>
      <label v-if="!arkResult" class="field">
        <span class="lbl">API Key</span>
        <div class="key-wrap">
          <input
            v-model="arkKey"
            :type="showKey ? 'text' : 'password'"
            placeholder="粘贴 ark- 开头的密钥" autocomplete="off" :disabled="arkTesting || arkBusy" @input="arkTestMsg = arkErr = ''"
            spellcheck="false"
            @keydown.enter="onEnter($event, runArk)"
          />
          <button type="button" class="key-toggle" :aria-label="showKey ? '隐藏密钥' : '显示密钥'" @click="showKey = !showKey">
            {{ showKey ? '隐藏' : '显示' }}
          </button>
        </div>
      </label>
      <p v-if="!arkResult" class="locked-note">如有向量模型且尚未指定，将自动启用云端向量。检索时会发送知识库原文，重建可能产生费用。</p>
      <p v-if="arkErr" class="msg error" role="alert">{{ noticeText(arkErr) }}</p>
      <p v-if="arkTestMsg" class="msg ok" role="status">{{ noticeText(arkTestMsg) }}</p>
      <div v-if="arkResult" role="status" class="ark-ok">
        <div class="ark-ok-line">读取 {{ arkResult.modelCount }} 个型号，其中 {{ arkResult.chatCount }} 个可用于对话。本次新增 {{ arkResult.addedCount }} 个。</div>
        <div v-if="Object.keys(arkResult.assigned).length" class="ark-ok-line">
          本次自动选中：
          <span v-for="(m, k) in arkResult.assigned" :key="k" class="ark-chip">{{ ARK_ROLE_LABEL[k] ? $ui(ARK_ROLE_LABEL[k]) : k }}：{{ m }}</span>
        </div>
        <div v-else class="ark-ok-line">原有型号和用途均已保留。</div>
        <div v-if="arkResult.embedCount" class="ark-ok-line dim">
          共 {{ arkResult.embedCount }} 个向量模型，{{ arkResult.assigned['向量'] ? '已补全向量用途' : '保留原有向量设置' }}。可在「搜索」中更改。
        </div>
        <div class="ark-ok-line dim">语音识别 / 合成走火山套餐（AgentPlan）接口——订阅没开通或过期时，对话里会如实提示并自动落本机兜底。</div>
      </div>
      <div class="actions">
        <button v-if="!arkResult" class="btn ghost" :disabled="testing || saving || arkTesting || arkBusy" @click="back">换服务商</button>
        <button v-else class="btn ghost" @click="back">继续添加</button>
        <button v-if="!arkResult" class="btn" :disabled="arkBusy" @click="arkTesting ? stopTest() : runArkTest()">
          {{ arkTesting ? '停止测试' : '测试连通' }}
        </button>
        <button class="btn primary" :disabled="arkBusy || arkTesting" @click="arkResult ? emit('saved') : runArk()">
          {{ arkBusy ? '正在配置…' : arkResult ? '完成' : '一键配置' }}
        </button>
      </div>
    </div>

    <!-- API Key 表单 -->
    <div v-else class="form">
      <div class="form-head">
        <h2 ref="heading" tabindex="-1">{{ headerName }}</h2>
        <span v-if="selected.keyHint">{{ $ui(selected.keyHint) }}</span>
      </div>
      <!-- 领 Key 官网直达（用户 2026-07-03）：明显的网页链接、点开自动新标签页，不用自己找网址 -->
      <a
        v-if="selected.keyUrl"
        class="key-link"
        :href="selected.keyUrl"
        target="_blank"
        rel="noopener noreferrer"
        :title="selected.keyUrl"
      >{{ selected.key === 'zerotoken' ? '注册获取 API Key（推荐链接）' : '获取 API Key' }} · {{ keyUrlHost(selected.keyUrl) }}&nbsp;↗</a>
      <a v-if="selected.key === 'zerotoken'" class="docs-link" :href="ZERO_TOKEN_DOCS_URL"
        :title="ZERO_TOKEN_DOCS_URL" target="_blank" rel="noopener noreferrer"
      >{{ ui('配置文档') }} · zzq.si/docs&nbsp;↗</a>
      <div v-if="selected.key === 'zerotoken' && zeroGroupOptions.length" class="field">
        <span class="lbl">模型分类</span>
        <div class="zero-group-options" role="group" aria-label="模型分类">
          <button
            v-for="option in zeroGroupOptions"
            :key="option.value"
            type="button"
            class="zero-group-option" :aria-pressed="zeroGroup === option.value" :disabled="testing || saving"
            :class="{ on: zeroGroup === option.value }"
            :data-testid="'zero-group-' + option.value"
            @click="setZeroGroup(option.value)"
          >{{ option.label }}</button>
        </div>
      </div>
      <p v-if="selected.key === 'zerotoken' && !discoveredModels.length" class="locked-note">
        {{ ui('粘贴密钥后点「测试连通」，只列出当前密钥返回的型号。') }}
      </p>
      <p v-else-if="selected.lockConfig && !discoveredModels.length" class="locked-note">当前为 {{ models.length }} 个内置预设。测试连通可获取服务商清单。</p>
      <label v-if="presetOnly.length" class="assign-defaults">
        <input type="checkbox" :disabled="testing || saving" :checked="includeOffline" @change="toggleOffline" />
        另列 {{ presetOnly.length }} 个接口未返回的预设，需手动勾选
      </label>
      <p v-if="selected.key === 'volces'" class="locked-note">
        对话、编程、生图、视频和语音共用此密钥。若语音鉴权失败，请在方舟控制台确认套餐包含豆包语音。
      </p>
      <p v-if="catGuide" class="cat-guide">{{ catGuide }}</p>
      <p v-if="vendorHint" class="vendor-warn">{{ vendorHint }}</p>
      <label v-if="!selected.lockConfig" class="field">
        <span class="lbl">接入地址</span>
        <input v-model="baseURL" type="text" spellcheck="false" placeholder="https://api.example.com/v1" :disabled="testing || saving" @input="resetConnection" />
      </label>
      <label v-if="selected.needKey" class="field">
        <span class="lbl">API Key</span>
        <div class="key-wrap">
          <input
            v-model="apiKey"
            :type="showKey ? 'text' : 'password'"
            placeholder="粘贴 API Key" autocomplete="off" :disabled="testing || saving" @input="resetConnection"
            spellcheck="false"
          />
          <button
            type="button"
            class="key-toggle"
            :aria-label="showKey ? '隐藏密钥' : '显示密钥'"
            @click="showKey = !showKey"
          >
            {{ showKey ? '隐藏' : '显示' }}
          </button>
        </div>
      </label>
      <label v-if="!selected.lockConfig" class="field">
        <span class="lbl">{{ canChoose ? '首选模型 ID' : '模型 ID' }}</span>
        <ModelNameField :model-value="chosenModel" :disabled="testing || saving" :placeholder="modelPlaceholder"
          maxlength="512" @update:model-value="prefer" />
        <small v-if="chosenModel.trim()" class="model-purpose">自动分类 · {{ describePurpose(modelPurposes(chosenModel.trim(), selected.type || 'openai-compatible', baseURL), chosenModel.trim()) }}</small>
      </label>
      <ImportChoices v-if="canChoose" :ids="models" :included="included" :type="selected.type || 'openai-compatible'" :url="baseURL"
        :disabled="testing || saving" :preferred="chosenModel" :preset="!!selected.lockConfig && selected.key !== 'zerotoken'"
        @change="editIncluded" @prefer="prefer" />
      <p v-if="zeroNotices.length" class="locked-note zero-notices">{{ zeroNotices.join(' ') }}</p>
      <p v-if="canChoose && importList.length > included.size" class="msg">同时添加手动输入的型号「{{ chosenModel.trim() }}」。</p>

      <details v-if="showContextWindow" class="limits">
        <summary>上下文与输出上限（可选）</summary>
      <label class="field">
        <span class="lbl">上下文窗口（token · 可不填）</span>
        <input
          v-model="contextWindow"
          :disabled="testing || saving"
          type="number"
          min="0"
          inputmode="numeric"
          placeholder="按模型自动判断"
        />
      </label>
      <label class="field">
        <span class="lbl">单次最大输出（token · 可不填）</span>
        <input
          v-model="maxOut"
          :disabled="testing || saving"
          type="number"
          min="0"
          inputmode="numeric"
          placeholder="按模型上限"
        />
      </label>

      </details>
      <label v-if="configured && planRows.length" class="assign-defaults">
        <input v-model="assignDefaults" type="checkbox" :disabled="testing || saving" />
        同时设为{{ planRows[0].label }}默认模型
      </label>
      <dl v-if="assignDefaults && planRows.length" class="assignment-preview" aria-label="将设置的默认模型">
        <template v-for="row in planRows" :key="row.role"><dt>{{ row.label }}</dt><dd><bdi>{{ row.id }}</bdi></dd></template>
      </dl>
      <p v-else-if="category && canChoose && importList.length && !planned[category]" class="msg">
        首选型号不支持{{ catLabel }}，仅导入清单。可在上方选择支持此用途的型号。
      </p>
      <p v-if="assignDefaults && planned.embedding" class="msg">使用云端向量模型会发送知识库原文，重建可能产生费用。</p>
      <p v-if="missingChat" class="msg" role="status">所选型号不支持对话。保存后可在「模型配置」里再添加对话模型。</p>
      <p v-if="error" class="msg error" role="alert">{{ noticeText(error) }}</p>
      <p v-if="okMsg" class="msg ok" role="status">{{ noticeText(okMsg) }}</p>

      <div class="actions">
        <button class="btn ghost" :disabled="testing || saving || arkTesting || arkBusy" @click="back">换服务商</button>
        <button class="btn" :disabled="saving" @click="testing ? stopTest() : test()">
          {{ testing ? '停止测试' : '测试连通' }}
        </button>
        <button class="btn primary" :disabled="saving || testing" @click="save">
          {{ saving ? '保存中…' : canChoose ? '保存 ' + importList.length + ' 个型号' : '保存' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cfg {
  width: 100%; min-width: 0; overflow-wrap: anywhere; container-type: inline-size;
}
.cat-head {
  font-size: var(--font-reading);
  font-weight: 600;
  color: var(--fg);
  margin-bottom: 12px;
}
.providers { display: grid; gap: 10px; grid-template-columns: repeat(2,minmax(0,1fr)); }
.provider-search {
  display: flex; align-items: center; gap: 4px; border-radius: var(--control-radius); margin-bottom: 14px;
  border: 1px solid var(--glass-border); background: var(--tile-bg);
}
.provider-search:focus-within { box-shadow: var(--focus-ring); }
.provider-search input {
  min-width: 0; flex: 1; min-height: 44px; padding: 8px 14px;
  border: 0; background: transparent; color: var(--fg); font-size: max(16px, var(--font-control)); outline: none;
}
.provider-search input::-webkit-search-cancel-button { display: none; }
.provider-search button {
  min-height: 44px; padding: 8px 12px; border: 0; background: transparent;
  color: var(--action-ink); font-size: var(--font-control); cursor: pointer;
}
.no-matches { color: var(--fg-dim); margin: 16px 0; font-size: var(--font-control); line-height: 1.6; text-align: center; }
.prov {
  position: relative; display: flex; flex-direction: column; align-items: flex-start; justify-content: center;
  gap: 3px; min-width: 0; min-height: 64px; padding: 12px 34px 12px 16px; text-align: left; overflow-wrap: anywhere;
  background: var(--tile-bg); border: 0; color: var(--fg);
  border-radius: var(--ui-radius); cursor: pointer;
}
.prov::after { content: ""; position: absolute; right: 17px; top: calc(50% - 4px); border: solid var(--fg-faint); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); width: 7px; height: 7px; }
.prov:hover { background: var(--chip-bg); }
.prov:active { background: var(--chip-hover); }
.prov-name { font-size: var(--font-reading); font-weight: 550; line-height: 1.5; } /* 写死行高，纯英文的名称才和中文的一样高 */
.prov-desc { font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.55; }

/* 首次设置页不在弹窗里，用不到公共样式里的分组卡片和输入框，这里写全。 */
.form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin: 0;
  padding: 18px;
  text-align: left;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.form-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.form-head h2 {
  margin: 0;
  align-self: flex-start;
  max-width: 100%;
  scroll-margin-top: 20px;
  font-size: 17px;
  font-weight: 600;
  color: var(--fg);
}
.form-head h2:focus-visible { outline-offset: 4px; border-radius: 3px; }
.form-head span {
  font-size: var(--font-caption);
  line-height: 1.6;
  color: var(--fg-dim);
}
/* 领密钥的网址：蓝字加 ↗，看得出是会打开网页的链接。 */
.docs-link, .key-link {
  align-self: flex-start;
  margin-top: -8px;
  font-size: var(--font-control);
  font-weight: 500;
  color: var(--action-ink);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.docs-link:hover, .key-link:hover { color: var(--fg); }
.locked-note, .cat-guide, .vendor-warn {
  margin: 0; line-height: 1.6; font-size: var(--font-caption); color: var(--fg-dim);
}
.vendor-warn {
  padding: 9px 12px; border-radius: var(--control-radius);
  color: var(--fg); background: color-mix(in srgb, var(--warn) 12%, transparent);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.field, .key-wrap, .form-head { min-width: 0; }
.lbl {
  font-size: var(--font-caption);
  font-weight: 500;
  color: var(--fg);
}
.zero-group-options {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
}
.zero-group-option {
  flex: 1 1 6em;
  min-width: 0;
  min-height: 30px;
  padding: 4px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-caption);
  overflow-wrap: anywhere;
  cursor: pointer;
}
.zero-group-option.on {
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
.zero-group-option:disabled { cursor: default; opacity: .6; }
.field input,.field textarea {
  min-height: 36px; min-width: 0; box-sizing: border-box;
  padding: 6px 11px;
  border-radius: var(--control-radius);
  background: var(--input-bg);
  border: 1px solid var(--glass-border);
  color: var(--fg);
  font-size: var(--font-control);
  outline: none;
}
.field input:focus,.field textarea:focus {
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.key-wrap {
  position: relative;
  display: flex;
}
.key-wrap input {
  flex: 1;
  width: 100%;
}
/* 给“显示/隐藏”按钮留位，长密钥才不会和按钮上的字叠在一起。选择器写长，才压得过公共样式里输入框的内边距。 */
.cfg .field .key-wrap input { padding-right: 4.5em; }
.key-toggle {
  position: absolute;
  inset: 1px 1px 1px auto;
  padding: 0 12px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--action-ink);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.key-toggle:hover { color: var(--fg); }
.assignment-preview {
  display: grid; grid-template-columns: max-content minmax(0,1fr); gap: 6px 16px;
  margin: 0; padding: 12px 0 0; font-size: var(--font-caption);
  line-height: 1.55; border-top: 1px solid var(--line-soft);
}
.assignment-preview dt { color: var(--fg-dim); }
.assignment-preview dd { margin: 0; overflow-wrap: anywhere; }
.assign-defaults { display:flex; gap:8px; align-items:center; font-size:var(--font-control); cursor:pointer; }
.assign-defaults input { width:16px; height:16px; flex:none; margin:0; }

.model-purpose { display:block; font-size:var(--font-caption); color:var(--fg-dim); }
.msg {
  overflow-wrap:anywhere;
  margin: 0;
  font-size: var(--font-caption);
  line-height: 1.6;
}
.msg.error {
  color: var(--danger);
}
.msg.ok {
  color: var(--ok);
}
/* 方舟一键配置的结果 */
.ark-ok {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
}
.ark-ok-line {
  font-size: var(--font-caption);
  color: var(--fg);
  line-height: 1.6;
}
.ark-ok-line.dim {
  color: var(--fg-dim);
}
.ark-chip {
  display: inline-block;
  margin: 2px 6px 2px 0;
  padding: 2px 10px;
  border-radius: 12px;
  background: var(--chip-bg);
  font-size: var(--font-caption);
}
.limits summary { color: var(--fg-dim); font-size: var(--font-control); cursor: pointer; padding: 4px 0; }
.limits .field { margin-top: 12px; }
.actions {
  display: flex; flex-wrap: wrap; justify-content: flex-end;
  gap: 10px;
  margin-top: 4px;
}
.btn {
  min-height: 36px; min-width: 0; box-sizing: border-box;
  padding: 6px 18px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.btn:hover:not(:disabled) { background: var(--chip-hover); }
/* 换服务商会清掉填好的内容，放到最左边，离保存远一点。 */
.btn.ghost { margin-right: auto; }
.btn.primary {
  min-width: 96px;
  background: var(--primary-fill);
  color: #fff;
  font-weight: 600;
}
.btn.primary:hover:not(:disabled) { background: var(--primary-hover); }
.btn:disabled {
  opacity: 0.5;
  cursor: default;
}
@media (hover: none), (max-width: 700px) {
  .btn { min-height: 44px; }
  .zero-group-option { min-height: 40px; }
  .field input,.field textarea { min-height: 44px; font-size: max(16px, var(--font-control)); }
}
@container (max-width: 23rem) {
  .form { padding: 14px; }
  .actions .btn { flex: 1 1 auto; padding-inline: 10px; }
  .actions .btn.primary { flex-basis: 100%; }
  .zero-group-options { flex-wrap: wrap; }
  .zero-group-option { flex-basis: 5em; }
}
@container (max-width: 30rem) {
  .providers {
    grid-template-columns: 1fr;
  }
}
</style>
