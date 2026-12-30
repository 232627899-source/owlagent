import { ui as uiText } from '../i18n/ui.js';
import { copyReplyModel } from '../utils/conversation.js';
import { useAuthStore } from '../stores/auth.js';
import { friendlyStatus, NETWORK_ERR } from './client.js';

/** 非图片文件附件：文本类带 text（已读出内容），其余带 dataUrl（base64）。 */
export interface FileAtt {
  name: string;
  mime: string;
  dataUrl?: string;
  text?: string;
  /** 音视频"待服务端转写"的同源 URL：发送后由作业转写、把字幕回写进 text（篇20 服务端预处理）。 */
  mediaUrl?: string;
}

export interface ChatMessage {
  /** 用户消息稳固 ID：后台补首条提问时沿用，避免与本地冲突合并出重复命令。 */
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  /** 用户消息可带图片（看图）：图片的 data URL/URL 列表。 */
  images?: string[];
  /** 与 images **同下标**的图片文件名：引擎据此推断多图角色（LOGO／参考图／产品图／要改的原图）。 */
  imageNames?: string[];
  /** 用户消息可带其它文件（文档/文本等）。 */
  files?: FileAtt[];
}

export interface ModelExpectation {
  workspace: string;
  providerId: string;
  model: string;
  routing?: string;
}

export interface ReplyModel {
  provider: string;
  model: string;
  fallback?: boolean;
}

export interface StreamHandlers {
  onReplyModel?: (model: ReplyModel) => void;
  onDelta: (text: string) => void;
  /** 快通道升级重跑（Z-01）：引擎发出 turn_reset——本轮已流出的半截正文作废，气泡清掉等重跑稿。 */
  onTurnReset?: () => void;
  /** 出错。retryable=true＝这轮可原样重试（如「模型没返回任何内容」）→ 界面给「重新生成」，而不是一条死路。 */
  onError: (error: string, retryable?: boolean) => void;
  onDone: () => void;
  /** 服务端生成作业标识：拿到后可在断线/刷新后重连同一作业。 */
  onJob?: (jobId: string) => void;
  /** 流中产出的图片（多模态自动生图）：传入图片的 data URI/URL 列表。 */
  onImage?: (srcs: string[]) => void;
  /** 过程状态（如"正在生成图片…"、"正在转写语音…"）。 */
  onStatus?: (text: string) => void;
  /** 服务端把某个音视频附件转写完了：回传字幕文字，供前端写回该用户消息并持久化（后续追问也带着）。 */
  onMedia?: (url: string, name: string, text: string) => void;
  /** AI 生成了可下载文档（Word 等）：同源 URL + 文件名；savedPath 为已存到本机的真实路径（如桌面），有则前端提示"已保存到…"。 */
  onFile?: (file: { url: string; name: string; mime?: string; ext?: string; savedPath?: string }) => void;
  /** AI 生成了视频（make_video）：同源 URL，前端用 <video> 播放。 */
  onVideo?: (video: { url: string; mime?: string }) => void;
  /** 开始调用某工具（让用户"看得见"AI 在做什么）。 */
  onTool?: (name: string, args?: string) => void;
  /** 工具返回结果摘要。 */
  onToolResult?: (name: string, summary?: string) => void;
  /** 篇18 §7.2 / 篇19：AI 提议一步"需确认"的危险动作 → 前端渲染「确认执行/取消」卡片；确认即可执行。
   *  两类：run_command 带 command（命令原文）；operate_computer 带 kind='operate' + human（这步动作的人话）+ action/fingerprint。 */
  onConfirm?: (c: {
    command?: string;
    kind?: string;
    human?: string;
    action?: string;
    fingerprint?: string;
    title?: string;
    risk?: string;
  }) => void;
  /** 编程模式：本轮被自动识别为编程任务、已切到「编程链」（强编程模型+编程参数）→ 在该回复上挂「编程模式」小标识。 */
  onCoding?: (c: { signal?: string }) => void;
  /** 方案选择器（用户 2026-08-15）：AI 对复杂且需求不明的任务给出三方案（含一个推荐）＋自定义输入，
   * 用户点击选择后才执行；30 秒不选由前端自动选推荐方案并把选择作为用户消息发出。 */
  onPlans?: (p: { question: string; items: Array<{ title: string; detail: string }>; recommended: number; steps?: Array<{ question: string; items: Array<{ title: string; detail: string }>; recommended: number }> }) => void;
  /** 编程工作台（2026-07-22）：编程任务的可见计划——模型用 coding_plan 挂出计划并逐步更新状态，
   *  每次带来**当前完整步骤快照**（前端直接整份替换渲染步骤卡）。
   *  verify（2026-07-30 优化②·验证证据钉死）：最近一次真跑过的验证命令与成败（步骤卡上显示「验证：xxx（通过/失败）」）。
   *  summary（2026-07-31 优化①）：全部步骤有终态时带总结快照 {total, done, failed, files}（计划卡底部出完成收口行）。
   *  endedAt/startedAt（黑盒 OA-20260819-01·2026-08-20）：运行收尾时后端把计划落定终态并落 ended_at；
   *  前端据此冻结计时（终态持久化，刷新/切换会话后不回退、不再计时）。 */
  onCodingPlan?: (
    steps: Array<{ text: string; status: string; note?: string; doing_since?: number }>,
    verify?: { cmd: string; ok: boolean },
    summary?: { total: number; done: number; failed: number; files: Array<{ path: string; op: string }>; media?: number; checkup?: { ok: boolean; issues: Array<{ file: string; problem: string }> }; mediaByKind?: Record<string, number> },
    kind?: string,
    endedAt?: number,
    startedAt?: number,
  ) => void;
  /** 编程工作台：写/改/复制/删除文件的每次调用 → 路径+操作类型+覆盖前备份路径（backup2=更早一代备份·三代备份链）。 */
  onFilesChanged?: (path: string, op: string, backup?: string, backup2?: string, at?: number) => void;
  /** 子代理编排·结构化子任务进度（2026-08-15）：delegate_task 派出子代理并行处理时，每次状态变化带来整份子任务快照（直接替换）。 */
  onDelegateProgress?: (tasks: Array<{ title: string; status: string; note?: string; elapsed?: number }>, kind?: string) => void;
  /** 终端可见化（2026-07-31）：每条真执行的命令 → 终端卡数据（命令/退出码/工作目录/输出头尾/完整输出落盘路径）。 */
  onShell?: (run: { cmd: string; code: number; cwd: string; out: string; err: string; saved: string; hint?: string }) => void;
  /** 中途补充（2026-07-31「随时补充不打断」）：引擎把用户的补充读进思路了 → 前端提示一句。 */
  onSteer?: (text: string) => void;
  /** 召回式注入可见化（FR2 line157/192）：本轮自动命中并真注入给模型的技能（名+为什么触发了它的理由+置信度档位）→ 在该回复上挂「本轮自动应用了技能：X（理由/置信度）」。 */
  onSkills?: (applied: Array<{ name: string; reason: string; confidence?: string; nameOnly?: boolean }>) => void;
  /** 模块H·依据来源（开发文档 §10.5/§10.6）：本轮回答所依据的检索来源（记忆 mem / 知识库 kb-own·kb-shared / 技能 skill / 联网 web）。
   *  后端在作业**起始** emit 一次（本地三类 items + 检索统计 stats：空召/截断）；引擎在 web_search/web_fetch 命中时**运行时**再 emit（web items、无 stats）。
   *  前端把多次 items **累加同框**展示在该回复下方「依据来源」分组折叠面板；stats 取带它的那次（后端那次）。显示的==真注入的（后端取真喂模型那份算出）。 */
  onSources?: (
    items: Array<{ source: string; ref: string; score?: number; title?: string; note?: string }>,
    stats?: { mem: number; kb: number; skill: number; memTruncated: boolean; kbTruncated: boolean; empty: boolean } | null,
  ) => void;
}

export interface JobInfo {
  jobId: string;
  convId: string;
  done: boolean;
  /** 作业种类：'chat'＝网页对话发起的普通生成作业（代登管理员在本账号里干活也归此类）；
   *  'scheduled'＝定时任务到点跑起来的**镜像**作业（瞬态、只供旁观、不落库不计量）。缺省按 'chat'。 */
  kind?: 'chat' | 'scheduled';
}

function authHeaders(json = false): Record<string, string> {
  const auth = useAuthStore();
  return {
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
  };
}

/**
 * 生图：POST /api/chat/image，返回一张图片的 data URI（base64）。
 * 生图是单次结果（非流式），后端整体返回 JSON。
 */
export async function generateImage(prompt: string, signal?: AbortSignal): Promise<string> {
  let resp: Response;
  try {
    resp = await fetch('/api/chat/image', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify({ prompt }),
      signal,
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError' || signal?.aborted) throw e; // 取消照原样抛，调用方自行忽略
    throw new Error(NETWORK_ERR);
  }
  const data = (await resp.json().catch(() => ({}))) as { image?: string; error?: string };
  if (!resp.ok || !data.image) throw new Error(data.error || friendlyStatus(resp.status));
  return data.image;
}

/**
 * 按标注改图（画布「重绘」）：POST /api/chat/image/edit，把（原图 + 画布上的标注）拍平成的一张图连同补充说明送去改图，
 * 返回改后图的 data URI（base64）。单次结果（非流式），后端整体返回 JSON。
 * 失败时后端如实报错（绝不偷偷退化成凭空文生图）——这里把错误原样抛给调用方显示。
 */
export async function redrawImage(image: string, note?: string, signal?: AbortSignal): Promise<string> {
  let resp: Response;
  try {
    resp = await fetch('/api/chat/image/edit', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify({ image, note: note || '' }),
      signal,
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError' || signal?.aborted) throw e; // 取消照原样抛，调用方自行忽略
    throw new Error(NETWORK_ERR);
  }
  const data = (await resp.json().catch(() => ({}))) as { image?: string; error?: string };
  if (!resp.ok || !data.image) throw new Error(data.error || friendlyStatus(resp.status));
  return data.image;
}

/** 可挑选的版式项（引擎权威给出，前端分组下拉直接渲染）：id 空＝「自动（按内容智能选）」；thumb＝示意小图种类。 */
export interface PptLayoutOption {
  /** 版式 id（写回 page.layout_hint 时用；空串＝自动、交引擎按内容判）。 */
  id: string;
  /** 中文名（下拉里显示，如「关键数字卡」「时间线」）。 */
  name: string;
  /** 所属分组（如「数据·图表」「流程·结构」），前端按组归拢。 */
  group: string;
  /** 示意小图种类（如 number/bars/timeline/cards…），前端照此画统一缩略图。 */
  thumb: string;
}

/** 可挑选的风格（命名主题）项（引擎权威给出，前端「风格」下拉铺开全部内置主题）。 */
export interface PptStyleOption {
  /** 主题名（下拉里显示、选中后**原样当 style 回传**，引擎按名精确命中该主题，如「墨黑金」「商务蓝」）。 */
  name: string;
  /** 深浅：true＝浅色系、false＝深色系（前端分组与标注用）。 */
  light: boolean;
  /** 下拉分组名（「浅色系」/「深色系」）。 */
  group: string;
}

/** 可挑选的语义图标项（引擎权威给出，前端「给要点配图标」选择器铺开全部内置图标）。 */
export interface PptIconOption {
  /** 图标名（写回 bullet.icon 时用，如 growth/target；引擎渲染时按它取图标）。 */
  name: string;
  /** 中文标签（选择器里显示，如「增长」「目标」）。 */
  label: string;
  /** 分组名（「语义图标」/「中性标记」）。 */
  group: string;
  /** 内联 SVG（与成品同一套几何、currentColor 可主题化）：选择器与已选态直接 v-html 显示。 */
  svg: string;
}

/** 一条要点（可视化面板逐条编辑）：文字为主，其余为引擎反解/解析出的派生标记（只读展示、编辑文字即可）。 */
export interface PptBullet {
  text: string;
  /** 层级：0＝一级要点、1＝二级缩进要点。 */
  level?: number;
  /** 是否加粗小标题。 */
  strong?: boolean;
  /** 语义图标名（如 growth）。 */
  icon?: string;
  /** 是否被识别为「数值｜说明」数字卡。 */
  stat?: boolean;
  /** 是否被识别为「标签=数值」对比条。 */
  bar?: boolean;
  [k: string]: unknown;
}

/** 一个原生可编辑图表（在线编辑逐格改数据；与引擎 {type,title,cats,series} 往返口径一致）。
 *  series 每项＝[系列名, [每个类别的值]]；值在面板里以字符串编辑，回传后端按数字解析（空/非数字兜成 0）。 */
export interface PptChart {
  /** 图表类型 id（column/bar/line/area/pie/doughnut/radar…，原样回传引擎按名命中）。 */
  type?: string;
  /** 图表标题（可留空）。 */
  title?: string;
  /** 横轴类别标签。 */
  cats?: string[];
  /** 数据系列：[系列名, 各类别对应值]。 */
  series?: [string, string[]][];
}

/** 一页（可视化面板逐页展示/编辑）：标题 + 要点 + 引擎盖的「当前版式」章 + 结构锁标记 + 可选表格/图表/金句。 */
export interface PptPage {
  title: string;
  bullets?: PptBullet[];
  /** 用户显式挑定的版式 id（写回后重渲即按它；空＝自动）。 */
  layout_hint?: string;
  /** 引擎算出的「这页实际会渲成哪种版式」的 id（只读，面板据此高亮目录项）。 */
  layout?: string;
  /** 该版式的中文名（只读展示）。 */
  layout_name?: string;
  /** true＝这页带了原生表格/图表被结构锁住，只让改文字、不许换版式（换了会丢表/图）。 */
  locked?: boolean;
  /** 底部收口金句。 */
  takeaway?: string;
  /** 原生表格（可能多张）：每张是 [[单元格,…],…] 的二维字符串数组——在线编辑可逐格改（与引擎往返口径一致）。 */
  tables?: string[][][];
  /** 原生可编辑图表（可能多张）——在线编辑可改标题/类型、逐格改数字、增删类别与系列（与引擎往返口径一致）。 */
  charts?: PptChart[];
  /** 单张原生表格（split_pages 用同一 [[单元格,…],…] 形态）。 */
  table?: string[][];
  /** 单张原生可编辑图表（split_pages 用同一 {type,title,cats,series} 形态）。 */
  chart?: PptChart;
  [k: string]: unknown;
}

/** PPT 在线编辑·取回可编辑大纲：把生成好的 .pptx 反解成一段大纲 Markdown（+标题/副标题 + 结构化逐页 + 版式目录）供右侧面板编辑。 */
export interface PptSource {
  title: string;
  subtitle: string;
  /** 大纲 Markdown（`## 页标题` + `版式：…` + 要点/表格/图表 + `小结：…`），编辑后原样回传重渲染。 */
  markdown: string;
  /** 结构化逐页数据（可视化编辑走这条：逐页标题/要点 + 引擎盖的当前版式/锁标记）。与 markdown 二选一回传。 */
  pages: PptPage[];
  /** 可挑选的版式目录（分好组、每种带中文名与示意小图；含首项「自动」id 空）——可视化挑版式用。 */
  catalog: PptLayoutOption[];
  /** 可挑选的风格（命名主题）目录（引擎全部内置主题，分深/浅两组）——「风格」下拉用；缺省空数组、面板回落只留「自动」。 */
  styles: PptStyleOption[];
  /** 可挑选的语义图标目录（引擎全部内置图标，分语义/中性两组，每项带内联 SVG）——「给要点配图标」选择器用；缺省空数组、面板不显图标控件。 */
  icons: PptIconOption[];
  /** true＝这份大纲是从已生成的 .pptx **反推**出来的（非当时生成时的原始大纲），可能与初稿细节有出入——面板据此如实提示。
   *  false＝读到了随成品存下的「真·源大纲」旁车，重渲与原件分毫不差。 */
  derived: boolean;
  /** 首次生成时的风格提示（真源旁车才有）：令面板初始态与原件同口径、重渲不走样。 */
  style?: string;
  /** 首次生成时是否把 LOGO 放上封面（真源旁车才有）。 */
  useLogo?: boolean;
  /** 首次生成时是否为每页智能配图（真源旁车才有）。 */
  withImages?: boolean;
}

/**
 * PPT 在线编辑·取回大纲：POST /api/chat/ppt/source，把对话里那张 PPT 下载卡对应的 .pptx 反解成可编辑大纲。
 * 传该卡的同源 URL（生成时落在 /api/media/…）；后端定位到本机 .pptx 交引擎抽取。失败原样抛错，绝不假装。
 */
export async function loadPptSource(input: { url?: string; pptxDataUrl?: string; name?: string }): Promise<PptSource> {
  let resp: Response;
  try {
    resp = await fetch('/api/chat/ppt/source', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(input),
    });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  const data = (await resp.json().catch(() => ({}))) as PptSource & { ok?: boolean; error?: string };
  if (!resp.ok || !data.ok) throw new Error(data.error || friendlyStatus(resp.status));
  return {
    title: data.title || '',
    subtitle: data.subtitle || '',
    markdown: data.markdown || '',
    pages: Array.isArray(data.pages) ? data.pages : [],
    catalog: Array.isArray(data.catalog) ? data.catalog : [],
    styles: Array.isArray(data.styles) ? data.styles : [],
    icons: Array.isArray(data.icons) ? data.icons : [],
    derived: !!data.derived,
    // 真源旁车才带（老 PPT 反读时为 undefined）：面板据「present 才覆盖」，避免把默认值当原件选项。
    style: typeof data.style === 'string' ? data.style : undefined,
    useLogo: typeof data.useLogo === 'boolean' ? data.useLogo : undefined,
    withImages: typeof data.withImages === 'boolean' ? data.withImages : undefined,
  };
}

/** PPT 在线编辑·重渲染回传：编辑后的大纲 + 整份版面选项，后端交引擎按同一套 markdown_to_pptx 重新生成一份 .pptx。 */
export interface PptEditInput {
  title: string;
  /** 大纲 Markdown（原「改大纲」模式回传这个）。可视化逐页模式改回传 pages、此项留空。 */
  markdown: string;
  /** 结构化逐页数据（可视化逐页模式回传这个；后端仅在 markdown 为空时采用，避免二义）。 */
  pages?: PptPage[];
  subtitle?: string;
  /** 主题风格提示（如「路演」「培训手册」），留空由引擎按内容自动定深浅。 */
  style?: string;
  /** 是否配图（默认开）。 */
  withImages?: boolean;
  /** 是否把品牌 LOGO 放上封面（默认按品牌设置）。 */
  useLogo?: boolean;
  /** 下载文件名（不含扩展名）。 */
  name?: string;
  /** 另存到本机的目录（如桌面）；留空只回到对话下载。 */
  saveTo?: string;
  /** 被编辑的成品 .pptx 同源地址：导出时复用它那整套背景图（导出＝所见的预览＝原成品，不再重生图）。 */
  baseUrl?: string;
  /** 「删除目录页」：导出这份也不排目录页（与预览同口径）；缺省＝维持系统自动生成。 */
  skipToc?: boolean;
  /** 封面排版三选 auto/left/center/right（用户 2026-07-12「第一页可以更改三个排版」）；缺省＝自动判断。 */
  coverAlign?: string;
}
export interface PptWriteApplied {
  index: number;
  page: unknown;
  sid: unknown;
  row?: unknown;
  col?: unknown;
}
export interface PptWriteFailure extends PptWriteApplied {
  stage: string;
  code: string;
  error: string;
}
export interface PptEditResult {
  url: string;
  name: string;
  ext: string;
  mime: string;
  /** 已另存到本机的真实路径（选了 saveTo 且为桌面等本机目录时）。 */
  savedPath?: string;
  applied?: PptWriteApplied[];
  failed?: PptWriteFailure[];
  partial?: boolean;
}

/**
 * PPT 在线编辑·重新生成：POST /api/chat/ppt/edit，把编辑后的大纲交引擎重渲染成新的 .pptx，
 * 返回新文件的同源下载 URL（回到对话里替换/追加下载卡）。可 AbortController 取消。
 * 大纲为空后端 400、绝不产出空壳；渲染失败原样抛错，绝不弄丢原来那份 PPT。
 */
/** PPT 在线编辑端点统一骨架（2026-08-25·edit/redraw-bg/write/redraw-bg-inplace 四处归一·同一逻辑只留一处）：
 *  POST JSON（可带 AbortSignal·取消照原样抛）+ 网络断人话 + {ok,error} 校验 + {url,name,ext,mime,savedPath} 收口。 */
async function pptEditJob(path: string, input: unknown, signal?: AbortSignal, allowPartial = false): Promise<PptEditResult> {
  let resp: Response;
  try {
    resp = await fetch(path, {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(input),
      signal,
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError' || signal?.aborted) throw e; // 取消照原样抛，调用方自行忽略
    throw new Error(NETWORK_ERR);
  }
  const data = (await resp.json().catch(() => ({}))) as PptEditResult & { ok?: boolean; error?: string };
  if (!resp.ok || !data.url || (!data.ok && !(allowPartial && data.partial))) throw new Error(data.error || friendlyStatus(resp.status));
  return { url: data.url, name: data.name, ext: data.ext || 'pptx', mime: data.mime, savedPath: data.savedPath, applied: data.applied, failed: data.failed, partial: data.partial };
}

export async function editPpt(input: PptEditInput, signal?: AbortSignal): Promise<PptEditResult> {
  return pptEditJob('/api/chat/ppt/edit', input, signal);
}

/** 「重绘这一页背景」入参：在 baseUrl 这份成品上，只把选中页背景现场重生一张（其余整套复用不动）。 */
export interface PptRedrawBgInput {
  title: string;
  markdown: string;
  pages?: PptPage[];
  subtitle?: string;
  style?: string;
  useLogo?: boolean;
  name?: string;
  /** 这份成品 .pptx 同源地址：在它基础上改、复用整套背景，只换被点那页。 */
  baseUrl: string;
  /** 重绘封面（封面/目录/结尾共用的封面背景）。 */
  regenCover?: boolean;
  /** 要重绘的内容页**节序号**（主·按位置精确重画：同标题两页各占一号、绝不串页）。 */
  regenIndices?: number[];
  /** 要重绘的内容页标题（兼容·按标题重画其配图；同标题多页会一起换）。 */
  regenTitles?: string[];
  /** 「删除目录页」：重排态重绘背景时也保持不排目录页（不让目录悄悄回来）。 */
  skipToc?: boolean;
  /** 封面排版三选 auto/left/center/right：重绘背景重排时保持同一封面排版（不让排版悄悄回弹）。 */
  coverAlign?: string;
}

/**
 * PPT 在线编辑·「重绘这一页背景」：POST /api/chat/ppt/redraw-bg，在这份成品上只重画选中页背景、其余整套不动，
 * 回一份新 .pptx 的同源地址供面板当**新的编辑底稿**刷新预览（不推回对话）。缺 base / 没生图模型 / 没选页后端 400。
 */
export async function redrawPptBg(input: PptRedrawBgInput, signal?: AbortSignal): Promise<PptEditResult> {
  return pptEditJob('/api/chat/ppt/redraw-bg', input, signal);
}

/** 「按框直接写回」一条编辑：把第 page 页（0 基）里 shape_id 为 sid 的那个文字框的文字换成 text（可含 \n 多段）。 */
export interface PptWriteEdit {
  page: number;
  sid: number;
  text: string;
  // 表格单元格「点格直接改」：sid 指向表格 shape，row/col 定位到那一格，只换这一格文字、保留格样式，其余分毫不动。
  // 都为非负整数时＝单元格编辑；缺省＝整框编辑（老口径·零回归）。
  row?: number;
  col?: number;
}
/** 外部/老 PPT「直接编辑·另存为」入参：把在预览上点改的若干框，按框写回 baseUrl 这份真 pptx（保留原样式、其余分毫不动）。 */
export interface PptWriteInput {
  /** 被编辑的原 .pptx 同源地址：就在它上面按框换字（保留版式/背景/图片/表格/别的框）。 */
  baseUrl: string;
  edits: PptWriteEdit[];
  /** 下载文件名（不含扩展名）。 */
  name?: string;
  /** 另存到本机的目录（如桌面）；留空只回到对话下载。 */
  saveTo?: string;
}
/**
 * PPT 在线编辑·外部/老 PPT「按框直接写回」：POST /api/chat/ppt/write，把预览上点改的若干框写进真 pptx，
 * 返回新文件同源地址（回到对话里）。不走大纲重渲——只换被点名那几个框的文字、保留全部原样式，与原件分毫不差。
 * 缺 base（未基于已打开的这份 PPT）后端 400；写回失败原样抛错，绝不弄丢原来那份。
 */
export async function writePptEdits(input: PptWriteInput, signal?: AbortSignal): Promise<PptEditResult> {
  return pptEditJob('/api/chat/ppt/write', input, signal, true);
}

/** PPT 在线编辑·「重绘背景·就地换」入参：在这份直读成品上只换被点页的满幅背景图（换图不换框），可同批把页内直接编辑写回。 */
export interface PptRedrawBgInplaceInput {
  /** 这份成品 .pptx 同源地址：在它基础上**就地**换背景（不重渲、不套模板）。 */
  baseUrl: string;
  /** 待写回的页内直接编辑（按框）：随重绘一并打进原件（换背景 + 改字一次落地）；没有就传空数组。 */
  edits: PptWriteEdit[];
  /** 生图风格（可空）：交给生图模型让新背景与整份风格一致。 */
  style?: string;
  name?: string;
  /** 重绘封面（封面/目录/结尾共用的封面背景）。 */
  regenCover?: boolean;
  /** 要重绘的内容页**节序号**（主·按位置精确重画：同标题两页各占一号、绝不串页）。 */
  regenIndices?: number[];
  /** 要重绘的内容页标题（兼容·按标题重画）。 */
  regenTitles?: string[];
}

/**
 * PPT 在线编辑·「重绘背景·就地换」：POST /api/chat/ppt/redraw-bg-inplace，在这份成品上**就地**只换被点页的满幅背景图、
 * 其余所有形状（文字框等）逐字节不动（换图不换框），可同批把页内直接编辑一起写回。回一份新 .pptx 同源地址供面板当**新的编辑底稿**
 * 刷新预览——换背景后预览与成品分毫不差、页内直接编辑记的每处改动（按 shape_id）依旧句句有效。缺 base / 没生图模型 / 没选页后端 400。
 */
export async function redrawPptBgInplace(input: PptRedrawBgInplaceInput, signal?: AbortSignal): Promise<PptEditResult> {
  return pptEditJob('/api/chat/ppt/redraw-bg-inplace', input, signal, true);
}

/* ─────────────── PPT 三栏在线编辑·所见即所得预览「版面清单」类型 ───────────────
 * 引擎把成品 .pptx 反读成这份清单：每页背景 + 一串带**绝对 EMU 坐标 + 最终颜色/字号**的元素。
 * 前端把坐标换算成百分比绝对定位、颜色/字号直接用，即可 1:1 复现最终 PPT 的显示效果（缩略图=同一渲染器缩小版）。 */

/** 一段文字里的一个 run（同样式连续文字）：字号 pt、是否加粗、颜色 hex（可空＝随主题默认）、字体名（可空＝回落默认字体栈）。 */
export interface PptRun {
  t: string;
  sz: number | null;
  bold: boolean;
  color: string | null;
  font?: string; // 该 run 真实字体名（如「微软雅黑 Light」/品牌字体）；反读到才带，预览据此渲染与成品一模一样
}
/** 一个段落：对齐 + 行距 + 若干 run。 */
export interface PptParaLine {
  align: 'left' | 'center' | 'right' | 'justify';
  ls?: number; // 行距倍数（如 1.25）；反读到才带，预览据此还原真实行距
  lsPt?: number; // 固定行距磅值；与 ls 二选一，反读到才带
  runs: PptRun[];
}
/** 渐变的一个停靠点：位置 0~1、颜色 hex、不透明度 0~100（遮罩靠逐档 alpha 定义）。 */
export interface PptGradStop {
  pos: number;
  color: string;
  alpha: number;
}
/** 页背景：纯色 / 渐变 / 无。 */
export interface PptLayoutBg {
  kind: 'solid' | 'gradient' | 'none';
  color?: string;
  stops?: { pos: number; color: string }[];
  angle?: number;
}
/** 元素几何（所有元素都带 EMU 绝对坐标）。 */
interface PptGeom {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** 文本框内边距（EMU）：预览按成品真实边距设 padding，tight 窄框（目录大编号）边距为 0，两位数才不被挤成两行。 */
export interface PptTextMargins {
  l: number;
  r: number;
  t: number;
  b: number;
}
/** 文本框元素。 */
export interface PptItemText extends PptGeom {
  kind: 'text';
  anchor?: 'top' | 'middle' | 'bottom';
  paras: PptParaLine[];
  margins?: PptTextMargins; // 成品文本框真实内边距（EMU）；缺省回落 PowerPoint 默认
  wrap?: boolean; // 是否自动换行（false＝徽标数字等不换行）；缺省视为换行
  // 出身记号（引擎渲染时盖章、反读还原）：'title'＝页标题框、'takeaway'＝底部小结框、'bullet:{k}'＝该页第 k 条正文要点框
  // （k 为 0 基·随内容拆多页仍带绝对序号）；'cover_title'/'cover_subtitle'＝封面大标题/副标题框（写回**整份** PPT 的
  // 标题/副标题，非某内容页字段——封面是在线编辑默认落点页，让它也能点改）。前端据此让「页内直接编辑」认得出「点的是
  // 封面大标题/副标题/页标题/小结/哪条要点」，改动写回对应字段（点哪改哪）。
  // 'shape:{shape_id}'＝外部/老 PPT 的默认名文字框句柄（无 owl 记号时的兜底）：让**任意** PPT 的每个文字框都能在预览
  // 上直接点改、并按 (页序, shape_id) 精确写回真 pptx（走 /ppt/write，保留原样式，不重渲整份）。
  src?: 'title' | 'takeaway' | 'cover_title' | 'cover_subtitle' | `bullet:${number}` | `shape:${number}`;
  // 数字身份（＝shape_id·页内唯一）：与 src 并存、各司其职——src 认「这是页标题/第几条要点」供**可选的**大纲回填；
  // oid 认「这是本页哪一个框」供**统一的**就地写回。任意 PPT 每个文字框都带 oid（无论有没有源大纲、无论盖没盖 owl 记号），
  // 让「点任意一处文字直接改·与原件分毫不差写回」在所有 PPT 上一个口径。
  oid?: number;
}
/** 自选图形元素（矩形/圆角/椭圆/圆环/扇环·可含文字）：纯色 fill+alpha 或逐档透明 grad 二选一。 */
export interface PptItemShape extends PptGeom {
  kind: 'shape';
  // 直角矩形 / 圆角矩形 / 上两角圆角 / 椭圆 / 圆环 / 扇环 / 多边形·箭头族——
  // 多边形·箭头族（菱形/六角/八角/五角星/五边形/人字/圆匾/上下右向箭头/凹口右向箭头）走 SVG polygon 精确画出真形状，
  // 绝不再拍平成正方形框（用户 2026-07-11：对比·痛点对策的箭头此前被画成两个正方形框）。
  geom: 'rect' | 'round' | 'round2top' | 'oval' | 'donut' | 'blockArc'
    | 'diamond' | 'hexagon' | 'octagon' | 'pentagon' | 'chevron' | 'star5' | 'plaque'
    | 'rightArrow' | 'notchedRightArrow' | 'upArrow' | 'downArrow';
  fill: string | null;
  alpha: number;
  grad: { stops: PptGradStop[]; angle: number } | null;
  radius: number | null;
  line: { color: string | null; w: number | null } | null;
  // 圆环/扇环的真实弧参数（仪表盘进度弧、同心圈层等），供预览精确画环、绝不拍平成方块：
  //   geom=donut 时 {hole}＝孔径比(内径/外径)；geom=blockArc 时 {start,end,hole}＝起止角(度·东=0°顺时针)+孔径比。
  arc?: { hole?: number; start?: number; end?: number };
  anchor?: 'top' | 'middle' | 'bottom';
  paras?: PptParaLine[];
  margins?: PptTextMargins; // 形状内文字的真实内边距（EMU）；缺省回落 PowerPoint 默认
  wrap?: boolean; // 形状内文字是否自动换行；缺省视为换行
  // 出身记号：外部/老 PPT 里大量正文长在自选图形（圆角矩形卡片/色块标题）里，引擎同样给它们盖 'shape:{shape_id}' 句柄，
  // 供「直接编辑模式」在预览上点改这类框、并按框写回真 pptx（owl 自研 PPT 的形状不盖记号＝只读，零回归）。
  src?: 'title' | 'takeaway' | 'cover_title' | 'cover_subtitle' | `bullet:${number}` | `shape:${number}`;
  // 数字身份（＝shape_id·页内唯一）：数字卡/目录条/页脚等大量正文长在自选图形里，都靠 oid 统一「点任意一处直接改·按框写回」。
  oid?: number;
}
/** 图片元素（data URL + 四边裁切比例）。 */
export interface PptItemImage extends PptGeom {
  kind: 'image';
  data: string;
  crop: { l: number; r: number; t: number; b: number };
}
/** 表格元素。 */
/** 单元格文字样式（反读自成品：字号 pt / 对齐 / 颜色 hex / 粗细）；缺项前端回落默认。 */
export interface PptCellStyle {
  color?: string;
  sz?: number;
  align?: 'left' | 'center' | 'right' | 'justify';
  bold?: boolean;
}
export interface PptItemTable extends PptGeom {
  kind: 'table';
  rows: string[][];
  fills: (string | null)[][];
  /** 每个单元格的真实文字样式（与 rows 同形）；反读没带则整份缺省、前端回落旧近似值（零回归）。 */
  styles?: (PptCellStyle | null)[][];
  /** 每列真实宽度占比（和为 1，如 [0.179,0.485,0.337]）；反读没带则回落等宽（零回归）。 */
  cols?: number[];
  // 数字身份（＝表格 shape 的 shape_id·页内唯一）：直读成品态下让每个单元格都能「点格直接改·按格分毫不差写回」。
  oid?: number;
}
/** 图表元素（按真实类型分画：类目 + 系列值 + 成品真实颜色）。 */
export interface PptItemChart extends PptGeom {
  kind: 'chart';
  /** 干净类型名：column|bar|line|area|pie|doughnut|radar…（引擎已规整；前端仍做防御式兜底）。 */
  ctype: string;
  cats: string[];
  series: { name: string; vals: number[] }[];
  /** 成品每系列/每切片的真实颜色（#RRGGBB）：柱/条/线/面积/雷达＝逐系列；饼/圆环＝逐切片。反读没带则前端回落默认盘（零回归）。 */
  colors?: string[];
  /** 引擎钉死的数值轴刻度（min/max/步长 + 是否百分比轴）：前端据此画与导出完全一致的刻度线与刻度值；缺省则前端按数据自算好看刻度。 */
  axis?: { min: number; max: number; unit: number; pct?: boolean };
  /** 网格线真实颜色（成品同色·#RRGGBB）：缺省回落中性色（浅/深主题都可见）。 */
  gridColor?: string;
  /** 数值刻度文字颜色（成品同色）。 */
  axisColor?: string;
  /** 类别标签文字颜色（成品同色）。 */
  catColor?: string;
  /** 数据标签文字颜色（成品同色·主要用于饼/圆环切片上的「类别名＋百分比」标签）：缺省按底色明暗自适应（深底白字/浅底深字·不再写死白字）。 */
  dlblColor?: string;
  /** 成品图例位置码（b底/t顶/r右/l左/tr右上角）：多系列/组合图成品在此处出图例，前端据此补一条图例带；缺省＝无图例（单系列常无·零回归）。 */
  legend?: string | null;
}
/** 连接线元素（辐射细线/循环带箭头连线/组织架构母线/时间线轴…）：几何真相＝两端 EMU 坐标；描边走嵌套 line 对象（与形状同构）。 */
export interface PptItemLine extends PptGeom {
  kind: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  arrow?: boolean;
  line: { color: string | null; w: number | null } | null;
}
/** 自由多边形元素（漏斗/金字塔梯形…）：pts 为绝对 EMU 顶点列表，形状由 pts 精确定义。 */
export interface PptItemPoly extends PptGeom {
  kind: 'poly';
  pts: [number, number][];
  fill: string | null;
  alpha: number;
  line: { color: string | null; w: number | null } | null;
}
export type PptLayoutItem =
  | PptItemText
  | PptItemShape
  | PptItemImage
  | PptItemTable
  | PptItemChart
  | PptItemLine
  | PptItemPoly;
/** 一页版面：背景 + 元素列表 + 整份默认字体（供表格/图表标签等无 run 字体处统一到成品字体）。 */
export interface PptLayoutPage {
  bg: PptLayoutBg;
  shapes: PptLayoutItem[];
  font?: string; // 整份默认字体名（＝主题字体，微软雅黑 Light / 品牌字体）；缺省回落默认字体栈
}
/** 整份版面清单：页宽高（EMU）+ 逐页 + 整份默认字体。 */
export interface PptLayout {
  w: number;
  h: number;
  pages: PptLayoutPage[];
  font?: string; // 整份默认字体名（＝主题字体）；缺省回落默认字体栈
}
/** 逐页角色（与 layout.pages 一一对齐）：封面 / 目录 / 内容（section＝0 基源大纲页序号·first＝该节首张）/ 结尾。
 *  供三栏在线编辑把「左侧真实缩略图」精确对应到「可编辑的源大纲页」——长内容拆成多页时同一 section 会出现多条。 */
export interface PptPageRole {
  role: 'cover' | 'toc' | 'content' | 'closing';
  section?: number;
  first?: boolean;
  /** 该内容页**真正渲出**的版式 id（引擎权威判定后的结果，已归一到画廊显示 id）：供在线编辑把「用户挑的版式」与
   *  「实际渲成的版式」比对——不一致（如 5 段硬选维恩被回落成宫格）就如实提示，不再"所见非所得"。封面/目录/结尾无此值。 */
  layout?: string;
}
/** ppt/render 结果：版面清单 + 逐页角色（roles 与 pages 逐页对齐；引擎侧对不齐时给空数组，前端自行兜底）。 */
export interface PptRenderResult extends PptLayout {
  roles: PptPageRole[];
  /** 数字卡/对比条实时回填：与**发送的源 pages** 逐页逐条对齐（'stat'｜'bar'｜''）；引擎权威判定，
   *  供在线编辑把每条要点的只读标记与「能否配图标」随手打字实时刷新。缺省/对不齐 → 空数组（前端沿用旧标记不错位）。 */
  bulletFmts: string[][];
}

/** 取所见即所得预览的入参（与 editPpt 同一大纲/选项；预览默认不配图，又快又不花钱）。 */
export interface PptRenderInput {
  title: string;
  markdown?: string;
  pages?: PptPage[];
  subtitle?: string;
  style?: string;
  /** 预览是否配图（默认 false）；正式导出才配 AI 背景大图。 */
  withImages?: boolean;
  useLogo?: boolean;
  /** 成品 .pptx 的同源地址（在线编辑＝在这份成品上改）：首屏直读它、编辑后复用它的整套背景重渲。 */
  baseUrl?: string;
  /** 首屏＝true：直读成品本身（所见即成品·含背景图·绝不漂移）；编辑后＝false：按大纲复用原背景重渲。 */
  pristine?: boolean;
  /** 「删除目录页」：这份不排目录页（用户 2026-07-12）；缺省＝维持系统按 ≥2 节自动生成。 */
  skipToc?: boolean;
  /** 封面排版三选 auto/left/center/right（用户 2026-07-12「第一页可以更改三个排版」）；缺省＝自动判断。 */
  coverAlign?: string;
}

/**
 * PPT 三栏在线编辑·实时预览：POST /api/chat/ppt/render，把当前大纲交引擎按**与最终导出完全同一套** markdown_to_pptx
 * 真渲染，再反读成「版面清单」——供左侧真实缩略图 + 中间选中页 1:1 显示最终效果。预览默认不配图（版式/坐标/配色/字号
 * 与导出分毫不差，只差 AI 背景大图）。可 AbortController 取消（防抖重渲时取消上一次未完成的请求）。空大纲后端 400、原样抛错。
 */
export async function loadPptRender(input: PptRenderInput, signal?: AbortSignal): Promise<PptRenderResult> {
  let resp: Response;
  try {
    resp = await fetch('/api/chat/ppt/render', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(input),
      signal,
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError' || signal?.aborted) throw e; // 取消照原样抛，调用方自行忽略
    throw new Error(NETWORK_ERR);
  }
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    layout?: PptLayout;
    roles?: PptPageRole[];
    bulletFmts?: unknown;
  };
  if (!resp.ok || !data.ok || !data.layout) throw new Error(data.error || friendlyStatus(resp.status));
  const lay = data.layout;
  const pages = Array.isArray(lay.pages) ? lay.pages : [];
  // roles 与 pages 逐页对齐才采用（后端已做长度校验；这里再兜一层，对不齐就给空数组让面板走确定性兜底映射）。
  const roles = Array.isArray(data.roles) && data.roles.length === pages.length ? data.roles : [];
  // 数字卡/对比条实时回填：规范成字符串二维数组（与源 pages 对齐由面板逐页逐条核对，对不上就不动、绝不错位）。
  const bulletFmts = Array.isArray(data.bulletFmts)
    ? data.bulletFmts.map((row) => (Array.isArray(row) ? row.map((x) => (x == null ? '' : String(x))) : []))
    : [];
  return {
    w: Number(lay.w) || 12192000,
    h: Number(lay.h) || 6858000,
    pages,
    roles,
    bulletFmts,
  };
}

/**
 * 逐块解析 SSE 事件流（发起对话与重连作业共用）。
 * 返回 { ended, sawEvent }：ended 表示正常收到 end，sawEvent 表示是否收到有效事件；缓冲事件给 counter 计数供断点续传。
 * **连接中断不在这里报错、也不调 onDone**——交给上层 runJobStream 决定"自动重连续传"还是收尾（长任务断网/代理掐断都能续上）。
 */
/** 已告警过的未知 SSE 事件类型（每种只报一次，防刷屏）——升级方案 4.1「未知事件零丢失」的界面侧留痕。 */
const unknownSseTypes = new Set<string>();

function reportReplyModel(source: ReplyModel | undefined, handlers: StreamHandlers) {
  const receipt = copyReplyModel(source);
  if (receipt) handlers.onReplyModel?.(receipt);
}

async function readSseChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  awaitingFirst: boolean,
): Promise<ReadableStreamReadResult<Uint8Array> | null> {
  if (!awaitingFirst) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(1, idleTimeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function consumeSSE(
  resp: Response,
  handlers: StreamHandlers,
  counter: { n: number },
  firstEventTimeoutMs = 15_000,
): Promise<{ ended: boolean; sawEvent: boolean }> {
  if (!resp.body) return { ended: false, sawEvent: false };
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ended = false;
  let sawEvent = false;
  try {
    for (;;) {
      const part = await readSseChunk(reader, firstEventTimeoutMs, !sawEvent);
      if (!part || part.done) break;
      buf += dec.decode(part.value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 2);
        if (!chunk.startsWith('data:')) continue; // 心跳 ": ping" 等非 data 行 → 跳过
        const json = chunk.slice(5).trim();
        if (!json) continue;
        let obj: {
          replyModel?: ReplyModel;
          type?: string;
          jobId?: string;
          text?: string;
          error?: string;
          name?: string;
          args?: string;
          summary?: string | { total?: number; done?: number; failed?: number; media?: number; checkup?: { ok?: boolean; issues?: Array<{ file?: string; problem?: string }> }; mediaByKind?: Record<string, number>; files?: Array<{ path?: string; op?: string }> };
          url?: string;
          ext?: string;
          mime?: string;
          savedPath?: string;
          images?: Array<{ b64?: string; mime?: string; url?: string }>;
          command?: string;
          kind?: string;
          human?: string;
          action?: string;
          fingerprint?: string;
          title?: string;
          risk?: string;
          signal?: string;
          steps?: Array<{ text?: string; status?: string; note?: string; doing_since?: number }>;
          ended_at?: number; // 运行收尾的计划终态时刻（秒·OA-20260819-01：计时冻结）
          set_at?: number; // 计划挂出时刻（秒）——配 ended_at 算冻结总耗时
          verify?: { cmd?: string; ok?: boolean };
          tasks?: Array<{ title?: string; status?: string; note?: string; elapsed?: number }>;
          path?: string;
          op?: string;
          backup?: string;
          backup2?: string;
          at?: number;
          cmd?: string;
          code?: number;
          cwd?: string;
          out?: string;
          err?: string;
          saved?: string;
          hint?: string; // 终端卡：失败的人话说明（引擎给，与回执同句）
          retryable?: boolean; // T115：这条错误可原样重试（空回合补报）→ 前端出「重新生成」
          applied?: Array<{ name?: string; reason?: string; confidence?: string; nameOnly?: boolean }>;
          question?: string;
          recommended?: number;
          items?: Array<{ source?: string; ref?: string; score?: number; title?: string; note?: string }>;
          stats?: {
            mem?: number;
            kb?: number;
            skill?: number;
            memTruncated?: boolean;
            kbTruncated?: boolean;
            empty?: boolean;
          } | null;
        };
        try {
          obj = JSON.parse(json);
        } catch {
          continue; // 跳过无法解析的行
        }
        sawEvent = true;
        // 除 'job' 元事件外都是后端 job.lines 里的缓冲事件 → 计数（重连据此续传，绝不重复正文）
        if (obj.type !== 'job') counter.n++;
        if (obj.type === 'job' && obj.jobId) handlers.onJob?.(obj.jobId);
        else if (obj.type === 'delta' && obj.text) handlers.onDelta(obj.text);
        else if (obj.type === 'turn_reset') handlers.onTurnReset?.(); // Z-01：快通道升级重跑——作废本轮已发的半截正文
        else if (obj.type === 'status' && obj.text) handlers.onStatus?.(obj.text);
        else if (obj.type === 'media' && obj.url)
          handlers.onMedia?.(obj.url, obj.name || '', obj.text || '');
        else if (obj.type === 'file' && obj.url)
          handlers.onFile?.({
            url: obj.url,
            name: obj.name || '文档',
            mime: obj.mime,
            ext: obj.ext,
            savedPath: obj.savedPath,
          });
        else if (obj.type === 'tool' && obj.name) handlers.onTool?.(obj.name, obj.args);
        else if (obj.type === 'tool_result' && obj.name)
          handlers.onToolResult?.(obj.name, typeof obj.summary === 'string' ? obj.summary : undefined);
        else if (obj.type === 'image' && obj.images?.length) {
          const srcs = obj.images
            .map((im) => (im.b64 ? `data:${im.mime || 'image/png'};base64,${im.b64}` : im.url))
            .filter((s): s is string => !!s);
          if (srcs.length) handlers.onImage?.(srcs);
        } else if (obj.type === 'video' && obj.url) handlers.onVideo?.({ url: obj.url, mime: obj.mime });
        else if (obj.type === 'confirm' && (obj.command || (obj.kind === 'operate' && (obj.human || obj.fingerprint))))
          handlers.onConfirm?.({
            command: obj.command,
            kind: obj.kind,
            human: obj.human,
            action: obj.action,
            fingerprint: obj.fingerprint,
            title: obj.title,
            risk: obj.risk,
          });
        else if (obj.type === 'coding') handlers.onCoding?.({ signal: obj.signal });
        else if (obj.type === 'plans' && (Array.isArray(obj.items) || Array.isArray(obj.steps))) {
          // 方案选择向导（用户 2026-08-15 首发·08-17 多步形态）：复杂且需求不明确 -> 向导卡（编号选项+自定义+跳过+上一步/下一步）；
          // 30 秒不选完自动按推荐补齐执行。steps 多步与 question/items 单步都收（整条链 5e 对齐：引擎给什么就传什么，绝不掐掉 steps）。
          const steps = Array.isArray(obj.steps)
            ? (obj.steps as Array<Record<string, unknown>>)
                .filter((s) => s && Array.isArray(s.items))
                .map((s) => ({
                  question: typeof s.question === 'string' ? s.question : '',
                  items: (s.items as Array<Record<string, unknown>>)
                    .filter((p) => p && typeof p.title === 'string')
                    .map((p) => ({ title: String(p.title), detail: typeof p.detail === 'string' ? p.detail : '' })),
                  recommended: typeof s.recommended === 'number' ? s.recommended : 0,
                }))
            : undefined;
          handlers.onPlans?.({
            question: typeof obj.question === 'string' ? obj.question : '',
            items: Array.isArray(obj.items)
              ? (obj.items as Array<Record<string, unknown>>)
                  .filter((p) => p && typeof p.title === 'string')
                  .map((p) => ({ title: String(p.title), detail: typeof p.detail === 'string' ? p.detail : '' }))
              : (steps && steps.length ? steps[0].items : []),
            recommended: typeof obj.recommended === 'number' ? obj.recommended : 0,
            steps,
          });
        }
        else if (obj.type === 'coding_plan' && Array.isArray(obj.steps)) {
          const steps = obj.steps
            .filter((s) => s && typeof s.text === 'string')
            .map((s) => ({ text: String(s.text), status: String(s.status || 'pending'), note: s.note ? String(s.note) : '', doing_since: typeof s.doing_since === 'number' ? s.doing_since : undefined }));
          const verify = obj.verify && typeof obj.verify.cmd === 'string'
            ? { cmd: String(obj.verify.cmd), ok: !!obj.verify.ok }
            : undefined;
          const rawSummary = typeof obj.summary === 'object' && obj.summary ? obj.summary : null;
          const summary = rawSummary && typeof rawSummary.total === 'number'
            ? {
                total: Number(rawSummary.total),
                done: Number(rawSummary.done || 0),
                failed: Number(rawSummary.failed || 0),
                media: rawSummary.media ? Number(rawSummary.media) : undefined,
                mediaByKind: rawSummary.mediaByKind && typeof rawSummary.mediaByKind === 'object' ? rawSummary.mediaByKind : undefined,
                checkup: rawSummary.checkup
                  ? { ok: !!rawSummary.checkup.ok, issues: Array.isArray(rawSummary.checkup.issues) ? rawSummary.checkup.issues.map((i) => ({ file: String(i?.file ?? ''), problem: String(i?.problem ?? '') })) : [] }
                  : undefined,
                files: Array.isArray(rawSummary.files)
                  ? rawSummary.files.map((f) => ({ path: String(f?.path ?? ''), op: String(f?.op ?? 'edit') }))
                  : [],
              }
            : undefined;
          if (steps.length) handlers.onCodingPlan?.(
            steps,
            verify,
            summary,
            typeof obj.kind === 'string' ? obj.kind : undefined,
            typeof obj.ended_at === 'number' ? obj.ended_at : undefined, // 运行收尾的终态时刻（秒）——计时据此冻结
            typeof obj.set_at === 'number' ? obj.set_at : undefined, // 计划挂出时刻（秒）——配 ended_at 算冻结总耗时
          );
        } else if (obj.type === 'files_changed' && obj.path) handlers.onFilesChanged?.(obj.path, obj.op || 'edit', obj.backup || undefined, obj.backup2 || undefined, typeof obj.at === 'number' ? obj.at : undefined);
        else if (obj.type === 'delegate_progress' && Array.isArray(obj.tasks)) {
          const tasks = obj.tasks
            .filter((t) => t && typeof t.title === 'string')
            .map((t) => ({ title: String(t.title), status: String(t.status || 'doing'), note: t.note ? String(t.note) : undefined, elapsed: typeof t.elapsed === 'number' ? t.elapsed : undefined }));
          if (tasks.length) handlers.onDelegateProgress?.(tasks, typeof obj.kind === 'string' ? obj.kind : undefined);
        }
        else if (obj.type === 'steer' && obj.text) handlers.onSteer?.(String(obj.text));
        else if (obj.type === 'shell' && typeof obj.cmd === 'string')
          handlers.onShell?.({
            cmd: obj.cmd,
            code: Number(obj.code ?? -1),
            cwd: String(obj.cwd ?? ''),
            out: String(obj.out ?? ''),
            err: String(obj.err ?? ''),
            saved: String(obj.saved ?? ''),
            ...(typeof obj.hint === 'string' && obj.hint ? { hint: obj.hint } : {}),
          });
        else if (obj.type === 'skills' && obj.applied?.length) {
          const applied = obj.applied
            .map((s) => ({ name: s.name || '', reason: s.reason || '', confidence: s.confidence || '', ...(s.nameOnly ? { nameOnly: true } : {}) }))
            .filter((s) => s.name);
          if (applied.length) handlers.onSkills?.(applied);
        }
        else if (obj.type === 'sources') {
          // 模块H·依据来源：后端起始那次带 stats（即便 items 为空也照发，让"本次没有本地依据"也透明）；引擎 web 命中那次只带 items。
          //   note＝记忆条目的时效小标签（一事一议·某事 / 有效到某天）：后端 2026-09-21 起就带、界面也会画，这里原先没接——从没显示过（2026-09-25 补）
          const items = (obj.items || [])
            .map((s) => ({ source: s.source || '', ref: s.ref || '', score: s.score, title: s.title, ...(s.note ? { note: String(s.note) } : {}) }))
            .filter((s) => s.source && s.ref);
          const stats = obj.stats
            ? {
                mem: obj.stats.mem || 0,
                kb: obj.stats.kb || 0,
                skill: obj.stats.skill || 0,
                memTruncated: !!obj.stats.memTruncated,
                kbTruncated: !!obj.stats.kbTruncated,
                empty: !!obj.stats.empty,
              }
            : null;
          handlers.onSources?.(items, stats);
        }
        else if (obj.type === 'error') handlers.onError(obj.error || uiText('出错了'), obj.retryable === true);
        else if (obj.type === 'done') { /* 引擎「本轮结束」标记（后端靠它立刻落盘）：作业真正结束只认下面的 end——这里认下、不进未知类型告警 */ }
        else if (obj.type === 'end') {
          reportReplyModel(obj.replyModel, handlers);
          ended = true;
        }
        else if (obj.type) {
          // 未知事件类型留痕（升级方案 4.1「执行已发生、界面静默忽略」收口·2026-08-22）：引擎/后端加了新事件
          // 而前端还没跟上时，绝不无声吞掉——控制台每种类型只告警一次（带字段轮廓·不含正文），排障有据、用户无感。
          if (!unknownSseTypes.has(obj.type)) {
            unknownSseTypes.add(obj.type);
            try {
              console.warn(`[OwlAgent] 收到未识别的事件类型「${obj.type}」（字段：${Object.keys(obj).join('/')}）——界面暂未展示它，如频繁出现请反馈。`);
            } catch {
              /* 控制台不可用时也不影响主流程 */
            }
          }
        }
      }
    }
  } catch {
    /* 连接中断 → 不报错，返回 ended=false，交上层自动重连续传 */
  } finally {
    // 释放 reader（用户 2026-08-11）：长任务反复重连会一次次新开 reader，若不主动 cancel，中断的底层流/socket
    //   不会被立即回收、累积占用。无论正常结束、break、还是异常，这里都取消当前 reader（幂等·失败静默）。
    try {
      await reader.cancel();
    } catch {
      /* 已关闭/已释放 → 忽略 */
    }
  }
  return { ended, sawEvent };
}

/**
 * 跑一条"服务端作业"的事件流，断开后重连续传。健康任务不限总时长；
 * 连续连接失败或连接始终不响应时有界退出并如实报错，不无限显示生成中。
 */
function recoverySignal(parent: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) onAbort();
    else parent.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new DOMException('连接等待超时', 'TimeoutError')), Math.max(1, timeoutMs));
  // 响应头到达后只撤掉超时；父级主动取消仍继续传给正文流。
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

async function runJobStream(
  getInitial: () => Promise<Response>,
  handlers: StreamHandlers,
  signal?: AbortSignal,
  knownJobId?: string,
  recoveryTimeoutMs = 15_000,
): Promise<void> {
  const counter = { n: 0 };
  let jobId: string | null = knownJobId || null;
  const h: StreamHandlers = {
    ...handlers,
    onJob: (id) => {
      jobId = id;
      handlers.onJob?.(id);
    },
  };
  try {
    let resp: Response;
    try {
      resp = await getInitial();
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || signal?.aborted) return; // 用户主动取消，不当错误报
      handlers.onError(NETWORK_ERR);
      return;
    }
    if (!resp.ok) {
      let msg = friendlyStatus(resp.status);
      try {
        const d = (await resp.json()) as { error?: string; code?: string };
        if (d?.error) msg = d.error;
        if (resp.status === 409 && typeof window !== 'undefined') {
          if (d?.code === 'MODEL_CHANGED') window.dispatchEvent(new Event('owlagent:model-changed'));
          if (d?.code === 'MODEL_SCOPE_CHANGED') window.dispatchEvent(new Event('owlagent:model-scope-changed'));
        }
      } catch {
        /* 非 JSON */
      }
      handlers.onError(msg);
      return;
    }
    // ★stability-24（2026-09-12）：作业号随响应头先到——首条 SSE 事件还没送到流就断时，照样能据此重连接回
    //   （原先作业号只由首事件带：断早了 jobId=null → 下方重连循环进不去，不重连也不报错，气泡永远空着）。
    if (!jobId) {
      const headerJob = resp.headers.get('x-owlagent-job');
      if (headerJob) jobId = headerJob;
    }
    let ended = (await consumeSSE(resp, h, counter, recoveryTimeoutMs)).ended;
    let backoff = 800;
    let recoveryFailures = 0;
    while (!ended && jobId && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(Math.round(backoff * 1.6), 8000);
      if (signal?.aborted) break;
      let r2: Response;
      const timed = recoverySignal(signal, recoveryTimeoutMs);
      try {
        r2 = await fetch(`/api/chat/jobs/${encodeURIComponent(jobId)}?from=${counter.n}`, {
          headers: authHeaders(),
          signal: timed.signal,
        });
      } catch {
        recoveryFailures += 1;
        if (recoveryFailures >= 6) {
          handlers.onError(uiText('连接连续中断，已停止自动等待。请检查网络后重试；不会自动重新发送原命令。'), true);
          return;
        }
        continue; // 偶发断网仍重连；连续失败到上限才报错收尾，不无限等待。
      } finally {
        timed.clear();
      }
      if (!r2.ok) {
        // 任务跑到一半会话过期（401）→ 给出会话过期的确定文案，让界面把死路一条的「重试」换成「请重新登录」；
        // 其余重连失败仍是可「重试」的一般错误，措辞不变（零回归）。
        handlers.onError(r2.status === 401 ? uiText('未登录或登录已过期') : uiText('连接断开、且重连失败，请重试'));
        break;
      }
      const recovered = await consumeSSE(r2, h, counter, recoveryTimeoutMs);
      ended = recovered.ended;
      if (!recovered.sawEvent) {
        recoveryFailures += 1;
        if (recoveryFailures >= 6) {
          handlers.onError(uiText('连接连续中断，已停止自动等待。请检查网络后重试；不会自动重新发送原命令。'), true);
          return;
        }
        continue;
      }
      recoveryFailures = 0;
    }
    // ★stability-24 兜底：流到不了尾、又不是用户取消、却连作业号都没拿到（无从续连）——
    //   如实报错让气泡出「重试」，绝不闷声留一个永远空着的泡泡（旧气泡那句「图片记录已丢失」对此情形是误导）。
    if (!ended && !signal?.aborted && !jobId && counter.n === 0) {
      handlers.onError(NETWORK_ERR, true);
    }
  } finally {
    handlers.onDone();
  }
}

/**
 * 发起流式对话：POST /api/chat（带 convId），按 SSE 逐块解析。
 * 后端把生成做成服务端作业：切对话/新建/刷新都不打断，刷新后可据作业重连取回。
 */
export async function streamChat(
  messages: ChatMessage[],
  handlers: StreamHandlers,
  opts: {
    convId?: string;
    signal?: AbortSignal;
    wechatFileUrl?: string;
    wechatFileName?: string;
    /** 「发我微信」要发的**多份**产物（PPT和表格一起发、点名发某一份等）；空则后端回退单份/最近一份。 */
    wechatFiles?: { url: string; name: string }[];
    /** 篇19·操作电脑：该会话「操作电脑」开关开着才传 true → 后端（仅管理员）放行看屏幕/认控件等只读观察。默认/缺省＝关。 */
    allowOperate?: boolean;
    /** 篇19·操作电脑·动手：该会话「真动手」开着才传 true → 后端（仅管理员）放行真点击/打字（每步仍走确认卡）。默认/缺省＝关。 */
    allowOperateAct?: boolean;
    /** 「这轮是不是编程任务」识别专用：用户**真正打的那句话**（不含技能注入的提示词前缀）。
     *  只用于后端选模型链；缺省时后端退回消息末条内容。防开了品牌/文案技能后被误判成编程模式。 */
    expected?: ModelExpectation;
    routingText?: string;
    /** 本轮用户在 ⚡ 快捷菜单/技能面板**手动点选**要用的技能 id（可多个、按选用顺序）。
     *  后端据此用 renderSelected 渲染与自动召回**同款**的分层块（指令+知识+模板）拼到本轮内容前——
     *  前端不再自行拼接技能指令（逻辑收口到后端一处，手动与自动注入层数一致）。缺省/空＝无手动技能。 */
    skillIds?: string[];
    /** 极简模式（2026-08-21）：true＝本轮跳过技能/记忆/知识库自动加注、推理档压底，极速直答；能力工具照用。 */
    minimal?: boolean;
    /** T115：本轮助手消息在前端建出来的时刻——后端作业收尾权威落库用同一个 at，与本地 PUT 的那条对得上。 */
    assistantAt?: number;
    /** 连接响应与首段事件的等待上限（毫秒）；收到有效事件后不限总生成时长。 */
    recoveryTimeoutMs?: number;
  } = {},
): Promise<void> {
  await runJobStream(
    async () => {
      const timed = recoverySignal(opts.signal, opts.recoveryTimeoutMs ?? 15_000);
      try {
        return await fetch('/api/chat', {
          method: 'POST',
          headers: authHeaders(true),
          // wechatFiles：「发我微信」时精确指定当前对话上方那些产物（可多份）+ 用真实文件名发送（不发 UUID）。
          // wechatFileUrl/Name 保留作单份兼容（后端两者都认）。
          body: JSON.stringify({
            messages,
            convId: opts.convId,
            wechatFileUrl: opts.wechatFileUrl,
            wechatFileName: opts.wechatFileName,
            wechatFiles: opts.wechatFiles,
            // 篇19 操作电脑：只在用户为这次对话打开开关时才带上（后端仍只对管理员放行、每步动作走确认卡）。缺省不带＝关。
            allowOperate: opts.allowOperate,
            allowOperateAct: opts.allowOperateAct,
            // 编程识别专用：用户真正打的那句话（不含技能提示词前缀）。防开了技能后被误判进编程模式。
            expected: opts.expected,
            routingText: opts.routingText,
            // 手动点选的技能 id（按选用顺序）：后端用 renderSelected 渲染同款分层块拼到本轮内容前。空/缺省＝无手动技能、零影响。
            skillIds: opts.skillIds,
            // 极简模式：开着则后端本轮跳过全部自动加注、推理档压底（极速直答）。缺省不带＝普通模式逐字节不变。
            minimal: opts.minimal === true ? true : undefined,
            // T115：助手消息时间戳——后端作业收尾把本轮回复权威落库时用同一个 at，与本地 PUT 的那条对得上、不产生第二条。
            assistantAt: opts.assistantAt,
          }),
          signal: timed.signal,
        });
      } finally {
        timed.clear();
      }
    },
    handlers,
    opts.signal,
    undefined,
    opts.recoveryTimeoutMs,
  );
}

/** 重连某个已在跑/刚完成的生成作业（刷新后取回结果）：重放已生成内容 + 继续实时；断线同样自动续连。 */
export async function subscribeJob(
  jobId: string,
  handlers: StreamHandlers,
  opts: { signal?: AbortSignal; recoveryTimeoutMs?: number } = {},
): Promise<void> {
  await runJobStream(
    async () => {
      const timed = recoverySignal(opts.signal, opts.recoveryTimeoutMs ?? 15_000);
      try {
        return await fetch(`/api/chat/jobs/${encodeURIComponent(jobId)}`, {
          headers: authHeaders(),
          signal: timed.signal,
        });
      } finally {
        timed.clear();
      }
    },
    handlers,
    opts.signal,
    jobId,
    opts.recoveryTimeoutMs,
  );
}

/** 定时任务「到点结果」实时送达（配合后端 ScheduledInbox）：一条到点结果要弹进哪条对话。 */
export interface ScheduledDelivery {
  /** 目标对话 id（回到发起对话＝原 id；新建对话窗口＝新生成的 id）。 */
  convId: string;
  /** 目标对话标题（新建时用作会话名）。 */
  title: string;
  /** true＝到点新开了一条对话放结果；false＝回到发起的那条对话。 */
  isNew: boolean;
  /** 送达的消息正文（＝写进会话库那条助手消息的正文，含 ⏰ 前缀）。 */
  content: string;
  /** 随消息的图片同源 URL（如定时生成的海报）。 */
  images?: string[];
  /** 随消息的视频同源 URL（如定时生成的短片）——用 <video> 内联播放，与真人在对话窗口出片一模一样。 */
  videos?: string[];
  /** 随消息的可下载文档卡片（如定时任务做的 Word/PPT/Excel/PDF）——与真人在对话窗口出稿一模一样。 */
  docs?: Array<{ url: string; name: string; mime?: string; ext?: string }>;
  /** 与写进会话库那条消息**同一时刻**——据它与会话里已有消息去重，绝不重复显示。 */
  at: number;
  jobId: string;
  jobName: string;
  /** 送达种类（缺省＝定时任务）：'threed'＝后台 3D 好了自动送回——据此把轻提示换成「3D 模型『xx』已生成」，别误报成「定时任务已完成」。 */
  kind?: string;
}

/**
 * 拉取「定时任务到点结果」的实时送达（取即清）：网页对话端隔些许秒轮询一次，把结果当场弹进对话。
 * 权威副本永远在服务端会话库（刷新即在），这里丢了绝不丢产出——故失败静默返回空、绝不打扰用户。
 */
export async function pullScheduledDeliveries(headers?: Record<string, string>): Promise<ScheduledDelivery[]> {
  try {
    const resp = await fetch('/api/chat/scheduled-deliveries', { headers: { ...authHeaders(), ...headers } });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { deliveries?: ScheduledDelivery[] };
    return Array.isArray(data.deliveries) ? data.deliveries : [];
  } catch {
    return [];
  }
}

/**
 * 查询当前用户在飞/近完成的生成作业（按对话 id 过滤）：刷新后据此重连。
 * 同时要普通对话作业与定时任务镜像两类（kinds=chat,scheduled）：前者走重连补结果，后者走瞬态旁观浮层——
 * 一次问清、各走各路（谁是谁看返回里的 kind）。后端默认只给 chat，故这里显式点名两类。
 */
export async function listJobs(convIds: string[], headers?: Record<string, string>, required = false): Promise<JobInfo[]> {
  try {
    if (!convIds.length) return [];
    // 目录翻页后大量 id 容易超过代理的请求行长度。大列表改为取同一工作区的在飞作业再本地筛选。
    const query = convIds.length > 80 ? '' : encodeURIComponent(convIds.join(','));
    const filter = !query || query.length > 3500 ? new Set(convIds) : undefined;
    const q = filter ? '' : query;
    const resp = await fetch(`/api/chat/jobs?convIds=${q}&kinds=chat,scheduled`, { headers: { ...authHeaders(), ...headers } });
    if (!resp.ok) throw new Error(uiText('暂时无法核对正在运行的任务'));
    const data = (await resp.json()) as { jobs?: JobInfo[] };
    if (!Array.isArray(data.jobs)) throw new Error(uiText('任务列表不完整'));
    return filter ? data.jobs.filter(job => filter.has(job.convId)) : data.jobs;
  } catch (e) {
    if (required) throw e;
    return [];
  }
}

/** 检索当前会话工作区里的文件路径（供输入框 `@文件` 自动补全；失败静默返回空数组）。 */
export async function fetchWorkspaceFiles(
  q: string,
  convId?: string,
  limit = 20,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    const params = new URLSearchParams({ q, limit: String(limit) });
    if (convId) params.set('convId', convId);
    const resp = await fetch(`/api/chat/workspace-files?${params.toString()}`, {
      headers: authHeaders(),
      signal,
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { files?: string[] };
    return Array.isArray(data.files) ? data.files.filter((f): f is string => typeof f === 'string' && !!f) : [];
  } catch {
    return [];
  }
}

/** 从指定消息下标（含）分叉出一条新对话（不传 uptoIndex 则整段复制分叉）。 */
export async function forkConversation(
  convId: string,
  uptoIndex?: number,
  scopeHeaders: Record<string, string> = {},
): Promise<{ id: string; title?: string }> {
  let resp: Response;
  try {
    resp = await fetch('/api/chat/fork', {
      method: 'POST',
      headers: { ...authHeaders(true), ...scopeHeaders },
      body: JSON.stringify({
        convId,
        ...(typeof uptoIndex === 'number' && Number.isInteger(uptoIndex) && uptoIndex >= 0 ? { uptoIndex } : {}),
      }),
    });
  } catch {
    throw new Error(NETWORK_ERR);
  }
  const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; id?: string; title?: string; error?: string };
  if (!resp.ok || !data.id) throw new Error(data.error || friendlyStatus(resp.status));
  return { id: data.id, title: data.title };
}
