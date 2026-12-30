import { ui as uiText } from '../i18n/ui.js';
import { apiPost, apiGet, apiPut, apiDelete, friendlyStatus, NETWORK_ERR, handleUnauthorized } from './client.js';
import { useAuthStore } from '../stores/auth.js';
import { readNdjsonStream } from '../utils/ndjson.js';
import type { StudioProjectContent } from '../utils/studio-project-doc.js';
import type { StudioEdlSegment } from '../utils/studio-edl.js';
import type { ClipEffect, ExportOverlayItem, ExportAudioItem } from '../utils/timeline.js';

/** 导出段的上线形状：无效果＝二元 [start,end]（与 v1 逐字节一致）；挂了效果层＝三元 [start,end,effects]（该段的主流剪辑式非破坏叠加效果）。 */
export type StudioExportSeg = [number, number] | [number, number, ClipEffect[]];

/**
 * 智能录屏创作系统（OwlAgent Studio·C1–C8 的 AI 编排层）前端接口。
 *
 * 范围（用户 2026-07-14 明令）：录屏采集、自动剪辑全部在 OwlAgent 系统里做，不外包给任何客户端——
 * 录屏走浏览器 getDisplayMedia + MediaRecorder（StudioPanel）；一键「自动剪掉停顿」走 /api/studio/autocut（引擎 + ffmpeg 真剪）；
 * 智能封面(C1) / 智能海报(C8) / 录音转字幕(C2) 走各自端点。逐帧对齐(C3 analyze) / 智能剪辑(C3 edit) 所需的帧由前端从录像里抽，
 * 能力矩阵里未成的仍如实标注，绝不假装已交付。
 */

/** 画面比例：横屏 16:9 / 竖屏 9:16（与引擎 studio.py 常量一致）。智能封面/智能海报只按画布朝向取这两种。 */
export type StudioAspect = '16:9' | '9:16';

/** 配图 / 图生视频的自定义画面比例："W:H" 任意正整数比（如 16:9 / 9:16 / 1:1 / 4:5）。
 *  引擎会校验并对空/非法值兜底（配图退横屏 16:9、图生视频退自适应），前端不用担心传错格式会报错。 */
export type StudioAspectFree = string;

/** 引擎产出的一张图：b64 + mime（合成 LOGO / 水印后 mime 多为 image/jpeg）。前端拼成 data URL 显示 / 下载。 */
export interface StudioImage {
  b64?: string;
  mime?: string;
  url?: string;
}

/** 封面 / 海报结果：图 + 可选说明（海报附「中央耐脏低对比」设计说明）。
 *  logo＝仅智能海报回：本角色标准 LOGO 原字节（b64+mime）——LOGO 不烧进背景图，改由前端把它当**可移动可缩放的画中画**单独叠上（用户 2026-07-17 明令）。品牌主题关 / 没配 LOGO 时不带。 */
export interface StudioImageResult {
  images: StudioImage[];
  note?: string;
  logo?: { b64: string; mime: string };
  title?: string; // 仅智能海报回：AI 通读整条视频凝练、真正印到海报上的主标题（干净文字，供前端显给用户看清 AI 到底总结出了什么）。
}

/** 一条字幕：起止毫秒 + 文本 + 断行。 */
export interface StudioCue {
  start: number;
  end: number;
  text: string;
  lines?: string[];
}

/** 字幕结果：给分段→cues + SRT + VTT + 时间轴说明；只给录音→transcript + note（如实无逐句时间轴）。 */
export interface StudioSubtitleResult {
  cues?: StudioCue[];
  srt?: string;
  vtt?: string;
  timing_note?: string;
  transcript?: string;
  note?: string;
}

/** 封面 / 海报入参（两端点同口径；海报主要用 title）。custom＝海报专用·用户在按钮下方自填的提示词（完全按它定制背景海报·最高优先·封面不用）。
 *  frameImage＝海报专用·这条视频当前预览画面的代表截图（JPEG data URL）——像在对话窗口发一张截图那样，让识图的对话模型看着它定海报的风格/色调（用户 2026-07-17）。抓不到就不带、海报照常按文字生成。 */
export interface StudioImageInput {
  title: string;
  summary?: string;
  frameDesc?: string;
  aspect?: StudioAspect;
  extra?: string;
  custom?: string;
  frameImage?: string;
}

/** C1 智能封面：标题(+摘要 / 代表帧描述) → 融合品牌规范生成封面主视觉。需已配置生图模型。 */
export function studioCover(input: StudioImageInput): Promise<StudioImageResult> {
  return apiPost<StudioImageResult>('/api/studio/cover', input);
}

/** C8 智能背景海报：标题 → 生成「中央耐脏低对比、供视频覆盖、边缘出彩」的品牌化衬底（附设计说明）。需已配置生图模型。 */
export function studioPoster(input: StudioImageInput): Promise<StudioImageResult> {
  return apiPost<StudioImageResult>('/api/studio/poster', input);
}

/** 字幕一键配图：选中一句字幕的文字 → 据它的意思生成一张可当视频画面用的配图（画面内不出文字、不贴 LOGO/水印，与封面/海报不同——它是「画面内容」不是品牌物料）。
 *  需已配置生图模型；没配即后端如实 400（这里会抛带人话的错误），绝不假装出图。 */
export function studioIllustrate(
  text: string,
  opts?: { aspect?: StudioAspectFree; extra?: string },
): Promise<StudioImageResult> {
  return apiPost<StudioImageResult>('/api/studio/illustrate', {
    text,
    ...(opts?.aspect ? { aspect: opts.aspect } : {}),
    ...(opts?.extra ? { extra: opts.extra } : {}),
  });
}

/** 图生视频结果：一段视频（b64 + mime + 真实时长秒）+ 可选说明。没配视频模型/生成失败时后端如实报错（这里会抛带人话的错误），绝不假装出片。 */
export interface StudioVideoResult {
  video?: { b64: string; mime: string; seconds?: number };
  note?: string;
}

/** 字幕配图一键图生视频：把一张配图（imageB64）当首帧、连同「当初为它配图的那句字幕文字」(text) 一起交给当前生效的视频大模型，生成一小段视频。
 *  需已配置视频模型；没配即后端如实 400（这里会抛带人话的错误），绝不假装出片。seconds 可选（缺省引擎按 5 秒）。 */
export function studioImageToVideo(
  imageB64: string,
  imageMime: string,
  text: string,
  opts?: { seconds?: number; aspect?: StudioAspectFree },
): Promise<StudioVideoResult> {
  return apiPost<StudioVideoResult>('/api/studio/image-to-video', {
    imageB64,
    imageMime,
    ...(text ? { text } : {}),
    ...(opts?.seconds ? { seconds: opts.seconds } : {}),
    ...(opts?.aspect ? { aspect: opts.aspect } : {}),
  });
}

/** C2 智能字幕·从录音识别整段文字（如实无逐句时间轴）。需已配置语音识别模型（火山方舟豆包）。 */
export function studioSubtitleFromAudio(
  audioB64: string,
  format?: string,
): Promise<StudioSubtitleResult> {
  return apiPost<StudioSubtitleResult>('/api/studio/subtitle', { audioB64, format });
}

// —— 2.1 能力探测与前端灰显（开发计划二期 2.1·降级先行）——
// 只读当前用户模型配置，如实回「各智能用途是否已配置可用」——后端保证只回布尔 + 人话提示、绝不含任何密钥。
// 前端据此把没配好用途的智能按钮置灰并给诚实降级提示：探测口径与真调用同源，杜绝「探测说能用、真点又报错」。

/** 一个智能用途的就绪键（对话推理/视觉理解/语音识别/语音合成/平面生图/音乐生成）。 */
export type StudioRoleKey = 'dialogue' | 'vision' | 'asr' | 'voice' | 'image' | 'music';

/** 一个用途的就绪情况（供灰显与诚实提示；不含任何密钥）。 */
export interface StudioRoleCap {
  key: StudioRoleKey;
  /** 用途中文名。 */
  label: string;
  /** 是否已配置可用。 */
  ready: boolean;
  /** 这个用途在创作台里解锁哪些智能能力（人话）。 */
  unlocks: string;
  /** 没配置 / 会降级时的诚实指引。 */
  hint: string;
  /** 视觉理解由对话模型兼任、无独立用途——据此前端如实标注。 */
  ridesOnDialogue?: boolean;
}

/** 按「智能功能」汇总的可用性（前端直接据此 gate 按钮，不各自从 roles 推导——同一逻辑只留一处）。 */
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

/** 创作台智能能力矩阵：六用途就绪 + 派生的功能开关。 */
export interface StudioCapabilities {
  roles: StudioRoleCap[];
  features: StudioFeatureFlags;
}

/** 探测当前用户创作台可用的智能能力（灰显 / 诚实降级用；后端纯读模型配置·绝不返回密钥）。 */
export function studioCapabilities(): Promise<StudioCapabilities> {
  return apiGet<StudioCapabilities>('/api/studio/capabilities');
}

// —— 2.5 智能理解(analyze) / 智能剪辑(edit)：为「一键智能剪辑」串起「抽帧 → 识图对齐 → 出剪辑清单 → 落时间轴」 ——
//   analyze：引擎不解码视频——只给 durationMs 回一份抽帧计划让客户端去抽帧，客户端抽好帧再调一次做识图 + 语音对齐；
//   edit：把对齐上下文喂对话模型出 EDL，没配模型 / 产出不合法则降级『光标空闲段自动剪辑』，没遥测则如实报错（绝不编造）。

/** 一帧（客户端从录像里抽出）：毫秒时间点 + 该帧 dataURL。 */
export interface StudioFrame {
  t: number;
  dataUrl: string;
}

/** 多模态对齐的一行：时刻(ms) + 类型 + 文本（语音句/字幕）或画面描述。 */
export interface StudioAlignRow {
  t: number;
  kind: string;
  text?: string;
  desc?: string;
}

/** analyze 态一：只给时长 → 抽帧计划（一串毫秒时间点，交客户端各抽一帧）。 */
export interface StudioFramePlan {
  mode: 'plan';
  frame_plan: number[];
  note?: string;
}

/** analyze 态二：给帧 / 语音 → 逐帧识图描述 + 对齐时间轴。 */
export interface StudioAnalyzeAligned {
  mode: 'analyze';
  frames: Array<{ t: number; desc: string }>;
  alignment: StudioAlignRow[];
  note?: string;
}

/** studio-analyze 两态：抽帧计划 或 识图对齐（据 mode 区分）。 */
export type StudioAnalyzeResult = StudioFramePlan | StudioAnalyzeAligned;

/** analyze 入参：三者取其一即可（只给 durationMs 取抽帧计划；给 frames 逐帧识图；只给 asrSentences 仅语音对齐）。 */
export interface StudioAnalyzeInput {
  frames?: StudioFrame[];
  durationMs?: number;
  asrSentences?: unknown[];
  subtitles?: unknown[];
  intervalS?: number;
  maxFrames?: number;
}

/** C3 前置 · 多模态对齐（逐帧识图走当前生效对话模型；识图不支持时自动降级为仅语音时间轴对齐、如实注明）。 */
export function studioAnalyze(input: StudioAnalyzeInput): Promise<StudioAnalyzeResult> {
  return apiPost<StudioAnalyzeResult>('/api/studio/analyze', input);
}

/** 智能剪辑结果：来源(ai / 光标空闲段降级 / 剪停顿降级) + EDL 决策清单 + 安全校验（越界/重叠/超比例）+ 降级说明。 */
export interface StudioEditResult {
  source: 'ai' | 'idle-fallback' | 'silence-fallback';
  edl: { segments: StudioEdlSegment[] };
  validation: { ok: boolean; errors: string[]; cut_ratio: number };
  note?: string;
}

/** edit 入参：视频总时长(ms·必填>0) + 对齐上下文 + 最多剪掉比例 + 受保护区间 + 光标遥测（降级用）。 */
export interface StudioEditInput {
  totalMs: number;
  context?: string;
  alignment?: StudioAlignRow[];
  maxCutRatio?: number;
  lockedRanges?: Array<[number, number]>;
  cursorTelemetry?: Array<{ t: number }>;
}

/** C3 智能剪辑：多模态对齐 → 对话模型出 EDL；没配模型 / 产出不合法 → 降级链『光标空闲段』→『剪停顿』，两样都没有则如实报错（绝不编造）。 */
export function studioEdit(input: StudioEditInput): Promise<StudioEditResult> {
  return apiPost<StudioEditResult>('/api/studio/edit', input);
}

/** 自动剪辑报告：源时长 / 成片时长 / 剪掉秒数 / 段数 / 比例等（引擎 screencut.plan_autocut 产出，如实非估算）。 */
export interface StudioAutocutReport {
  duration_s?: number;
  final_s?: number;
  removed_s?: number;
  cut_count?: number;
  cut_ratio?: number;
  capped?: boolean;
  has_audio?: boolean;
  [k: string]: unknown;
}

/** 自动剪辑结果：cut=true 附成片同源 URL + 报告；cut=false 表示没有可剪的停顿（如实不产文件、不假装）。 */
export interface StudioAutocutResult {
  cut: boolean;
  url?: string;
  bytes?: number;
  report?: StudioAutocutReport;
  message?: string;
}

/** 自动剪辑入参：源容器扩展名 / 停顿判定阈值 / 最多剪掉比例 + 进度回调（每到一个新阶段就回调一次，供面板实时上屏）。 */
export interface StudioAutocutOptions {
  ext?: string;
  minIdleMs?: number;
  maxCutRatio?: number;
  /** 进度阶段文案（读取视频信息…/分析画面静止段…/分析静音段…/剪掉 N 段·拼接成片…/保存成片…），边剪边报、别让用户干瞪「剪辑中…」。 */
  onStatus?: (text: string) => void;
}

/**
 * 一键「自动剪掉停顿」：把录像原始字节以 octet-stream 直传后端 → 引擎 studio-autocut + ffmpeg 真检测「静音且静止」的废片剪掉 → 成片同源 URL。
 * 录像可能很大，走原始字节流（不进 JSON）；没有可剪的停顿则 cut=false（如实告知，绝不假装剪过）。
 *
 * 后端在 ffmpeg 期间「边剪边推」进度（application/x-ndjson，每行一个 {type:'status'|'result'|'error'} 事件），
 * 这里逐行读、把 status 透给 onStatus 实时上屏，收到 result 收尾、收到 error 抛出——绝不像 apiFetch 那样等整段读完才给结果。
 * 前置的诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON，非 2xx 时解析 {error} 抛出。
 */

/** studio blob 作业端点统一骨架（2026-08-25·12 个 NDJSON 端点归一·同一逻辑只留一处）：
 *  鉴权头（octet-stream+Bearer）+ POST + 三层诚实报错（网络断给 NETWORK_ERR·当前会话 401 清登录并广播·4xx/5xx 取 {error} 或状态码人话）
 *  + NDJSON 流收口（status→onStatus 播报、result→收口、error→抛）。三句失败话术仍各端点自带（逐字节不变）。
 *  （studioAutoSubtitle 的 no_timing 软回退形状独特·刻意不走本骨架。） */
async function studioBlobJob<T>(
  fetchPath: string,
  body: Blob,
  opts: { onStatus?: (text: string) => void; noStreamMsg: string; failMsg: string; noResultMsg: string },
): Promise<T> {
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/octet-stream' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  let res: Response;
  try {
    res = await fetch(fetchPath, { method: 'POST', body, headers });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  if (!res.ok) {
    // spawn/流式之前的诚实 4xx/5xx：响应体是单个 JSON {error}
    let msg = friendlyStatus(res.status);
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) msg = j.error;
    } catch {
      /* 非 JSON，就用状态码兜底文案 */
    }
    throw new Error(msg);
  }
  if (!res.body) throw new Error(opts.noStreamMsg);

  let result: T | null = null;
  let streamErr = '';
  await readNdjsonStream(res.body, (ev) => {
    if (ev.type === 'status' && typeof ev.text === 'string') opts.onStatus?.(ev.text);
    else if (ev.type === 'result' && ev.data) result = ev.data as T;
    else if (ev.type === 'error') streamErr = String((ev as { error?: unknown }).error || opts.failMsg);
  });
  if (streamErr) throw new Error(streamErr);
  if (!result) throw new Error(opts.noResultMsg);
  return result;
}

export async function studioAutocut(blob: Blob, opts: StudioAutocutOptions = {}): Promise<StudioAutocutResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  if (opts.minIdleMs != null) q.set('minIdleMs', String(opts.minIdleMs));
  if (opts.maxCutRatio != null) q.set('maxCutRatio', String(opts.maxCutRatio));
  const qs = q.toString();

  return studioBlobJob<StudioAutocutResult>(
    `/api/studio/autocut${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('自动剪辑没有返回数据流'),
      failMsg: uiText('自动剪辑失败，请稍后重试'),
      noResultMsg: uiText('自动剪辑没有产出结果'),
    },
  );
}

/** 时间线导出报告：拼了几段、每段素材区间、成片时长、源时长、有无音轨（single_track=true 标明 v1 只单轨顺拼）。 */
export interface StudioTimelineExportReport {
  segment_count?: number;
  segments?: Array<[number, number]>;
  final_s?: number;
  source_s?: number;
  has_audio?: boolean;
  single_track?: boolean;
  /** 目标画布回执（仅切了竖/横/方时才有）：成片实际的宽高与装框方式。 */
  canvas?: { width: number; height: number; fit: string };
  [k: string]: unknown;
}

/** 时间线导出结果：成片同源 URL + 字节数 + 报告。 */
export interface StudioTimelineExportResult {
  url: string;
  bytes?: number;
  report?: StudioTimelineExportReport;
}

/** 时间线导出入参：源容器扩展名 / 段清单（秒·源内时间·按时间线从左到右·挂了效果的段带第三位 effects） + 进度回调。 */
export interface StudioTimelineExportOptions {
  ext?: string;
  segments: Array<StudioExportSeg>;
  /** 目标画布（竖/横/方切换）：给了就把成片装进这块画布出片；不给＝按素材原尺寸导出。fit＝contain 补黑边不裁切 / cover 裁切铺满 / blur 模糊铺满（留白处用同一画面放大模糊铺底）。 */
  canvas?: { width: number; height: number; fit: 'contain' | 'cover' | 'blur' };
  /** 可编辑字幕轨（已按导出压缩后时间重映射成秒·[{start,end,text,style?}]）：给了就把字幕硬烧进成片；不给＝不烧。空句已在前端剔除。
   *  每句可带 style＝逐句外观（颜色 white/yellow/black·位置 bottom/top·字号 xsmall/small/normal/large），非默认才带·后端白名单精确收、引擎编成内联标签逐句烧。
   *  拖过位置的还带 x/y（归一中心 0..1·成对），拖过四角的还带 scale（>0·覆盖字号档）——用户 2026-07-18「字幕可在预览里拖动位置、拖四角缩放大小」，导出走原生 ASS \pos/\fscx 与预览逐像素同位。 */
  cues?: Array<{ start: number; end: number; text: string; style?: { color: string; pos: string; size: string; x?: number; y?: number; scale?: number } }>;
  /** 字幕整片默认外观（颜色 white/yellow/black·位置 bottom/top）：作为没带逐句 style 的那些句的底色；不给＝白字底部（零回归）。仅在有 cues 时生效。 */
  cueStyle?: { color: string; position: string };
  /** 整片输出效果（beautify 美化衬底 / progress 加进度条）：给了就在拼好成片后、烧字幕前对整片整体套一遍；不给＝不套（零回归）。固定顺序先衬底后进度条。 */
  outputEffects?: string[];
  /** 去黑边：true＝导出时自动探测源四周纯黑边、在装画布之前裁掉；不给/false＝不去（零回归）。本身没黑边则照常导出、报表如实标注 applied:false。 */
  deblack?: boolean;
  /** 进度阶段文案（读取视频信息…/按时间线拼接 N 段…/保存成片…），边导边报、别让用户干瞪「导出中…」。 */
  onStatus?: (text: string) => void;
}

/**
 * 「按时间线导出成片」v1：把剪辑器时间线视频轨各片段的素材区间逐段切、按时间线顺序拼成一份 MP4。
 * 段清单是小数据走查询串；录像原始字节以 octet-stream 直传（不进 JSON）。诚实边界 v1：只单轨顺拼——空档不产黑场、多轨叠加/画面变换不纳入。
 *
 * 后端在 ffmpeg 期间「边导边推」进度（application/x-ndjson，每行一个 {type:'status'|'result'|'error'} 事件），
 * 这里逐行读、把 status 透给 onStatus 实时上屏，收到 result 收尾、收到 error 抛出。
 * 前置的诚实 4xx/5xx（媒体未就绪 500 / 空段或空录像 400 / 超上限 413）仍是一次性 JSON，非 2xx 时解析 {error} 抛出。
 */
export async function studioTimelineExport(blob: Blob, opts: StudioTimelineExportOptions): Promise<StudioTimelineExportResult> {
  // ★Studio 审查发现③（2026-09-12）：参数不再塞查询串——自动字幕整轨这类大致本会撞 Node 16KB 头上限
  //   （431 且文案看不懂；「录屏→自动字幕→导出」5 分钟以上视频必炸）。改走请求体首行 {"_params":…}\n
  //   + 录像字节（与后端多素材接收器同一种「头行+字节」线规）；后端两路都认（查询串照旧·老客户端零回归）。
  const params: Record<string, unknown> = {};
  if (opts.ext) params.ext = opts.ext;
  params.segments = opts.segments || [];
  if (opts.canvas) params.canvas = opts.canvas; // 目标画布（导出真按竖/横/方出片）
  if (opts.cues && opts.cues.length) params.cues = opts.cues; // 字幕 cues（导出真烧字幕；大轨也不再撞上限）
  if (opts.cueStyle) params.cueStyle = opts.cueStyle; // 字幕颜色/位置样式（白名单后端照旧收）
  if (opts.outputEffects && opts.outputEffects.length) params.outputEffects = opts.outputEffects; // 整片输出效果
  if (opts.deblack) params.deblack = true; // 去黑边
  const body = new Blob([JSON.stringify({ _params: params }) + '\n', blob]);

  return studioBlobJob<StudioTimelineExportResult>(
    '/api/studio/timeline-export',
    body,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('导出成片没有返回数据流'),
      failMsg: uiText('导出成片失败，请稍后重试'),
      noResultMsg: uiText('导出成片没有产出结果'),
    },
  );
}

/** 多素材导出段的上线形状：[取自第几个素材(0基·索引进传入的 blobs 顺序), 素材内起, 素材内止]；挂了效果层则第 4 位带该段效果链；
 *  底轨这段被拖成画中画框（W6·四周留黑）时第 5 位带归一框 {x,y,w,h}（此时第 4 位效果链恒在位·可空数组·占位对齐）。与引擎/后端 parseTimelineSegmentsMulti 同一口径。 */
export type StudioExportSegMulti =
  | [number, number, number]
  | [number, number, number, ClipEffect[]]
  | [number, number, number, ClipEffect[], { x: number; y: number; w: number; h: number }];

/** 多素材时间线导出入参：各素材容器扩展名（与 blobs 一一对应） + 段清单（[素材序号,起,止,效果?]） + 画布（多素材必给·各源尺寸不一要先归一）+ 字幕/整片效果 + 进度回调。 */
export interface StudioTimelineExportMultiOptions {
  /** 各素材的容器扩展名（webm/mp4…），与传入的 blobs 顺序一一对应；缺省按 webm。 */
  exts?: string[];
  segments: Array<StudioExportSegMulti>;
  /** 目标画布（多素材必给·各素材尺寸不一·要先归一到同一张画布才拼得齐）。fit＝contain 补黑边不裁切 / cover 裁切铺满 / blur 模糊铺满。 */
  canvas: { width: number; height: number; fit: 'contain' | 'cover' | 'blur' };
  /** 可编辑字幕轨（同单素材版·[{start,end,text,style?}]）：给了就烧进成片。 */
  cues?: Array<{ start: number; end: number; text: string; style?: { color: string; pos: string; size: string; x?: number; y?: number; scale?: number } }>;
  /** 字幕整片默认外观（没带逐句 style 的那些句的底色）；仅在有 cues 时生效。 */
  cueStyle?: { color: string; position: string };
  /** 整片输出效果（beautify 美化衬底 / progress 加进度条）：拼好后对整片整体套一遍。 */
  outputEffects?: string[];
  /** 进度阶段文案，边导边报。 */
  onStatus?: (text: string) => void;
}

/**
 * 「按时间线导出成片·多素材版」：把编辑器里多条素材（本次录像 + 导入的素材）各自的片段，按时间线顺序拼成一整条 MP4。
 * 请求体＝「一行 JSON 素材清单头（files[].bytes 声明每段字节数·到第一个换行为界）+ 随后 N 段素材字节顺序拼接」——
 *   octet-stream 直传、浏览器侧 Blob 拼接不进 JS 堆（流式送盘·后端按声明字节数切成 N 个临时文件）。段里「素材序号」＝取自第几个 blob（0 基）。
 * 多素材各尺寸不一→必须给画布归一（canvas 必填）。与单素材版共用同一条 NDJSON 边导边推管道（status/result/error），前置诚实 4xx/5xx 仍是一次性 JSON。
 * 诚实边界：只做顺序拼接（画中画/多轨叠放属后续叠层合成）；不做去黑边（逐素材各异·不一刀切错）。
 */
export async function studioTimelineExportMulti(blobs: Blob[], opts: StudioTimelineExportMultiOptions): Promise<StudioTimelineExportResult> {
  const files = blobs.map((b, i) => ({
    ext: (opts.exts?.[i] || 'webm').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm',
    bytes: b.size, // Blob.size 即字节数——与后端按声明长度切文件严丝合缝
  }));
  const header: Record<string, unknown> = { files, segments: opts.segments || [], canvas: opts.canvas };
  if (opts.cues && opts.cues.length) header.cues = opts.cues;
  if (opts.cueStyle) header.cueStyle = opts.cueStyle;
  if (opts.outputEffects && opts.outputEffects.length) header.outputEffects = opts.outputEffects;
  // 首行 JSON 头（JSON.stringify 绝不含裸换行·裸换行被转义成 \n 两字符）→ 我们追加的这个 '\n' 就是后端要找的第一个 0x0A 分界；随后顺序拼各素材字节。
  const body = new Blob([JSON.stringify(header) + '\n', ...blobs]);

  return studioBlobJob<StudioTimelineExportResult>(
    '/api/studio/timeline-export-multi',
    body,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('导出成片没有返回数据流'),
      failMsg: uiText('导出成片失败，请稍后重试'),
      noResultMsg: uiText('导出成片没有产出结果'),
    },
  );
}

/** 画中画合成导出入参：各素材容器扩展名 + 底轨段清单（[素材序号,起,止,效果?]）+ 叠加层清单（画中画·{source,s,e,t,x,y,w,h}）+ 画布（必给·各源尺寸不一要先归一）+ 字幕/整片效果 + 进度回调。 */
export interface StudioTimelineExportCompositeOptions {
  /** 各素材的容器扩展名（webm/mp4…），与传入的 blobs 顺序一一对应；缺省按 webm。 */
  exts?: string[];
  /** 底轨段：[素材序号, 素材内起, 素材内止, 效果?]（与多素材版同一口径·素材序号索引进传入的 blobs 顺序）。 */
  segments: Array<StudioExportSegMulti>;
  /** 叠加层清单（画中画）：每条 {source,s,e,t,x,y,w,h}（与引擎 _overlay_parts / 后端 parseOverlays 同一套字段·source 索引进 blobs 顺序·t＝在成片时间轴出现的秒）。可空（有配音轨也会走这条合成路）。 */
  overlays: Array<ExportOverlayItem>;
  /** 纯音频轨清单（字幕配音/配乐·无画面只混声）：每条 {source,s,e,t}（与引擎 build_composite_filter / 后端 parseAudios 同一套字段·source 索引进 blobs 顺序·t＝在成片时间轴出现的秒·配音对齐它那句字幕）。缺省无。 */
  audios?: Array<ExportAudioItem>;
  /** 目标画布（画中画必给·各素材尺寸不一·要先归一到同一张画布才叠得齐）。fit＝contain 补黑边 / cover 裁切铺满 / blur 模糊铺满。 */
  canvas: { width: number; height: number; fit: 'contain' | 'cover' | 'blur' };
  /** 可编辑字幕轨（同多素材版·[{start,end,text,style?}]）：给了就烧进成片。 */
  cues?: Array<{ start: number; end: number; text: string; style?: { color: string; pos: string; size: string; x?: number; y?: number; scale?: number } }>;
  /** 字幕整片默认外观（没带逐句 style 的那些句的底色）；仅在有 cues 时生效。 */
  cueStyle?: { color: string; position: string };
  /** 整片输出效果（beautify 美化衬底 / progress 加进度条）：底轨叠完叠加层、成片拼好后对整片整体套一遍。 */
  outputEffects?: string[];
  /** 静态图源下标清单（字幕一键配图落成的图片素材·索引进 blobs 顺序）：这些源是单张图（无「时长」），后端 parseImageSources 清洗后透给引擎，引擎 -loop 1 -t 循环成定长视频流当画中画叠上。缺省无（全按视频·零回归）。 */
  imageSources?: number[];
  /** 智能海报背景下标（**单个**·索引进 blobs 顺序）：草稿参数一键生成的背景衬底图，后端 parsePosterSource 清洗后透给引擎，仅 contain 装框时垫到每段黑边留白处透出（cover/blur 铺满无留白则弃用）。缺省无（无海报·零回归）。 */
  posterSource?: number;
  /** 底轨开头空档秒数（底轨第一段 start>0·如智能封面让全轨后移 1 秒）：引擎在底轨最前面补一段等长黑场（封面叠在上面·开头空白不被压掉）。缺省无（零回归）。 */
  leadGapS?: number;
  /** 进度阶段文案，边导边报。 */
  onStatus?: (text: string) => void;
}

/**
 * 「按时间线导出成片·画中画合成版」：把编辑器里第一条视频轨当底轨顺序拼接，其余视频轨当叠加层（画中画）逐层叠到底轨上，合成一整条 MP4。
 * 请求体与多素材版同一套 octet-stream 直传（一行 JSON 清单头 + N 段素材字节顺序拼接）——清单头里多带 overlays（叠加层清单）与 audios（纯音频轨清单·字幕配音/配乐）。
 *   底轨段、叠加层、音频轨共用同一份素材（files 顺序＝materialIds 顺序·segments 的素材序号与 overlays/audios 的 source 都索引它），各源字节按此顺序拼接、后端按声明字节数切成 N 个临时文件。
 * 各源尺寸不一→必须给画布归一（canvas 必填）。与单/多素材版共用同一条 NDJSON 边导边推管道（status/result/error），前置诚实 4xx/5xx 仍是一次性 JSON。
 * 声音：底轨声音打底 + 带声叠加层各自延迟到出现时刻后混入 + 纯音频轨（字幕配音/配乐）各自延迟到出现时刻后混入（字幕一键配音导出真听得见·声画对齐它那句字幕）。
 * 诚实边界 v1：叠加层只叠视频轨、音频轨只混声不出画、叠加框缺省右上角（拖拽改位改大小是后续 REQ 4e）；贴纸/字幕轨各有专路，不在此列。
 */
export async function studioTimelineExportComposite(blobs: Blob[], opts: StudioTimelineExportCompositeOptions): Promise<StudioTimelineExportResult> {
  const files = blobs.map((b, i) => ({
    ext: (opts.exts?.[i] || 'webm').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm',
    bytes: b.size, // Blob.size 即字节数——与后端按声明长度切文件严丝合缝
  }));
  const header: Record<string, unknown> = { files, segments: opts.segments || [], overlays: opts.overlays || [], canvas: opts.canvas };
  if (opts.audios && opts.audios.length) header.audios = opts.audios; // 有字幕配音/配乐才带（后端 parseAudios 据此混进成片音轨·缺则不带·零回归）
  if (opts.imageSources && opts.imageSources.length) header.imageSources = opts.imageSources; // 有字幕配图才带（后端 parseImageSources 清洗后透给引擎·-loop 1 -t 循环成视频流叠上·缺则不带·零回归·全按视频）
  if (typeof opts.posterSource === 'number') header.posterSource = opts.posterSource; // 点了智能海报且装框(contain)才带（后端 parsePosterSource 清洗后透给引擎·垫到黑边留白处透出·缺则不带·零回归·无海报）
  if (typeof opts.leadGapS === 'number' && opts.leadGapS > 0) header.leadGapS = opts.leadGapS; // 底轨开头有空档才带（引擎补等长黑场段·封面占住开头空白·缺则不带·零回归）
  if (opts.cues && opts.cues.length) header.cues = opts.cues;
  if (opts.cueStyle) header.cueStyle = opts.cueStyle;
  if (opts.outputEffects && opts.outputEffects.length) header.outputEffects = opts.outputEffects;
  // 首行 JSON 头（JSON.stringify 绝不含裸换行）+ '\n' 分界 + 随后顺序拼各素材字节（与多素材版逐字节同构）。
  const body = new Blob([JSON.stringify(header) + '\n', ...blobs]);

  return studioBlobJob<StudioTimelineExportResult>(
    '/api/studio/timeline-export-composite',
    body,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('导出成片没有返回数据流'),
      failMsg: uiText('导出成片失败，请稍后重试'),
      noResultMsg: uiText('导出成片没有产出结果'),
    },
  );
}

/** 字幕一键配音的结果：ok＝拿到音频字节（blob·wav/mp3 由所配语音模型定）；noModel＝没配语音合成大模型（诚实提示去配·不是报错）；error＝其它失败的人话。 */
export interface StudioTtsResult {
  ok: boolean;
  blob?: Blob;
  noModel?: boolean;
  error?: string;
}

/**
 * 字幕一键配音：把一段字幕文字合成成配音音频（走对话侧同一口语音合成大模型 /api/chat/tts·单一可信来源·剪辑器不另造一套）。
 *   成功＝{ok:true, blob}（音频字节）；没配语音合成大模型＝{ok:false, noModel:true}（200 且回 JSON {noModel:true}·诚实告知去「模型」里配、不假装出声）；
 *   其它失败＝{ok:false, error}（人话·后端带 {error} 就用它，拿不到按状态码兜底）。
 *   voiceId/speed 可选（缺省用服务端所配音色与常速）。绝不在没配模型时静默产空音频糊弄。
 */
export async function studioTts(text: string, opts?: { voiceId?: string; speed?: number }): Promise<StudioTtsResult> {
  const t = (text || '').trim();
  if (!t) return { ok: false, error: uiText('这句字幕是空的，没有可配音的文字。') };
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  const body: Record<string, unknown> = { text: t };
  if (opts && typeof opts.speed === 'number' && isFinite(opts.speed)) body.speed = opts.speed;
  if (opts && opts.voiceId) body.voiceId = opts.voiceId;

  let resp: Response;
  try {
    resp = await fetch('/api/chat/tts', { method: 'POST', headers, body: JSON.stringify(body) });
  } catch {
    return { ok: false, error: NETWORK_ERR };
  }
  if (resp.status === 401) handleUnauthorized(auth, requestToken);
  const ct = resp.headers.get('Content-Type') || '';
  if (!resp.ok) {
    let msg = friendlyStatus(resp.status);
    if (ct.includes('application/json')) {
      try { const j = (await resp.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* 非 JSON·用状态码兜底 */ }
    }
    return { ok: false, error: msg };
  }
  // 200 且是 JSON＝没配语音合成大模型（{noModel:true}）——诚实告知去配，不是把它当音频播
  if (ct.includes('application/json')) return { ok: false, noModel: true };
  const blob = await resp.blob();
  if (!blob || blob.size === 0) return { ok: false, error: uiText('语音合成没有返回音频，请稍后再试。') };
  return { ok: true, blob };
}

/** 转成 MP4 报告：原视频时长（秒）与是否含音轨——只为回执里给用户一句「时长 X 秒·含声音」，不改内容。 */
export interface StudioTranscodeReport {
  duration_s?: number;
  has_audio?: boolean;
  [k: string]: unknown;
}

/** 转成 MP4 结果：成片同源 URL + 字节数 + 报告（原样重编码，一定产出成片，无「不产文件」分支）。 */
export interface StudioTranscodeResult {
  url: string;
  bytes?: number;
  report?: StudioTranscodeReport;
}

/** 转成 MP4 入参：源容器扩展名 + 进度回调（读取视频信息…/转换为 MP4…/保存成片…）。 */
export interface StudioTranscodeOptions {
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「转成 MP4」：把录像原始字节以 octet-stream 直传后端 → 引擎 studio-transcode + ffmpeg 原样重编码成通吃各端的 H.264/AAC MP4。
 * 不剪辑、不改内容，专治浏览器录出的 WebM「PPT 插不进、发微信打不开、老播放器不认」；全在本机 ffmpeg 做，无大模型、不联网。
 *
 * 与 studioAutocut 同一条流式管道（application/x-ndjson，逐行 {type:'status'|'result'|'error'}）：status 透给 onStatus 实时上屏，
 * result 收尾、error 抛出。前置诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON，非 2xx 时解析 {error} 抛出。
 */
export async function studioTranscode(blob: Blob, opts: StudioTranscodeOptions = {}): Promise<StudioTranscodeResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  const qs = q.toString();

  return studioBlobJob<StudioTranscodeResult>(
    `/api/studio/transcode${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('转换 MP4 没有返回数据流'),
      failMsg: uiText('转换 MP4 失败，请稍后重试'),
      noResultMsg: uiText('转换 MP4 没有产出结果'),
    },
  );
}

/** 转成 GIF 报告：原视频时长（秒）与成片帧率——只为回执里给用户一句「时长 X 秒·N 帧/秒」，不改内容。 */
export interface StudioGifReport {
  duration_s?: number;
  fps?: number;
  [k: string]: unknown;
}

/** 转成 GIF 结果：成片同源 URL + 字节数 + 报告（降帧+缩宽+自适应调色板，一定产出成片，无「不产文件」分支）。 */
export interface StudioGifResult {
  url: string;
  bytes?: number;
  report?: StudioGifReport;
}

/** 转成 GIF 入参：源容器扩展名 + 进度回调（读取视频信息…/转换为 GIF…/保存成片…）。 */
export interface StudioGifOptions {
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「转成 GIF」：把一段短录屏原始字节以 octet-stream 直传后端 → 引擎 studio-gif + ffmpeg 降帧+缩宽+自适应调色板
 * 转成到处能自动循环播放的动图（贴进聊天/文档/工单即播、不用播放器）。GIF 无声（丢音轨是格式所限）；全在本机 ffmpeg 做，无大模型、不联网。
 *
 * 与 studioAutocut / studioTranscode 同一条流式管道（application/x-ndjson，逐行 {type:'status'|'result'|'error'}）：status 透给 onStatus 实时上屏，
 * result 收尾、error 抛出。前置诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON，非 2xx 时解析 {error} 抛出。
 */
export async function studioGif(blob: Blob, opts: StudioGifOptions = {}): Promise<StudioGifResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  const qs = q.toString();

  return studioBlobJob<StudioGifResult>(
    `/api/studio/gif${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('转换 GIF 没有返回数据流'),
      failMsg: uiText('转换 GIF 失败，请稍后重试'),
      noResultMsg: uiText('转换 GIF 没有产出结果'),
    },
  );
}

/** 裁片头片尾报告：原视频时长（秒）+ 掐头/去尾秒数 + 裁后时长（秒）——回执里给用户一句「裁掉 X 秒·剩 Y 秒」。 */
export interface StudioTrimReport {
  duration_s?: number;
  head_s?: number;
  tail_s?: number;
  result_s?: number;
  [k: string]: unknown;
}

/** 裁片头片尾结果：成片同源 MP4 URL + 字节数 + 报告。 */
export interface StudioTrimResult {
  url: string;
  bytes?: number;
  report?: StudioTrimReport;
}

/** 裁片头片尾入参：掐头秒数 headSec + 去尾秒数 tailSec + 源容器扩展名 + 进度回调。 */
export interface StudioTrimOptions {
  headSec?: number;
  tailSec?: number;
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「裁掉片头片尾」：把一段录屏原始字节以 octet-stream 直传后端 → 引擎 studio-trim + ffmpeg（`-ss/-to` 帧级精确切）
 * 按秒数掐掉开头手忙脚乱的几秒、去掉结尾伸手去停的几秒，重编码成通吃各端的 MP4。全在本机 ffmpeg 做，无大模型、不联网。
 *
 * 与 studioAutocut / studioTranscode / studioGif 同一条流式管道（application/x-ndjson）：
 * status 透给 onStatus 实时上屏，result 收尾、error 抛出。掐头去尾都填 0（nothing_to_trim）或加起来比整段还长（over_trim）时
 * 后端如实抛出诚实原因（不产空片、不假装裁过）。前置诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON。
 */
export async function studioTrim(blob: Blob, opts: StudioTrimOptions = {}): Promise<StudioTrimResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  if (opts.headSec && opts.headSec > 0) q.set('head', String(opts.headSec));
  if (opts.tailSec && opts.tailSec > 0) q.set('tail', String(opts.tailSec));
  const qs = q.toString();

  return studioBlobJob<StudioTrimResult>(
    `/api/studio/trim${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('裁剪没有返回数据流'),
      failMsg: uiText('裁剪失败，请稍后重试'),
      noResultMsg: uiText('裁剪没有产出结果'),
    },
  );
}

/** 截图报告：原视频时长（秒）+ 截取时刻 at_s + 截图宽高（像素）——回执里给一句「截了第 X 秒·640×360」。 */
export interface StudioFrameReport {
  duration_s?: number;
  at_s?: number;
  width?: number;
  height?: number;
  [k: string]: unknown;
}

/** 截图结果：同源 PNG URL + 字节数 + 报告。 */
export interface StudioFrameResult {
  url: string;
  bytes?: number;
  report?: StudioFrameReport;
}

/** 截图入参：截取时刻 atSec（秒，默认 0＝片头第一帧）+ 源容器扩展名 + 进度回调。 */
export interface StudioFrameOptions {
  atSec: number;
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「截取封面图」：把一段录屏原始字节以 octet-stream 直传后端 → 引擎 studio-frame + ffmpeg 在指定秒处截一张静帧 PNG
 * （原生分辨率无损、当视频封面/缩略图/文档配图）。全在本机 ffmpeg 做，无大模型、不联网。
 *
 * 与 studioAutocut / studioTranscode / studioGif / studioTrim 同一条流式管道（application/x-ndjson）：
 * status 透给 onStatus 实时上屏，result 收尾、error 抛出。时刻非法（负数、远超片长）时后端如实抛出诚实原因（不产一张空图假装截过）；
 * 停在片尾（时刻≈时长）也照样截到最后一帧。前置诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON。
 */
export async function studioGrabFrame(blob: Blob, opts: StudioFrameOptions): Promise<StudioFrameResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  q.set('atSec', String(opts.atSec));
  const qs = q.toString();

  return studioBlobJob<StudioFrameResult>(
    `/api/studio/frame${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('截图没有返回数据流'),
      failMsg: uiText('截取封面图失败，请稍后重试'),
      noResultMsg: uiText('截图没有产出结果'),
    },
  );
}

/** 压缩报告：原视频时长（秒）+ 有无音轨 + 压缩后宽高（像素）——回执里给一句「压缩后 1280×720·小了 78%」。 */
export interface StudioCompressReport {
  duration_s?: number;
  has_audio?: boolean;
  width?: number;
  height?: number;
  [k: string]: unknown;
}

/** 压缩结果：同源 MP4 URL + 字节数（拿它和原文件比算「小了多少」）+ 报告。 */
export interface StudioCompressResult {
  url: string;
  bytes?: number;
  report?: StudioCompressReport;
}

/** 压缩入参：源容器扩展名 + 进度回调（零配置，缩到 ≤1280 宽 + 提高压缩率由引擎定死）。 */
export interface StudioCompressOptions {
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「压缩变小·方便分享」：把一段录屏原始字节以 octet-stream 直传后端 → 引擎 studio-compress + ffmpeg
 * 缩到 ≤1280 宽 + 提高压缩率重编码成小得多的 MP4（专治屏幕录像太大发不出去；发微信/邮件/上传更省事）。
 * 和 studioTranscode「转成 MP4」两回事：那条只求到处能播、不缩体积；这条专为「文件太大」而生。全在本机 ffmpeg 做，无大模型、不联网。
 *
 * 与 studioGrabFrame 等同一条流式管道（application/x-ndjson）：status 透给 onStatus 实时上屏，result 收尾、error 抛出。
 * 前置诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON。「变小了多少」由调用方拿原文件大小和返回 bytes 现算，绝不谎报。
 */
export async function studioCompress(blob: Blob, opts: StudioCompressOptions = {}): Promise<StudioCompressResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  const qs = q.toString();

  return studioBlobJob<StudioCompressResult>(
    `/api/studio/compress${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('压缩没有返回数据流'),
      failMsg: uiText('压缩视频失败，请稍后重试'),
      noResultMsg: uiText('压缩没有产出结果'),
    },
  );
}

/** 概览图报告：原视频时长（秒）+ 3×3 网格（cols/rows/shots）+ 成品 PNG 宽高（像素）——回执里给一句「9 张缩略图·1452×834」。 */
export interface StudioStoryboardReport {
  duration_s?: number;
  cols?: number;
  rows?: number;
  shots?: number;
  width?: number;
  height?: number;
  [k: string]: unknown;
}

/** 概览图结果：同源 PNG URL + 字节数 + 报告。 */
export interface StudioStoryboardResult {
  url: string;
  bytes?: number;
  report?: StudioStoryboardReport;
}

/** 概览图入参：源容器扩展名 + 进度回调（零配置，等距抽 9 帧拼 3×3 由引擎定死）。 */
export interface StudioStoryboardOptions {
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「视频概览图」：把一段录屏原始字节以 octet-stream 直传后端 → 引擎 studio-storyboard + ffmpeg
 * 把整段录像等距抽 9 帧（3×3）拼成一张缩略图墙 PNG——一眼看全整段讲了啥，贴进文档/工单/汇报里当目录页最省事。
 * 和 studioGrabFrame「截取封面图」两回事：那条只挑 1 帧当主视觉；这条是整段全貌的九宫格。全在本机 ffmpeg 做，无大模型、不联网。
 *
 * 与 studioCompress 等同一条流式管道（application/x-ndjson）：status 透给 onStatus 实时上屏，result 收尾、error 抛出。
 * 前置诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON。
 */
export async function studioStoryboard(blob: Blob, opts: StudioStoryboardOptions = {}): Promise<StudioStoryboardResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  const qs = q.toString();

  return studioBlobJob<StudioStoryboardResult>(
    `/api/studio/storyboard${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('生成概览图没有返回数据流'),
      failMsg: uiText('生成概览图失败，请稍后重试'),
      noResultMsg: uiText('生成概览图没有产出结果'),
    },
  );
}

export interface StudioVerticalReport {
  duration_s?: number;
  had_audio?: boolean;
  width?: number;
  height?: number;
  src_width?: number;
  src_height?: number;
  [k: string]: unknown;
}

/** 转竖屏结果：同源 MP4 URL + 字节数 + 报告（width/height 是 9:16 竖屏新尺寸）。 */
export interface StudioVerticalResult {
  url: string;
  bytes?: number;
  report?: StudioVerticalReport;
}

/** 转竖屏入参：源容器扩展名 + 进度回调（零配置，横屏一键转 9:16 手机竖屏、两侧模糊铺满，无需填任何尺寸）。 */
export interface StudioVerticalOptions {
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「转竖屏」（横屏 → 9:16 手机竖屏）：把一段录屏原始字节以 octet-stream 直传后端 → 引擎 studio-vertical + ffmpeg
 * 把画面居中按宽铺满、上下留白处拿同一画面放大模糊铺底，不留黑边、不变形、不裁掉任何内容——发抖音/视频号/小红书竖屏短视频专用。
 * 与去黑边一样不看有没有声音。源画面本就是竖屏（高 > 宽）则引擎如实拦下（无需再转），绝不重编码一份和原片几乎一样的假片。
 * 全在本机 ffmpeg 做，无大模型、不联网。
 *
 * 与 studioTranscode 等同一条流式管道（application/x-ndjson）：status 透给 onStatus 实时上屏，result 收尾、error 抛出。
 * 前置诚实 4xx/5xx（媒体未就绪 500 / 空录像 400 / 超上限 413）仍是一次性 JSON。
 */
export async function studioVertical(blob: Blob, opts: StudioVerticalOptions = {}): Promise<StudioVerticalResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  const qs = q.toString();

  return studioBlobJob<StudioVerticalResult>(
    `/api/studio/vertical${qs ? '?' + qs : ''}`,
    blob,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('转竖屏没有返回数据流'),
      failMsg: uiText('转竖屏失败，请稍后重试'),
      noResultMsg: uiText('转竖屏没有产出结果'),
    },
  );
}

/** 把字幕烧进视频的报告：时长/有无声音/尺寸/烧进的字幕句数。 */
export interface StudioBurnReport {
  duration_s?: number;
  had_audio?: boolean;
  width?: number;
  height?: number;
  cues?: number;
  [k: string]: unknown;
}

/** 烧字幕结果：同源带硬字幕 MP4 的 URL + 字节数 + 报告。 */
export interface StudioBurnResult {
  url: string;
  bytes?: number;
  report?: StudioBurnReport;
}

/** 烧字幕入参：源视频容器扩展名 + 进度回调。 */
export interface StudioBurnOptions {
  ext?: string;
  onStatus?: (text: string) => void;
}

/**
 * 一键「把字幕烧进视频」：视频原始字节 + 一份 SRT → 引擎 studio-burn 用 ffmpeg 的 subtitles(libass) 滤镜
 * 把字幕逐句硬烧进画面，出一份**永久带字幕**的成片（转发给没字幕支持的平台/别人也一直带字）。
 *
 * 传输：字幕经**请求体首行的一行 JSON 头**送去（{"srt":…}\n<视频字节>），视频照旧流式直传——
 * 这样长字幕不会被查询串 ~16KB 请求行截断，视频也不用读进内存（保住 4GB 上限）。
 * 与其它录屏视频口同一条流式管道（application/x-ndjson）：status 透给 onStatus，result 收尾、error 抛出。
 * 前置诚实 4xx/5xx（媒体未就绪 500 / 空视频·空字幕·坏头 400 / 超上限 413）仍是一次性 JSON。
 */
export async function studioBurnSubtitles(
  video: Blob,
  srt: string,
  opts: StudioBurnOptions = {},
): Promise<StudioBurnResult> {
  const q = new URLSearchParams();
  if (opts.ext) q.set('ext', opts.ext);
  const qs = q.toString();
  // 字幕经请求体首行的一行 JSON 头送去（{"srt":…} + 换行 + 视频字节）：长字幕不被查询串 ~16KB 截断，视频照旧流式直传。
  const body = new Blob([JSON.stringify({ srt }) + '\n', video]);

  return studioBlobJob<StudioBurnResult>(
    `/api/studio/subtitle-burn${qs ? '?' + qs : ''}`,
    body,
    {
      onStatus: opts.onStatus,
      noStreamMsg: uiText('烧字幕没有返回数据流'),
      failMsg: uiText('把字幕烧进视频失败，请稍后重试'),
      noResultMsg: uiText('烧字幕没有产出结果'),
    },
  );
}

/**
 * 录完屏一键自动字幕结果：要么成片（ok:true·带硬字幕 MP4 的 url + 报告），
 * 要么诚实软回退（ok:false·reason='no_timing'：只识别出整段文字没逐句时间轴，把 transcript 如实带回，
 * 让用户去「智能字幕」编辑好时间再烧——绝不瞎编时间硬烧假成品）。硬失败（抽音频/识别/烧录出错）走 throw。
 */
export interface StudioAutoSubtitleResult {
  ok: boolean;
  cues?: StudioCue[]; // 逐句带时间轴的可编辑字幕（起止毫秒 + 文字 + 断行）；交给剪辑台在时间线上建可编辑字幕轨
  transcript?: string; // 整段文字（ok 时一并带回供参考；no_timing 时是识别到的整段文字·不带时间轴）
  corrected?: number; // 靠画面校正了几处同音词 / 术语（供如实汇报）
  /** 口头禅/语气词剪切段（与字幕同一次识别顺带产出·源时间毫秒 cut 决策）：整句都是「嗯嗯啊啊/那个」的段，供智能剪辑一并剪掉。 */
  fillerCuts?: Array<{ start: number; end: number; action: string; reason?: string }>;
  reason?: string; // 目前只有 no_timing
  message?: string; // no_timing 时的诚实说明
}

/** 重点句挑选结果（用户 2026-07-19：重要的内容自动配图、关键内容自动生成视频作画中画）：字幕句编号（从 0 起）。 */
export interface StudioPickHighlightsResult {
  images: number[];
  videos: number[];
}

/**
 * 把逐句字幕交对话模型挑出「最值得配画面」的字幕句编号（images＝配图 / videos＝配生成视频）。
 * 没配对话模型 / 模型失败 → throw（上层诚实跳过这一步、绝不编造挑选结果）。
 */
export async function studioPickHighlights(
  cues: Array<{ start: number; end: number; text: string }>,
  opts: { wantImages?: number; wantVideos?: number } = {},
): Promise<StudioPickHighlightsResult> {
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  let res: Response;
  try {
    res = await fetch('/api/studio/pick-highlights', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cues, wantImages: opts.wantImages ?? 3, wantVideos: opts.wantVideos ?? 1 }),
    });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  const j = (await res.json().catch(() => ({}))) as { images?: unknown; videos?: unknown; error?: string };
  if (!res.ok) throw new Error(j?.error || friendlyStatus(res.status));
  const clean = (v: unknown) => (Array.isArray(v) ? v.filter((x) => Number.isInteger(x) && (x as number) >= 0).map((x) => x as number) : []);
  return { images: clean(j.images), videos: clean(j.videos) };
}

/** 录完屏一键自动字幕入参：源视频容器扩展名 + 进度回调。 */
export interface StudioAutoSubtitleOptions {
  ext?: string;
  /** 保留片段混音规格（[{source,s,e,t}]·索引进上传的 files 顺序）：给了服务端就按它切片+定时混音——
   *  被剪掉的段落不参与识别（不出已删段字幕）、音频轨/摄像头轨人声不漏、混出来就是剪辑后时间线（字幕天然对齐）。缺省＝整源识别（老行为）。 */
  mixSpec?: Array<{ source: number; s: number; e: number; t: number }>;
  onStatus?: (text: string) => void;
}

/** blob 的 MIME → 容器扩展名（只认剪辑台会碰到的几种视频容器；认不出退回 opts.ext / webm）。给 ffmpeg 当格式提示用。 */
function extFromBlobType(t: string, fallback: string): string {
  const m = (t || '').toLowerCase();
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('webm')) return 'webm';
  if (m.includes('quicktime') || m.includes('mov')) return 'mov';
  if (m.includes('matroska') || m.includes('mkv')) return 'mkv';
  return (fallback || 'webm').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
}

/**
 * 录完屏一键：自动转字幕 → 在时间线上生成「可编辑的字幕轨」。视频原始字节流式直传（octet-stream·保住 4GB 上限·不进内存·只上传一次），
 * 服务端一条龙——抽音频(ffmpeg -vn 16k 单声道) → 火山逐句识别(带时间轴) → 排版成**逐句带时间轴的字幕(cues)** 回给剪辑台，
 * 在视频轨下方长出一条可逐句编辑的字幕轨（改字 / 改样式 / 预览实时可见 / 导出时随片一起烧），而非一次性烧死一个文件。
 *
 * 可传一个视频、也可传**多个视频**（用户没在轨道上选中具体某段时，把时间线上所有视频——含画中画——一起交服务端抽音**混合**识别，人声一定在里头）。
 *   请求体统一走「一行 JSON 素材清单头（files[].bytes 声明每段字节数·到第一个换行为界）+ 随后 N 段视频字节顺序拼接」的信封格式，
 *   与「多素材导出」共用同一个服务端接收器（按声明字节数在流上原位切成 N 个临时文件·**全程流式落盘不进内存**·不引第三方分包库）。单个视频＝只一段的信封，同一条路。
 *
 * 语音识别配置服务端 resolveRole('asr') 解析（apiKey 绝不经前端），故这里不带任何头。
 * 与其它录屏视频口同一条流式管道（application/x-ndjson）：status 透给 onStatus，result 收尾带回 cues。
 * 诚实边界：没配能出时间轴的 ASR → 前置 400（throw）；只识别出整段文字没逐句时间轴 → 引擎回 no_timing，
 * 这里**不 throw**，而是把 transcript 如实带回（ok:false），面板据此提示「识别到文字但没逐句时间轴」并给手改路径。
 */
export async function studioAutoSubtitle(
  video: Blob | Blob[],
  opts: StudioAutoSubtitleOptions = {},
): Promise<StudioAutoSubtitleResult> {
  // 归一成「非空音源」数组：空体（读不到 / 0 字节）一律剔除，绝不上传空文件占位。
  const parts = (Array.isArray(video) ? video : [video]).filter((b) => b && b.size > 0);
  if (!parts.length) throw new Error(uiText('没有可识别声音的视频'));

  // 信封头：逐段声明容器扩展名 + 字节数（Blob.size 即字节数·与服务端按声明长度切文件严丝合缝）。
  const files = parts.map((b) => ({ ext: extFromBlobType(b.type, opts.ext || 'webm'), bytes: b.size }));
  const header: Record<string, unknown> = { files };
  if (opts.mixSpec && opts.mixSpec.length) header.mixSpec = opts.mixSpec; // 保留片段混音规格（切片+定时混音·剪辑后时间线）
  // 首行 JSON 头（JSON.stringify 绝不含裸换行）+ 追加的 '\n' 作分界 → 随后顺序拼各段视频字节。
  const body = new Blob([JSON.stringify(header) + '\n', ...parts]);

  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/octet-stream' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);

  let res: Response;
  try {
    res = await fetch('/api/studio/auto-subtitle', { method: 'POST', body, headers });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  if (!res.ok) {
    let msg = friendlyStatus(res.status);
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) msg = j.error;
    } catch {
      /* 非 JSON，就用状态码兜底文案 */
    }
    throw new Error(msg);
  }
  if (!res.body) throw new Error(uiText('自动生成字幕没有返回数据流'));

  let result: StudioAutoSubtitleResult | null = null;
  let streamErr = '';
  await readNdjsonStream(res.body, (ev) => {
    if (ev.type === 'status' && typeof ev.text === 'string') opts.onStatus?.(ev.text);
    else if (ev.type === 'result' && ev.data) {
      const d = ev.data as { cues?: unknown; transcript?: unknown; corrected?: unknown; fillerCuts?: unknown };
      const cues: StudioCue[] = Array.isArray(d.cues)
        ? d.cues
            .map((c) => {
              const o = (c || {}) as { start?: unknown; end?: unknown; text?: unknown; lines?: unknown };
              const cue: StudioCue = {
                start: Number(o.start) || 0,
                end: Number(o.end) || 0,
                text: typeof o.text === 'string' ? o.text : '',
              };
              if (Array.isArray(o.lines)) cue.lines = o.lines.map((x) => String(x));
              return cue;
            })
            .filter((c) => c.end > c.start && c.text.trim() !== '')
        : [];
      const fillerCuts = Array.isArray(d.fillerCuts)
        ? d.fillerCuts
            .map((c) => {
              const o = (c || {}) as { start?: unknown; end?: unknown; action?: unknown; reason?: unknown };
              return { start: Number(o.start) || 0, end: Number(o.end) || 0, action: typeof o.action === 'string' ? o.action : 'cut', ...(typeof o.reason === 'string' ? { reason: o.reason } : {}) };
            })
            .filter((c) => c.end > c.start)
        : [];
      result = {
        ok: true,
        cues,
        transcript: typeof d.transcript === 'string' ? d.transcript : '',
        ...(typeof d.corrected === 'number' ? { corrected: d.corrected } : {}),
        ...(fillerCuts.length ? { fillerCuts } : {}),
      };
    } else if (ev.type === 'error') {
      const e = ev as { error?: unknown; reason?: unknown; transcript?: unknown };
      // no_timing 是诚实软回退（识别到文字但没逐句时间轴，切不出逐句字幕）：不当硬错误抛，把文字带回让用户手动切分再用。
      if (e.reason === 'no_timing') {
        result = {
          ok: false,
          reason: 'no_timing',
          transcript: typeof e.transcript === 'string' ? e.transcript : '',
          message: String(e.error || uiText('识别到文字但没有逐句时间轴，无法切成逐句字幕')),
        };
      } else {
        streamErr = String(e.error || '录完屏自动生成字幕失败，请稍后重试');
      }
    }
  });
  if (streamErr) throw new Error(streamErr);
  if (!result) throw new Error(uiText('自动生成字幕没有产出结果'));
  return result;
}

/** 一键成片·逐步小结一行：step=内部步骤键，label=人话步骤名，status∈ok/degraded/empty/skipped/failed，reason=诚实原因（缺哪路模型/为何空）。 */
export interface StudioOneclickStep {
  step: string;
  label: string;
  status: string;
  reason?: string;
}

/** 视频创作台·后台任务（4.3 长任务后台化）：发起即回 id、引擎后台真跑、进度落盘，关页/刷新不丢、回来接着看。 */
export interface StudioJob {
  id: string;
  kind: string;
  status: 'running' | 'done' | 'error';
  stage?: string;
  error?: string;
  url?: string;
  bytes?: number;
  report?: unknown;
  createdAt: number;
  finishedAt?: number;
}

/** 发起一个图文成片后台任务（引擎在后台跑，不用守着等）。 */
export async function studioStartTextVideoJob(
  text: string,
  opts: { title?: string; canvas?: { width: number; height: number; fit?: string } } = {},
): Promise<StudioJob> {
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  let res: Response;
  try {
    res = await fetch('/api/studio/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'text-video', text, title: opts.title, canvas: opts.canvas }),
    });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  const j = (await res.json().catch(() => ({}))) as { job?: StudioJob; error?: string };
  if (!res.ok || !j.job) throw new Error(j?.error || friendlyStatus(res.status));
  return j.job;
}

/** 发起一个一键成片后台任务（素材先经 studioUploadMaterial 落盘成媒体 URL，引擎在后台编排出片）。 */
export async function studioStartOneclickJob(
  materialUrls: string[],
  opts: { durations?: number[]; canvas?: { width: number; height: number; fit?: string }; totalMs?: number; alignment?: Array<{ t: number; end?: number; text: string; kind?: string }> } = {},
): Promise<StudioJob> {
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  let res: Response;
  try {
    res = await fetch('/api/studio/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'oneclick', materialUrls, durations: opts.durations, canvas: opts.canvas, totalMs: opts.totalMs, alignment: opts.alignment }),
    });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  const j = (await res.json().catch(() => ({}))) as { job?: StudioJob; error?: string };
  if (!res.ok || !j.job) throw new Error(j?.error || friendlyStatus(res.status));
  return j.job;
}

/** 查某个后台任务的最新状态（轮询用）。 */
export async function studioGetJob(id: string): Promise<StudioJob> {
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers();
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  const res = await fetch(`/api/studio/jobs/${encodeURIComponent(id)}`, { headers });
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  const j = (await res.json().catch(() => ({}))) as { job?: StudioJob; error?: string };
  if (!res.ok || !j.job) throw new Error(j?.error || friendlyStatus(res.status));
  return j.job;
}

/** 列出我的全部后台任务（恢复在跑的任务用）。 */
export async function studioListJobs(): Promise<StudioJob[]> {
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers();
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  const res = await fetch('/api/studio/jobs', { headers });
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  const j = (await res.json().catch(() => ({}))) as { jobs?: StudioJob[] };
  return Array.isArray(j.jobs) ? j.jobs : [];
}

/** 把一张引擎产出图拼成可直接用于 <img src> / 下载的 data URL（url 优先，否则 b64+mime）。 */
export function studioImageUrl(img: StudioImage): string {
  if (img.url) return img.url;
  if (img.b64) return `data:${img.mime || 'image/png'};base64,${img.b64}`;
  return '';
}

/** 读文件为 base64（去掉 data:...;base64, 前缀）。 */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    reader.onerror = () => reject(new Error(uiText('读取文件失败')));
    reader.readAsDataURL(file);
  });
}

// —— 「我的录像」库（用户 2026-07-15：录制的每段都存进 OwlAgent 专属文件夹·可在应用内取用/剪辑/下载/删）——

/** 「我的录像」里的一段：同源 URL + 显示名 + 字节数 + 保存时刻（毫秒·用于「多久前」与排序）。 */
export interface StudioRecording {
  url: string;
  name: string;
  bytes: number;
  savedAt: number;
}

/** 列出「我的录像」的返回：录像清单（后端已按最新在前排）+ 录像在硬盘上的目录（告诉用户「存在哪」）。 */
export interface StudioRecordingList {
  recordings: StudioRecording[];
  folder: string;
}

/**
 * 保存一段录像到「我的录像」（OwlAgent 专属文件夹）：原始字节以 octet-stream 直传（不进 JSON、不进内存缓冲）。
 * name＝人话显示名（不含扩展名，后端净化+补扩展名）；ext＝容器扩展名（webm/mp4）。返回落盘后的同源 URL + 最终显示名 + 字节数。
 */
export async function studioSaveRecording(blob: Blob, name: string, ext: string): Promise<StudioRecording> {
  const q = new URLSearchParams();
  if (name) q.set('name', name);
  if (ext) q.set('ext', ext);
  const qs = q.toString();

  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/octet-stream' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);

  let res: Response;
  try {
    res = await fetch(`/api/studio/recordings${qs ? '?' + qs : ''}`, { method: 'POST', body: blob, headers });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  if (!res.ok) {
    let msg = friendlyStatus(res.status);
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) msg = j.error;
    } catch {
      /* 非 JSON，就用状态码兜底文案 */
    }
    throw new Error(msg);
  }
  return (await res.json()) as StudioRecording;
}

/** 列出「我的录像」（最新在前）+ 硬盘目录位置。 */
export function studioListRecordings(): Promise<StudioRecordingList> {
  return apiGet<StudioRecordingList>('/api/studio/recordings');
}

/** 删除「我的录像」里的一段（按同源 URL·后端只删属于自己的·幂等）。 */
export function studioDeleteRecording(url: string): Promise<{ ok: boolean; deleted: boolean }> {
  return apiDelete<{ ok: boolean; deleted: boolean }>(`/api/studio/recordings?url=${encodeURIComponent(url)}`);
}

// —— 预览代理（用户 2026-07-21「预览老是卡·彻底解决」）：预览元素改指轻量片端点 ——
//   同源 /api/media 视频一律走 /preview-proxy：后端已转好 720p H.264 轻量片就直接发（硬解+faststart 拖动秒定位），
//   没转好 302 放原片并顺手起后台转码——第一次播放绝不等待，之后重播/拖动/循环全部走轻量片、越剪越顺。
//   blob:/data: 一次性地址与外链原样返回（它们本来就不经媒体库）。
export function studioPreviewSrc(url: string): string {
  if (!url || !url.startsWith('/api/media/')) return url;
  return `/api/studio/preview-proxy?src=${encodeURIComponent(url)}`;
}

const warmedPreviewUrls = new Set<string>();
/** 预热轻量预览片（fire-and-forget·幂等·失败自动出队可重试）：打开工程/载入素材时逐条叫后端后台转码。 */
export function warmStudioPreview(url: string): void {
  if (!url || !url.startsWith('/api/media/') || warmedPreviewUrls.has(url)) return;
  warmedPreviewUrls.add(url);
  void apiPost('/api/studio/preview-proxy/prepare', { src: url }).catch(() => {
    warmedPreviewUrls.delete(url); // 预热失败（如后端正在重启）→ 出队，下次载入素材时还会再试
  });
}

/**
 * 把剪辑器里一条本次会话内的素材（导入的视频/配音/配图/图生视频/摄像头画中画等·此刻是 blob 临时字节）字节存进媒体库，
 * 换回能长期打开的同源地址——供工程存档（params.materials）引用，下次打开画面/声音就都能恢复（用户 2026-07-17：画中画/导入/生成素材随工程存下、重开能恢复）。
 * 原始字节以 octet-stream 直传（不进 JSON、不进内存缓冲）；mime＝素材真实 MIME（后端据它归类到 images/audio/video·绝不落进「我的录像」）。返回落盘后的同源 URL + 字节数。
 */
export async function studioUploadMaterial(blob: Blob, mime: string): Promise<{ url: string; bytes: number }> {
  const q = new URLSearchParams();
  if (mime) q.set('mime', mime);
  const qs = q.toString();

  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers({ 'Content-Type': 'application/octet-stream' });
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);

  let res: Response;
  try {
    res = await fetch(`/api/studio/materials${qs ? '?' + qs : ''}`, { method: 'POST', body: blob, headers });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  if (res.status === 401) handleUnauthorized(auth, requestToken);
  if (!res.ok) {
    let msg = friendlyStatus(res.status);
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) msg = j.error;
    } catch {
      /* 非 JSON，就用状态码兜底文案 */
    }
    throw new Error(msg);
  }
  return (await res.json()) as { url: string; bytes: number };
}

// —— 工程存档（设计文档 §7.1 数据模型 / §7.4 自动保存与恢复；开发计划一期 1.6 工程接口）——
// 后端只做「信封＋原子落盘＋属主隔离＋体积上限」，画布/轨道/字幕/参数的内部形状由前端 timeline/编解码纯核（studio-project-doc.ts）说了算。

/** 工程摘要（列举用·后端已按更新时间倒序）：id + 工程名 + 建/改时刻（毫秒）+ 磁盘字节数。 */
export interface StudioProjectSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  bytes: number;
}

/** 一份完整工程存档（后端权威形状）：内容信封（canvas/tracks/subtitles/params）+ id/名/schema/建改时刻。前端拿 content 交给 fromProjectContent 解码。 */
export interface StudioProjectDoc {
  id: string;
  name: string;
  schema: number;
  canvas: unknown;
  tracks: unknown;
  subtitles: unknown;
  params: unknown;
  createdAt: number;
  updatedAt: number;
}

/** 新建工程（带初始内容信封·后端补 id/时刻）。→ { project }。 */
export function studioCreateProject(content: StudioProjectContent): Promise<{ project: StudioProjectDoc }> {
  return apiPost<{ project: StudioProjectDoc }>('/api/studio/projects', content);
}

/** 列举我的工程（摘要·更新时间倒序）。→ { projects }。 */
export function studioListProjects(): Promise<{ projects: StudioProjectSummary[] }> {
  return apiGet<{ projects: StudioProjectSummary[] }>('/api/studio/projects');
}

/** 打开一份工程存档（不存在 404·损坏 422·由 client 翻成人话错误）。→ { project }。 */
export function studioGetProject(id: string): Promise<{ project: StudioProjectDoc }> {
  return apiGet<{ project: StudioProjectDoc }>(`/api/studio/projects/${encodeURIComponent(id)}`);
}

/** 保存（前端提交完整工程状态·原子落盘 + 保留前次副本）。保存到已删工程 → 404，绝不复活。→ { project, savedAt }。 */
export function studioSaveProject(
  id: string,
  content: StudioProjectContent,
): Promise<{ project: StudioProjectDoc; savedAt: number }> {
  return apiPut<{ project: StudioProjectDoc; savedAt: number }>(
    `/api/studio/projects/${encodeURIComponent(id)}`,
    content,
  );
}

/** 自动保存（与手动保存同一原子落盘·回执标 autosaved 供前端标「已保存」）。→ { project, savedAt, autosaved }。 */
export function studioAutosaveProject(
  id: string,
  content: StudioProjectContent,
): Promise<{ project: StudioProjectDoc; savedAt: number; autosaved: boolean }> {
  return apiPost<{ project: StudioProjectDoc; savedAt: number; autosaved: boolean }>(
    `/api/studio/projects/${encodeURIComponent(id)}/autosave`,
    content,
  );
}

/** 删除我的工程（连同副本·幂等：不存在也回 deleted:false 不报错）。→ { ok, deleted }。 */
export function studioDeleteProject(id: string): Promise<{ ok: boolean; deleted: boolean }> {
  return apiDelete<{ ok: boolean; deleted: boolean }>(`/api/studio/projects/${encodeURIComponent(id)}`);
}
