import { ui as uiText } from '../i18n/ui.js';
// 中转站（灵刻 lk888/lk666 同一平台）媒体大模型权威目录 —— 唯一事实源。
// 灵刻开放 API 文档 2026-12-12，另保留历史型号以兼容已保存的配置。
// 为什么要这份目录：仅凭模型 id 的正则分类对全量目录会误判——例如 kling-v3 / kling-v3-omni 含 kling 会被
// 当成视频、其实是图片；viduq3*/pixverse*/omni-flash/wan2.6-*/wan2.7-*/happyhorse-*-r2v 又都命不中视频正则。
// 因此凡中转站的媒体模型，一律以本表的 cat 为准（同一逻辑只留一处），非中转站厂商仍走各自的正则兜底，零回归。
// 视频模型选中后展示的一句话说明也取自本表 desc。
export type RelayCat = 'image' | 'video' | 'voice' | 'music';

export interface RelayMediaModel {
  /** 平台模型标识（唯一，直接作为 provider 的 model id 使用） */
  id: string;
  /** 归属角色：生图 / 视频 / 语音合成 / 音乐生成 */
  cat: RelayCat;
  /** 中文展示名（在名称后括注，便于识别） */
  name: string;
  /** 一句话说明（视频模型选中后展示） */
  desc: string;
  legacy?: boolean;
}

export const RELAY_CHAT_IDS: string[] = [
  "hk-5-5", "op-5-5", "sn-5-5", "op-4-8", "op-5",
  "fb-5", "fb-5-2", "fb-5-1", "sn-5", "op-4-6",
  "sn-4-6", "op-4-7", "op-4-5", "hk-4.5", "tt-6.2-sol",
  "tt-6.1-sol", "tt-6-luna", "tt-6.1-terra", "tt-6.2-astra", "tt-6-sol",
  "tt-5.6-luna", "tt-5.6-sol", "tt-6-astra", "tt-5.5", "tt-5.4",
  "tt-5.4-mini", "tt-5.6-terra", "tt-4o", "tt-5.2", "tt-5.4-nano",
  "gem-3.8-flash", "gem-3.7-flash", "gem-3.5-flash", "gem-4-hydrogen", "gem-3.1-pro",
  "gem-4-carbon", "gem-4-neon", "gem-4-argon", "gem-3.6-flash", "gem-3-pro",
  "gem-3.1-flash", "gem-3-flash", "gem-3.5-flash-lite", "gk-4.7", "gk-4.6",
  "gk-4.5", "gk-4.3", "gk-4-20", "gk-build-0.1", "doubao-seed-2-1-turbo-260628",
  "doubao-seed-2-0-pro-260215", "doubao-seed-2-1-pro-260628", "doubao-seed-evolving", "doubao-seed-character-260628", "doubao-seed-1-8-251228",
  "qwen3.8-flash", "qwen4-max", "qwen3.8-max", "qwen3.8-max-0902", "qwen3.7-plus",
  "qwen3.7-max", "qwen3.6-flash", "qwen3.5-plus", "qwen3.5-flash", "qwen3.6-plus",
  "qwen3.8-flash-next", "MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7",
  "deepseek-v4.1-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro", "deepseek-v4-pro-0813",
  "deepseek-v4-flash-0731", "deepseek-v3.2", "glm-5.3-flash", "hy4-flash", "glm-5.3-flashx",
  "glm-5.4", "kimi-k3", "kimi-k3.1-pro", "glm-5.3", "glm-5.2",
  "mimo-v2.6-pro", "kimi-k2.6", "kimi/kimi-k2.7-code-highspeed", "kimi/kimi-k2.7-code", "stepfun/step-3.7-flash",
  "mimo-v2.5-pro",
];

export const RELAY_MEDIA: RelayMediaModel[] = [
  { id: "gpt-image-2", cat: "image", name: "GPT Image 2", get desc() { return uiText('OpenAI 最新一代图像生成模型，语义理解与细节表现更强，支持文生图与图生图。'); }, legacy: true },
  { id: "banana-3-token", cat: "image", name: "纳米香蕉 3 官转", get desc() { return uiText('按实际用量（Token）计费。支持文生图、多图参考、透明 PNG 和联网搜索，最高 8K。'); } },
  { id: "tt-image-2.6-guan", cat: "image", name: "TT Image 2.6 官转", get desc() { return uiText('TT Image 2.6 官转，最多 16 张参考图，支持透明背景、矢量图和 GIF。自定义宽高须为 16 的倍数，如 1024x1024。'); } },
  { id: "gemini-3-pro-image-preview", cat: "image", name: "Nano Banana Pro", get desc() { return uiText('谷歌2025年最新超高清图像模型，拥有目前最强的文字渲染能力，擅长生成8K分辨率的微距摄影、皮肤质感与复杂排版设计。'); }, legacy: true },
  { id: "gemini-3.1-flash-image-preview", cat: "image", name: "Nano Banana 2", get desc() { return uiText('谷歌最新高效图像模型，Nano Banana Pro的高速版本，针对速度和高用量场景优化。支持联网搜索生图、Google图片搜索接地、512px快速预览，新增1:4/4:1/1:8/8:1超宽比例。'); }, legacy: true },
  { id: "gpt-image-2-guan", cat: "image", name: "GPT Image 2 官转", get desc() { return uiText('OpenAI 官方直连通道，按 token 精准计费、多退少补；文生图与多图参考编辑兼备，画质与稳定性全面拉满。'); }, legacy: true },
  { id: "vidu-image-2", cat: "image", name: "VIDU Image 2", get desc() { return uiText('Vidu 官方 reference2image：模型 viduimage-2，支持文生图、多图参考与图片编辑；最高 3K，质量与画幅可调。'); } },
  { id: "doubao-seedream-5-0-260128", cat: "image", name: "即梦 5.0", get desc() { return uiText('字节跳动即梦AI图像生成模型，基于Seedream-5.0架构，支持多图融合、高清3K输出、联网搜索生图，文字和人脸细节表现出色'); }, legacy: true },
  { id: "gemini-3-pro-image-preview-guan", cat: "image", name: "Banana pro官转", get desc() { return uiText('Banana Pro 官方直连通道（Gemini 3 Pro Image），谷歌当前最强超高清图像模型，文字渲染能力全球领先，擅长生成 4K/8K 微距摄影、皮肤质感与复杂排版设计。支持文生图、图生图、最多 11 张多图参考与可视化标记精修，官转链路稳定直连、响应更快。'); }, legacy: true },
  { id: "gemini-3.1-flash-image-preview-guan", cat: "image", name: "Banana2 官转", get desc() { return uiText('Banana 2 官方直连通道（Gemini 3.1 Flash Image），Nano Banana Pro 的高速版本，针对速度与高用量场景优化。支持文生图、图生图、多图参考、Google 联网搜索/图片搜索接地与思考等级控制，官转链路稳定直连、秒级出图。'); }, legacy: true },
  { id: "wan2.7-image", cat: "image", name: "万相 2.7 图像", get desc() { return uiText('阿里云通义万相2.7图像模型，支持文生图和图像编辑，支持最高4K分辨率输出，拥有卓越的中文语义理解能力和思考增强模式，生成质量行业领先。'); } },
  { id: "mj_imagine", cat: "image", name: "Midjourney", get desc() { return uiText('Midjourney 是全球最火的 AI 图像生成模型，以极高的艺术性和美感著称。擅长生成电影级概念艺术、插画、海报、氛围图，支持通过垫图控制风格。'); } },
  { id: "doubao-seedream-4-5-251128", cat: "image", name: "即梦 4.5", get desc() { return uiText('字节跳动即梦AI图像生成模型，基于Seedream-4.5架构，支持多图融合、高清4K输出，文字和人脸细节表现出色'); }, legacy: true },
  { id: "kling-v3-omni", cat: "image", name: "可灵-V3-Omni", get desc() { return uiText('快手可灵第三代 Omni 图像模型，支持文生图和多图融合，最多10张参考图，支持4K超高清输出，主体特征一致性强，适合多角色场景融合和风格迁移。'); } },
  { id: "grok-4.2-image", cat: "image", name: "grok-4.2-image", get desc() { return uiText('xAI旗下的新一代图像生成模型，基于Grok 4.2架构，相比4.1版本在画质细节和语义理解上进一步提升。支持文生图和图片编辑，每次固定返回2张图片，19种尺寸可选。'); }, legacy: true },
  { id: "qwen-image", cat: "image", name: "千问-image-max", get desc() { return uiText('阿里云千问图像模型，支持文生图和图像编辑两种模式。文生图擅长复杂文本渲染、多行布局和图文混排；图像编辑支持最多3张参考图的多图融合，可精确修改图内文字、增删物体、迁移风格。'); } },
  { id: "kling-v3", cat: "image", name: "可灵-V3", get desc() { return uiText('快手可灵第三代图像生成模型，支持文生图和图生图两种模式，1K标清/2K高清可选，8种画面比例覆盖各类场景需求，光影质感和细节表现力全面升级。'); } },
  { id: "wan2.6-image", cat: "image", name: "万相 2.6 图像", get desc() { return uiText('阿里云通义万相2.6图像模型，支持图像编辑和多图参考生成，拥有业界领先的中文语义理解能力，可实现风格迁移、主体一致性生成等高级功能。'); } },
  { id: "grok-4.1-image", cat: "image", name: "grok-4.1-image", get desc() { return uiText('xAI旗下的图像生成模型，基于Grok 4.1架构，支持文生图和图片编辑，每次生成固定返回2张图片，提供19种尺寸选择，覆盖正方形、横版、竖版多种场景。'); }, legacy: true },
  { id: "kling-image-o1", cat: "image", name: "可灵 o1", get desc() { return uiText('快手推出的旗舰级全能绘图模型，首创“生成”与“编辑”深度融合引擎。支持自然语言像素级改图，无需手动遮罩即可局部重构；拥有工业级的一致性控制，单次可融合10张参考图特征，是IP设计与商业海报创作的“所思即所得”神器。'); }, legacy: true },
  { id: "tt-image-2.5", cat: "image", name: "TT Image 2.5", get desc() { return uiText('1K/2K/4K，可选参考图片（最多 16 份）'); } },
  { id: "tt-image-2.6", cat: "image", name: "TT Image 2.6", get desc() { return uiText('文生图或最多 16 张参考图。可选 PNG、JPEG、WebP、SVG 及 GIF，动图可设置帧数和每帧时长。'); } },
  { id: "tt-image-2", cat: "image", name: "TT Image 2", get desc() { return uiText('可选参考图片（最多 14 份）'); } },
  { id: "banana-3", cat: "image", name: "纳米香蕉 3 按次", get desc() { return uiText('1K/2K/4K/8K，可选参考图片（最多 14 份）'); } },
  { id: "banana-2.1", cat: "image", name: "纳米香蕉 2.1 按次", get desc() { return uiText('1K/2K/4K，可选参考图片（最多 14 份）'); } },
  { id: "banana-pro", cat: "image", name: "纳米香蕉 Pro", get desc() { return uiText('1K/2K/4K，可选参考图片（最多 14 份）'); } },
  { id: "banana-2", cat: "image", name: "纳米香蕉 2", get desc() { return uiText('0.5K/1K/2K/4K，可选参考图片（最多 14 份）'); } },
  { id: "doubao-seedream-5-5-261028", cat: "image", name: "即梦 5.5", get desc() { return uiText('可选参考图片（最多 10 份）'); } },
  { id: "tt-image-2.5-token", cat: "image", name: "TT Image 2.5 官转", get desc() { return uiText('OpenAI 官方直连通道，按 token 精准计费、多退少补；文生图与多图参考编辑兼备，最高 4K、画质可调、支持透明底。默认标准版，可在「版本」里切增强版。'); } },
  { id: "tt-image-2-token", cat: "image", name: "TT Image 2 官转", get desc() { return uiText('可选参考图片（最多 14 份）'); } },
  { id: "banana-2.1-token", cat: "image", name: "纳米香蕉 2.1 官转", get desc() { return uiText('1K/2K/4K，可选参考图片（最多 14 份）'); } },
  { id: "doubao-seedream-5-0-pro-260628", cat: "image", name: "即梦 5.0 Pro", get desc() { return uiText('可选参考图片（最多 10 份）'); } },
  { id: "kling-image-v4", cat: "image", name: "可灵生图 4.0", get desc() { return uiText('2K/4K/8K，可选参考图片（最多 10 份）'); } },
  { id: "kling-image-v4-long", cat: "image", name: "可灵生图 4.0 长图", get desc() { return uiText('1K/2K，可选参考图片（最多 3 份）'); } },
  { id: "minimax-h3-image", cat: "image", name: "MiniMax H3 图像", get desc() { return uiText('1K/2K/4K，可选参考图片（最多 16 份）'); } },
  { id: "gk-image-2.0", cat: "image", name: "GK Image 2.0", get desc() { return uiText('1k/2k，可选参考图片（最多 3 份）'); } },
  { id: "banana-pro-token", cat: "image", name: "纳米香蕉 Pro Token版", get desc() { return uiText('1K/2K/4K，可选参考图片（最多 11 份）'); } },
  { id: "banana-2-token", cat: "image", name: "纳米香蕉 2 Token版", get desc() { return uiText('0.5K/1K/2K/4K，可选参考图片（最多 11 份）'); } },
  { id: "muse-image", cat: "image", name: "Muse Image", get desc() { return uiText('1K/2K，可选参考图片（最多 10 份）'); } },
  { id: "tt-image-2.5-flare-token", cat: "image", name: "TT Image 2.5 官转·标准版", get desc() { return uiText('TT Image 2.5 标准版：出图快、性价比高；按 token 计费，文生图与多图参考编辑兼备，最高 4K、支持透明底。'); }, legacy: true },
  { id: "tt-image-2.5-sunburst-token", cat: "image", name: "TT Image 2.5 官转·增强版", get desc() { return uiText('TT Image 2.5 增强版：细节更足，按实际消耗的 token 结算；文生图与多图参考编辑兼备，最高 4K、支持透明底。'); }, legacy: true },
  { id: "omni-flash-1.2", cat: "video", name: "omni-flash-1.2", get desc() { return uiText('支持文生视频和多图参考生视频，可生成 4 至 15 秒的横屏或竖屏视频。'); } },
  { id: "grok-imagine-video-1.5-preview", cat: "video", name: "grok-video-3.5", get desc() { return uiText('xAI 官方 Imagine 1.5 视频模型，专注图生视频：上传一张首帧参考图即可生成 1~15 秒高质量短视频，自带音频，画面比例与时长灵活可控。响应快、成本低，适合用一张图快速生成有声短视频。'); }, legacy: true },
  { id: "sora-2", cat: "video", name: "Sora-2 官转版", get desc() { return uiText('OpenAI Sora-2 稳定版，高质量视频生成，直接接入的官方接口，价格会比基础版稍贵，但是基本上保证100%成功率，且生成后的质量更高。'); }, legacy: true },
  { id: "grok-video-3", cat: "video", name: "grok-video-3", get desc() { return uiText('Grok 推出的首帧参考图视频模型，专注于高效的图生视频体验。支持生成 6 秒及 10 秒时长的 720P 分辨率视频，具备极快的响应速度。它能将静态图像瞬间转化为流畅的动态影像，是短视频创作者快速验证灵感与获取素材的便捷工具。'); }, legacy: true },
  { id: "kwvideo-v2-ref", cat: "video", name: "SD 2.0 参考生", get desc() { return uiText('字节跳动即梦团队推出的旗舰级视频生成模型 Seedance 2.0，支持多图参考生视频，上传 1~9 张参考图，模型智能融合风格、元素和构图生成新视频。自动生成有声视频，4~15秒灵活时长，标准/快速双版本可选。按官方 Token 计费。'); } },
  { id: "doubao-seedance-1-5-pro-251215", cat: "video", name: "即梦 3.5 Pro", get desc() { return uiText('字节跳动即梦团队推出的高质量视频生成模型，支持音画同生，可生成带有环境音、动作音、背景音乐的有声视频，画质细腻流畅。'); }, legacy: true },
  { id: "kling-v3-omni-cankao", cat: "video", name: "可灵-Omni 参考生", get desc() { return uiText('可灵 V3 Omni 参考生模式，支持纯文生视频或上传1-7张参考图片，AI参考图片风格/内容智能分镜生成有声视频，标准/高品质双模式，5-15秒。'); } },
  { id: "kwvideo-v2-quannengcankao", cat: "video", name: "SD 2.0 全能参考", get desc() { return uiText('字节跳动即梦团队推出的旗舰级多模态参考视频生成模型 Seedance 2.0，支持文本+图片+视频+音频任意组合参考输入（至少需 1 图或 1 视），智能融合多种素材生成高质量有声视频。输出支持 480p / 720p / 1080p，按官方 Token 按输出分辨率与是否含参考视频分档计费。'); } },
  { id: "happyhorse-r2v", cat: "video", name: "快乐马-参考生", get desc() { return uiText('阿里百炼 HappyHorse 参考生（R2V）：可把多张参考图中的角色/物件融合进同一段短片。支持 720P/1080P、约 3–15 秒、多种画面比例（如 16:9、9:16）。'); } },
  { id: "happyhorse-1.1-r2v", cat: "video", name: "快乐马1.1-参考生", get desc() { return uiText('阿里百炼 HappyHorse 参考生（R2V）：可把多张参考图中的角色/物件融合进同一段短片。支持 720P/1080P、约 3–15 秒、多种画面比例（如 16:9、9:16）。'); } },
  { id: "happyhorse-video-edit", cat: "video", name: "快乐马-视频编辑", get desc() { return uiText('阿里百炼 HappyHorse 视频编辑：以一段已有视频为主线，可选用参考图锚定物体或人物外形，再配合自然语言完成风格迁移、换装、局部改写等；支持 720P/1080P，成片时长与原片相关。⚠️ 特殊计费：按「输入视频时长 + 输出视频时长」合计扣费，例如输入6秒+输出8秒=按14秒计，与常规仅按输出时长计费的视频模型不同，下单前请留意。'); } },
  { id: "happyhorse-1.1-t2v", cat: "video", name: "快乐马1.1-文生视频", get desc() { return uiText('阿里百炼 HappyHorse（文生视频）：纯文本描述即可生成运动连贯、光影自然的短视频；支持 720P/1080P、3–15 秒多档时长，5 种宽高比自由选择。'); } },
  { id: "kwvideo-v2", cat: "video", name: "SD 2.0 首尾帧", get desc() { return uiText('字节跳动即梦团队推出的旗舰级视频生成模型 Seedance 2.0，全球第一梯队超级多模态视频生成。支持文生视频、首帧图生视频、首尾帧三种模式，自动生成有声视频，4~15秒灵活时长，标准/快速双版本可选。按官方 Token 计费。'); } },
  { id: "veo3.1", cat: "video", name: "veo3.1", get desc() { return uiText('谷歌推出的高可控性视频模型，凭借独特的“首尾帧控制”技术（补全起始与结束画面）和精准运镜指令，能生成自带背景音乐的专业级视频。'); }, legacy: true },
  { id: "happyhorse-t2v", cat: "video", name: "快乐马-文生视频", get desc() { return uiText('阿里百炼 HappyHorse（文生视频）：纯文本描述即可生成运动连贯、光影自然的短视频；支持 720P/1080P、3–15 秒多档时长，5 种宽高比自由选择。'); } },
  { id: "viduq3", cat: "video", name: "Vidu Q3", get desc() { return uiText('Vidu 推出的 Q3 系列视频生成模型，支持文生视频、首帧图生视频、首尾帧过渡视频三种模式。内置音视频同步直出能力，生成的视频自带台词和音效。提供快速(turbo)和高质量(pro)两种版本，最长支持16秒视频生成。'); } },
  { id: "viduq3-drama", cat: "video", name: "Vidu Q3 Drama", get desc() { return uiText('Vidu Q3 Drama 影视级剧情视频模型，专为精品短剧与 AI 漫剧打造。上传1-7张参考图片，AI 以图中主体为参考，生成主体一致、人物站位与对话精准、镜头叙事更强的有声剧情视频，音画同出。图片为必传。'); } },
  { id: "viduq3-cankaosheng", cat: "video", name: "Vidu Q3 参考生", get desc() { return uiText('Vidu Q3 参考生视频模型，上传1-7张参考图片，AI以图中主体为参考生成主体一致的有声视频。当前版本为漫剧做了针对优化，支持音画同出，最高1080P分辨率，4-16秒时长可选。'); } },
  { id: "viduq3-turbo-cankaosheng", cat: "video", name: "Vidu Q3 Turbo 参考生", get desc() { return uiText('Vidu Q3 Turbo 参考生极速视频模型，上传 1-7 张参考图，AI 以图中主体为参考生成主体一致的有声视频；不传图则走文生兜底。音视频同步直出，支持 540P/720P/1080P 与 1-16 秒时长，按秒计费，又快又省、主体一致性优秀，特别适合漫剧与 IP 形象创作。'); } },
  { id: "veo3.1-4k", cat: "video", name: "veo3.1-4K高清", get desc() { return uiText('Google Veo 3.1 4K 超清画质、逻辑级首尾帧控制、电影级运镜与原生音频生成于一体的“全能 AI 导演”，它让高难度的视频创意实现了从“不可控”到“精准定制”的跨越。'); }, legacy: true },
  { id: "happyhorse-1.1-i2v", cat: "video", name: "快乐马1.1-首帧", get desc() { return uiText('阿里百炼 HappyHorse（图生视频）：以单张图片作首帧与视觉锚点，结合提示词生成运动连贯、光影自然的短视频；仅支持带图生成。支持 720P/1080P、3–15 秒多档时长，画幅随首帧自适应。'); } },
  { id: "happyhorse-i2v", cat: "video", name: "快乐马-首帧", get desc() { return uiText('阿里百炼 HappyHorse（图生视频）：以单张图片作首帧与视觉锚点，结合提示词生成运动连贯、光影自然的短视频；仅支持带图生成。支持 720P/1080P、3–15 秒多档时长，画幅随首帧自适应。'); } },
  { id: "pixverse-v6-shouweizhen", cat: "video", name: "Pix V6 首尾帧", get desc() { return uiText('PixVerse V6 多模态视频生成，支持文生视频、图生视频、首尾帧三种模式。不传图=文生视频，1张图=首帧生视频，2张图=首尾帧，自动生成有声视频，支持360P-1080P分辨率，3-15秒。'); } },
  { id: "kling-motion-control-v3", cat: "video", name: "可灵-动作控制 V3", get desc() { return uiText('可灵AI动作控制V3模型，基于V3引擎升级，通过上传参考图像和动作视频，让图片中的人物按照视频中的动作运动。支持std标准模式和pro高品质模式，可选择保留视频原声，人物朝向可与图片或视频一致。'); } },
  { id: "kling-v3-omni-shouweizhen", cat: "video", name: "可灵-Omni 首尾帧", get desc() { return uiText('可灵 V3 Omni 首尾帧模式，上传1张图作为首帧，或2张图作为首帧+尾帧，AI智能分镜生成有声视频，支持标准/高品质双模式，5-15秒。'); } },
  { id: "omni-flash", cat: "video", name: "omni-flash", get desc() { return uiText('Gemini Omni Flash 是谷歌推出的多模态 AI 视频大模型，支持文生视频与多图参考生视频，能精准理解真实世界物理规律，生成带音效的高清短视频。不上传图片则走文生视频，上传 1–3 张参考图可指定人物/物体/场景风格，支持 16:9 / 9:16 两种画面比例与 6/8/10 秒多档时长。'); } },
  { id: "wan2.6-shouzheng", cat: "video", name: "万相 2.6 首帧", get desc() { return uiText('万相2.6官方版图生视频模型，支持首帧图片驱动和纯文本生成两种模式，自动生成有声视频。提供快速和高质量两档画质，支持720P/1080P分辨率，最长可生成15秒电影级视频。'); } },
  { id: "kling-v3-video", cat: "video", name: "可灵-V3-video", get desc() { return uiText('快手可灵第三代视频生成模型，支持文生视频和图生视频，支持首尾帧控制，标准/高品质双模式，5-15秒有声视频，画质和运动表现全面升级。'); } },
  { id: "kling-motion-control", cat: "video", name: "可灵-动作控制", get desc() { return uiText('可灵AI动作控制模型，通过上传参考图像和动作视频，让图片中的人物按照视频中的动作运动。支持std标准模式和pro高品质模式，可选择保留视频原声，人物朝向可与图片或视频一致。'); } },
  { id: "wan2.6-cankaosheng", cat: "video", name: "万相 2.6 参考生", get desc() { return uiText('万相2.6官方版参考生视频模型，支持上传参考图片提取角色形象，生成单角色或多角色互动视频。提供快速和高质量两档画质，支持720P/1080P分辨率，最长可生成10秒视频。'); } },
  { id: "vidu-mv", cat: "video", name: "VIDU-音乐MV", get desc() { return uiText('Vidu 音乐MV：上传 1～7 张人物/风格参考图 + 1 个音频（首尾合成1～180秒）即可生成一条有叙事、有画面的 MV，支持 540p/720p/1080p 多画幅 + 可选对口型 + 自动字幕，按实际成片秒数计费。'); } },
  { id: "kling-v3-omni-videoref", cat: "video", name: "可灵-Omni 视频参考", get desc() { return uiText('可灵 V3 Omni 视频参考模式，上传参考视频 + 可选0-4张参考图，支持视频参考（参考运镜/风格生新视频）和视频编辑（指令修改原视频）两种玩法，按秒计费。'); } },
  { id: "omni_flash-10s", cat: "video", name: "Omni Flash 10秒", get desc() { return uiText('Omni Flash 由 Google Gemini 多模态大模型驱动，一句话即可生成 10 秒 720P 视频，还能上传最多 7 张参考图锁定人物、物体与场景。成片自带音效、画面流畅、理解精准，轻松快速产出短视频、广告与创意内容。'); } },
  { id: "kling-avatar-image2video", cat: "video", name: "可灵-数字人", get desc() { return uiText('可灵AI数字人模型，通过上传数字人参考图和音频文件，让图片中的人物开口说话。支持std标准模式和pro高品质模式，可定义数字人动作、情绪及运镜等。'); } },
  { id: "wan2.2-animate-mix", cat: "video", name: "万相-视频换人", get desc() { return uiText('万相2.2视频换人模型，上传一张人物图片和一段参考视频，AI将视频中的人物替换为图片中的人物，支持标准模式和专业模式。无需输入提示词。'); } },
  { id: "wan2.7-cankaosheng", cat: "video", name: "万相 2.7 参考生", get desc() { return uiText('阿里云万相2.7旗舰参考生视频模型，支持文本生视频和参考生视频两种模式。纯文本自动走文生视频(t2v)，上传参考图片或视频后自动切换为参考生视频(r2v)。支持720P/1080P分辨率，最长15秒视频生成。'); } },
  { id: "pixverse-c1-cankaosheng", cat: "video", name: "Pix C1 参考生", get desc() { return uiText('PixVerse C1 视频生成模型，专为打斗、法术特效及高速运动等动态场景优化。支持文生视频和参考生两种模式，不传图自动走文生，传图自动走参考生（最多7张），自动生成有声视频，支持360P-1080P分辨率，1-15秒。'); } },
  { id: "viduq2-cankaosheng", cat: "video", name: "Vidu Q2 参考生", get desc() { return uiText('Vidu Q2 参考生视频模型，上传1-7张参考图片，AI以图中主体为参考生成风格一致的高质量视频。提供标准版（细节丰富）和高质量（支持视频参考、视频编辑）两种模式，最高1080P分辨率，5-10秒时长可选。'); } },
  { id: "viduq3-turbo", cat: "video", name: "Vidu Q3 Turbo", get desc() { return uiText('Vidu Q3 Turbo 极速有声视频模型，上传 1 张图走首帧图生视频、2 张图走首尾帧过渡，音视频同步直出、台词音效一键生成。支持 540P/720P/1080P 与 1-16 秒时长，按秒计费，又快又省，是批量出片与快速验证创意的首选。'); } },
  { id: "pixverse-c1-shouweizhen", cat: "video", name: "Pix C1 首尾帧", get desc() { return uiText('PixVerse C1 视频生成模型，专为打斗、法术特效及高速运动等动态场景优化。支持首帧生视频和首尾帧两种模式，自动生成有声视频，支持360P-1080P分辨率，1-15秒。'); } },
  { id: "kling-v2-6", cat: "video", name: "可灵 2.6 Pro", get desc() { return uiText('快手推出的“物理世界模拟器”视频旗舰可灵 2.6，支持文生视频与单图生视频。凭借卓越的 Transformer 架构，仅需一张参考图即可生成符合真实物理规律的 1080p 电影级视频。它在光影一致性与大幅度运动表现上实现了质的飞跃，是能将静态灵感瞬间转化为动态大片的“光影造梦引擎”。'); }, legacy: true },
  { id: "pixverse-v5.6-r2v", cat: "video", name: "Pix V5.6 参考生", get desc() { return uiText('PixVerse V5.6 参考生视频模型，支持上传1-7张参考图片，AI参考图片中的角色、风格、场景融合生成有声视频。支持360P至1080P分辨率，5-10秒时长可选。'); } },
  { id: "vidu-jieshuoman", cat: "video", name: "VIDU-解说漫", get desc() { return uiText('Vidu 官方「解说漫」：以剧本驱动的解说向漫剧视频模型，支持 3–10 个角色/场景/道具参考图与独立角色音色，自带中英 TTS 与对口型。720P/1080P 多画幅可选，按实际成片秒数计费；上游推理时间较长（最长约 10 小时），请耐心等待。'); } },
  { id: "wan2.7-shouweizhen", cat: "video", name: "万相 2.7 首尾帧", get desc() { return uiText('阿里云万相2.7旗舰图生视频模型，支持首帧/首尾帧两种模式。上传1张图片自动走首帧生视频，上传2张图片自动走首尾帧生视频。支持720P/1080P分辨率，最长15秒视频生成。'); } },
  { id: "pixverse-v5.6-shouweizhen", cat: "video", name: "Pix V5.6 首尾帧", get desc() { return uiText('PixVerse V5.6 多模态视频生成，支持文生视频、图生视频、首尾帧三种模式。不传图=文生视频，1张图=首帧生视频，2张图=首尾帧，自动生成有声视频，支持360P-1080P分辨率，5-10秒。'); } },
  { id: "wan2.7-xuxie", cat: "video", name: "万相 2.7 视频续写", get desc() { return uiText('阿里云万相2.7视频续写模型，支持首段视频续写和首段视频+尾帧续写两种模式。上传视频片段自动续写，可选添加尾帧图片引导视频方向。支持720P/1080P分辨率，最长15秒视频生成。'); } },
  { id: "veo3.1-lite", cat: "video", name: "veo3.1-lite", get desc() { return uiText('Google最新的高级人工智能模型，veo3.1 lite 模式，支持视频自动配套音频生成，质量高价格很低，性价比最高的选择。'); }, legacy: true },
  { id: "hailuo-2.3", cat: "video", name: "海螺 2.3", get desc() { return uiText('海螺AI是MiniMax推出的视频生成模型，2.3版本在动作自然度、物理真实感和指令遵循能力上实现重大突破。提供标准版和极速版两种选择，极速版价格更优惠，适合批量创作。'); }, legacy: true },
  { id: "seedance-2.0-anci", cat: "video", name: "SD 2.0 按次", get desc() { return uiText('4–15 秒，720p，可选参考图片（最多 9 份）'); } },
  { id: "gk-video-3.5", cat: "video", name: "GK-video-3.5", get desc() { return uiText('720p/480p，1–15 秒，需提供首帧参考图（最多 1 份）'); } },
  { id: "minimax-h3", cat: "video", name: "MiniMax H3", get desc() { return uiText('4–15 秒，768P/1080P/2K/4K，可选首尾帧（最多 2 份），可选参考图片（最多 9 份），可选参考视频（最多 3 份），可选参考音频（最多 3 份）'); } },
  { id: "happywan", cat: "video", name: "HappyWan", get desc() { return uiText('480P/720P/1080P，2–45 秒，可选首尾帧（最多 2 份），可选参考图片（最多 50 份），可选参考视频（最多 10 份），可选参考音频（最多 10 份）'); } },
  { id: "hailuo-h3-cankaosheng", cat: "video", name: "海螺 H3 参考生", get desc() { return uiText('4–15 秒，480P/720P/768P/1080P/2K/4K，需提供参考图片（最多 9 份）'); } },
  { id: "wan3.0-video-quannengcankao", cat: "video", name: "万相3.0 全能参考", get desc() { return uiText('480P/720P/1080P，2–30 秒，可选参考图片（最多 10 份），可选参考视频（最多 5 份），可选参考音频（最多 5 份）'); } },
  { id: "seedance-2.5-guanfang-anmiao", cat: "video", name: "SD 2.5 满血版 按秒", get desc() { return uiText('4–30 秒，480p/720p/1080p，可选参考图片（最多 30 份），可选参考视频（最多 10 份），可选参考音频（最多 10 份）'); } },
  { id: "hailuo-h3-quannengcankao", cat: "video", name: "海螺 H3 全能参考", get desc() { return uiText('4–15 秒，480P/720P/768P/1080P/2K/4K，可选参考图片（最多 9 份），可选参考视频（最多 3 份），可选参考音频（最多 3 份）'); } },
  { id: "seedance-2.0-guanfang-anmiao", cat: "video", name: "SD 2.0 满血版 按秒", get desc() { return uiText('4–15 秒，480p/720p/1080p/4K，可选参考图片（最多 9 份），可选参考视频（最多 3 份），可选参考音频（最多 3 份）'); } },
  { id: "kling-v4-video", cat: "video", name: "可灵-V4-video", get desc() { return uiText('720p/1080p，3–30 秒，可选参考图片（最多 10 份），可选参考视频（最多 5 份）'); } },
  { id: "seedance-2.0-anmiao-quannengcankao", cat: "video", name: "SD 2.0 全能参考 按秒", get desc() { return uiText('480p/720p/1080p/4K，4–15 秒，可选参考图片（最多 9 份），可选参考视频（最多 3 份），可选参考音频（最多 3 份）'); } },
  { id: "wan3.0", cat: "video", name: "万相 3.0", get desc() { return uiText('480P/720P/1080P，2–30 秒，可选首尾帧（最多 2 份），可选参考文档（最多 1 份），可选参考图片（最多 10 份），可选参考视频（最多 5 份），可选参考音频（最多 5 份）'); } },
  { id: "magi-2", cat: "video", name: "MAGI 2", get desc() { return uiText('1080p，4–30 秒，可选首尾帧（最多 2 份），可选参考图片（最多 10 份），可选参考视频（最多 5 份），可选参考音频（最多 5 份）'); } },
  { id: "hailuo-h3", cat: "video", name: "海螺 H3 文生视频", get desc() { return uiText('4–15 秒，480P/720P/768P/1080P/2K'); } },
  { id: "hailuo-h3-shouweizhen", cat: "video", name: "海螺 H3 首尾帧", get desc() { return uiText('4–15 秒，480P/720P/768P/1080P/2K/4K，需提供首尾帧（最多 2 份）'); } },
  { id: "muse-video", cat: "video", name: "Muse Video", get desc() { return uiText('720p，4–30 秒，可选参考图片（最多 1 份）'); } },
  { id: "seedance-2.5-flash", cat: "video", name: "SD 2.5 Flash", get desc() { return uiText('4–30 秒，480p/720p，可选参考图片（最多 30 份），可选参考视频（最多 10 份），可选参考音频（最多 10 份）'); } },
  { id: "seedance-2.5-guanfang", cat: "video", name: "SD 2.5 满血版", get desc() { return uiText('4–30 秒，480p/720p/1080p，可选参考图片（最多 30 份），可选参考视频（最多 10 份），可选参考音频（最多 10 份）'); } },
  { id: "seedance-2.5-anmiao-quannengcankao", cat: "video", name: "SD 2.5 全能参考 按秒", get desc() { return uiText('480p/720p/1080p，4–30 秒，可选参考图片（最多 30 份），可选参考视频（最多 10 份），可选参考音频（最多 10 份）'); } },
  { id: "seedance-2.0-guanfang", cat: "video", name: "SD 2.0 满血版", get desc() { return uiText('4–15 秒，480p/720p/1080p/4K，可选参考图片（最多 9 份），可选参考视频（最多 3 份），可选参考音频（最多 3 份）'); } },
  { id: "video-enhance", cat: "video", name: "视频超分", get desc() { return uiText('720p/1080p/2k/4k/8k，需提供源视频（最多 1 份）'); } },
  { id: "seedance-2.0-anmiao", cat: "video", name: "SD 2.0 首尾帧 按秒", get desc() { return uiText('480p/720p/1080p/4K，4–15 秒，可选首尾帧（最多 2 份）'); } },
  { id: "seedance-2.0-anmiao-cankaosheng", cat: "video", name: "SD 2.0 参考生 按秒", get desc() { return uiText('480p/720p/1080p/4K，4–15 秒，需提供参考图片（最多 9 份）'); } },
  { id: "gk-video-3", cat: "video", name: "GK-video-3", get desc() { return uiText('6/10 秒，可选首帧参考图（最多 1 份）'); } },
  { id: "magi-2-anci", cat: "video", name: "MAGI 2 按次", get desc() { return uiText('1080p，5 秒，可选参考图片（最多 10 份），可选参考视频（最多 5 份），可选参考音频（最多 5 份）'); } },
  { id: "wand-vega-video-1.5", cat: "video", name: "Vega Video 1.5", get desc() { return uiText('480P/720P/1080P/2K/4K，4–15 秒，可选首尾帧（最多 2 份），可选参考图片（最多 9 份），可选参考视频（最多 3 份）'); } },
  { id: "viduq4-preview", cat: "video", name: "Vidu Q4 Preview", get desc() { return uiText('540p/720p/1080p/2K/4K，3–16 秒，可选首帧参考图（最多 1 份），可选参考图片（最多 15 份），可选参考音频（最多 3 份）'); } },
  { id: "seedance-2.5-anmiao", cat: "video", name: "SD 2.5 参考生 按秒", get desc() { return uiText('480p/720p/1080p，4–30 秒，需提供参考图片（最多 30 份）'); } },
  { id: "doubao-seedance-2-5-cankaosheng", cat: "video", name: "SD 2.5 参考生", get desc() { return uiText('4–30 秒，480p/720p/1080p，需提供参考图片（最多 30 份）'); } },
  { id: "seedance-2.5-anci", cat: "video", name: "SD 2.5 按次", get desc() { return uiText('5–30 秒，720p，可选参考图片（最多 9 份）'); } },
  { id: "kling-v4-flash", cat: "video", name: "可灵-V4-flash", get desc() { return uiText('720p，3–20 秒，可选首帧图（最多 1 份），可选参考视频（最多 1 份）'); } },
  { id: "wand-vega-video-1.0", cat: "video", name: "Vega Video 1.0", get desc() { return uiText('480P/720P/1080P/2K/4K，4–15 秒，可选首尾帧（最多 2 份），可选参考图片（最多 9 份），可选参考视频（最多 3 份）'); } },
  { id: "doubao-seedance-2-5-quannengcankao", cat: "video", name: "SD 2.5 全能参考", get desc() { return uiText('4–30 秒，480p/720p/1080p，可选参考图片（最多 30 份），可选参考视频（最多 10 份），可选音频文件（最多 10 份）'); } },
  { id: "omni-1.1", cat: "video", name: "Omni 1.1", get desc() { return uiText('720P/1080P/4K，3–10 秒，可选首帧参考图（最多 1 份）'); } },
  { id: "seedance-2.5-anmiao-shouweizhen", cat: "video", name: "SD 2.5 首尾帧 按秒", get desc() { return uiText('480p/720p/1080p，4–30 秒，需提供首尾帧（最多 2 份）'); } },
  { id: "hailuo-h3-max-shouweizhen", cat: "video", name: "海螺 H3 Max 首尾帧", get desc() { return uiText('5–15 秒，480P/768P，需提供首尾帧（最多 2 份）'); } },
  { id: "wan3.0-video-cankaosheng", cat: "video", name: "万相3.0 参考生", get desc() { return uiText('480P/720P/1080P，2–30 秒，可选参考图片（最多 10 份），可选参考文档（最多 1 份）'); } },
  { id: "hailuo-h3-max", cat: "video", name: "海螺 H3 Max 文生视频", get desc() { return uiText('5–15 秒，480P/768P'); } },
  { id: "doubao-seedance-2-5-260628", cat: "video", name: "SD 2.5 文生", get desc() { return uiText('4–30 秒，480p/720p/1080p'); } },
  { id: "minimax-h3-max", cat: "video", name: "MiniMax H3 Max", get desc() { return uiText('5–15 秒，480P/768P，可选首尾帧（最多 2 份）'); } },
  { id: "doubao-seedance-2-5-shouweizhen", cat: "video", name: "SD 2.5 首尾帧", get desc() { return uiText('4–30 秒，480p/720p/1080p，需提供首尾帧（最多 2 份）'); } },
  { id: "vo3.1", cat: "video", name: "VO3.1", get desc() { return uiText('8 秒，可选参考图片（最多 3 份）'); } },
  { id: "wan3.0-video-shouweizhen", cat: "video", name: "万相3.0 首尾帧", get desc() { return uiText('480P/720P/1080P，2–30 秒，需提供首尾帧（最多 2 份）'); } },
  { id: "wan3.0-video", cat: "video", name: "万相3.0 文生视频", get desc() { return uiText('480P/720P/1080P，2–30 秒'); } },
  { id: "seedance-2.5-anmiao-wensheng", cat: "video", name: "SD 2.5 文生 按秒", get desc() { return uiText('480p/720p/1080p，4–30 秒'); } },
  { id: "omni_flash-10s-fl", cat: "video", name: "Omni Flash 首尾帧", get desc() { return uiText('需提供首尾帧（最多 2 份）'); } },
  { id: "hailuo-h3-zaishengcheng", cat: "video", name: "海螺 H3 视频升2K", get desc() { return uiText('需提供768P源视频（最多 1 份），可选参考图片（最多 9 份）'); } },
  { id: "video-erase", cat: "video", name: "视频去水印", get desc() { return uiText('需提供源视频（最多 1 份）'); } },
  { id: "gem-3.8-tts", cat: "voice", name: "GEM-3.8-TTS", get desc() { return uiText('多语言单人朗读或双人对话，30 种预置音色，输出 WAV。双人对话按“角色名：台词”分行输入，可在风格中控制语气。'); } },
  { id: "speech-2.8", cat: "voice", name: "海螺 语音克隆 2.8", get desc() { return uiText('MiniMax 海螺语音克隆模型，支持上传音频复刻你的专属音色，首次激活后永久有效。提供 HD 高清和 Turbo 极速两种合成质量，支持语速、语调、情绪、音效等精细调节，适用于有声读物、配音、播客等场景。'); } },
  { id: "doubao-tts-2.0", cat: "voice", name: "豆包 语音合成 2.0", get desc() { return uiText('火山引擎豆包语音合成2.0，支持上百种精品音色，支持多情感、多语种、长文本合成（最大10万字符），音质自然流畅。'); } },
  { id: "gemini-3.1-flash-tts-preview", cat: "voice", name: "Gemini-3.1-TTS", get desc() { return uiText('Google Gemini 3.1 Flash 原生文字转语音模型，支持30种预置音色和24种语言，支持双人对话，支持自然语言描述语气，速度更快、价格更优。'); }, legacy: true },
  { id: "gemini-2.5-pro-preview-tts", cat: "voice", name: "Gemini-2.5-TTS", get desc() { return uiText('Google Gemini 原生文字转语音模型，支持30种预置音色和24种语言，支持双人对话，支持自然语言描述语气，跟主流剪辑软件的AI配音不是一个级别的东西。'); }, legacy: true },
  { id: "doubao-seed-tts-3.0", cat: "voice", name: "豆包 语音合成 3.0", get desc() { return uiText('预设音色、多种方言和语速，支持表达指令与行内标签。'); } },
  { id: "doubao-seed-audio-1-5-261128", cat: "voice", name: "豆包 音频生成 1.5", get desc() { return uiText('根据文本合成多说话人音频，支持调节语速、音调和采样率。'); } },
  { id: "doubao-seed-audio-1-5-cankaosheng", cat: "voice", name: "豆包 音频生成 1.5 参考生", get desc() { return uiText('可选参考图片（最多 1 份），可选参考音频（最多 6 份）'); } },
  { id: "doubao-seed-audio-1-5-cankaosheng-shipin", cat: "voice", name: "豆包 音频生成 1.5 视频参考生", get desc() { return uiText('需提供参考视频（最多 1 份），可选参考音频（最多 6 份）'); } },
  { id: "doubao-seed-audio-1-5-fanpei", cat: "voice", name: "豆包 音频生成 1.5 视频翻配", get desc() { return uiText('需提供源视频（最多 1 份）'); } },
  { id: "doubao-seed-audio-1-5-fengui", cat: "voice", name: "豆包 音频生成 1.5 分轨", get desc() { return uiText('需提供待分轨音频（最多 1 份）'); } },
  { id: "suno-v6", cat: "music", name: "Suno 音乐生成 6", get desc() { return uiText('支持人声歌曲和纯音乐。可选 V6、V6 Wild 或 V6 Mini，一次生成两首供挑选。'); } },
  { id: "suno-v4.5", cat: "music", name: "Suno 音乐生成 4.5", get desc() { return uiText('Suno V4.5（chirp-auk）音乐生成模型，输入歌词与风格描述即可生成完整人声歌曲，支持纯音乐、续写、卡拉OK 字幕。最长 4 分钟、最快 80 秒成曲。'); } },
  { id: "music-2.5+", cat: "music", name: "海螺 音乐生成 2.5+", get desc() { return uiText('MiniMax 海螺音乐生成增强模型，支持歌曲生成和纯音乐生成两种模式。歌曲模式下输入歌词和风格描述生成完整歌曲；纯音乐模式下仅需风格描述即可生成无人声的纯器乐音乐。支持 AI 歌词创作、14+ 曲式结构标签精准控制、多风格混合，带来专业级编曲混音。'); } },
  { id: "music-2.5", cat: "music", name: "海螺 音乐生成 2.5", get desc() { return uiText('MiniMax 海螺音乐生成模型，输入歌词和风格描述即可生成完整歌曲。支持 AI 歌词创作、14+ 曲式结构标签精准控制、多风格混合（流行/摇滚/电子/古典/爵士等），带来高保真人声演唱和专业级编曲混音。'); } },
];

const _byId = new Map<string, RelayMediaModel>(RELAY_MEDIA.map((m) => [m.id, m]));

/** 按 id 取整条中转站媒体模型（非中转站模型返回 undefined）。 */
export function relayMedia(id: string): RelayMediaModel | undefined {
  return _byId.get(id.trim().toLowerCase()) ?? _byId.get(id.slice(id.lastIndexOf('/') + 1).trim().toLowerCase());
}

/** 按 id 取归属角色；不是中转站媒体模型时返回 undefined（调用方据此回退正则）。 */
export function relayCat(id: string): RelayCat | undefined {
  return relayMedia(id)?.cat;
}

/** 取某一类（或全部）中转站媒体模型的 id 列表；用于拼接预设 presetModels。 */
export function relayMediaIds(cat?: RelayCat): string[] {
  return (cat ? RELAY_MEDIA.filter((m) => m.cat === cat) : RELAY_MEDIA).map((m) => m.id);
}

// 只补入本次文档列出的型号，原有的自定义型号和历史型号保持原顺序。
const currentIds = [...RELAY_CHAT_IDS, ...RELAY_MEDIA.filter(m => !m.legacy).map(m => m.id)];

export function missingRelayModels(p: { type: string; baseURL: string; models: string[]; shared?: boolean }): string[] {
  if (p.shared || p.type !== 'openai-compatible' || !/^https:\/\/(?:api\.)?lk(?:888|666)\.ai(?:\/v1)?\/?$/i.test(p.baseURL)) return [];
  const known = new Set(p.models);
  return currentIds.filter(id => !known.has(id));
}
