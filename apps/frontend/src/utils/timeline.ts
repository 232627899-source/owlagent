import { ui as uiText } from '../i18n/ui.js';
/**
 * 录屏创作·专业时间线编辑器的「领域模型纯核」——零 DOM、零依赖，供编辑器界面/预览/导出与后端回归门禁共用。
 *
 * 净室重做（参考桌面两份《视频剪辑功能集成》需求/开发文档，只据可观察行为独立设计，绝不复用任何第三方源码）。
 * 开发文档§4 领域数据模型：项目(Project) → 轨道(Track) → 片段(Clip)，片段记录「时间轴起点/时长 + 素材内入点」。
 *
 * 铁律（开发文档§6.3「以领域模型为单一可信来源·所有编辑动作以可回放方式记录，支撑撤销与重做」）：
 *   这里每一个编辑动作都是**纯函数**——入参旧项目、出参**新项目**，绝不就地改原对象。
 *   唯有如此，撤销/重做才能靠「把某一版项目整份换回来」实现，而不必逐步逆操作（那样极易漏、极易错）。
 *   任何人把这些函数改成 mutate 传入的 project（push/splice 到原数组、直接改原 clip 字段），当场违背地基。
 *
 * 坐标约定：tracks[0] 是时间线**最上面**那条轨（叠放在最上、最后绘制），tracks[末尾] 打底（先绘制）。
 *   clipsActiveAt 按「自下而上」的合成层序返回（下层在前），调用方按返回顺序依次绘制即得正确叠放。
 */

export interface Clip {
  /** 片段唯一 id（选中/操作/撤销重做定位都靠它）。 */
  id: string;
  /** 引用的素材 id。 */
  materialId: string;
  /** 在时间轴上的起点（秒）。 */
  start: number;
  /** 在时间轴上占用的时长（秒）。 */
  duration: number;
  /** 素材内的入点（秒）——从素材的第几秒开始取（裁掉前面/接续播放都靠它）。 */
  inPoint: number;
  /** 文字内容——仅字幕/文本(text 轨)片段用；视频/音频片段没有这字段（可选·向后兼容旧工程 JSON）。 */
  text?: string;
  /**
   * 效果层（主流剪辑式非破坏叠加编辑）：挂在这个片段上的一串处理，可叠加多个**不同**效果、可随时删、参数可调。
   * 只是数据挂着——不改素材本体、点一下不即时出文件；预览里近似显示，导出时才由引擎逐段套 ffmpeg 滤镜一次性烧进成片。
   * 可选·向后兼容旧工程 JSON（没这字段＝没挂任何效果）。数组顺序＝套用顺序；同一 type 至多一层（叠的是不同功能，不是同一功能叠两遍）。
   */
  effects?: ClipEffect[];
  /**
   * 字幕外观（仅字幕/文本(text 轨)片段用·逐句独立可调）：颜色/位置/字号一句一档，主流剪辑式所见即所得——
   * 预览按它显示、导出时由引擎逐句套 libass 行内标签烧进画面。可选·向后兼容旧工程 JSON（没这字段＝白字/底部/常规缺省·零回归）。
   */
  style?: SubtitleStyle;
  /**
   * 叠加框（仅叠加层/画中画片段用·所在视频轨不是第一条视频轨时才有意义）：这段画面叠到画布上的位置与大小（0..1 归一·左上原点）。
   * 可选·向后兼容旧工程 JSON（没这字段＝导出时按缺省右上角小窗 DEFAULT_PIP_BOX 摆放）。REQ 4e「预览里拖拽改位改大小」会写这字段；导出/预览统一读 resolveOverlayBox。
   */
  box?: OverlayBox;
  /**
   * 画中画整体旋转角度（度·正数顺时针·绕框中心；仅叠加层/画中画片段用）。可选·向后兼容旧工程 JSON（没这字段＝不转 0°）。
   * 统一读 resolveClipRotate；预览按 CSS transform:rotate、导出由引擎逐层套 ffmpeg rotate（所见即所得·同口径）。缺省 0 是零回归红线（老工程不转）。
   */
  rotate?: number;
  /**
   * 画中画整体不透明度（0..1·仅叠加层/画中画片段用）。可选·向后兼容旧工程 JSON（没这字段＝全不透明 1）。
   * 统一读 resolveClipOpacity；预览按 CSS opacity、导出由引擎逐层套 colorchannelmixer（所见即所得·同口径）。
   * **缺省必须是 1（全不透明）不是 0**：缺省当 0 会让没设过透明度的老叠加层全变隐形＝毁灭性回归。
   */
  opacity?: number;
  /**
   * 源图裁剪框（用户 2026-07-18「图片在线实时剪切」·仅叠加层/画中画片段用·相对**素材本身** 0..1·左上原点）：从原素材上裁出哪块矩形再叠上画布。
   * 与画布上的叠加框 box 是**两回事**：box 决定这段画面摆在画布哪、多大；crop 决定这段画面只取素材里的哪一块（非破坏·不改素材本体·随时可撤/复原）。
   * 可选·向后兼容旧工程 JSON（没这字段 / 满幅 {0,0,1,1}＝不裁·整幅都要·与没有裁剪逐字节一致·零回归）。统一读 resolveCrop；预览按嵌套裁剪视口、导出由引擎 crop 滤镜（所见即所得·同口径）。
   */
  crop?: OverlayBox;
  /**
   * 生成这段素材所依据的原始文字（一键配图/图生视频的来源字幕）——供「图生视频」把当初为这张图配图的那句字幕
   * 一并交给视频大模型（用户明令：图 + 来源字幕都给到）。可选·向后兼容旧工程 JSON（没这字段＝没有来源字幕、图生视频只发图）。
   */
  sourceText?: string;
  /**
   * 画中画外形（用户 2026-07-20「圆角、圆形按钮」·仅叠加层/画中画片段用）：'rounded'＝圆角矩形 / 'circle'＝圆形（圆形头像式解说）。
   * 预览按 border-radius 体现、导出由引擎 geq 透明遮罩真烧（所见即所得）。可选·向后兼容旧工程 JSON（没这字段＝矩形·零回归）。
   */
  shape?: 'rounded' | 'circle';
  /**
   * 画中画边框（用户 2026-07-20「流动玻璃质感的边框」·仅叠加层/画中画片段用）：'glass'＝磨砂玻璃质感边框。
   * 预览流动发光、导出烧同节奏（3.2s 周期）呼吸的玻璃亮边。可选·向后兼容旧工程 JSON（没这字段＝无边框·零回归）。
   */
  border?: 'glass';
}

/**
 * 片段效果类型——与引擎 studio-* 处理一一对应（同一份效果字典：前端挂、引擎烧，绝不各造一套）。
 *   画面类：speed 变速 / vertical 转竖屏 / autocrop 去黑边 / beautify 美化衬底 / sharpen 锐化增清 /
 *          fade 首尾淡入淡出 / progress 加进度条 / freeze 定格结尾 / boomerang 来回循环
 *   声音类：mute 去掉声音 / denoise 清理杂音 / loudnorm 统一音量
 */
export type ClipEffectType =
  | 'speed' | 'vertical' | 'autocrop' | 'beautify' | 'sharpen'
  | 'fade' | 'progress' | 'freeze' | 'boomerang'
  | 'mute' | 'denoise' | 'loudnorm';

/** 效果参数（如变速的 rate）：只用可 JSON 序列化的基本类型，撑撤销/重做的整份快照与旧工程读写。 */
export type ClipEffectParams = Record<string, number | string | boolean>;

export interface ClipEffect {
  type: ClipEffectType;
  /** 该效果的参数（可选·多数效果无参·如变速带 {rate:2}）。 */
  params?: ClipEffectParams;
}

/**
 * 整片输出效果类型——导出时对「拼好的整段成片」整体套一遍的美化（不是逐段挂在某个片段上的实时效果）：
 *   beautify 美化衬底（把整条成片裱进柔和衬底、四周留边距）/ progress 加进度条（整片底部压一条随播放从左填满的进度条）。
 * 与逐段效果 ClipEffectType 里的同名项复用同一份引擎渲染，但作用对象是「整条成片」而非某一段，故单列一类、挂在项目级而非片段上。
 */
export type OutputEffectType = 'beautify' | 'progress';

export type TrackKind = 'video' | 'audio' | 'text' | 'sticker';

export interface Track {
  id: string;
  kind: TrackKind;
  clips: Clip[];
}

/** 素材类型——素材库里一条可被片段引用的源：video 视频 / audio 纯音频 / image 静态图（图后续接入·类型先立好）。 */
export type MaterialKind = 'video' | 'audio' | 'image';

/**
 * 素材（素材库里的一条源）——片段靠 clip.materialId 指到它取画面/声音。
 * 单一可信来源：素材的名字/尺寸/时长/有无声音/可取字节的 URL 都记在这一处，素材面板、预览、导出都读它，绝不各存一份。
 * url 可选：打开的老工程若当初没随存源视频，则 url 缺失——那条素材的登记仍在（结构不丢），画面无法恢复时诚实提示而非假装。
 */
export interface Material {
  id: string;
  name: string;
  kind: MaterialKind;
  /** 运行期可取字节的地址（同源 /api… 或 blob:）——预览播放、导出取字节都靠它。缺失＝源没随工程存下、此素材画面无法恢复。 */
  url?: string;
  /** 素材真实像素宽（视频/图·读到才有）。 */
  width?: number;
  /** 素材真实像素高。 */
  height?: number;
  /** 时长（秒·视频/音频·读到才有）。 */
  durationSec?: number;
  /** 有没有声音：true 有 / false 确定没有 / undefined 未知（绝不据未知瞎报无声）。 */
  hasAudio?: boolean;
}

/** 画面装进画布的方式：'contain'＝等比缩进框内补黑边（不裁切·横转竖不丢内容·默认）；'cover'＝等比放大铺满再裁切（不留黑边）；
 *  'blur'＝模糊铺满（画面完整居中·留白处拿同一画面放大模糊铺底·既不裁内容也不留黑边，原「一键转竖屏」的观感现成了任意画布可挑的一档）。 */
export type CanvasFit = 'contain' | 'cover' | 'blur';
/** 画布方向预设：source＝素材原尺寸、landscape＝横版16:9、portrait＝竖版9:16、square＝方形。 */
export type CanvasKind = 'source' | 'landscape' | 'portrait' | 'square';
/** 导出清晰度档（配合竖/横/方画布·用户 2026-07-18「导出横版竖版的 2K/4K 高清视频」）：
 *  '1080'＝全高清 1080P、'2k'＝2K/QHD（短边 1440）、'4k'＝4K/UHD（短边 2160）。「原始」画布保留源真实像素·不吃这档。 */
export type CanvasResTier = '1080' | '2k' | '4k';

export interface Project {
  /** fit 可选：老工程/老撤销快照没有这字段时按 'contain' 处理（向后兼容·不破坏历史 JSON）。
   *  poster 可选＝智能海报衬底图地址（铺在整块画布最底层·预览里视频/画中画照旧盖在其上·海报只从四周没被盖住的空白透出来·主流剪辑式「美化留白」）。
   *    本机 blob:/data: 海报只在本次会话有效（同源视频不可持久·海报同理·存档时由 studio-project-doc 只留同源地址、丢掉临时地址）。没这字段＝没设海报（黑底留白·向后兼容旧工程/旧撤销快照）。 */
  canvas: { width: number; height: number; background: string; fit?: CanvasFit; poster?: string };
  tracks: Track[];
  /**
   * 整片输出效果（可选·主流剪辑式非破坏：勾上就一直挂着·导出时才对整条成片整体套一遍·预览里不即时出文件）：
   *   固定顺序恒为「先美化衬底、后加进度条」（与后端 STUDIO_OUTPUT_EFFECT_ORDER / 引擎 _OUTPUT_EFFECT_ORDER 一致）。
   * 可选·向后兼容旧工程/旧撤销快照（没这字段＝没勾任何整片效果）。
   */
  outputEffects?: OutputEffectType[];
  /**
   * 去黑边（可选·主流剪辑式非破坏：勾上就一直挂着·导出时自动探测源四周纯黑边、在装画布之前裁掉·预览里不即时出文件）：
   *   源本身没黑边则照常导出、报表如实标注（不会失败）。可选·向后兼容旧工程/旧撤销快照（没这字段＝不去黑边）。
   */
  autoDeblack?: boolean;
}

export interface ClipLocation {
  trackIndex: number;
  clipIndex: number;
  track: Track;
  clip: Clip;
}

export interface ActiveClip {
  clip: Clip;
  trackIndex: number;
}

/** 亚毫秒级容差：避免浮点误差把「恰好在边界」误判成「越过边界」。 */
const EPS = 1e-6;

/** 建项目：给定画布宽高（默认黑底）、零轨道起步。 */
export function createProject(width: number, height: number, background = '#000000'): Project {
  return { canvas: { width, height, background }, tracks: [] };
}

/**
 * 新工程的出厂默认整片输出效果（用户 2026-07-19「剪辑器默认加进度条」）：新开的剪辑工程默认就勾上「加进度条」，
 * 用户随时可在「增强美化」里点掉（摘掉后连 outputEffects 字段一起去掉·与旧工程 JSON 口径一致）。
 * 只作用于「新建」——打开的旧工程走 fromProjectContent 重建、不经过这里，存成什么样就是什么样（零回归）。
 */
export const NEW_PROJECT_OUTPUT_EFFECTS: readonly OutputEffectType[] = ['progress'];

/** 新建剪辑工程（＝createProject + 出厂默认整片效果·用户 2026-07-19 默认加进度条）。编辑器初始化/载入录像都用它，不再裸调 createProject。 */
export function createStudioProject(width: number, height: number, background = '#000000'): Project {
  return { ...createProject(width, height, background), outputEffects: [...NEW_PROJECT_OUTPUT_EFFECTS] };
}

/** 夹成 >=2 的偶数——H.264 + yuv420p 硬要求宽高都是偶数，向下取偶且保底 2，绝不出 0/负/NaN。 */
function evenInt(n: number): number {
  const v = Number.isFinite(n) ? Math.floor(n) : 0;
  return Math.max(2, v - (v % 2));
}

/** 清晰度档 → 画面「短边」像素（横版取高、竖版取宽、方形两边都用它）：1080P＝1080、2K＝1440、4K＝2160。认不得的档兜底 1080P。 */
function canvasTierShort(tier: CanvasResTier): number {
  if (tier === '4k') return 2160; // 4K/UHD：横 3840×2160、竖 2160×3840
  if (tier === '2k') return 1440; // 2K/QHD：横 2560×1440、竖 1440×2560
  return 1080;                    // 1080P/全高清：横 1920×1080、竖 1080×1920
}

/** 目标画布尺寸（竖/横/方切换 + 清晰度档）——短视频标准分辨率，与主流剪辑软件一致（用户 2026-07-17：默认竖版 1080×1920、横版 1920×1080；2026-07-18：横竖版可选 1080P/2K/4K）。
 *  竖/横/方一律用 16:9（方形 1:1）标准画布、与源分辨率无关：源多大都把画面装进这块标准画布导出（大源下采样、小源上采样），
 *  这样发抖音/视频号/小红书拿到的就是平台通用的标准尺寸。清晰度档决定短边像素（1080P/2K/4K）：横版 1920×1080·2560×1440·3840×2160，竖版对调，方形 1080²/1440²/2160²。
 *  唯「原始」保留源真实像素尺寸（不吃清晰度档·脏/缺尺寸兜底 1920×1080）。宽高一律夹偶数（H.264/yuv420p 硬要求）·绝不返回 0/NaN。tier 缺省 '1080'＝旧行为（零回归）。 */
export function canvasPresetSize(kind: CanvasKind, srcW: number, srcH: number, tier: CanvasResTier = '1080'): { width: number; height: number } {
  if (kind === 'landscape' || kind === 'portrait' || kind === 'square') {
    const short = canvasTierShort(tier);
    const long = kind === 'square' ? short : Math.round((short * 16) / 9); // 16:9 长边（方形长短相等）：1080→1920、1440→2560、2160→3840
    if (kind === 'portrait') return { width: evenInt(short), height: evenInt(long) }; // 竖版：窄边在宽
    return { width: evenInt(long), height: evenInt(short) };                          // 横版/方形：长边在宽（方形长=短）
  }
  // 原始＝源真实尺寸（H.264/yuv420p 要求宽高偶数·脏/缺兜底 1920×1080）
  const w = Number.isFinite(srcW) && srcW > 0 ? srcW : 1920;
  const h = Number.isFinite(srcH) && srcH > 0 ? srcH : 1080;
  return { width: evenInt(w), height: evenInt(h) };
}

/** 切成竖版时的默认清晰度档（用户 2026-07-20「切换竖屏竖版的时候，清晰度默认切换到2K，画布分辨率 1440×2560」）——
 *  单一口径常量：取向按钮组（pickCanvasKind）与预览「竖屏」一键（toggleVertical）两个竖版入口都从它取，绝不各写一份。 */
export const PORTRAIT_DEFAULT_TIER: CanvasResTier = '2k';

/** 切画布取向时该用哪个清晰度档（纯·单一口径）：**真切到竖版**（从横/方/原始切过去）→ 默认 2K（1440×2560·用户 2026-07-20）；
 *  其余（目标是横/方/原始·或本就在竖版再点竖版）→ 沿用当前档（体验连贯·不抢用户手选的档）。 */
export function canvasTierForKindSwitch(kind: CanvasKind, currentKind: CanvasKind, currentTier: CanvasResTier): CanvasResTier {
  if (kind === 'portrait' && currentKind !== 'portrait') return PORTRAIT_DEFAULT_TIER;
  return currentTier;
}

/** 切画布（竖/横/方 + 适应/填满/模糊铺满）：入旧项目、出**新项目**，只换 canvas 的宽高与 fit，轨道/背景纹丝不动。
 *  纯不可变——这样「切竖版」也是一次可撤销/可重做的编辑（把整版项目换回来即可）。未知 fit 兜底 'contain'。 */
export function setCanvas(project: Project, width: number, height: number, fit: CanvasFit): Project {
  return {
    ...project,
    canvas: {
      ...project.canvas,
      width: evenInt(width),
      height: evenInt(height),
      fit: fit === 'cover' || fit === 'blur' ? fit : 'contain',
    },
  };
}

/** 设「智能海报」衬底图（铺在整块画布最底层·视频/画中画照旧盖在其上·海报只从四周没被盖住的空白透出来）：入旧项目、出**新项目**，只往 canvas 写 poster，轨道/宽高/背景纹丝不动。
 *  纯不可变——设海报也是一次可撤销/可重做的编辑。传空串/非字符串＝当清除海报（等同 clearCanvasPoster）。 */
export function setCanvasPoster(project: Project, poster: string): Project {
  if (typeof poster !== 'string' || !poster) return clearCanvasPoster(project);
  return { ...project, canvas: { ...project.canvas, poster } };
}

/** 清除「智能海报」衬底图（回到黑底留白）：入旧项目、出**新项目**，只从 canvas 抹掉 poster 字段，其余纹丝不动。纯不可变（可撤销/可重做）。没设海报＝原样返回新项目（幂等）。 */
export function clearCanvasPoster(project: Project): Project {
  if (!project.canvas.poster) return { ...project, canvas: { ...project.canvas } };
  const { poster: _drop, ...rest } = project.canvas;
  return { ...project, canvas: rest };
}

/**
 * 「智能海报」布局提示（喂给生图大模型的 extra·纯文字·可离线门禁）：把画中画（叠加层）当前落在画布的哪几个角/边，如实说给模型听——
 *   让它把这些「会被小窗口盖住」的位置也留简洁、别放重要图形文字，好让整张海报只在真正的空白处出彩、与视频/画中画自然融为一体。
 * 只描述画中画（第 2、3… 条视频轨的叠加片段·位置来自 resolveOverlayBox）——底轨视频铺满画布中央那件事，海报提示词本身已交代「中央耐脏低对比供画面覆盖」，此处不再重复。
 * 无画中画→空串（调用方据此不加这段·保持提示词干净）。同一片段多段只按第一段的框描述一次（叠加层通常整轨一个框·不啰嗦）。
 */
export function posterCoverZonesHint(project: Project): string {
  const videoTracks = project.tracks.filter((t) => t.kind === 'video');
  const overlayTracks = videoTracks.slice(1); // 第 2 条视频轨及以后＝画中画（与 isOverlayClip 同口径）
  const zones: string[] = [];
  const seen = new Set<string>();
  for (const t of overlayTracks) {
    const first = t.clips.find((c) => c.duration > EPS);
    if (!first) continue;
    const b = resolveOverlayBox(first);
    const label = describeZone(b.x + b.w / 2, b.y + b.h / 2);
    if (seen.has(label)) continue;
    seen.add(label);
    zones.push(label);
  }
  if (!zones.length) return '';
  return `画面${zones.join('、')}另有小窗口（画中画）会盖住这几处，请让这些位置也保持简洁、不要摆放重要图形或文字，把视觉重点放到其余空白处，与视频画面自然衔接。`;
}

/** 内部：把归一中心 (cx,cy) 落到九宫格方位词（左上角/正上方/右上角/正左侧/正中央/正右侧/左下角/正下方/右下角）。用于 posterCoverZonesHint 说人话。 */
function describeZone(cx: number, cy: number): string {
  const col = cx < 1 / 3 ? 0 : cx < 2 / 3 ? 1 : 2; // 0 左 1 中 2 右
  const row = cy < 1 / 3 ? 0 : cy < 2 / 3 ? 1 : 2; // 0 上 1 中 2 下
  const grid = [
    ['左上角', '正上方', '右上角'],
    ['正左侧', '正中央', '正右侧'],
    ['左下角', '正下方', '右下角'],
  ];
  return grid[row][col];
}

/** 加一条轨（返回新项目 + 新轨 id，供后续加片段）。纯：原项目不变。
 *  轨 id 取「现有最大编号 + 1」而非「轨数 + 1」：删过中间某条轨后（见 removeMaterialClips），用轨数会与仍在的高编号轨重号
 *  （例：删掉 track-2 后剩 track-1/track-3，再加一条按轨数又得 track-3、正好撞上现有 track-3）。取最大编号 +1 恒不重号；
 *  轨号连续的新工程里结果与旧「轨数 +1」完全一致（零回归）。 */
export function addTrack(project: Project, kind: TrackKind): { project: Project; trackId: string } {
  let max = 0;
  for (const t of project.tracks) {
    const mth = /^track-(\d+)$/.exec(t.id);
    if (mth) { const n = parseInt(mth[1], 10); if (n > max) max = n; }
  }
  const trackId = `track-${max + 1}`;
  const track: Track = { id: trackId, kind, clips: [] };
  return { project: { ...project, tracks: [...project.tracks, track] }, trackId };
}

/** 往指定轨追加一个片段。纯：原项目/原轨的 clips 数组都不动。 */
export function addClip(project: Project, trackId: string, clip: Clip): Project {
  return {
    ...project,
    tracks: project.tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, clip] } : t)),
  };
}

/**
 * 智能封面落到「LOGO 轨」最开头（用户 2026-07-22 两条明令的合成口径）：
 * **所有轨所有片段先整体后挪 durSec 秒**（开头空出 1 秒＝「成片前面再接 1 秒封面」的真效果·内容与字幕/配音/画中画相互对齐不变），
 * 再把封面图以**满画布框**插到 LOGO 所在叠加轨的 [0,durSec)——开头 1 秒只有封面。
 * 封面为什么落 LOGO 轨而非底轨：①在底轨会被「美化衬底＋套用到全部段」连同视频段一起裱进去（不该裱封面）；
 * ②封面已自带 LOGO——LOGO 图随全轨后移 1 秒、与封面错开，不再俩 LOGO 同画面。
 * logoTrackId＝UI 层找到的 LOGO 轨（含图片素材片段的叠加视频轨）；null/找不到 → 新建一条叠加视频轨放封面。
 * 一次纯变换落定（界面 commit 一步·撤销一步全回去）。durSec<=0 按 1 秒兜底。
 */
export function prependCoverOnLogoTrack(project: Project, logoTrackId: string | null, materialId: string, durSec = 1): Project {
  const dur = durSec > EPS ? durSec : 1;
  const clip: Clip = { id: `cover-${materialId}`, materialId, start: 0, duration: dur, inPoint: 0, box: { x: 0, y: 0, w: 1, h: 1 } };
  // ① 所有轨所有片段整体后挪 dur（相互对齐不变·开头空出 1 秒给封面）
  const shifted: Project = {
    ...project,
    tracks: project.tracks.map((t) => ({
      ...t,
      clips: t.clips.map((c) => ({ ...c, start: Math.max(0, c.start + dur) })),
    })),
  };
  // ② 封面插到 LOGO 轨 [0,dur)（满画布·盖住开头 1 秒）；没有 LOGO 轨 → 新建一条叠加视频轨放封面
  const target = logoTrackId ? shifted.tracks.find((t) => t.id === logoTrackId) : undefined;
  if (!target) {
    const added = addTrack(shifted, 'video');
    return addClip(added.project, added.trackId, clip);
  }
  return {
    ...shifted,
    tracks: shifted.tracks.map((t) => (t.id === target.id ? { ...t, clips: [clip, ...t.clips] } : t)),
  };
}

/** 一键自动字幕「保留片段混音规格」的一条：source＝取自第几个素材（0 基·索引进 materialIds）、s/e＝素材内起止秒、t＝在成片时间轴出现的秒。 */
export interface AutoSubMixEntry { source: number; s: number; e: number; t: number; rate?: number; }

/**
 * 一键自动字幕的「保留片段混音规格」（用户 2026-07-22 两个真机坑同一条根）：
 * 把时间线上**保留的**所有视频/音频片段（底轨/画中画/摄像头/配音/配乐轨·挂了「去掉声音」的跳过）折成
 * {materialIds 用到的素材顺序, spec 每项 source/s/e/t}——服务端按它切片 + 按 t 定时混音再识别：
 *   ① 被分割/删除的段落根本不在时间线上 → 绝不参与识别（不再出现已删段的字幕）；
 *   ② 音频轨/摄像头轨的人声一样切片混入（不再漏掉"明明有人在说话"的声音）；
 *   ③ 混出来就是剪辑后的时间线 → 识别出的字幕天然对得上画面（无需再按底轨单源重映射·那条只会丢别轨的话）。
 * onlyClipId（可选）＝只收这一段（右侧「生成字幕」按钮给单段补字幕用）；缺省＝全时间线。
 * 解析不出素材地址的片段跳过（绝不连累整批）；spec 按出现时刻排序。纯函数。
 */
export function buildAutoSubMixSpec(
  project: Project,
  materials: readonly Material[],
  onlyClipId?: string | null,
): { materialIds: string[]; spec: AutoSubMixEntry[] } {
  const materialIds: string[] = [];
  const indexOf = new Map<string, number>();
  const sourceOf = (materialId: string): number => {
    let idx = indexOf.get(materialId);
    if (idx === undefined) {
      idx = materialIds.length;
      indexOf.set(materialId, idx);
      materialIds.push(materialId);
    }
    return idx;
  };
  const spec: AutoSubMixEntry[] = [];
  for (const track of project.tracks) {
    if (track.kind !== 'video' && track.kind !== 'audio') continue; // 字幕/贴纸轨没有音源
    for (const c of track.clips) {
      if (onlyClipId && c.id !== onlyClipId) continue;
      if (c.duration <= EPS) continue;
      if (hasClipEffect(c, 'mute')) continue; // 挂了「去掉声音」的段：声音已被用户摘掉·绝不拿去识别
      const url = resolveMaterialUrl(materials, c.materialId);
      if (!url) continue; // 解析不出地址的片段跳过（本机一次性地址已失效等·绝不连累整批）
      const rate = clipSpeedRate(c);
      // ★Studio 审查发现⑧（2026-09-12）：变速段的源内区间必须按倍率展宽（2× 快放 5s 段要吃 10s 素材）——
      //   原先 e=inPoint+duration（没 ×rate）：变速段后半段的声音压根不进混音识别（自动字幕漏句），
      //   前段还被 atempo 压进半个时槽（声画错位）。与导出叠加层路（本文件 1712 行 ×rate）同一口径。
      const entry: AutoSubMixEntry = { source: sourceOf(c.materialId), s: c.inPoint, e: c.inPoint + c.duration * rate, t: c.start };
      if (Math.abs(rate - 1) > 1e-6) entry.rate = rate; // 变速片段：引擎 mix 时 atempo 缩到编辑器时长（防素材原速溢出叠到下一段）
      spec.push(entry);
    }
  }
  spec.sort((a, b) => a.t - b.t);
  return { materialIds, spec };
}

/**
 * 把新生成的字幕句**追加**进现有字幕轨（没有字幕轨就新建一条）——右侧「生成字幕」给单段补字幕用（绝不整轨替换把已有字幕顶掉）。
 * 与 addSubtitleTrack 同一套出厂口径（标点清洗 + 小字默认样式 + 每段独立 style 对象）；id 按轨内现有字幕数顺延（绝不撞号）。
 * 纯不可变、返回新项目（撑撤销/重做）。
 */
export function appendSubtitleCues(project: Project, cues: SubtitleCue[]): { project: Project; trackId: string } {
  const existing = project.tracks.find((t) => t.kind === 'text');
  const added = existing ? { project, trackId: existing.id } : addTrack(project, 'text');
  let p = added.project;
  let i = (existing?.clips.length ?? 0);
  for (const cue of cues) {
    const text = cleanSubtitleText(cue?.text ?? '');
    if (!text) continue;
    const start = Math.max(0, Number.isFinite(cue.start) ? cue.start : 0);
    const end = Math.max(start, Number.isFinite(cue.end) ? cue.end : start);
    if (end - start <= EPS) continue;
    const style: SubtitleStyle = cue.style ? normalizeSubtitleStyle(cue.style) : { ...NEW_SUBTITLE_STYLE };
    p = addClip(p, added.trackId, { id: `${added.trackId}-sub-${++i}`, materialId: '', start, duration: end - start, inPoint: 0, text, style });
  }
  return { project: p, trackId: added.trackId };
}

/** 时间线上 [s,e) 区间里是否已有字幕句（给「生成字幕」判重：这段已有字幕就别再生成一遍叠双份）。纯函数。 */
export function hasSubtitleCuesInRange(project: Project, s: number, e: number): boolean {
  const tt = project.tracks.find((t) => t.kind === 'text');
  if (!tt) return false;
  return tt.clips.some((c) => (c.text ?? '').trim() && c.start < e && c.start + c.duration > s + EPS);
}

/** 素材库里按 id 找一条素材；找不到返回 null（绝不抛）。素材面板/预览/导出定位素材都走这一处。 */
/**
 * 消除同一轨道上片段的重叠（用户 2026-07-23「同一个轨道的素材不能重叠在一起」）：
 * 同轨片段 [start, start+duration) 不得互相压——重叠时把**前一片段的结尾裁到下一片段的起点**
 * （裁后的最短 0.02 秒·绝不裁成负）。后一片段的起点/时长分毫不动（尊重用户摆的位置）。
 * 底轨重叠会让导出 concat 出错（同一段画面播两次）；叠加轨重叠会让两层叠烧（不符合直觉）。纯不可变·无重叠时原样返回同引用。
 */
export function normalizeClipOverlaps(project: Project): Project {
  let changed = false;
  const tracks = project.tracks.map(track => {
    if (track.kind === 'text' || track.clips.length <= 1) return track; // 字幕轨允许重叠（导出有同槽收口）·不裁
    const sorted = [...track.clips].sort((a, b) => a.start - b.start);
    const fixed = sorted.map((clip, i) => {
      const next = sorted[i + 1];
      if (next && clip.start + clip.duration > next.start + EPS) {
        const newDur = Math.max(0.02, next.start - clip.start);
        if (Math.abs(newDur - clip.duration) > 1e-6) {
          changed = true;
          return { ...clip, duration: newDur };
        }
      }
      return clip;
    });
    return fixed.some((c, i) => c !== sorted[i]) ? { ...track, clips: fixed } : track;
  });
  return changed ? { ...project, tracks } : project;
}

export function findMaterialById(materials: readonly Material[], id: string): Material | null {
  for (const m of materials) if (m.id === id) return m;
  return null;
}

/**
 * 解析某素材的可取字节地址：素材库里查到且有 url 就用它；查不到（或该素材没 url）时退回 fallback。
 * fallback＝编辑器当前主素材地址（activeSrcUrl）——单素材/老工程场景下 materialId 指向主素材，退回它即得原地址，零回归。
 * 两者都没有则返回空串（上层据此如实提示「源缺失·画面无法恢复」，绝不硬凑假地址）。
 */
export function resolveMaterialUrl(materials: readonly Material[], id: string, fallback = ''): string {
  const m = findMaterialById(materials, id);
  if (m && m.url) return m.url;
  return fallback || '';
}

/**
 * 「一键自动字幕」/ 海报讲解转录该抽哪一路视频的声音——用户 2026-07-17 定的规则（比老的「猜哪路有讲解」靠谱）：
 *   ① 用户在下方轨道**选中了某个视频片段** → 就抽**那个视频**的音（想识别哪路、点一下那路即可，指哪打哪·绝不再猜）；
 *   ② **没选中任何视频**（没选 / 选的是字幕）→ 抽**时间线上所有视频**的音（含画中画/摄像头轨），一并交服务端**混合**识别，
 *      这样双轨录制里「讲解录在摄像头轨、屏幕轨只有系统声」也照样能识别到——把两路一起混进去，人声一定在里头。
 * 病根（老的 pickSubtitleAudioUrl 只按 camHasAudio 猜一路）：摄像头轨有没有麦克风声这个标在「打开老工程」时是未知的，
 *   一旦猜回屏幕轨那条没人声的音→「明明在讲话却识别不出」。现在改成「选中即抽它·没选就全抽混合」，不再依赖那个易失真的标。
 * 纯函数、零 DOM：按项目轨道 + 素材库解析出**该送去识别的一串音源地址**（去重·保持时间线顺序）。
 * @param project 当前工程（读它的视频轨与片段·字幕轨不含音源故跳过）
 * @param selectedClipId 下方轨道当前选中的片段 id（none＝没选中·选中字幕片段也当「没选视频」处理）
 * @param materials 素材库（片段 materialId → 真实可解析地址：blob:/同源/网络）
 * @returns 要抽音混合识别的地址清单：选中视频→只它一条；没选→所有视频（去重）；一条视频都没有→空数组（调用方据此如实提示）
 */
export function resolveSubtitleAudioSources(
  project: Project,
  selectedClipId: string | null,
  materials: readonly Material[],
): string[] {
  // ① 选中了某个「视频」片段 → 只抽它对应素材的音（选的是字幕片段/空则落到 ②）。
  //    但若这段素材「确定没有声音」（hasAudio===false）——最常见就是只录了屏幕、讲解声其实录在另一条摄像头/麦克风轨上，
  //    此时单抽这条 silent 屏幕轨必然抽出空音频、白白报「抽取音频失败」（用户 2026-07-17 真机就是这个坑）。
  //    所以确定没声就绝不单抽这一路，而是落到 ② 把时间线上所有视频混起来识别，讲解声一定在里头；有声/未知才尊重「选中即抽那个」。
  if (selectedClipId) {
    const loc = findClip(project, selectedClipId);
    if (loc && loc.track.kind !== 'text') {
      const m = findMaterialById(materials, loc.clip.materialId);
      const url = resolveMaterialUrl(materials, loc.clip.materialId);
      if (url && m?.hasAudio !== false) return [url];
    }
  }
  // ② 没选中视频（或选中的那段确定没声）→ 抽时间线上所有视频的音（含画中画/摄像头轨），去重、保序，交服务端混合识别
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const track of project.tracks) {
    if (track.kind === 'text') continue; // 字幕轨没有音源
    for (const clip of track.clips) {
      const url = resolveMaterialUrl(materials, clip.materialId);
      if (url && !seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
  }
  return urls;
}

/** 往素材库追加一条素材（纯：返回新数组，不改原数组）——撑「导入素材」这一动作能进整份快照、可撤销。 */
export function addMaterialToList(materials: readonly Material[], m: Material): Material[] {
  return [...materials, m];
}

/** 按 id 定位片段及其所在轨；找不到返回 null（绝不抛）。 */
export function findClip(project: Project, clipId: string): ClipLocation | null {
  for (let ti = 0; ti < project.tracks.length; ti++) {
    const track = project.tracks[ti];
    for (let ci = 0; ci < track.clips.length; ci++) {
      if (track.clips[ci].id === clipId) return { trackIndex: ti, clipIndex: ci, track, clip: track.clips[ci] };
    }
  }
  return null;
}

/** 内部：返回「把某条轨的 clips 整份换成新数组」后的新项目（其余轨原样带过·不 mutate）。 */
function withClips(project: Project, trackIndex: number, clips: Clip[]): Project {
  return {
    ...project,
    tracks: project.tracks.map((t, i) => (i === trackIndex ? { ...t, clips } : t)),
  };
}

/**
 * 内部：深拷片段那几个「可变子对象」（effects 效果链数组 / box 画中画位置对象 / style 字幕样式对象），返回补齐深拷后的新片段。
 * 专供「一段拷成多段·多段同时存活」的操作（复制 duplicateClip / 分割 splitClipAt）共用——这类操作把一个源片段 spread 成两三份，
 * 若不深拷这几个可变子对象，几份就会共享同一个 box/effects/style 引用（改一份的位置/效果连另一份也跟着变·所见不所得）。
 * 基础的原始值字段（id/start/duration/inPoint/rotate/opacity/sourceText…）由调用方先 spread 带过、原始值复制天然独立，此处只把可变子对象换成独立副本。
 * 收口成一处（单一可信来源）：以后新增可变子对象只改这里，复制/分割自动同得同一道防线，绝不再「改一处漏一处」。
 */
function withDeepCopiedClipParts(clip: Clip): Clip {
  const out: Clip = { ...clip };
  if (clip.effects) out.effects = clip.effects.map((e) => (e.params ? { type: e.type, params: { ...e.params } } : { type: e.type }));
  if (clip.box) out.box = { ...clip.box };
  if (clip.style) out.style = { ...clip.style };
  return out;
}

/**
 * 在绝对时间 t 处把某片段一刀两断。两半共用同一素材，但第二半的入点顺移「片内偏移」——
 * 即接着前一半继续播、绝不重播。切在片段起点/终点/片外一律不切（避免切出零长空段）。
 */
export function splitClipAt(project: Project, clipId: string, t: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const c = loc.clip;
  if (t <= c.start + EPS || t >= c.start + c.duration - EPS) return project;
  const offset = t - c.start;
  // 两半各深拷 box/effects/style（与 duplicateClip 同一道防线·收口于 withDeepCopiedClipParts）：切完的两段是两份同时存活的片段，
  //   若共享同一 box/effects/style 引用，改一半的画中画位置/效果就会连另一半也跟着变（改一处先摸全链·同类毛病同处一起修）。
  const first: Clip = withDeepCopiedClipParts({ ...c, duration: offset });
  const second: Clip = withDeepCopiedClipParts({ ...c, id: `${c.id}-b`, start: t, duration: c.start + c.duration - t, inPoint: c.inPoint + offset });
  const clips = [...loc.track.clips];
  clips.splice(loc.clipIndex, 1, first, second);
  return withClips(project, loc.trackIndex, clips);
}

/** 整体平移片段起点（只改 start）；夹紧到 >=0（时间轴没有负时间）。 */
export function moveClip(project: Project, clipId: string, newStart: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, start: Math.max(0, newStart) } : c));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 把片段整段挪到另一条轨（主流剪辑式上下拖轨·用户 2026-07-16「视频/音频/画中画/图片都可任意上下拖到别的轨道」）：
 *   从原轨摘下、按 newStart 放到目标轨（追加·与 addClip 同法·同轨内不强制重排）。目标轨即原轨时退化成同轨平移（只改 start·等同 moveClip）。
 *   只许挪到「同类型」的轨——视频轨之间互挪（画中画/图片都在视频轨·首条视频轨＝满幅底轨、第 2+ 条＝画中画叠加）、音频轨之间、字幕轨之间各归各；
 *   跨类型（如把视频丢到音频轨）一律拒、原样返回，免把片段丢到渲染不了它的轨上。查无片段 / 查无目标轨 / 跨类型 都原样返回（绝不抛）。
 *   clip.box（画中画位置）原样带过：挪到第 2+ 条视频轨才作小窗用、挪回首条视频轨自动当满幅底轨（resolveOverlayBox 统一读·此处无需特判）。
 *   newStart 夹紧 >=0。纯：原 project / 原 track.clips / 原 clip 都不 mutate。
 */
export function moveClipToTrack(project: Project, clipId: string, targetTrackId: string, newStart: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const targetIndex = project.tracks.findIndex((t) => t.id === targetTrackId);
  if (targetIndex < 0) return project; // 查无目标轨
  if (targetIndex === loc.trackIndex) return moveClip(project, clipId, newStart); // 同轨→只平移
  if (project.tracks[targetIndex].kind !== loc.track.kind) return project; // 跨类型轨拒（视频↔音频↔字幕不互串）
  const moved: Clip = { ...loc.clip, start: Math.max(0, newStart) };
  return {
    ...project,
    tracks: project.tracks.map((t, i) => {
      if (i === loc.trackIndex) return { ...t, clips: t.clips.filter((c) => c.id !== clipId) }; // 原轨摘下
      if (i === targetIndex) return { ...t, clips: [...t.clips, moved] }; // 目标轨接上
      return t;
    }),
  };
}

/**
 * 把片段整段拖到「一条新建的同类轨」（主流剪辑式往最下方空白处拖出一条新轨·用户 2026-07-16「也可以拖到更下面的轨道」）：
 *   先在末尾新建一条与该片段同类型的空轨，再把片段从原轨摘下、按 newStart 放到新轨（复用 moveClipToTrack）。
 *   视频片段→新视频轨（第 2+ 条＝画中画叠加·clip.box 原样带过作小窗）、音频→新音频轨、字幕→新字幕轨，各归各。
 *   查无片段→原样返回同引用（绝不抛、绝不平白建一条空轨）。newStart 夹紧 >=0。纯：原 project 不 mutate。
 */
export function moveClipToNewTrack(project: Project, clipId: string, newStart: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project; // 查无片段：不建空轨、原样返回
  const added = addTrack(project, loc.track.kind); // 末尾新建一条同类型空轨
  return moveClipToTrack(added.project, clipId, added.trackId, newStart); // 片段挪上去（同类型·必过·夹紧>=0）
}

/**
 * 复制一份片段（主流剪辑式右键「复制」）：把这段整段拷一份、同轨接在它自己末端之后（新副本 start ＝ 原 start + 原 duration，紧挨原段后面）。
 *   入点 / 时长 / 效果链 / 画中画框 / 字幕文字与样式全原样带过；新副本拿一个「不与全项目任何片段撞车」的新 id（`<原id>-copy`、已占用则 `-copy2/-copy3…` 顺延）。
 *   effects / box / style 是数组或对象——深拷一份，免副本与原段共享引用（改一个连另一个也变）。查无片段→原样返回同引用、clipId 空串（绝不抛）。
 *   纯：原 project / 原 clip / 原 track.clips 都不 mutate。返回 { project, clipId(新副本的 id·供上层选中它) }，与 addTextClip 同形。
 */
export function duplicateClip(project: Project, clipId: string): { project: Project; clipId: string } {
  const loc = findClip(project, clipId);
  if (!loc) return { project, clipId: '' };
  const used = new Set<string>();
  for (const t of project.tracks) for (const c of t.clips) used.add(c.id);
  let newId = `${clipId}-copy`;
  for (let n = 2; used.has(newId); n++) newId = `${clipId}-copy${n}`; // 连点复制也绝不撞 id
  // effects / box / style 深拷一份（收口于 withDeepCopiedClipParts·与分割 splitClipAt 同一道防线），免副本与原段共享引用（改一个连另一个也变）。
  const copy: Clip = withDeepCopiedClipParts({ ...loc.clip, id: newId, start: loc.clip.start + loc.clip.duration });
  return { project: addClip(project, loc.track.id, copy), clipId: newId };
}

/**
 * 拖片段左边到新起点：起点/时长/入点一起变（少放或多放素材开头）。
 * 夹紧：入点不得 <0（不能露出素材开头之前）、不得越过右边（时长恒 >0）。
 */
export function trimClipStart(project: Project, clipId: string, newStart: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const c = loc.clip;
  const rightEdge = c.start + c.duration;
  const minStart = Math.max(0, c.start - c.inPoint);
  const maxStart = rightEdge - EPS;
  const ns = Math.min(maxStart, Math.max(minStart, newStart));
  const delta = ns - c.start;
  const updated: Clip = { ...c, start: ns, duration: rightEdge - ns, inPoint: c.inPoint + delta };
  const clips = loc.track.clips.map((x) => (x.id === clipId ? updated : x));
  return withClips(project, loc.trackIndex, clips);
}

/** 拖片段右边到新终点（绝对时间）：只改时长、不动起点/入点；夹紧到时长恒 >0（绝不倒挂成负时长）。 */
export function trimClipEnd(project: Project, clipId: string, newEnd: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const c = loc.clip;
  const ne = Math.max(c.start + EPS, newEnd);
  const updated: Clip = { ...c, duration: ne - c.start };
  const clips = loc.track.clips.map((x) => (x.id === clipId ? updated : x));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 滑移片段素材入点（slip）：只改「从素材第几秒起取」这一件事，片段在时间轴上的起点/时长纹丝不动。
 * 与 trimClipStart 的区别——trim 拖左边缘会连带改 start/duration，slip 只换素材里取的那一段、不动它在时间轴上的位置与长度。
 * 夹紧入点 >=0（不能露出素材开头之前·与 trimClipStart 的入点下限同口径）。纯：原项目/原 clip 都不动。
 */
export function setClipInPoint(project: Project, clipId: string, newInPoint: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, inPoint: Math.max(0, newInPoint) } : c));
  return withClips(project, loc.trackIndex, clips);
}

/** 普通删除：只挖掉该片段、留下空位（同轨其余片段位置不动）。 */
export function removeClip(project: Project, clipId: string): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const clips = loc.track.clips.filter((c) => c.id !== clipId);
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 删素材：把某素材（materialId）在时间线上引用到的**所有片段**、从每一条轨上一并挖掉；
 * 随后清掉「因这次删除而变空」的叠加/音频轨（原本有片段、删完变空的才清；预先就空的轨不动），底轨（第 0 条）永远保留、结构不塌。
 * 用途：素材库里「右击删除」一条导入 / 生成的素材时，连它散落在时间线各处的每一处用法一起清干净（主流剪辑式「删素材连带删片段」）。
 * 轨 id 由 addTrack 按「最大编号 +1」生成，删掉中间某条轨也绝不与保留轨重号（见 addTrack）。纯：原 project / 原轨 clips 都不动。
 */
export function removeMaterialClips(project: Project, materialId: string): Project {
  const tracks: Track[] = [];
  project.tracks.forEach((t, idx) => {
    const kept = t.clips.filter((c) => c.materialId !== materialId);
    if (kept.length === t.clips.length) { tracks.push(t); return; }   // 这条轨没引用到该素材：原样保留（不复制）
    const becameEmpty = kept.length === 0;                            // 删完变空
    if (idx === 0 || !becameEmpty) tracks.push({ ...t, clips: kept }); // 底轨恒留；其余「因删而空」的叠加轨去掉、不留空轨
  });
  return { ...project, tracks };
}

/** 波纹删除：挖掉该片段，同轨其后（起点不早于它）的片段一律左移「被删段时长」补上空位。 */
export function rippleDelete(project: Project, clipId: string): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const removed = loc.clip;
  const clips = loc.track.clips
    .filter((c) => c.id !== clipId)
    .map((c) => (c.start >= removed.start ? { ...c, start: Math.max(0, c.start - removed.duration) } : c));
  return withClips(project, loc.trackIndex, clips);
}

/** 总时长＝所有片段里最远的末端（start+duration）；空项目为 0。 */
export function totalDuration(project: Project): number {
  let max = 0;
  for (const t of project.tracks) for (const c of t.clips) max = Math.max(max, c.start + c.duration);
  return max;
}

/**
 * 某条轨（按 id）现有片段的最远末端（start+duration）；空轨/查无此轨为 0。
 * 用途：把新素材「顺次拼接」追加到该轨末尾时的落点——从这里起放，绝不与本轨已有片段重叠（各轨独立算，字幕/别的轨互不干扰）。纯。
 */
export function trackEndTime(project: Project, trackId: string): number {
  const t = project.tracks.find((x) => x.id === trackId);
  if (!t) return 0;
  let max = 0;
  for (const c of t.clips) max = Math.max(max, c.start + c.duration);
  return max;
}

/**
 * 把一个片段落到某类轨的**不重叠空位**上（纯函数·主流剪辑式自动铺轨）：
 *   在现有同类轨里从上往下找第一条「此片段时间区间 [start, start+duration) 与本轨已有片段都不相交」的轨，落上去；
 *   都放不下（或一条同类轨都没有）就新建一条同类轨再落。区间左闭右开、EPS 容差（首尾相接不算重叠）。
 * 用途：「字幕一键配音」把每句配音各自落到音频轨对应时刻——同一时刻至多一段、互不打架；
 *   多句时间不冲突的会挤在同一条音频轨、冲突的自动另起一轨（导出时各音频轨都混进成片音轨·与 timelineExportPlanComposite 收音频轨口径一致）。
 * 纯：原 project/原轨 clips 都不动。clip.id 必须已由调用方给定唯一值。返回落定后的新项目与所在轨 id。
 */
export function placeClipOnFreeTrack(project: Project, kind: TrackKind, clip: Clip): { project: Project; trackId: string } {
  const s = clip.start;
  const e = clip.start + clip.duration;
  for (const t of project.tracks) {
    if (t.kind !== kind) continue;
    const overlaps = t.clips.some((c) => {
      const cs = c.start;
      const ce = c.start + c.duration;
      return s < ce - EPS && cs < e - EPS; // 两区间相交（左闭右开·EPS 容差·首尾相接不算相交）
    });
    if (!overlaps) return { project: addClip(project, t.id, clip), trackId: t.id };
  }
  const r = addTrack(project, kind);
  return { project: addClip(r.project, r.trackId, clip), trackId: r.trackId };
}

/**
 * 主流剪辑式「音频分离」：把某段视频的声音拆到一条**独立音频轨**上的音频片段（与源同起点、同源内区间、同时长），
 * 同时给源视频片段挂「去声（mute）」——从此画面照播、声音改由那条独立音轨发出，声音能单独移动/裁剪/删除、画面不受影响。
 *
 * 复用**同一条素材**（materialId 不变·视频素材本身就含声音轨·导出时引擎 [p:a] 抽它的音、预览 <audio> 放它的声）——
 *   不另抽 MP3、不新增素材、不落任何文件，是纯时间线操作（秒开·可撤销/重做·随工程存下重开不丢·音频轨与 mute 效果都在 tracks 里持久化）。
 * 幂等护栏：源片段确定没声音（hasAudio===false）或已「去声」（已挂 mute·多半已分离过 / 手动静音过）→原样返回，
 *   绝不重复拆出第二条音频叠成双倍音量。找不到该片段→原样返回。id 用 duplicateClip 同一套去重法（`${clipId}-audio`[/2/3…]），连续分离绝不撞号。
 * 纯不可变：不改原 project。返回新 project 与新生成的音频片段 id（供上层选中它）；未发生分离时 audioClipId 为空串。
 */
export function detachClipAudio(
  project: Project,
  clipId: string,
  hasAudio: boolean,
): { project: Project; audioClipId: string } {
  const loc = findClip(project, clipId);
  if (!loc) return { project, audioClipId: '' };
  const src = loc.clip;
  if (!hasAudio || hasClipEffect(src, 'mute')) return { project, audioClipId: '' }; // 没声可分离 / 已去声 → 不拆（幂等·不叠双倍音量）
  const used = new Set<string>();
  for (const t of project.tracks) for (const c of t.clips) used.add(c.id);
  let audioClipId = `${src.id}-audio`;
  for (let n = 2; used.has(audioClipId); n++) audioClipId = `${src.id}-audio${n}`; // 连续分离（先恢复声音再分离）也绝不撞 id
  const audioClip: Clip = { id: audioClipId, materialId: src.materialId, start: src.start, duration: src.duration, inPoint: src.inPoint };
  const placed = placeClipOnFreeTrack(project, 'audio', audioClip); // 声音落到空闲音频轨（无空闲则新建一条）
  const muted = setClipEffect(placed.project, clipId, 'mute'); // 源片段去声（画面照播·声音改由音频轨出）
  return { project: muted, audioClipId };
}

/**
 * 全工程「剪辑点」时刻集合＝所有片段的片头(start)与片尾(start+duration)，并入 0 点、去重升序。
 * 供「跳到上/下一个剪辑点」的键盘导航用；空工程也至少含 0。纯。
 */
export function clipEdges(project: Project): number[] {
  const set = new Set<number>([0]);
  for (const t of project.tracks) {
    for (const c of t.clips) {
      set.add(c.start);
      set.add(c.start + c.duration);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

/** 跳到严格早于 t 的最近剪辑点；没有更早的就停在 0（不回跳、不越界）。纯。 */
export function prevEdge(project: Project, t: number): number {
  const edges = clipEdges(project);
  let best = 0;
  for (const e of edges) {
    if (e < t - EPS) best = e;
    else break;
  }
  return best;
}

/** 跳到严格晚于 t 的最近剪辑点；没有更晚的就原地不动（不越界、不虚构末点）。纯。 */
export function nextEdge(project: Project, t: number): number {
  const edges = clipEdges(project);
  for (const e of edges) {
    if (e > t + EPS) return e;
  }
  return t;
}

/** 有限正数才算数（Infinity/NaN/负数/0 皆不是有效时长）。 */
function isPosFinite(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

/**
 * 建「首帧片段」该用多长：外部真实时长（录制器口径 recElapsedMs）＞视频自报的有限时长＞探末尾催出的时长＞0。
 * 都拿不到就返回 0——诚实：无法确定时长绝不虚构一个。纯。
 */
export function resolveClipDuration(externalDur: number, videoDur: number, primedDur: number): number {
  if (isPosFinite(externalDur)) return externalDur;
  if (isPosFinite(videoDur)) return videoDur;
  if (isPosFinite(primedDur)) return primedDur;
  return 0;
}

/**
 * 是否需要「探末尾催时长」：只有外部没给正时长、且视频自报也不是有限正数（Infinity/NaN/0）时才催。
 * MediaRecorder 录像常报 duration=Infinity——正是这一路要靠催时长才能建 clip、才能播。纯。
 */
export function needDurationPriming(externalDur: number, videoDur: number): boolean {
  if (isPosFinite(externalDur)) return false;
  return !isPosFinite(videoDur);
}

/**
 * 取某绝对时刻 t 处所有活跃片段，按合成层序「自下而上」返回（下层在前先画、上层在后压上）。
 * 区间左闭右开 [start, start+duration)：终点不算活跃，避免与下一段起点重叠双画。
 */
export function clipsActiveAt(project: Project, t: number): ActiveClip[] {
  const out: ActiveClip[] = [];
  for (let ti = project.tracks.length - 1; ti >= 0; ti--) {
    for (const c of project.tracks[ti].clips) {
      if (t >= c.start && t < c.start + c.duration) out.push({ clip: c, trackIndex: ti });
    }
  }
  return out;
}

export interface SourceFrame {
  /** 此刻画面上该显示的片段。 */
  clip: Clip;
  /** 它所在轨的下标（tracks[0]＝最上层）。 */
  trackIndex: number;
  /** 该素材应取帧的时间（秒）＝片段入点 + 片段在时间轴上已走的时长。 */
  sourceTime: number;
}

/**
 * 预览取帧（「预览跟随时间线」的地基）：站在绝对时刻 t，返回「顶层活跃片段 + 它此刻该取素材的第几秒」。
 * 顶层优先＝取最上面那条轨(自 tracks[0] 起)的活跃片段（与 clipsActiveAt「末元素即顶层」同一层序观）。
 * 取帧时间 = clip.inPoint + (t − clip.start)：片段在时间轴上走了多久，就从它的入点往后取多久——
 *   裁过头(inPoint≠0)、平移过(start≠0)都由这一条式子统一算对。
 * 无活跃片段（落在空档/所有片段之外）返回 null；预览由界面决定定格黑场/末帧。区间左闭右开 [start, start+duration)。
 */
export function sourceTimeAt(project: Project, t: number): SourceFrame | null {
  for (let ti = 0; ti < project.tracks.length; ti++) {
    for (const c of project.tracks[ti].clips) {
      if (t >= c.start && t < c.start + c.duration) {
        return { clip: c, trackIndex: ti, sourceTime: c.inPoint + (t - c.start) };
      }
    }
  }
  return null;
}

/**
 * 底轨（主视频＝第一条视频轨）在绝对时刻 t 的活跃片段（预览主时钟「底轨 <video>」专用）。
 * 与 sourceTimeAt 的分工：sourceTimeAt 会把「所有轨」（含配乐/画中画）都算进来，用来判此刻有没有任何内容；
 *   而底轨 <video> 只该显示底轨画面——它一旦被指向配乐/画中画素材就会乱套（配乐没画面、画中画不该铺满）。
 * 关键不变量：只要底轨此刻有片段，baseVideoFrameAt(t) === sourceTimeAt(t)（底轨是 tracks 里第一条视频轨、sourceTimeAt 也自上而下先扫到它）——
 *   故「底轨连续到底」的绝大多数工程，用它替 sourceTimeAt 驱动预览逐帧一致、零回归；只有底轨的空档/结尾之后（正是会「早停」的那几段）行为才不同。
 * 无第一条视频轨、或该刻底轨落在空档/片尾之外→ null（此刻画面交给配乐/画中画层，底轨 <video> 定格不动）。区间左闭右开 [start, start+duration)。纯函数。
 */
export function baseVideoFrameAt(project: Project, t: number): SourceFrame | null {
  const ti = project.tracks.findIndex((tr) => tr.kind === 'video');
  if (ti < 0) return null;
  for (const c of project.tracks[ti].clips) {
    if (t >= c.start && t < c.start + c.duration) {
      return { clip: c, trackIndex: ti, sourceTime: c.inPoint + (t - c.start) };
    }
  }
  return null;
}

/**
 * 底轨（第一条视频轨）上「起点严格晚于 from」的最近片段起点（秒）；没有则 Infinity。
 * 用途：底轨播到某段结尾时，若后面底轨还有片段就跳过去续放（跨底轨剪辑点顺放）；只认底轨、不会误跳到配乐/画中画。纯函数。
 */
export function nextBaseVideoStartAfter(project: Project, from: number): number {
  const bt = project.tracks.find((tr) => tr.kind === 'video');
  if (!bt) return Infinity;
  let best = Infinity;
  for (const c of bt.clips) if (c.start > from + EPS && c.start < best) best = c.start;
  return best;
}

/** 整条时间线里最靠前那段的起点（跨所有轨·秒）；空项目为 0。循环播放「回到开头」用它定落点。纯函数。 */
export function firstClipStart(project: Project): number {
  let best = Infinity;
  for (const tr of project.tracks) for (const c of tr.clips) if (c.start < best) best = c.start;
  return best === Infinity ? 0 : best;
}

/** 尾段时钟走一步的结果：把播放头推到 playhead，并告诉界面这一步该怎么接（继续走 / 交回底轨 / 到头收尾 / 循环回头）。 */
export interface TailClockStep {
  /** 这一步之后播放头落在哪（秒）。 */
  playhead: number;
  /**
   * run＝底轨仍无画面、还没到整条末尾，继续由尾段时钟带着配乐/画中画走；
   * resume＝往前走时又撞上底轨片段的起点，交回底轨 <video> 逐帧放；
   * stop＝到整条末尾且未开循环，停在末尾；
   * loop＝到整条末尾且开了循环，回到整条开头继续放。
   */
  action: 'run' | 'resume' | 'stop' | 'loop';
}

/**
 * 「尾段时钟」推进一步（纯函数·预览播放的续放判定全落在这里·供门禁逐条钉死）。
 * 背景：底轨 <video> 播到底轨结尾就没时钟了，但配乐/画中画常比主视频长（最典型＝背景音乐比视频长）——
 *   那几段得靠一个自走的定时时钟接着推播放头，配乐/画中画才继续放，预览才能像导出成片一样放到整条真正的末尾，不再卡在主视频结尾早停。
 * 入参：from＝当前播放头，dt＝本帧要前进的秒数（外部已乘好倍速·负数按 0），loop＝是否循环。
 * 判定顺序（就近优先，且「交回底轨」优先于「收尾」）：
 *   ① 前进后越过了「底轨下一段的起点」→ resume，落点精确对到该底轨片头（不冲过头）；
 *   ② 否则前进后到/超整条末尾→ loop（回开头）或 stop（停末尾）；
 *   ③ 否则继续 run 到 from+dt。
 */
export function tailClockStep(project: Project, from: number, dt: number, loop: boolean): TailClockStep {
  const total = totalDuration(project);
  const step = Math.max(0, dt);
  const target = from + step;
  const nextBase = nextBaseVideoStartAfter(project, from);
  if (nextBase !== Infinity && target >= nextBase - EPS) return { playhead: nextBase, action: 'resume' };
  if (target >= total - EPS) {
    if (loop) return { playhead: firstClipStart(project), action: 'loop' };
    return { playhead: total, action: 'stop' };
  }
  return { playhead: target, action: 'run' };
}

/** 秒→像素（随时间线缩放 pxPerSec 换算）。 */
export function timeToPx(t: number, pxPerSec: number): number {
  return t * pxPerSec;
}

/** 像素→秒；pxPerSec <=0 时返回 0（绝不 NaN/Infinity）。 */
export function pxToTime(px: number, pxPerSec: number): number {
  return pxPerSec > 0 ? px / pxPerSec : 0;
}

/** 吸附：把时间 t 吸到阈值内最近的候选点（片头/片尾/播放头等）；无候选或都超阈值则原样返回。 */
export function snapTime(t: number, candidates: number[], thresholdSec: number): number {
  let best = t;
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = Math.abs(c - t);
    if (d <= thresholdSec && d < bestDist) {
      best = c;
      bestDist = d;
    }
  }
  return best;
}

/** 导出段：从素材里要切的一段（源内时间·秒）。start/end 都是素材内坐标，交给 ffmpeg trim=start:end。 */
export interface ExportSegment {
  start: number;
  end: number;
  /** 这一段要套的效果链（挂在片段上·导出时由引擎逐段烧进成片）；无＝纯顺拼（与 v1 行为一致·向后兼容·无效果的段连这字段都不带）。 */
  effects?: ClipEffect[];
}

/**
 * 「按时间线导出成片 v1」的段清单纯函数：取**第一条视频轨**的所有片段，按时间线起点排序，
 * 映射成「素材内区间 [inPoint, inPoint+duration]」——即每个片段该从素材里切哪一段（源内时间，不是时间线坐标）。
 * 时长 <=0 的段丢掉（切不出东西）。片段挂了效果（effects）就随段带上（导出时引擎逐段套滤镜烧进）——无效果的段不带这字段，形状与 v1 一模一样。
 * 诚实边界 v1：只单轨顺拼——空档不产黑场、多轨叠加一律不在此列（画面/声音效果已能逐段随行，多轨合成仍待后续）。
 * 无视频轨/空项目返回空数组（上层据此如实告知「没有可导出的片段」，绝不产假片）。
 */
export function timelineExportSegments(project: Project): ExportSegment[] {
  const vt = project.tracks.find((t) => t.kind === 'video');
  if (!vt) return [];
  return vt.clips
    .slice()
    .sort((a, b) => a.start - b.start)
    .map((c) => {
      const seg: ExportSegment = { start: c.inPoint, end: c.inPoint + c.duration };
      const effs = clipEffects(c);
      if (effs.length) seg.effects = effs; // 无效果的段不带 effects 字段——与 v1 形状完全一致（既有契约断言不破）
      return seg;
    })
    .filter((s) => s.end - s.start > EPS);
}

/** 多素材导出段的上线形状：[取自第几个素材(0基·索引进 materialIds), 素材内起, 素材内止]；挂了效果层则第 4 位带该段效果链；
 *  底轨这段被拖成画中画框（W6·四周留黑）时第 5 位带归一框 {x,y,w,h}（此时第 4 位效果链恒在位·可为空数组·占位对齐）。与引擎/后端 parseTimelineSegmentsMulti 同一口径。 */
export type ExportSegmentMulti =
  | [number, number, number]
  | [number, number, number, ClipEffect[]]
  | [number, number, number, ClipEffect[], OverlayBox];

/** 多素材导出计划：按时间线顺序列出真正用到的不同素材 id，以及每段该「从第几个素材、切它内部哪一区间」。 */
export interface ExportPlanMulti {
  /** 用到的不同素材 id（首次出现的先后为序）——导出时各素材字节按此顺序拼接，segments 里的「素材序号」即索引它。 */
  materialIds: string[];
  /** 每段：[素材序号, 素材内入点, 素材内出点, 效果?]。 */
  segments: ExportSegmentMulti[];
}

/**
 * 「按时间线导出成片」的多素材段清单纯函数：取**第一条视频轨**的所有片段，按时间线起点排序，
 * 收集真正用到的不同素材 id（首次出现顺序），把每段映射成 [该素材的序号, 素材内入点, 素材内出点, 效果?]。
 * 与单素材版 timelineExportSegments 同一套坐标口径（源内时间·时长 <=0 丢段·挂了效果随段带·无效果的段不带该位），
 * 只是多认一维「取自第几个素材」。materialIds 只列被有效段引用到的素材（无引用的不占位·序号紧凑连续）。
 *
 * 用途：上层据 materialIds.length 决定走哪条导出路——<=1（就一条源）仍走原单素材 octet-stream 直传（零回归）；
 *   >=2 走多素材拼接（一行清单头 + N 段字节）。无视频轨/空项目返回空计划，上层据此如实告知「没有可导出的片段」。
 */
export function timelineExportPlanMulti(project: Project): ExportPlanMulti {
  const vt = project.tracks.find((t) => t.kind === 'video');
  if (!vt) return { materialIds: [], segments: [] };
  const materialIds: string[] = [];
  const indexOf = new Map<string, number>();
  const segments: ExportSegmentMulti[] = [];
  for (const c of vt.clips.slice().sort((a, b) => a.start - b.start)) {
    const start = c.inPoint;
    const end = c.inPoint + c.duration;
    if (end - start <= EPS) continue; // 切不出东西的段丢掉（与单素材版同口径）
    let idx = indexOf.get(c.materialId);
    if (idx === undefined) {
      idx = materialIds.length;
      indexOf.set(c.materialId, idx);
      materialIds.push(c.materialId);
    }
    const effs = clipEffects(c);
    if (effs.length) segments.push([idx, start, end, effs]); // 挂了效果＝四元（第 4 位效果链）
    else segments.push([idx, start, end]); // 无效果＝三元（形状最简·与后端 parseTimelineSegmentsMulti 三元同口径）
  }
  return { materialIds, segments };
}

/** 叠加层（画中画）在画布上的位置与大小：x/y＝框左上角（0..1 归一·占画布宽/高的比例·左上原点）·w/h＝框的宽/高（同样 0..1 比例）。
 *  与引擎 _overlay_parts 的 x/y/w/h 同一套口径。挂在叠加片段 Clip 上（可选·REQ 4e 预览里拖拽改位改大小才会写这字段）；没设＝缺省右上角小窗 DEFAULT_PIP_BOX。 */
export interface OverlayBox { x: number; y: number; w: number; h: number; }

/** 画中画缺省框：右上角、占画布约三分之一。新叠加层先摆这里当初始位；之后可在预览里拖窗体改位、拖四角缩放（REQ 4e·setClipBox 写回 clip.box）。 */
export const DEFAULT_PIP_BOX: OverlayBox = { x: 0.64, y: 0.05, w: 0.32, h: 0.32 };

/** 底轨（主视频）没设过框时的缺省框＝铺满整块画布。底轨也能像画中画一样拖动缩放（W6）：没拖过＝铺满（与老的「底轨铺满画布」渲染/导出一字不差·零回归），拖过才写显式框、四周留黑。 */
export const FULL_CANVAS_BOX: OverlayBox = { x: 0, y: 0, w: 1, h: 1 };

/** 画面框（画中画 / 主视频）四角拖拽能放大的**上限倍数**＝画布长边的 8 倍（用户 2026-07-18「四角拖拽可改比例并放大超出画布·放大局部细节」）：
 *  框的归一 w/h 可拖大到 MAX_BOX_SCALE——框比画布大时画面被放大、超出画布的部分在预览（舞台 overflow:hidden）与导出（裁掉出界）里都裁去，等于「放大看局部细节」（如把某处放大 3 倍只看中间那块）。 */
export const MAX_BOX_SCALE = 8;
/** 画面框的**最小边长**（归一·占画布 2%）：拖再小也至少留这点面积、看得见抓得到（与旧口径一致）。 */
export const MIN_BOX_SIZE = 0.02;

/** 把画面框某一轴的左上角坐标收口成合法值——**主流剪辑式放大平移**（用户 2026-07-18「四角拖拽可改比例并放大超出画布·放大局部细节」）：
 *  size<1（框比画布小·没放大）→ 收口在 [0, 1−size]＝整框留在画布内（**与旧口径逐字节一致·零回归**，小窗不会被拖出画面外）；
 *  size≥1（框比画布大·放大了）→ 收口在 [1−size, 0]（两端都 ≤0）＝放大后的画面在画布里左右 / 上下平移选看哪块局部，且画布**恒被画面盖满、绝不露黑边**（框始终罩住整块 [0,1] 画布·超出的部分裁掉）。
 *  size=1 两式都给 0（连续过渡）。纯函数。 */
export function clampBoxPos(pos: number, size: number): number {
  const lo = Math.min(0, 1 - size); // size≥1 时＝1−size（可往左 / 上推着看右 / 下局部）；size<1 时＝0（老口径左 / 上不越界）
  const hi = Math.max(0, 1 - size); // size≥1 时＝0（右 / 下推到头即框左上角贴画布左上角）；size<1 时＝1−size（老口径右 / 下不越界）
  return Math.min(hi, Math.max(lo, pos));
}

/** 把某片段的叠加框（含旧工程 / 脏 JSON）规整成合法 {x,y,w,h}：每轴非有限一律安全退默认框，绝不抛。单一可信来源（面板、预览、导出都读这里）。
 *  w/h 夹到 [MIN_BOX_SIZE, MAX_BOX_SCALE]（至少有面积·至多放大到画布 8 倍＝放大看局部细节）；x/y 走 clampBoxPos（没放大＝留在画布内·放大了＝平移选看局部且盖满画布）。
 *  没设 box＝整框退默认（右上角小窗）。**零回归**：框在画布内（w/h≤1、x/y 贴边不越界）时与旧口径逐一相等（旧存的框读回一字不变）。 */
export function resolveOverlayBox(clip: Clip): OverlayBox {
  const raw = clip.box as unknown;
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PIP_BOX };
  const b = raw as Record<string, unknown>;
  const fin = (v: unknown, dflt: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : dflt;
  const w = Math.min(MAX_BOX_SCALE, Math.max(MIN_BOX_SIZE, fin(b.w, DEFAULT_PIP_BOX.w)));
  const h = Math.min(MAX_BOX_SCALE, Math.max(MIN_BOX_SIZE, fin(b.h, DEFAULT_PIP_BOX.h)));
  return {
    x: clampBoxPos(fin(b.x, DEFAULT_PIP_BOX.x), w),
    y: clampBoxPos(fin(b.y, DEFAULT_PIP_BOX.y), h),
    w,
    h,
  };
}

/** 这段片段是否**显式设过**画面框（box 是个对象即为设过）——区别于「没设过用缺省」。
 *  底轨（主视频）只有设过框才走「拉进框·四周留黑」的预览/导出分支；没设过一字不差走老的「铺满画布」（零回归）。叠加层历来就带框，此判定对它恒真（除非脏数据）。 */
export function hasExplicitClipBox(clip: Clip): boolean {
  return !!clip.box && typeof clip.box === 'object';
}

/** 解析一个视频片段该用的画面框（归一·收口在画布内）——底轨与叠加层共用同一套框语义（拖拽/属性面板/导出同一处·所见即所得）：
 *  显式设过框→按 resolveOverlayBox 收口那只框（底轨、叠加层同样对待）；没设过→底轨(主视频)缺省铺满画布 FULL_CANVAS_BOX、叠加层缺省右上角小窗 DEFAULT_PIP_BOX。
 *  这样「底轨也能像画中画一样拖动缩放」＝底轨没拖过时缺省铺满（与老行为一字不差），拖过就有了显式框、四周留黑。纯函数不改原项目。 */
export function resolveClipBox(project: Project, clip: Clip): OverlayBox {
  if (hasExplicitClipBox(clip)) return resolveOverlayBox(clip);
  return isBaseVideoClip(project, clip.id) ? { ...FULL_CANVAS_BOX } : { ...DEFAULT_PIP_BOX };
}

/** 解析一个画中画片段该用的**旋转角度**（度·正数顺时针·绕框中心）——预览(CSS transform:rotate)与导出(引擎 rotate 滤镜)同一口径。
 *  没设过→缺省 0（不转·零回归）；设过的夹到一整圈内 [-360,360]。纯函数不改原片段。 */
export function resolveClipRotate(clip: Clip): number {
  const v = clip.rotate;
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.min(360, Math.max(-360, v));
}

/** 解析一个画中画片段该用的**不透明度**（0..1）——预览(CSS opacity)与导出(引擎 colorchannelmixer)同一口径。
 *  **没设过→缺省 1（全不透明）不是 0**：缺省当 0 会让没设过透明度的老叠加层全变隐形＝毁灭性回归。设过的夹到 [0,1]。纯函数不改原片段。 */
export function resolveClipOpacity(clip: Clip): number {
  const v = clip.opacity;
  if (typeof v !== 'number' || !Number.isFinite(v)) return 1;
  return Math.min(1, Math.max(0, v));
}

/** 源图裁剪框的**最小边长**（归一·占原图 2%）：拖再小也至少留这点·再小就裁没了（与引擎 _OVERLAY_CROP_MIN、画面框 MIN_BOX_SIZE 同口径）。 */
export const MIN_CROP_SIZE = 0.02;
/** 满幅裁剪框＝整幅都要（没真裁）：resolveCrop/ setClipCrop 收到它一律当「不裁」（清字段·零回归）。 */
export const FULL_FRAME_CROP: OverlayBox = { x: 0, y: 0, w: 1, h: 1 };

/** 圆形画中画的「自动居中方形裁」（相对素材 0..1）：外形选了圆形但**没显式裁剪**时，按素材真实像素把长边两边居中裁成方形——
 *  方形内容配方形框，圆形绝不拉伸变形（用户 2026-07-20「圆形被拉伸变形·横向变窄竖向变长」）。
 *  与点圆形时自动加的居中方形裁（StudioEditor.pickShape）同一逻辑、与引擎 build_overlay_chain「shape=circle 且无 crop → crop=min(iw,ih) 居中」同一口径（所见即所得）；
 *  素材尺寸未知（≤0）或本就方形 → null（不裁·维持原样）。纯函数只读入参。 */
export function circleAutoCrop(matW: number, matH: number): OverlayBox | null {
  if (!(matW > 0) || !(matH > 0) || Math.abs(matW - matH) < 1e-6) return null;
  const side = Math.min(matW, matH);
  return { x: (matW - side) / 2 / matW, y: (matH - side) / 2 / matH, w: side / matW, h: side / matH };
}

/** 时间线缩放（px/s）的下限/上限——下限 0.05：哪怕 10 小时的录像点「适应」也只要 1800px，一眼看全整条轨道（用户 2026-07-20「哪怕再长的视频都要一眼能看到全部轨道的素材」）。 */
export const MIN_PX_PER_SEC = 0.05;
export const MAX_PX_PER_SEC = 400;
/** 「适应」缩放：把整条时间线正好铺满可视宽要用的 px/s（availPx＝可视宽减右侧留白·totalSec＝整条时长）。
 *  夹进 [MIN,MAX]、**绝不 round**（算出来 15.3 round 成 15 就铺不满、又冒出横向滚动条——用户 2026-07-20「点击适应，下面轨道所有素材要能全部看到」）。纯函数。 */
export function fitPxPerSec(availPx: number, totalSec: number): number {
  if (!(availPx > 0) || !(totalSec > 0)) return 80;
  return Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, availPx / totalSec));
}
/** 刻度尺步长（秒）：跟着缩放走、刻度间隔至少 ~120px 才看得清——缩得越小步长越大（秒→分→时），再长的片「适应」后刻度也疏朗可读、绝不糊成一片（用户 2026-07-20）。
 *  pps≥16 的档位与旧版逐字节一致（1/2/5/10 秒·零回归），只向下扩展长片低倍率区。纯函数。 */
export function rulerStepSec(pxPerSec: number): number {
  if (pxPerSec >= 120) return 1;
  if (pxPerSec >= 60) return 2;
  if (pxPerSec >= 30) return 5;
  if (pxPerSec >= 8) return 10;
  if (pxPerSec >= 4) return 30;
  if (pxPerSec >= 2) return 60;
  if (pxPerSec >= 1) return 120;
  if (pxPerSec >= 0.5) return 300;
  if (pxPerSec >= 0.25) return 600;
  if (pxPerSec >= 0.12) return 900;
  if (pxPerSec >= 0.06) return 1800;
  return 3600;
}

/** 把某叠加层片段的「源图裁剪框」（含旧工程/脏 JSON）规整成合法 {x,y,w,h} 或 **null**——从原素材上要裁出哪块矩形（相对**素材本身** 0..1·左上原点·与画布上的叠加框 box 是两回事）。
 *  没设 crop / 非对象 / 缺任一有限数 / 满幅 {0,0,1,1}（整幅都要·没真裁）→ null＝不裁（该叠加层预览/导出与没有裁剪逐字节一致·**零回归**）。与引擎 _crop_norm 同一套口径。
 *  w/h 夹 [MIN_CROP_SIZE,1]（不能裁得比整幅大·至少留 2%）；x/y 夹 [0,1−w]/[0,1−h]（裁剪框整块落在源图内·绝不越出边界）。纯函数不改原片段。 */
export function resolveCrop(clip: Clip): OverlayBox | null {
  const raw = clip.crop as unknown;
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const fin = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const rw = fin(b.w), rh = fin(b.h), rx = fin(b.x), ry = fin(b.y);
  if (rw === null || rh === null || rx === null || ry === null) return null;
  const w = Math.min(1, Math.max(MIN_CROP_SIZE, rw));
  const h = Math.min(1, Math.max(MIN_CROP_SIZE, rh));
  const x = Math.min(Math.max(0, 1 - w), Math.max(0, rx));
  const y = Math.min(Math.max(0, 1 - h), Math.max(0, ry));
  if (w >= 1 - 1e-6 && h >= 1 - 1e-6 && x <= 1e-6 && y <= 1e-6) return null; // 满幅＝没真裁·当不裁
  return { x, y, w, h };
}

/** 这段叠加层是否**真设过**源图裁剪（crop 存在且非满幅·resolveCrop 给出非 null 即为真）——UI 据它显示「裁剪中」标记、导出计划据它决定要不要带 crop 字段（没裁不带·零回归）。纯函数。 */
export function hasExplicitCrop(clip: Clip): boolean {
  return resolveCrop(clip) !== null;
}

/** 两个源图裁剪框是否「同一个」（容差判等·默认 0.01·浮点往返/手工微调不误判）——用于认出「这个 crop 就是当时自动加的那个」
 *  （如点圆形自动加的居中方形裁·换回矩形时要撤掉的正是它；用户手动裁的与它不相等·绝不动）。纯函数只读入参。 */
export function sameCropBox(a: OverlayBox, b: OverlayBox, eps = 0.01): boolean {
  return Math.abs(a.x - b.x) < eps && Math.abs(a.y - b.y) < eps && Math.abs(a.w - b.w) < eps && Math.abs(a.h - b.h) < eps;
}

/** 改某叠加层片段的**源图裁剪框**（预览裁剪模式里拖剪框·主流剪辑式所见即所得·相对素材本身 0..1）：部分改（patch 只带要改的轴、其余维持原值）。
 *  起点取 resolveCrop(clip)（没裁过＝从满幅 {0,0,1,1} 起改·首次拖就从整幅缩进）→ 并入 patch → 收口：w/h 夹 [MIN_CROP_SIZE,1]、x/y 夹 [0,1−w]/[0,1−h]（剪框整块落在源图内）。
 *  纯不可变、返回新项目（撑撤销/重做）；找不到该 id 原样返回同引用（绝不抛）。满幅（拖回整幅·没真裁）→ 清掉 crop 字段回到不裁（零回归·工程存档不落这条冗余字段）。写回恒在 resolveCrop 合法域内、读回不变。 */
export function setClipCrop(project: Project, clipId: string, patch: Partial<OverlayBox>): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const cur = resolveCrop(loc.clip) ?? { ...FULL_FRAME_CROP }; // 没裁过＝从满幅起改（首次拖角就从整幅缩进）
  const pick = (v: unknown, dflt: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : dflt);
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  const w = clamp(pick(patch.w, cur.w), MIN_CROP_SIZE, 1);
  const h = clamp(pick(patch.h, cur.h), MIN_CROP_SIZE, 1);
  const x = clamp(pick(patch.x, cur.x), 0, 1 - w);
  const y = clamp(pick(patch.y, cur.y), 0, 1 - h);
  const full = w >= 1 - 1e-6 && h >= 1 - 1e-6 && x <= 1e-6 && y <= 1e-6; // 满幅＝没真裁
  const clips = loc.track.clips.map((c) => {
    if (c.id !== clipId) return c;
    const next: Clip = { ...c };
    if (full) delete next.crop; else next.crop = { x, y, w, h };
    return next;
  });
  return withClips(project, loc.trackIndex, clips);
}

/** 裁剪预览几何（纯·把「源图裁剪框」还原成预览里**框内**这层的嵌套结构·所见即所得·与引擎逐像素同口径）：外层叠加框位置大小另由 boxStyle 给，本函数只算框内——
 *  与引擎 build_overlay_chain「crop→scale=框:force_original_aspect_ratio=decrease→overlay 框内居中((bw−w)/2)」逐步对齐：
 *    ① 裁剪块真实像素比例 cropAspect＝cw·IW : ch·IH，把这个比例的**裁剪视口(cropbox)** 等比 contain 进叠加框、**居中**（框比它宽/高时留白露底面·绝不变形·与引擎居中偏移一致）；
 *    ② 视口内放源 <img> 超大平移，只露出选中那块矩形（宽 100/cw %、高 100/ch %、左移 −cx/cw·100 %、上移 −cy/ch·100 %）。
 *  入参 boxAspect＝叠加框的**像素宽高比**（＝画布宽高比 × box.w/box.h·因舞台按画布 1:1 呈现·无需实测）。matW/matH 或 boxAspect 探不到（≤0/非有限）→ 退 1（仍能裁·长宽比未必精确）。
 *  返回：cropbox 相对**叠加框**的 left/top/width/height（%·居中 letterbox）＋ img 相对**视口**的 width/height/left/top（%）。纯函数只读入参、恒有限值。 */
export interface CropPreviewStyle {
  boxLeftPct: number; boxTopPct: number; boxWidthPct: number; boxHeightPct: number;
  imgWidthPct: number; imgHeightPct: number; imgLeftPct: number; imgTopPct: number;
}
export function cropPreviewStyle(crop: OverlayBox, matW: number, matH: number, boxAspect: number): CropPreviewStyle {
  const w = Math.min(1, Math.max(MIN_CROP_SIZE, crop.w));
  const h = Math.min(1, Math.max(MIN_CROP_SIZE, crop.h));
  const x = Math.min(Math.max(0, 1 - w), Math.max(0, crop.x));
  const y = Math.min(Math.max(0, 1 - h), Math.max(0, crop.y));
  const iw = matW > 0 ? matW : 1;
  const ih = matH > 0 ? matH : 1;
  const rawCropAspect = (w * iw) / (h * ih);
  const cropAspect = Number.isFinite(rawCropAspect) && rawCropAspect > 0 ? rawCropAspect : 1;
  const rBox = Number.isFinite(boxAspect) && boxAspect > 0 ? boxAspect : 1;
  // 把 cropAspect 的视口 contain 进 rBox 的叠加框、居中（与引擎 force_original_aspect_ratio=decrease + overlay 居中偏移一致）
  let wFrac = 1, hFrac = 1;
  if (cropAspect >= rBox) { wFrac = 1; hFrac = rBox / cropAspect; } // 裁剪块更宽→贴框宽、上下留白
  else { hFrac = 1; wFrac = cropAspect / rBox; }                    // 裁剪块更高→贴框高、左右留白
  return {
    boxLeftPct: ((1 - wFrac) / 2) * 100, boxTopPct: ((1 - hFrac) / 2) * 100,
    boxWidthPct: wFrac * 100, boxHeightPct: hFrac * 100,
    imgWidthPct: 100 / w, imgHeightPct: 100 / h,
    imgLeftPct: -(x / w) * 100, imgTopPct: -(y / h) * 100,
  };
}

/**
 * 智能海报 LOGO 画中画的**初始**叠加框（归一 0..1·锚右上角·按 LOGO 真实像素比例定大小，绝不把 LOGO 压扁）：
 *   用户 2026-07-17：智能海报的 LOGO 不烧进背景图，改由前端当可移动可缩放的画中画单独叠上——这里给它一个好看的初始位置/大小，之后用户可在预览里拖动改位、拖四角缩放（写回 clip.box·统一读 resolveOverlayBox）。
 * 取画布宽的约 18% 当 LOGO 宽；高＝按 LOGO 原始比例换算到画布坐标（w*(canvasW/canvasH)*(logoH/logoW)），细高 LOGO 夹到 0.4 以内不喧宾夺主·扁宽 LOGO 至少留 0.04 高。
 *   探不到 LOGO 比例（logoW/logoH 缺或非正）→ 退一个方形小窗（仍可手动拖）。锚右上角、留 4% 边距——避开竖版「标题靠上居中/居左」的主标题区（用户明令的竖版标题位）。
 * 纯函数·只读入参不改：所有轴都夹进合法区间（与 resolveOverlayBox 同口径 x/y∈[0,1]、w/h∈[0.02,1]），绝不产越界框。
 */
export function logoPipBox(logoW: number, logoH: number, canvasW: number, canvasH: number): OverlayBox {
  const margin = 0.04;
  const wFrac = 0.18;
  let hFrac = wFrac; // 探不到比例→方形小窗兜底
  if (logoW > 0 && logoH > 0 && canvasW > 0 && canvasH > 0) {
    hFrac = wFrac * (canvasW / canvasH) * (logoH / logoW);
    hFrac = Math.min(0.4, Math.max(0.04, hFrac));
  }
  return { x: Math.min(1 - wFrac, Math.max(0, 1 - margin - wFrac)), y: margin, w: wFrac, h: hFrac };
}

/**
 * 画中画（视频 / 图片）新叠上来时的**缺省叠加框**（归一 0..1·锚右上角·按素材真实像素比例定形，绝不把画面压扁变形）：
 *   用户 2026-07-17：画中画默认就该是素材本身的宽高比，用户没手动改比例时系统绝不擅自拉伸致视频/图片变形。
 *   做法＝把素材原始像素比例**等比装进**一个「不超过画布 40%×40%」的边界框：横片受宽限、竖片受高限——都不喧宾夺主，且框比例＝素材比例，
 *   故预览（object-fit:contain）与导出（scale:force_original_aspect_ratio=decrease）把画面等比装进这框时恰好铺满、既不变形也不留边（所见即所得）。
 * 探不到素材比例（matW/matH 缺或非正·或画布非法）→ 退回老的方形小窗 DEFAULT_PIP_BOX（仍可手动拖·且等比装框会把它装成不变形的信箱式，绝不拉伸）。
 * 纯函数·只读入参不改：所有轴都夹进合法区间（与 resolveOverlayBox 同口径 x/y∈[0,1]、w/h∈[0.02,1]），绝不产越界框。
 */
export function pipDefaultBox(matW: number, matH: number, canvasW: number, canvasH: number): OverlayBox {
  const margin = 0.04;
  const maxFrac = 0.4; // 画中画默认最多占画布四成（长边方向）·小窗不压主画面
  if (!(matW > 0) || !(matH > 0) || !(canvasW > 0) || !(canvasH > 0)) {
    return { ...DEFAULT_PIP_BOX }; // 探不到素材比例→老的方形小窗兜底（预览/导出等比装框仍不会变形）
  }
  // 素材真实像素等比缩到「画布 maxFrac×maxFrac」的边界框内（取较紧的那条边定缩放系数），再换算成占画布的归一宽/高——框比例＝素材比例
  const scale = Math.min((maxFrac * canvasW) / matW, (maxFrac * canvasH) / matH);
  const wFrac = Math.min(1, Math.max(0.02, (matW * scale) / canvasW));
  const hFrac = Math.min(1, Math.max(0.02, (matH * scale) / canvasH));
  return { x: Math.min(1 - wFrac, Math.max(0, 1 - margin - wFrac)), y: margin, w: wFrac, h: hFrac };
}

/**
 * 摄像头小窗的出厂默认框（用户 2026-07-21「默认圆形+玻璃边框并且在上方居中」·同日微调「稍微再大一些、位置再往下一点点」）：
 * 上方居中 + **像素正方形**（配「圆形」外形时才是正圆·竖版画布上归一 w≠h）——宽占画布 wFrac、顶边留 topFrac。
 * 纯函数·所有轴夹进合法区间（与 resolveOverlayBox 同口径）；画布非法→居中方形小窗兜底。
 */
export function pipTopCenterBox(canvasW: number, canvasH: number, wFrac = 0.3, topFrac = 0.1): OverlayBox {
  if (!(canvasW > 0) || !(canvasH > 0)) return { x: 0.375, y: topFrac, w: wFrac, h: wFrac };
  const w = Math.min(1, Math.max(0.02, wFrac));
  const h = Math.min(1, Math.max(0.02, (w * canvasW) / canvasH)); // 归一高＝像素与宽相等（正圆的前提）
  return { x: Math.min(1 - w, Math.max(0, (1 - w) / 2)), y: Math.min(1 - h, Math.max(0, topFrac)), w, h };
}

/**
 * 底轨（主视频）没设过框、要在预览里**直接拖动/缩放**时的起始框＝把素材原始像素比例「等比装满整块画布」得到的**信箱框**（横片上下留黑、竖片左右留黑·框比例＝素材比例·居中）：
 *   用户 2026-07-17：竖版画布放横版录屏时，主视频要能像画中画一样在预览里拖动、缩放，且「没手动改比例时绝不把画面压扁变形」。
 *   底轨一旦设了显式框，导出/预览就走「scale=框宽:框高 拉伸填满框」——**框比例＝素材比例时这一拉伸恰好不变形**（信箱区就是原画面），故首次拖动就从这只「与当前信箱观感一模一样」的框起算，
 *   拖动只平移、拖角才改大小/比例，全程所见即所得且默认不变形。与导出 _keep_box→scale=bw:bh,pad=color=black 逐像素对齐。
 * 探不到素材/画布尺寸（任一非正）→ 退铺满画布 FULL_CANVAS_BOX（老兜底·仍可拖，只是尺寸未知那一拖可能拉伸）。纯函数只读入参、所有轴夹进合法区间（x/y∈[0,1]、w/h∈[0.02,1]）。
 */
export function baseFitBox(matW: number, matH: number, canvasW: number, canvasH: number): OverlayBox {
  if (!(matW > 0) || !(matH > 0) || !(canvasW > 0) || !(canvasH > 0)) return { ...FULL_CANVAS_BOX };
  const scale = Math.min(canvasW / matW, canvasH / matH); // 等比装进整块画布（取较紧那条边）
  const w = Math.min(1, Math.max(0.02, (matW * scale) / canvasW));
  const h = Math.min(1, Math.max(0.02, (matH * scale) / canvasH));
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h }; // 居中信箱（与 object-fit:contain 的可视矩形重合）
}

/**
 * 把一只已存在的画面框「恢复成素材原始的宽高比例」（选中画中画/主视频后按 Shift 或点「恢复原始比例」·用户 2026-07-17「按住 shift 恢复原始尺寸比例」）：
 *   保持当前框**中心不动**，按素材真实像素比例把框收进当前框范围内（当前偏宽→缩宽贴合、当前偏高→缩高贴合），
 *   得到一只「比例＝素材比例、仍在原位附近、绝不超出当前框」的新框——所见即所得地取消之前的自由拉伸变形、回到不压扁。
 *   目标 w:h 在归一画布坐标下＝素材像素比例换算到画布比例：(matW/matH)*(canvasH/canvasW)（因为框的 w/h 是占画布宽/高的比例，像素观感还要乘画布自身的宽高比）。
 * 探不到素材/画布尺寸（任一非正）→ 原样返回（无从判断比例就不动·绝不乱缩）。纯函数只读入参、结果轴夹进合法区间（w/h∈[MIN_BOX_SIZE, MAX_BOX_SCALE]＝放大过的框恢复比例后仍是放大的·x/y 交由 setClipBox 再收口）。
 */
export function restoreBoxAspect(box: OverlayBox, matW: number, matH: number, canvasW: number, canvasH: number): OverlayBox {
  if (!(matW > 0) || !(matH > 0) || !(canvasW > 0) || !(canvasH > 0)) return { ...box };
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2; // 当前框中心（恢复后仍绕它居中）
  const targetWH = (matW / matH) * (canvasH / canvasW); // 目标 w:h（归一画布坐标·＝素材原始比例）
  let w = box.w, h = box.h;
  if (box.w / box.h > targetWH) w = box.h * targetWH; // 当前偏宽→按高定宽（收窄到原始比例）
  else h = box.w / targetWH;                          // 当前偏高（或正好）→按宽定高
  w = Math.min(MAX_BOX_SCALE, Math.max(MIN_BOX_SIZE, w)); // 保留放大后的尺寸（放大过的框恢复比例后仍是放大的·只把比例掰回素材原始比例·不缩回画布内）
  h = Math.min(MAX_BOX_SCALE, Math.max(MIN_BOX_SIZE, h));
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/**
 * 把 RGBA 图像四周「与边界相连的近黑实底」抠成透明（智能海报 LOGO 去黑底·用户 2026-07-17「LOGO 透明背景」）：
 *   LOGO 常是「黑底 + 图形」的位图，直接当画中画叠在视频上会显出一块黑方框。这里从四条边界的近黑像素做连通域漫延（洪水填充），
 *   只清掉「与边界相连的那一整片黑背景」——LOGO 笔画**内部**的黑不与边界相连，故完整保留（绝不把 LOGO 自己的黑吃掉）。
 * 先自检四角：四角需都近黑且不透明，才认定确有黑底、才动手；四角有一处不近黑 / 已透明（本就没黑底）→ 一个像素都不改、返回 0
 *   （诚实不误伤白底/彩底/已透明的 LOGO：不是黑底就原样不动）。
 * 原地改传入 data 的 alpha 通道，返回被清成透明（含羽化环）的像素数；除按约定改传入的 data 外无其它副作用，故可在无头/单测里直接验。
 * @param data  RGBA 连续字节（长度需 ≥ width*height*4·如 canvas ImageData.data）
 * @param width/height 像素宽高
 * @param opts.near 判「近黑」的最大亮度（0..255·默认 40）；opts.feather 边缘羽化带宽（默认 24·让抠像边缘柔和不生硬·白底彩底本就够不着这带宽故不受影响）
 */
export function keyOutDarkBackground(
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
  opts?: { near?: number; feather?: number },
): number {
  const w = Math.floor(width), h = Math.floor(height);
  if (!(w > 0) || !(h > 0) || data.length < w * h * 4) return 0;
  const near = opts?.near ?? 40;
  const feather = Math.max(0, opts?.feather ?? 24);
  const lum = (i: number) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  // 自检四角：确有「近黑且不透明」的实底才抠，否则本就没黑底、一个都不动（白底/彩底/已透明的 LOGO 原样返回）。
  const corners = [0, (w - 1) * 4, (h - 1) * w * 4, ((h - 1) * w + (w - 1)) * 4];
  for (const ci of corners) {
    if (data[ci + 3] < 8) return 0; // 四角已透明＝本就没黑底
    if (lum(ci) > near) return 0; // 四角有一处不近黑＝不是黑底，别误伤
  }
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  let cleared = 0;
  const visit = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const p = y * w + x;
    if (seen[p]) return;
    const i = p * 4;
    const l = lum(i);
    if (l <= near) {
      // 纯背景：全透明，并继续往里漫延（把整片相连的黑底都吃掉）。
      seen[p] = 1;
      if (data[i + 3] !== 0) { data[i + 3] = 0; cleared++; }
      stack.push(p);
    } else if (l <= near + feather) {
      // 边缘羽化环：给部分透明让边界柔和·但不再往里漫延（免顺着暗渐变漏进 LOGO 主体）。
      seen[p] = 1;
      const a = Math.round((255 * (l - near)) / (feather || 1));
      if (a < data[i + 3]) { data[i + 3] = a; cleared++; }
    }
    // l > near+feather：到 LOGO 主体了，既不清也不漫延（原样保留）。
  };
  for (let x = 0; x < w; x++) { visit(x, 0); visit(x, h - 1); }
  for (let y = 0; y < h; y++) { visit(0, y); visit(w - 1, y); }
  while (stack.length) {
    const p = stack.pop() as number;
    const x = p % w, y = (p - x) / w;
    visit(x + 1, y); visit(x - 1, y); visit(x, y + 1); visit(x, y - 1);
  }
  return cleared;
}

/**
 * 改某视频片段的画面框（预览里拖拽改位/缩放·主流剪辑式所见即所得）：底轨（主视频）与叠加层（画中画）共用——部分改（patch 只带要改的轴、其余轴维持原值）。
 * 起点取 resolveClipBox(project, clip)（干净合法基底·底轨没拖过从铺满画布起、叠加层从其现框起）→ 并入 patch → 收口成合法框：
 *   w/h 夹到 [MIN_BOX_SIZE, MAX_BOX_SCALE]（至少留一点面积·至多放大到画布 8 倍＝拖角放大超出画布看局部细节·用户 2026-07-18）；x/y 走 clampBoxPos（没放大＝留在画布内·放大了＝平移选看局部且盖满画布）。
 * 纯不可变、返回新项目（撑撤销/重做）；找不到该 id 原样返回同引用（绝不抛）。写进去的框恒在 resolveOverlayBox 的合法域内，读回不变（预览/导出同一口径·所见即所得）。**零回归**：不放大（w/h≤1）时与旧口径完全一致。
 */
export function setClipBox(project: Project, clipId: string, patch: Partial<OverlayBox>): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const cur = resolveClipBox(project, loc.clip); // 底轨没拖过＝从「铺满画布」起改（首次拖角就从整幅缩进）；叠加层/已设过框＝从其现框起改
  const pick = (v: unknown, dflt: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : dflt);
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  const w = clamp(pick(patch.w, cur.w), MIN_BOX_SIZE, MAX_BOX_SCALE);
  const h = clamp(pick(patch.h, cur.h), MIN_BOX_SIZE, MAX_BOX_SCALE);
  const box: OverlayBox = { x: clampBoxPos(pick(patch.x, cur.x), w), y: clampBoxPos(pick(patch.y, cur.y), h), w, h };
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, box } : c));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 整条效果链写回片段（替换式·深拷贝）：供「套用到全部段」把选中段的效果链整组复制给同轨其他段——段与段绝不共享同一份效果对象
 * （避免改一处牵连另一处）。空数组＝摘光（连 effects 字段一起去掉·与 removeClipEffect 摘光同口径）。纯不可变；找不到片段原样返回。
 */
export function setClipEffects(project: Project, clipId: string, effects: ClipEffect[]): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const cloned = (effects || []).map((e) => (e.params ? { type: e.type, params: { ...e.params } } : { type: e.type }));
  const clips = loc.track.clips.map((c) => (c.id === clipId ? (cloned.length ? { ...c, effects: cloned } : stripEffects(c)) : c));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 「套用到全部段」（用户 2026-07-22：改名自「套用到全部同素材段」·并扩到效果链）：
 * 把选中片段的**画面框（位置/大小）＋效果链（美化衬底/淡入淡出/锐化/变速等）**复制给**同一轨道上的所有其他片段**——
 * 摄像头切成 6 段、拖好第 3 段并挂了美化衬底，点一下 6 段同框同效果。
 *   · 只动同一条轨道上的其他段：选中段本身不动、别的轨道分毫不碰；
 *   · 效果链整组替换（深拷贝·绝不共享对象）：目标段原来挂的效果被选中段的整组取代（统一＝以选中段为准）；
 *   · 框与效果都一致的段跳过不重复写（changed 如实报「另外 N 段跟进了」·全已一致＝0）；
 *   · 每段写回框仍走 setClipBox 的合法域收口（自动夹取·拖不出画布外）——与手动逐段拖拽同一口径。
 * 纯不可变、一次返回新项目（**一步撤销**即整体还原）；查无该片段原样返回。
 */
export function applyLookToTrackClips(project: Project, clipId: string): { project: Project; changed: number } {
  const loc = findClip(project, clipId);
  if (!loc) return { project, changed: 0 };
  const box = resolveClipBox(project, loc.clip);
  const effs = clipEffects(loc.clip);
  const effsKey = JSON.stringify(effs);
  let next = project;
  let changed = 0;
  for (const c of loc.track.clips) {
    if (c.id === clipId) continue;
    const cur = resolveClipBox(next, c);
    const sameBox = Math.abs(cur.x - box.x) < 1e-9 && Math.abs(cur.y - box.y) < 1e-9 && Math.abs(cur.w - box.w) < 1e-9 && Math.abs(cur.h - box.h) < 1e-9;
    const sameEffs = JSON.stringify(clipEffects(c)) === effsKey;
    if (sameBox && sameEffs) continue; // 框与效果都已一致·不重复写
    if (!sameBox) next = setClipBox(next, c.id, box);
    if (!sameEffs) next = setClipEffects(next, c.id, effs);
    changed++;
  }
  return { project: next, changed };
}

/**
 * 改某画中画片段的**旋转角度**（度·属性面板拉滑块/填数字·主流剪辑式所见即所得）：夹到一整圈内 [-360,360]。
 * 纯不可变、返回新项目（撑撤销/重做）；找不到该 id 原样返回同引用（绝不抛）。写进去的角度恒在 resolveClipRotate 的合法域内，读回不变（预览/导出同一口径）。
 */
export function setClipRotate(project: Project, clipId: string, deg: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const rotate = typeof deg === 'number' && Number.isFinite(deg) ? Math.min(360, Math.max(-360, deg)) : 0;
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, rotate } : c));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 改某画中画片段的**不透明度**（0..1·属性面板拉滑块/填数字·主流剪辑式所见即所得）：夹到 [0,1]。
 * 纯不可变、返回新项目（撑撤销/重做）；找不到该 id 原样返回同引用（绝不抛）。非有限数一律当**全不透明 1**（绝不静默把画中画整层变隐形）。
 */
export function setClipOpacity(project: Project, clipId: string, value: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const opacity = typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, opacity } : c));
  return withClips(project, loc.trackIndex, clips);
}

/** 画中画外形（用户 2026-07-20「右侧增加圆角、圆形按钮」）：rounded＝圆角矩形 / circle＝圆形（圆形头像式解说）；缺省＝矩形（零回归）。 */
export type ClipShape = 'rounded' | 'circle';

/** 画中画边框（用户 2026-07-20「加一个流动玻璃质感的边框」）：'glass'＝玻璃质感边框（预览流动发光·导出烧同节奏呼吸亮边）；缺省＝无边框（零回归）。 */
export type ClipBorder = 'glass';

/** 读某片段的边框（缺省无边框＝undefined·旧工程/旧快照零回归）。纯读不改。 */
export function clipBorder(clip: Clip): ClipBorder | undefined {
  const b = (clip as { border?: unknown }).border;
  return b === 'glass' ? 'glass' : undefined;
}

/** 改某画中画片段的边框（'glass' 上玻璃边框 / undefined 摘掉）：预览流动发光即时体现、导出烧磨砂玻璃边（所见即所得）。纯不可变、可撤销；摘掉时连字段一起去掉。 */
export function setClipBorder(project: Project, clipId: string, border: ClipBorder | undefined): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const clips = loc.track.clips.map((c) => {
    if (c.id !== clipId) return c;
    if (border === 'glass') return { ...c, border } as Clip;
    const next = { ...c } as Clip & { border?: unknown };
    delete next.border;
    return next;
  });
  return withClips(project, loc.trackIndex, clips);
}

/** 读某片段的外形（缺省矩形＝undefined·旧工程/旧快照零回归）。纯读不改。 */
export function clipShape(clip: Clip): ClipShape | undefined {
  const s = (clip as { shape?: unknown }).shape;
  return s === 'rounded' || s === 'circle' ? s : undefined;
}

/**
 * 改某画中画片段的外形（圆角矩形 / 圆形 / 传 undefined 回矩形）：预览按 border-radius 即时体现、导出由引擎 geq 透明遮罩真烧（所见即所得）。
 * 纯不可变、返回新项目（撑撤销/重做）；找不到该 id 原样返回同引用（绝不抛）；回矩形时连 shape 字段一起去掉（保持旧工程 JSON 口径）。
 */
export function setClipShape(project: Project, clipId: string, shape: ClipShape | undefined): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const clips = loc.track.clips.map((c) => {
    if (c.id !== clipId) return c;
    if (shape === 'rounded' || shape === 'circle') return { ...c, shape } as Clip;
    const next = { ...c } as Clip & { shape?: unknown };
    delete next.shape;
    return next;
  });
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 这段片段是不是「画中画（叠加层）」＝落在第 2、3… 条视频轨上。
 *   第一条视频轨＝底轨（铺满画布·无叠加框可言）、其余视频轨＝叠加层（画中画小窗）——与 timelineExportPlanComposite /
 *   overlayFramesAt 同一套「首条视频轨为底轨」的划分（同一判定只留一处·面板/预览/导出绝不各判各的）。
 *   只有画中画片段才谈「位置 / 大小」（底轨片段铺满整块画布·摆位置没意义）——属性面板据它决定显不显这组控件。
 *   查无该片段、或它不在视频轨上（音频 / 字幕 / 贴纸轨）→ false。纯函数不改原项目。
 */
export function isOverlayClip(project: Project, clipId: string): boolean {
  const loc = findClip(project, clipId);
  if (!loc || loc.track.kind !== 'video') return false;
  const videoTracks = project.tracks.filter((t) => t.kind === 'video');
  return videoTracks.indexOf(loc.track) >= 1; // 第 2 条视频轨及以后＝叠加层
}

/** 这段片段是不是「底轨（主视频）」＝落在**第一条视频轨**上（与 isOverlayClip 互补·同一套「首条视频轨为底轨」的划分）。
 *  底轨也能像画中画一样拖动缩放（W6）——预览/属性面板据它判「这是底轨、也给它位置/大小控件与拖拽把手」。查无该片段、或不在视频轨上→false。纯函数不改原项目。 */
export function isBaseVideoClip(project: Project, clipId: string): boolean {
  const loc = findClip(project, clipId);
  if (!loc || loc.track.kind !== 'video') return false;
  const videoTracks = project.tracks.filter((t) => t.kind === 'video');
  return videoTracks.indexOf(loc.track) === 0; // 第一条视频轨＝底轨
}

/** 一个叠加层（画中画）导出条目：与引擎 _overlay_parts / 后端 parseOverlays 同一套字段。
 *  source＝取自第几个素材（0基·索引进 materialIds）·s/e＝素材内起止秒·t＝在**成片时间轴**上何时出现（output time·非素材内时间）·x/y/w/h＝画布归一框。
 *  rotate＝整体旋转角度（度·可选·缺省 0＝不转）·opacity＝整体不透明度（0..1·可选·缺省 1＝全不透明）·crop＝源图裁剪框（{x,y,w,h}·相对素材本身 0..1·可选·缺省/满幅＝不裁）——只在**真设过（非缺省）**时才带·零回归。 */
export interface ExportOverlayItem {
  source: number;
  s: number;
  e: number;
  t: number;
  x: number;
  y: number;
  w: number;
  h: number;
  rotate?: number;
  opacity?: number;
  crop?: OverlayBox;
  /** 画中画外形（圆角矩形 rounded / 圆形 circle·用户 2026-07-20）；缺省矩形＝不带这字段（与旧计划逐字节一致·零回归）。 */
  shape?: string;
  /** 画中画边框（'glass'＝磨砂玻璃质感边框·用户 2026-07-20）；缺省无边框＝不带这字段（与旧计划逐字节一致·零回归）。 */
  border?: string;
  /** 叠加层效果（'mute'＝原声不混进成片；'beautify'＝小窗级美化衬底；'sharpen'＝锐化增清；'fade'＝首尾淡入淡出·用户 2026-07-23 画中画也要真生效）；没挂就不带这字段（与旧计划逐字节一致·零回归）。 */
  effects?: string[];
  /** 变速倍率（>0·只在挂了变速（非 1）时才带·与 rotate/opacity 同一「真设过才带」口径）：该层素材区间按倍率缩放（s/e 已按 rate 展宽到素材真实跨度）。 */
  rate?: number;
}

/** 一条纯音频轨（字幕配音/配乐等·无画面·只贡献声音）导出条目：与引擎 build_composite_filter / 后端 parseAudios 同一套四元字段。
 *  source＝取自第几个素材（0基·索引进 materialIds）·s/e＝素材内起止秒·t＝在**成片时间轴**上何时出现（output time·配音对齐它那句字幕的出现时刻）。
 *  rate＝变速倍率（可选·真设过变速才带）：素材区间按倍率展宽（s/e 已按 rate 展到素材真实跨度·引擎 atempo 缩回）。
 *  fade＝首尾淡入淡出（可选·真挂了才带·与叠加层同口径）：引擎 afade 声音同步淡（预览音量同步淡·所见即所得）。 */
export interface ExportAudioItem {
  source: number;
  s: number;
  e: number;
  t: number;
  rate?: number;
  fade?: boolean;
}

/** 画中画合成导出计划：底轨顺拼段 + 叠加层清单 + 纯音频轨清单，三者共用同一份 materialIds（导出时各素材字节按此顺序拼接）。 */
export interface ExportPlanComposite {
  /** 用到的不同素材 id（首次出现的先后为序·底轨先、叠加层次、纯音频轨后）——导出时各素材字节按此顺序拼接，segments 的「素材序号」与 overlays/audios 的 source 都索引它。 */
  materialIds: string[];
  /** 底轨段：[素材序号, 素材内入点, 素材内出点, 效果?]（与 timelineExportPlanMulti 同一口径）。 */
  segments: ExportSegmentMulti[];
  /** 叠加层清单（画中画）：每条 {source,s,e,t,x,y,w,h}。空＝没有叠加层。 */
  overlays: ExportOverlayItem[];
  /** 纯音频轨清单（字幕配音/配乐·无画面）：每条 {source,s,e,t}。空＝没有独立音频轨。上层据 overlays.length+audios.length 决定是否走合成路（都空＝回落多素材/单素材路·零回归）。 */
  audios: ExportAudioItem[];
  /** 底轨开头空档秒数（底轨第一段 start>0·如智能封面让全轨后移 1 秒）：成片开头必须补这段空白（封面叠在上面），
   *  缺省 0＝底轨从 0 开始（零回归）。没它引擎会从第 0 秒直接拼底轨、开头空白被压掉（叠加层与封面/LOGO 叠在第 0 秒·用户 2026-07-22 真机坑）。 */
  leadGapS: number;
}

/** 内部：底轨某段在「时间线（editor）」与「成片（output·空档压掉后）」两套时间轴上的对应区间。用于把叠加层的时间线起点映射到成片时间轴。
 *  rate＝该段变速倍率（段内映射要除它；缺省 1·恒等）。 */
interface BaseSpan { es: number; ee: number; os: number; oe: number; rate?: number; }

/** 把「时间线绝对秒 t」映射到「成片时间轴秒」：底轨导出时空档被压掉、各段顺次拼接，故成片时间 ≠ 时间线时间。
 *  落在某段内→按段内偏移**除以该段变速倍率**线性映射（2× 段里编辑器第 5 秒＝成片第 2.5 秒；来回循环段取正放第一遍的落点）；
 *  落在空档里→贴到下一段在成片里的起点（空档压没了）；落在末段之后→贴到成片结尾。底轨为空→0。
 *  底轨无空档且从 0 开始的常见情形下，成片时间＝时间线时间（映射恒等·叠加层就落在你摆的位置）。 */
function mapEditorTimeToOutput(spans: readonly BaseSpan[], t: number): number {
  if (spans.length === 0) return 0;
  for (const sp of spans) {
    if (t < sp.es) return sp.os; // 在此段之前（含首段前的空白、段间空档）→贴到此段在成片里的起点
    if (t <= sp.ee) return sp.os + (t - sp.es) / (sp.rate || 1); // 段内偏移按倍率折算（★2026-09-12 ②：不除rate段内全错）
  }
  return spans[spans.length - 1].oe; // 在末段之后→贴到成片结尾
}

/**
 * 「按时间线导出成片·画中画合成版」计划纯函数：把**第一条视频轨**当底轨（与 timelineExportSegments/timelineExportPlanMulti/canExport 同一底轨·零回归），
 * 其余视频轨（第 2、3… 条）当叠加层（画中画）逐层叠到底轨上。底轨段与叠加层共用同一份 materialIds（底轨素材先登记、叠加层素材后补，序号紧凑连续）。
 *
 * 底轨段：与 timelineExportPlanMulti 同一套顺拼口径（按起点排序·源内区间 [inPoint,inPoint+duration]·时长<=0 丢·挂效果随行），同时算出「时间线→成片」时间映射。
 * 叠加层：按轨序自下而上（第 2 轨先叠＝更下层、末轨最后叠＝最顶层，与引擎 build_overlay_chain「后叠者在上」对齐），每条片段映射成
 *   {source, s=inPoint, e=inPoint+duration, t=该片段时间线起点映射到成片时间轴, x/y/w/h=该片段叠加框（没拖过＝缺省右上角小窗）}；时长<=0 的丢。
 *
 * 纯音频轨（字幕一键配音、配乐等·kind==='audio' 的轨道）：每条片段映射成 {source, s=inPoint, e=inPoint+duration, t=该片段时间线起点映射到成片时间轴}，
 *   与叠加层共用同一份 materialIds（音频素材排在底轨、叠加层之后）；导出时后端/引擎按同一套 adelay(延迟到 t)+amix 把它混进成片音轨（字幕配音导出真听得见·声画对齐它那句字幕）。
 *
 * 用途：上层据 overlays.length + audios.length 决定走哪条导出路——都为 0（无叠加层、无独立音频轨）回落到多素材/单素材路（零回归）；任一 >=1 走画中画合成路（底轨 + 叠加层 + 配音一起交后端）。
 * 诚实边界 v1：叠加层只叠视频轨、音频轨只混声不出画（贴纸/字幕轨不在此列·各有专路）；叠加框缺省右上角小窗、之后可在预览里拖窗体改位/拖四角缩放（REQ 4e·已接通·setClipBox 写回 clip.box），画中画整体旋转/不透明度也已接通（setClipRotate/setClipOpacity 写回·预览 CSS + 导出引擎滤镜同口径·所见即所得）。
 * 无视频轨/空项目返回空计划（materialIds/segments/overlays/audios 皆空），上层据此如实告知「没有可导出的片段」。
 */
export function timelineExportPlanComposite(project: Project): ExportPlanComposite {
  const videoTracks = project.tracks.filter((t) => t.kind === 'video');
  if (videoTracks.length === 0) return { materialIds: [], segments: [], overlays: [], audios: [], leadGapS: 0 };
  const baseTrack = videoTracks[0]; // 底轨＝第一条视频轨（与既有导出/canExport 同一底轨·单视频轨时无叠加层→与 timelineExportPlanMulti 结果逐字一致·零回归）
  const overlayTracks = videoTracks.slice(1); // 第 2、3… 条视频轨＝叠加层（画中画）；addTrack 追加到末尾，故新加的叠加轨天然排在底轨之后

  const materialIds: string[] = [];
  const indexOf = new Map<string, number>();
  const sourceOf = (materialId: string): number => {
    let idx = indexOf.get(materialId);
    if (idx === undefined) {
      idx = materialIds.length;
      indexOf.set(materialId, idx);
      materialIds.push(materialId);
    }
    return idx;
  };

  // —— 底轨：与 timelineExportPlanMulti 同一套顺拼口径，并顺手算出「时间线→成片」时间映射所需的段区间 ——
  const spans: BaseSpan[] = [];
  const segments: ExportSegmentMulti[] = [];
  // 底轨开头空档（第一段 start>0·如智能封面全轨后移 1 秒）：成片开头必须补这段空白（封面叠在上面）——
  //   给映射 spans 垫一段「空档恒等区」（叠加层/配音/字幕的时间线与成片时间轴 1:1 对齐），并把空档秒数交后端补黑场段。
  const sortedBase = baseTrack.clips.slice().sort((a, b) => a.start - b.start);
  const leadGapS = sortedBase.length && sortedBase[0].start > EPS ? sortedBase[0].start : 0;
  let outCursor = 0;
  if (leadGapS > 0) {
    spans.push({ es: 0, ee: leadGapS, os: 0, oe: leadGapS });
    outCursor = leadGapS;
  }
  for (const c of sortedBase) {
    const s = c.inPoint;
    const e = c.inPoint + c.duration;
    if (e - s <= EPS) continue; // 切不出东西的段丢掉（与多素材版同口径）
    const idx = sourceOf(c.materialId);
    const effs = clipEffects(c);
    // 底轨这段被拖成画中画框（W6·显式设过 box）→ 五元带上归一框（第 4 位效果链占位·可空数组），导出真按此框拉进画面、四周留黑；
    //   没拖过（绝大多数既有工程）→ 三/四元原样（铺满画布·与老导出一字不差·零回归）。
    const box = hasExplicitClipBox(c) ? resolveOverlayBox(c) : null;
    if (box) segments.push([idx, s, e, effs, box]);
    else if (effs.length) segments.push([idx, s, e, effs]);
    else segments.push([idx, s, e]);
    // ★Studio 审查发现②（2026-09-12 深读剪辑内核·高危）：映射的输出侧必须按**输出时长**推进——
    //   变速压缩、来回循环翻倍、定格多停都算在内（与字幕映射（本文件 exportSubtitleCues）和引擎 _seg_output_duration
    //   同一条公式，分毫不差）。原先按 c.duration 原值累计：底轨任一段挂变速，其后所有画中画/配音在成片里整体错位
    //   （预览与字幕都是对的，唯独这条映射错——「所见即所得、导出一模一样」不成立）。
    const outDur = clipOutputDuration(c);
    spans.push({ es: c.start, ee: c.start + c.duration, os: outCursor, oe: outCursor + outDur, rate: clipSpeedRate(c) });
    outCursor += outDur;
  }

  // —— 叠加层：按轨序（第 2 轨→末轨）依次收，让末轨最后叠＝画在最顶层（与引擎 build_overlay_chain 后叠者在上一致）——
  const overlays: ExportOverlayItem[] = [];
  for (const ot of overlayTracks) {
    for (const c of ot.clips.slice().sort((a, b) => a.start - b.start)) {
      const rate = clipSpeedRate(c); // 变速倍率（缺省 1）：素材区间要按倍率展宽到真实跨度（快进多取、慢放少取），导出按倍率缩放回这段时长
      const s = c.inPoint;
      const e = c.inPoint + c.duration * rate;
      if (e - s <= EPS) continue; // 切不出东西的叠加段丢掉
      const source = sourceOf(c.materialId);
      const t = mapEditorTimeToOutput(spans, c.start);
      const box = resolveOverlayBox(c);
      const ov: ExportOverlayItem = { source, s, e, t, x: box.x, y: box.y, w: box.w, h: box.h };
      if (Math.abs(rate - 1) > 1e-6) ov.rate = rate; // 真设过变速才带（缺省 1＝零回归）
      // 旋转/不透明度/源图裁剪：只在**真设过（非缺省）**时才带上——没设的叠加层导出计划逐字节维持八元字段（与引擎/后端同口径·零回归）
      const rotate = resolveClipRotate(c);
      if (Math.abs(rotate) > 1e-6) ov.rotate = rotate;
      const opacity = resolveClipOpacity(c);
      if (opacity < 1 - 1e-6) ov.opacity = opacity;
      const crop = resolveCrop(c);
      if (crop) ov.crop = crop; // 真裁过（非满幅）才带 crop·引擎据此在装框前先 crop 出选中矩形（所见即所得）
      // 挂了「去掉声音」的叠加层：导出时不把它的原声混进成片（生成视频自动去声也走这条·用户 2026-07-19）；预览早已同款静音（所见即所得）
      // 挂了「美化衬底」的叠加层：导出时把这个小窗自己裱进柔和衬底（内容缩进、框内垫深色衬底·用户 2026-07-22「选中画中画点美化衬底要生效」）
      // 挂了「锐化增清 / 首尾淡入淡出」的叠加层：导出时对这个小窗真锐化/真淡入淡出（用户 2026-07-23 画中画效果也要所见即所得）
      const ovEffs: string[] = [];
      if (hasClipEffect(c, 'mute')) ovEffs.push('mute');
      if (hasClipEffect(c, 'beautify')) ovEffs.push('beautify');
      if (hasClipEffect(c, 'sharpen')) ovEffs.push('sharpen');
      if (hasClipEffect(c, 'fade')) ovEffs.push('fade');
      if (ovEffs.length) ov.effects = ovEffs;
      // 画中画外形（圆角矩形/圆形·用户 2026-07-20）：真设过才带 shape（缺省矩形不带·零回归）
      const shp = clipShape(c);
      if (shp) ov.shape = shp;
      // 画中画边框（玻璃质感·用户 2026-07-20）：真设过才带 border（缺省无边框不带·零回归）
      if (clipBorder(c)) ov.border = clipBorder(c);
      overlays.push(ov);
    }
  }

  // —— 纯音频轨（字幕配音/配乐·无画面只混声）：每条片段落到成片时间轴出现时刻 t，与叠加层共用同一份 materialIds（音频素材排在底轨/叠加层之后）——
  const audios: ExportAudioItem[] = [];
  for (const at of project.tracks.filter((t) => t.kind === 'audio')) {
    for (const c of at.clips.slice().sort((a, b) => a.start - b.start)) {
      const rate = clipSpeedRate(c); // 变速倍率：素材区间按倍率展宽（与叠加层同口径）
      const s = c.inPoint;
      const e = c.inPoint + c.duration * rate;
      if (e - s <= EPS) continue; // 切不出实长的配音/配乐丢掉（绝不混一段空声）
      const source = sourceOf(c.materialId);
      const t = mapEditorTimeToOutput(spans, c.start);
      const au: ExportAudioItem = { source, s, e, t };
      if (Math.abs(rate - 1) > 1e-6) au.rate = rate;
      if (hasClipEffect(c, 'fade')) au.fade = true; // 首尾淡入淡出随行（引擎 afade·预览音量同步淡）
      audios.push(au);
    }
  }

  return { materialIds, segments, overlays, audios, leadGapS };
}

/**
 * 从「导出用到的素材顺序（timelineExportPlanComposite 产出的 materialIds）」+「素材库」标出哪些**源下标是静态图**（Material.kind==='image'）。
 * 为什么单开一个纯函数、不塞进导出计划里：导出计划只认 project（不含素材库，故不知道每条素材是视频还是图），而「是不是图」的权威只在素材库那条 kind 上——
 *   同一份 materialIds 的顺序两处共用（计划产出、这里消费），绝不各存一份。
 * 这些下标交给后端/引擎后，会被 `-loop 1 -t <时长>` 循环成一段定长视频流当画中画叠上（静图没有「时长」概念·不能像视频那样探测时长，故必须显式告知它是图）。
 * 纯函数·只读不改：materialIds 里查无对应素材、或该素材不是图→跳过（宁可不标·绝不把一条视频误标成图去做无谓循环）。空素材库→[]（零回归·全按视频处理）。
 */
export function imageSourcesOf(materialIds: readonly string[], materials: readonly Material[]): number[] {
  const out: number[] = [];
  materialIds.forEach((id, i) => {
    const m = findMaterialById(materials, id);
    if (m && m.kind === 'image') out.push(i);
  });
  return out;
}

/**
 * 这条素材是否**只能作画中画叠加层、绝不能占主画面（底轨＝第一条视频轨）**：
 *   静态图（image）＝是——主预览是一个 <video> 元素：它既解不了静图（PNG/JPG 喂给 <video> 会整块显黑），
 *     又要靠它 timeupdate 驱动播放时钟（静图没有内建时钟，落到主轨会连播放一起卡住·播放头不再走）。
 *     故图片一律只作画中画（叠加轨用 <img> 正确渲染·与「一键配图 / 品牌 LOGO」同一条「图片即叠加」的路子）。
 *   视频（video）＝否（可作主画面）；纯音频（audio）＝否（它落音频轨、根本不碰视频轨，与「叠加与否」无关）。
 * 纯谓词——剪辑器 appendMaterialToTimeline / appendMaterialAsOverlay 共用这一处判定，绝不各处各写（同一逻辑只留一处）。
 */
export function materialMustOverlay(kind: MaterialKind): boolean {
  return kind === 'image';
}

/** 先按 MIME、再按扩展名把一个文件粗判成 视频 / 图片 / 音频（用户 2026-07-18：不论什么格式都要能识别）。
 *   MIME 缺失或不规范（.mkv/.rmvb/.heic/.flac 等常无 type）时退回扩展名；两者都认不出→'unknown'（交给探测兜底）。
 *   参数只需 {name, type?}——真实 File 天然满足、也便于离线单测直接喂普通对象验证「各种格式都认得对」。
 *   纯谓词、无 DOM 依赖——剪辑器 detectMediaKindAndMeta 的第一步粗判走这一处（同一逻辑只留一处、可离线门禁执行）。 */
export function classifyMediaFile(file: { name: string; type?: string }): MaterialKind | 'unknown' {
  const t = (file.type || '').toLowerCase();
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('audio/')) return 'audio';
  if (t.startsWith('video/')) return 'video';
  const ext = (file.name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
  const IMG = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif', 'tif', 'tiff', 'ico', 'jfif', 'apng'];
  const AUD = ['mp3', 'wav', 'aac', 'flac', 'ogg', 'oga', 'm4a', 'wma', 'aiff', 'aif', 'opus', 'amr', 'mid', 'midi', 'ape', 'ac3', 'weba'];
  const VID = ['mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v', 'mpg', 'mpeg', '3gp', '3g2', 'ts', 'mts', 'm2ts', 'ogv', 'rm', 'rmvb', 'vob', 'f4v', 'divx'];
  if (IMG.includes(ext)) return 'image';
  if (AUD.includes(ext)) return 'audio';
  if (VID.includes(ext)) return 'video';
  return 'unknown';
}

/** 预览用「叠加层此刻活跃帧」：某叠加片段在编辑时刻 t 该显示的画面。box＝该片段叠加框（归一·预览按它定位/缩放）·sourceTime＝该素材此刻该取的第几秒。 */
export interface OverlayFrame {
  /** 活跃的叠加片段本体（读它的 materialId 解析画面地址）。 */
  clip: Clip;
  /** 它在 project.tracks 里的下标（供预览做 key / 调试；与导出的 source 序号无关）。 */
  trackIndex: number;
  /** 此刻该取素材的第几秒＝clip.inPoint + (t − clip.start)（与 sourceTimeAt 底轨同一式子）。 */
  sourceTime: number;
  /** 该片段的叠加框（归一 {x,y,w,h}·没拖过＝缺省右上角小窗）——预览与导出读同一处 resolveOverlayBox。 */
  box: OverlayBox;
}

/**
 * 预览跟随时间线（叠加层版·画中画的「所见即所得」地基）：站在编辑时刻 t，返回**所有叠加层**（第 2、3… 条视频轨）此刻活跃的片段。
 * 底轨（第一条视频轨）不在内——它走主预览 <video>（sourceTimeAt）；叠加层各自作为一块 PiP 小窗叠在主预览之上。
 * 轨序自下而上（返回数组：第 2 轨在前、末轨在后）＝末轨画在最顶层，与导出 timelineExportPlanComposite / 引擎 build_overlay_chain「后叠者在上」完全一致（预览层序＝成片层序）。
 * 采用与 timelineExportPlanComposite 同一套「第一条视频轨＝底轨、其余视频轨＝叠加层」的划分（同一逻辑只留一处·预览/导出绝不各判各的）。
 * 诚实边界：这里给的是**编辑时间轴**上的活跃帧（预览就放你在编辑器里摆的样子）；导出会把底轨空档压掉（成片时间轴），二者在底轨无空档时逐帧一致——底轨连续是常态（顺次追加不留空档）。
 * 区间左闭右开 [start, start+duration)；无叠加轨/空档→空数组。纯函数不改原项目。
 */
export function overlayFramesAt(project: Project, t: number): OverlayFrame[] {
  const videoTracks = project.tracks.filter((tr) => tr.kind === 'video');
  if (videoTracks.length <= 1) return []; // 只有底轨（或没有视频轨）→没有叠加层
  const out: OverlayFrame[] = [];
  for (let vi = 1; vi < videoTracks.length; vi++) {
    const tr = videoTracks[vi];
    const trackIndex = project.tracks.indexOf(tr);
    for (const c of tr.clips) {
      if (t >= c.start && t < c.start + c.duration) {
        // 变速倍率：取帧也要按倍率推进（快进多取·慢放少取·与导出按倍率缩放同一口径·所见即所得）
        out.push({ clip: c, trackIndex, sourceTime: c.inPoint + (t - c.start) * clipSpeedRate(c), box: resolveOverlayBox(c) });
      }
    }
  }
  return out;
}

/** 预览用「音频轨此刻活跃帧」：某纯音频片段（字幕配音/配乐）在编辑时刻 t 该取第几秒——供预览把它的声音同步放出来（所见即所得）。 */
export interface AudioFrame {
  /** 活跃的音频片段本体（读它的 materialId 解析音频地址）。 */
  clip: Clip;
  /** 它在 project.tracks 里的下标（供预览做 key / 调试）。 */
  trackIndex: number;
  /** 此刻该取该音频的第几秒＝clip.inPoint + (t − clip.start)（与底轨/叠加层同一式子）。 */
  sourceTime: number;
}

/**
 * 预览跟随时间线（音频轨版·「配音/配乐也听得见」的所见即所得地基）：站在编辑时刻 t，返回**所有音频轨**（kind==='audio'）此刻活跃的片段。
 * 与 overlayFramesAt 同构，只是取的是纯音频轨（字幕一键配音、独立配乐）——它们没有画面，只在预览里同步放声、导出时各自混进成片音轨
 * （与 timelineExportPlanComposite 收 audios 同一套「kind==='audio' 即独立音频轨」的划分·预览听得到＝导出听得到，绝不预览哑、只导出才有声）。
 * 区间左闭右开 [start, start+duration)；无音频轨/空档→空数组。纯函数不改原项目。
 */
export function audioFramesAt(project: Project, t: number): AudioFrame[] {
  const out: AudioFrame[] = [];
  for (const tr of project.tracks) {
    if (tr.kind !== 'audio') continue;
    const trackIndex = project.tracks.indexOf(tr);
    for (const c of tr.clips) {
      if (t >= c.start && t < c.start + c.duration) {
        out.push({ clip: c, trackIndex, sourceTime: c.inPoint + (t - c.start) * clipSpeedRate(c) }); // 变速倍率同口径（所见即所得）
      }
    }
  }
  return out;
}

/** 字幕外观档（逐句可调·主流剪辑式）：颜色（白/黄/黑）、位置（底/顶）、字号（4 档）。与引擎 studio.SUBTITLE_* 同一套档名，绝不各造一套。
 *  ⚠️字号：内部键 xsmall/small/normal/large 对应**面板显示** 小字/常规/大字/巨大（用户 2026-07-18 把旧「小/常规/大」整体上移一档、并新增最小档「小字」）——
 *  内部键刻意不改名（改名要迁移全部旧工程存档·极易悄悄缩放历史字幕），只挪显示名；四档缩放倍率见 SUBTITLE_SIZE_SCALE。 */
export type SubtitleColor = 'white' | 'yellow' | 'black';
export type SubtitlePos = 'bottom' | 'top';
export type SubtitleSize = 'xsmall' | 'small' | 'normal' | 'large';

/** 一句字幕的完整外观（挂在字幕段 Clip 上·逐句独立）。缺省＝白字 / 底部 / 常规（与引擎烧字幕 force_style 默认同口径·零回归）。
 *  自由位置 x/y（归一中心 0..1·用户 2026-07-18「字幕可在预览里拖动位置」）与自由缩放 scale（倍率·1.0＝常规·拖四角改大小）为**可选**：
 *    与引擎 studio.normalize_subtitle_look 同一套——x/y 必须成对（缺一个＝没自由定位）、夹 0..1；scale 须 >0、夹 0.1..10。
 *    有任一自由字段＝该句「非默认」，导出/存档都带上 style、走原生 ASS 的 \pos/\fscx 精确摆放（所见即所得）；都不带＝回到档位定位+档位字号（零回归）。 */
export interface SubtitleStyle {
  color: SubtitleColor;
  pos: SubtitlePos;
  size: SubtitleSize;
  x?: number;
  y?: number;
  scale?: number;
}

/** 字幕外观缺省（白字 / 底部 / 常规＝内部键 normal）——**旧工程缺 style 字段时的兜底**，与引擎 studio._DEFAULT_LOOK 同口径。
 *  ⚠️这**不是**新建字幕的出厂档（那是 NEW_SUBTITLE_STYLE＝小字/xsmall）：缺省绝不能改成 xsmall，否则历史成片里没显式记字号的字幕会被悄悄缩小＝毁「所见即所得必须存得住」。 */
export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = { color: 'white', pos: 'bottom', size: 'normal' };

/** 新建字幕的出厂外观（白字 / 底部 / 小字＝最小档 xsmall·用户 2026-07-18「添加的所有字幕默认是小字」）。
 *  与 DEFAULT_SUBTITLE_STYLE 分开：新建时**显式**盖这份 → 存档必带 style 字段（xsmall 非默认·不会被 isDefaultSubtitleStyle 剥）→ 重开原样 0.6；旧工程缺字段仍退 normal(1.0) 零回归。 */
export const NEW_SUBTITLE_STYLE: SubtitleStyle = { color: 'white', pos: 'bottom', size: 'xsmall' };

/** 逐句字号→相对基准的缩放倍率（预览 CSS 字号乘它·与引擎 studio.SUBTITLE_SIZE_PCT 的百分比同一套：xsmall 60% / small 80% / normal 100% / large 140%，绝不各调各的）。 */
export const SUBTITLE_SIZE_SCALE: Record<SubtitleSize, number> = { xsmall: 0.6, small: 0.8, normal: 1, large: 1.4 };

/** 逐句字号→引擎百分比档（xsmall 60 / small 80 / normal 100 / large 140）——不另立一张表，直接由 SUBTITLE_SIZE_SCALE ×100 得来（单一可信来源·与引擎 studio.SUBTITLE_SIZE_PCT 同口径）。 */
export function subtitleSizePct(size: SubtitleSize): number {
  return Math.round((SUBTITLE_SIZE_SCALE[size] ?? 1) * 100);
}

/** 一行最多几个字的兜底（画布宽高非法时用·与引擎 studio.DEFAULT_MAX_CPL 同值）。 */
export const DEFAULT_MAX_CPL = 20;
/** 每行字数换算系数（越大一行放得越多）——与引擎 studio.SUBTITLE_SPLIT_K 同值（偏保守·留安全余量防一行放不下溢出）。 */
export const SUBTITLE_SPLIT_K = 18;

/**
 * 据画布宽高比与字号档算「一行最多几个字」（与引擎 studio.max_cpl_for_canvas 逐字节同一套·整数向下取整口径一致）：
 *   maxCpl = max(6, floor(K × 宽 × 100 ÷ (高 × 字号百分比)))
 * 只认宽高比与字号（分辨率无关：字号≈高/22、可用宽∝宽，分辨率两边约掉）——竖版一行放得少、横版放得多，横竖版自适应。
 * 宽/高/字号非正或非有限 → 退 DEFAULT_MAX_CPL（绝不算出 0 把字幕挤没）。纯函数。
 */
export function maxCplForCanvas(width: number, height: number, sizePct = 100): number {
  const w = Math.trunc(Number(width));
  const h = Math.trunc(Number(height));
  const p = Math.trunc(Number(sizePct));
  if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(p)) return DEFAULT_MAX_CPL;
  if (w <= 0 || h <= 0 || p <= 0) return DEFAULT_MAX_CPL;
  return Math.max(6, Math.floor((SUBTITLE_SPLIT_K * w * 100) / (h * p)));
}

/** 字幕断行 token 正则（与引擎 studio._TOKEN_RE 同一套）：型号、尺寸链、数值及单位整体为一个词、连续空白一段、其余（含每个 CJK 字）逐个成 token。 */
const _SUB_TOKEN_RE = /[0-9]+(?:\.[0-9]+)?(?:[×~\-–—][0-9]+(?:\.[0-9]+)?)*(?:[ \t]?(?:毫米|厘米|千米|千克|公斤|公里|米|吨|秒|台|层|次|kg|mm|cm|km|m\/s|m|kWh|kW|Hz|°C|%|℃))(?![A-Za-z0-9])|[A-Za-z0-9]+(?:[._\/×\-–][A-Za-z0-9]+)*|\s+|[^A-Za-z0-9\s]/gu;
/** 码点长度（与 Python len() 同口径·星平面字符只算 1）——绝不用 String.length（UTF-16 会把部分 emoji/生僻字算成 2·和引擎断行错位）。 */
function _cpLen(s: string): number {
  return [...s].length;
}
/**
 * 标点绝不落句首（用户 2026-07-19「每一个分段都要从标点符号结尾断开，标点符号一定要放到字幕中间或者最后，不要放到字幕前面」）：
 * 断行/断句后兜底——把每段段首的标点挪回上一段段尾（上一段以标点收尾、本段不再以标点开头）；
 * 全文本身就以标点开头时剥掉那句首标点；整段全是标点则并入上一段（纯标点不单独成字幕）。
 * 与引擎 studio._strip_lead_punct 同一套规则（镜像实现·预览与导出一致）。纯函数、零 DOM。
 */
export const LINE_LEAD_PUNCT = '，。！？；、：,.!?;:%）)]」』”’…—·~～';
export function stripLeadPunct(lines: string[]): string[] {
  const out: string[] = [];
  for (const ln of lines || []) {
    const s = (ln ?? '').toString().trim();
    if (!s) continue;
    let i = 0;
    while (i < s.length && LINE_LEAD_PUNCT.indexOf(s[i]) >= 0) i++;
    const lead = s.slice(0, i);
    const rest = s.slice(i).trim();
    if (lead && out.length) out[out.length - 1] = out[out.length - 1] + lead; // 段首标点并回上一段段尾
    if (rest) out.push(rest);
  }
  return out;
}

/**
 * CJK 感知断行（与引擎 studio.split_text_to_lines 逐字节同一套算法·预览与导出断行必须一致）：
 * 中文按字断、连续英文/数字词整体不拆（OwlAgent 绝不被劈成 OwlAgen/t）；每行尽量 ≤ maxCpl（比 maxCpl 还长的单个英文词允许独占一行）。
 * 尾部标点随前词，绝不让某一行以标点开头（标点收尾在上一行·用户 2026-07-19）。
 * 空串 / 纯空白 → []。纯函数、零 DOM。
 */
export function splitTextToLines(text: string, maxCpl: number): string[] {
  const t = (text ?? '').toString().trim();
  if (!t) return [];
  const cap = Math.max(1, Math.floor(Number.isFinite(maxCpl) ? maxCpl : 1));
  // 和 studiosub 同步。先保留完整的词与尾部标点，再在不增加段数的前提下调整相邻两段。
  const words: string[] = [];
  let gap = '';
  for (const token of t.match(_SUB_TOKEN_RE) ?? []) {
    if (/^\s+$/u.test(token)) {
      gap = ' ';
    } else if (LINE_LEAD_PUNCT.includes(token)) {
      if (words.length) words[words.length - 1] += gap + token;
      gap = '';
    } else {
      words.push(gap + token);
      gap = '';
    }
  }
  if (!words.length) return [];
  const plain = (word: string) => {
    let n = word.length;
    while (n && LINE_LEAD_PUNCT.includes(word[n - 1]!)) n--;
    return _cpLen(word.slice(0, n));
  };
  const cuts = [0];
  let used = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (used && used + plain(word) > cap) {
      cuts.push(i);
      used = 0;
    }
    used += _cpLen(used ? word : word.trimStart());
  }
  cuts.push(words.length);
  const segment = (a: number, b: number) => words.slice(a, b).join('').trim();
  for (let k = cuts.length - 2; k > 0; k--) {
    const lo = cuts[k - 1]!, mid = cuts[k]!, hi = cuts[k + 1]!;
    let right = _cpLen(segment(mid, hi));
    let left = _cpLen(segment(lo, mid));
    const tail = words[hi - 1]!;
    const short = right - _cpLen(tail) + plain(tail) <= Math.min(3, Math.floor(cap / 3));
    let best = 2 * cap;
    for (let j = mid; j > lo; j--) {
      if (right > cap) break;
      const prior = words[j - 1]!;
      const pause = '，。！？；：、,.!?;:'.includes(prior[prior.length - 1]!);
      if (Math.min(left, right) >= Math.max(2, Math.floor((left + right) / 4)) && (short || pause)) {
        const cost = Math.abs(left - right) + (pause ? 0 : cap);
        if (cost < best) { cuts[k] = j; best = cost; }
      }
      right += _cpLen(prior.trimStart()) + Number(words[j]!.startsWith(' '));
      left -= _cpLen(prior);
    }
  }
  return cuts.slice(1).map((end, i) => segment(cuts[i]!, end));
}

/** 字幕基准字号＝画面高 ÷ 22（与引擎烧字幕 screencut.burn_subtitles 的 `font_size = round(sh/22)` 同一口径·绝不各定各的）。 */
export const SUBTITLE_FONT_HEIGHT_DIVISOR = 22;

/**
 * 字幕预览基准字号（像素）＝预览舞台**渲染高**÷22——与导出烧字幕同一口径，做到「所见即所得·横竖版自适应」：
 *   竖版（9:16）舞台更高→字更大、横版（16:9）舞台更矮→字更小，切换横竖版时字幕大小自动跟着画面变，
 *   绝不再拿一个写死的 px 让竖版字幕显得过小、还和真正导出的成片对不上。size 档（4 档·小字/常规/大字/巨大）再乘 SUBTITLE_SIZE_SCALE。
 * 给足 12px 下限：预览控件可能比真成片小很多，太小会糊成一团看不清（对应引擎侧 `max(16, …)` 的可读下限·预览取更小的 12）。
 * stageHeightPx<=0 / 非有限数（舞台还没量出实际高）→ 返回 0，调用方据此退回缺省字号，绝不算出 NaN/0 把字幕缩没。纯函数、无副作用。
 */
export function subtitleBaseFontPx(stageHeightPx: number): number {
  const h = Number.isFinite(stageHeightPx) ? stageHeightPx : 0;
  if (h <= 0) return 0;
  return Math.max(12, h / SUBTITLE_FONT_HEIGHT_DIVISOR);
}

/** 竖版 9:16 字幕竖直安全区＝画面高 **18%**——用户 2026-07-18「默认离最下方至少留七分之一的距离」（避开手机上下缘系统 UI），
 *  2026-07-21「竖版字幕的位置再往上挪一点」：1/7（≈14.3%）→18%；同日「再往上挪4%」→22%；同日「再往上挪4%」「再往上挪2%」→ 24%（底槽字幕更靠上·不压画面主体）。 */
export const SUBTITLE_PORTRAIT_VMARGIN_PCT = 24;
/** 横版 / 方形字幕竖直安全区＝历史 6%（底 / 顶共用·零回归·不动横版）。 */
export const SUBTITLE_LANDSCAPE_VMARGIN_PCT = 6;

/**
 * 字幕「档位定位」（底 / 顶槽）距画面对应边的竖直安全区**百分比**——预览与导出同一口径（所见即所得）：
 *   竖版（高 > 宽·手机 9:16）→ 24%（避开手机上下缘系统 UI·2026-07-21 由 1/7 起三连上调「再往上挪」）；横版 / 方形 → 历史 6%（不动）。
 * 只管**档位定位**的字幕（默认新加 / 生成的字幕都是底槽·正是这条要留 24%）；在预览里被**拖成自由位置**的那些走精确坐标、不吃这个边距（尊重用户手动摆放）。
 * 宽/高非正或非有限 → 退横版 6%（绝不因脏数据把竖版字幕顶到屏幕外）。纯函数、无副作用。与引擎 screencut._subtitle_vmargin_px 竖版同口径。
 */
export function subtitleVMarginPct(canvasW: number, canvasH: number): number {
  const w = Number(canvasW);
  const h = Number(canvasH);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return SUBTITLE_LANDSCAPE_VMARGIN_PCT;
  return h > w ? SUBTITLE_PORTRAIT_VMARGIN_PCT : SUBTITLE_LANDSCAPE_VMARGIN_PCT;
}

const _SUB_COLORS: ReadonlySet<string> = new Set<string>(['white', 'yellow', 'black']);
const _SUB_POS: ReadonlySet<string> = new Set<string>(['bottom', 'top']);
const _SUB_SIZE: ReadonlySet<string> = new Set<string>(['xsmall', 'small', 'normal', 'large']);

/** 取一个有限实数（NaN/±Infinity/非数一律 null）——解析自由位置 x/y 与自由缩放 scale 用（与引擎 studio._look_num 同口径）。纯。 */
function _subNum(v: unknown): number | null {
  const f = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(f) ? f : null;
}

/** 把任意（含旧工程 / 脏 JSON）字幕外观规整成合法 {color,pos,size(,x,y,scale)}：认不得的轴一律安全退默认（白/底/常规），绝不抛。单一可信来源。
 *  自由位置 x/y（归一中心）须成对且有限、夹 0..1；自由缩放 scale 须 >0、夹 0.1..10——与引擎 studio.normalize_subtitle_look 逐条同口径（前端/后端/烧录三处不各判各的）。 */
export function normalizeSubtitleStyle(input: unknown): SubtitleStyle {
  if (!input || typeof input !== 'object') return { ...DEFAULT_SUBTITLE_STYLE };
  const s = input as Record<string, unknown>;
  const out: SubtitleStyle = {
    color: _SUB_COLORS.has(s.color as string) ? (s.color as SubtitleColor) : 'white',
    pos: _SUB_POS.has(s.pos as string) ? (s.pos as SubtitlePos) : 'bottom',
    size: _SUB_SIZE.has(s.size as string) ? (s.size as SubtitleSize) : 'normal',
  };
  const x = _subNum(s.x);
  const y = _subNum(s.y);
  if (x !== null && y !== null) {
    // 自由位置：归一中心，成对才认（缺一个＝没自由定位），夹到画面内 0..1
    out.x = x < 0 ? 0 : x > 1 ? 1 : x;
    out.y = y < 0 ? 0 : y > 1 ? 1 : y;
  }
  const sc = _subNum(s.scale);
  if (sc !== null && sc > 0) {
    // 自由缩放：正倍率，夹到 0.1..10（防拖成 0 或大到离谱）
    out.scale = sc < 0.1 ? 0.1 : sc > 10 ? 10 : sc;
  }
  return out;
}

/** 读某字幕段的外观（没设过 / 脏值一律安全退默认）。纯读不改。面板、预览、导出都读这里（单一口径）。 */
export function clipSubtitleStyle(clip: Clip): SubtitleStyle {
  return normalizeSubtitleStyle(clip.style);
}

/** 是否全默认外观（白/底/常规·且没拖过位置/大小）——是则导出 cue 不带 style 字段、存档不挂 style 字段（保持纯净·向后兼容旧工程 JSON）。
 *  与引擎 studio.is_default_look 同口径：自由位置 x/y 或自由缩放 scale 只要有一样，就**不是**默认（该句必须带上外观、进 ASS 走 \pos/\fscx 精确摆放）。 */
export function isDefaultSubtitleStyle(s: SubtitleStyle): boolean {
  return s.color === 'white' && s.pos === 'bottom' && s.size === 'normal'
    && s.x === undefined && s.y === undefined && s.scale === undefined;
}

/** 这一句字幕的**有效字号百分比**（预览缩放与导出切分/烧录共用·单一口径·与引擎 studio.subtitle_effective_pct 同式）：
 *  拖过四角有自由缩放 scale → round(scale×100)（覆盖档位）；否则按档位表（xsmall60/small80/normal100/large140）。字号越大→一行放得越少、预览也放得越大。 */
export function subtitleEffectivePct(s: SubtitleStyle): number {
  if (s.scale !== undefined && Number.isFinite(s.scale) && s.scale > 0) return Math.max(1, Math.round(s.scale * 100));
  return subtitleSizePct(s.size);
}

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
  style?: SubtitleStyle;
}

/** 时间线上被保留的一段素材：源素材区间 [sourceIn, sourceIn+duration) ↔ 时间线区间 [timelineStart, timelineStart+duration)。 */
export interface KeptSegment {
  timelineStart: number;
  sourceIn: number;
  duration: number;
}

/** 一键自动字幕·把「按源素材时间」的 ASR 逐句结果重映射到**剪辑后的时间线**（用户 2026-07-22 真机坑：
 *  视频剪短/切掉中段后，字幕仍按剪短前的原片时间配 → 全部对不上）。
 *  规则：cue 起点落在哪个保留段里，就平移到那段的时间线上（超出段尾的尾端截齐）；落在被剪掉区间的 cue 丢弃（画面都没了字幕也不该在）。
 *  未剪辑的时间线（每段 sourceIn==timelineStart）→ 逐条恒等、零行为变化。纯函数。 */
export function remapCuesToTimeline(cues: SubtitleCue[], segments: KeptSegment[]): SubtitleCue[] {
  const segs = [...segments]
    .filter((s) => s && Number.isFinite(s.sourceIn) && s.duration > 0)
    .sort((a, b) => a.sourceIn - b.sourceIn);
  if (!segs.length) return cues.map((c) => ({ ...c })); // 没有可映射的片段（如空时间线）：原样返回、绝不误删
  const out: SubtitleCue[] = [];
  for (const cue of cues) {
    if (!cue || !Number.isFinite(cue.start)) continue;
    for (const s of segs) {
      if (cue.start >= s.sourceIn && cue.start < s.sourceIn + s.duration) {
        const ns = s.timelineStart + (cue.start - s.sourceIn);
        const ne = Math.min(s.timelineStart + (cue.end - s.sourceIn), s.timelineStart + s.duration);
        if (ne > ns + EPS) out.push({ ...cue, start: ns, end: ne });
        break;
      }
    }
  }
  return out;
}

/** 从项目里收集某个素材（按 URL）被保留在视频轨上的所有片段（字幕轨除外）→ 供 remapCuesToTimeline 用。
 *  一键自动字幕的转写时间轴＝主素材时间轴，故映射只看主素材在轨道上的保留段。 */
export function keptSegmentsOfMaterial(project: Project, materials: readonly Material[], url: string): KeptSegment[] {
  if (!url) return [];
  const out: KeptSegment[] = [];
  for (const track of project.tracks) {
    if (track.kind === 'text') continue;
    for (const clip of track.clips) {
      if (resolveMaterialUrl(materials, clip.materialId) === url) {
        out.push({ timelineStart: clip.start, sourceIn: clip.inPoint, duration: clip.duration });
      }
    }
  }
  return out.sort((a, b) => a.sourceIn - b.sourceIn);
}

/** 字幕/文本 cue：一句字幕在时间线上的区间 + 文字（start/end 都是时间线绝对秒·非素材内坐标）+ 可选逐句外观（缺省＝白/底/常规不带这字段）。 */

/**
 * 把 ASR 逐句结果建成一条可编辑的「字幕(text)轨」：每句 cue → 该轨上一个带 text 的片段。
 * 字幕段就是 kind:'text' 轨上的 Clip——复用同一套 move/trim/split/delete 编辑动作，绝不另造一套「字幕编辑」逻辑（同一逻辑只留一处）。
 *   inPoint 恒 0（字幕不从素材里取帧）、materialId 为空（不引用视频素材）。
 * 丢弃无效句：文字 trim 后为空、或时长 <=0（含 end<=start 的倒挂）——绝不建空段/倒挂段。start 夹到 >=0（时间轴无负时间）。
 * 纯：原项目不变，返回新项目 + 新轨 id（供界面选中/渲染这条字幕轨）。
 */
export function addSubtitleTrack(project: Project, cues: SubtitleCue[]): { project: Project; trackId: string } {
  const added = addTrack(project, 'text');
  let p = added.project;
  let i = 0;
  for (const cue of cues) {
    // 标点清洗（用户 2026-07-20「中间的标点符号都替换成空格·结尾的直接删掉」·见 cleanSubtitleText）：
    //   批量添加（splitScriptIntoCues 断句在先·不受影响）/ 一键自动字幕（ASR 逐句）/ 智能剪辑 ASR 都汇到本函数——一处洗·三路同吃。
    const text = cleanSubtitleText(cue?.text ?? '');
    if (!text) continue;
    const start = Math.max(0, Number.isFinite(cue.start) ? cue.start : 0);
    const end = Math.max(start, Number.isFinite(cue.end) ? cue.end : start);
    if (end - start <= EPS) continue;
    // 新建字幕出厂＝小字(xsmall·NEW_SUBTITLE_STYLE·用户 2026-07-18「添加的所有字幕默认是小字」)；cue 自带外观则尊重它（归一后）。每段一份独立 style 对象（绝不共享引用·改一句不牵连别句）。
    const style: SubtitleStyle = cue.style ? normalizeSubtitleStyle(cue.style) : { ...NEW_SUBTITLE_STYLE };
    p = addClip(p, added.trackId, { id: `${added.trackId}-sub-${++i}`, materialId: '', start, duration: end - start, inPoint: 0, text, style });
  }
  return { project: p, trackId: added.trackId };
}

/** 字幕标点清洗（用户 2026-07-20「所有添加、批量添加和一键自动字幕，中间的标点符号都替换成空格，如果标点符号在字幕结尾就直接删掉字幕结尾的标点符号」）：
 *  一切句读标点（中/英文逗号、句号、问号、叹号、分号、冒号、顿号、省略号、破折号、引号、括号、书名号等）一律换成空格，
 *  行内连续空格收成一个、每行首尾空格 trim——于是「结尾标点」被换成空格后正好被 trim 掉＝直接删掉，中间标点＝空格断句（主流剪辑软件的无标点字幕风格）。
 *  整行全是标点被洗空 → 那行删掉；多行字幕的行结构保留。数字间的小数点（1.5倍、版本2.0）是数不是句读·特意占位保护。
 *  落点＝字幕文本的统一入口（addSubtitleTrack 建轨 / 字幕文字落定 applyText）——批量添加·一键自动字幕·手动添加三路同吃（同一逻辑只留一处）。纯函数。 */
const SUBTITLE_PUNCT_RE = /[，。！？；：、…·～「」『』（）《》〈〉【】〔〕＂＇,.!?;:"'()\[\]{}<>~@#$%^&*_=+|\\/`\^\u00ad\u2010\u2011\u2012\u2013\u2014\u2015-]/g;
export function cleanSubtitleText(text: string): string {
  const raw = (text ?? '').toString();
  if (!raw) return '';
  return raw
    .replace(/(\d)\.(\d)/g, '$1\u0001$2') // 数字间小数点不是句读标点（1.5倍/版本2.0）→ 占位保护·洗完还原
    .split('\n')
    .map((line) => line.replace(SUBTITLE_PUNCT_RE, ' ').replace(/[ \t　]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .replace(/\u0001/g, '.');
}

/** 断句的句末标点（强结束）：遇到必断。 */
const SUB_PRIMARY_ENDERS = '。！？!?；;…';
/** 停顿标点（弱结束）：句内攒够软下限字数后遇到它也断——长句按停顿断开，每段一行放得下、且每段都从标点收尾（用户 2026-07-19）。 */
const SUB_SECONDARY_ENDERS = '，,、：';
/** 弱结束断句的软下限：句内至少攒这么多字才允许在逗号类停顿处断开（防碎成两三字一句、读起来碎）。 */
const SUB_SEG_SOFT_MIN = 12;

/**
 * 把整段讲解词切成一句一句（「批量添加所有字幕」的第一步·用户 2026-07-19「每一个分段都要从标点符号结尾断开」）：
 * 句末标点（。！？!?；;…）必断、标点留在句尾；句内攒够 12 字遇到停顿标点（，、：）也断——每一段都从标点收尾、段长不强求一致；
 * 换行当硬分隔；每句 trim 后为空的丢弃；最后过 stripLeadPunct 兜底——**绝不让任何一段以标点开头**。纯、无副作用、零 DOM。
 */
export function splitScriptIntoSegments(script: string): string[] {
  const raw = (script ?? '').toString();
  const out: string[] = [];
  let buf = '';
  const flush = () => {
    const t = buf.trim();
    if (t) out.push(t);
    buf = '';
  };
  for (const ch of raw) {
    if (ch === '\n' || ch === '\r') { flush(); continue; }
    buf += ch;
    if (SUB_PRIMARY_ENDERS.indexOf(ch) >= 0) flush();
    else if (SUB_SECONDARY_ENDERS.indexOf(ch) >= 0 && _cpLen(buf.trim()) >= SUB_SEG_SOFT_MIN) flush();
  }
  flush();
  return stripLeadPunct(out);
}

/**
 * 「批量添加所有字幕，会根据时长自动剪切分段」（用户 2026-07-16）：把整段讲解词按视频总时长自动切成一段接一段的字幕。
 * 先断句（splitScriptIntoSegments），再按每句字数占比把 [0, totalSec] 整条时间轴切开——长句停留久、短句一闪而过，更贴合真实讲解节奏；
 *   各句首尾相接、无缝无叠铺满整段时长；末句结尾精确钉在 totalSec（避免逐句累加的浮点漂移）。
 * script 断不出句 / totalSec<=0 → 返回 []（上层据此如实提示，绝不建空轨 / 倒挂段）。纯、无副作用、零 DOM。
 * @param script 整段讲解词（用户一次粘进来的全文）
 * @param totalSec 视频总时长（秒）——字幕铺满这段时长
 */
export function splitScriptIntoCues(script: string, totalSec: number): SubtitleCue[] {
  const segs = splitScriptIntoSegments(script);
  const total = Number.isFinite(totalSec) ? totalSec : 0;
  if (segs.length === 0 || total <= EPS) return [];
  const lens = segs.map((s) => Math.max(1, [...s].length)); // 每句字数（至少记 1·避免空占比）
  const sum = lens.reduce((a, b) => a + b, 0);
  const cues: SubtitleCue[] = [];
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const start = acc;
    acc += (total * lens[i]) / sum;
    const end = i === segs.length - 1 ? total : acc; // 末句钉死在 totalSec·消除浮点漂移
    cues.push({ start, end, text: segs[i] });
  }
  return cues;
}

/** 改某片段的文字（字幕段点击改字）：纯不可变、返回新项目（撑撤销/重做）。找不到该 id 原样返回同引用（绝不抛）。 */
export function setClipText(project: Project, clipId: string, text: string): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, text } : c));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 改某字幕段的**档位外观**（颜色/位置/字号·逐句单独调·主流剪辑式所见即所得）：部分改（patch 只带要改的轴、其余轴维持原值）。
 * 落定后该段 style 恒为完整合法档（缺的轴退默认）；改成全默认（白/底/常规·且没拖过位置/大小）时连 style 字段一起去掉（保持旧工程 JSON 口径·往返无损）。
 * 自由位置 x/y 与自由缩放 scale 默认沿用（改颜色绝不丢掉用户拖好的位置/大小）；但**显式选了位置档**(patch.pos) 就回到该槽（清自由位置）、
 *   **显式选了字号档**(patch.size) 就回到该档（清自由缩放）——面板下拉与预览里拖拽两条路各归各、互不打架（拖＝自由·选档＝回档）。
 * 自由位置/缩放本身由 setClipSubtitlePos / setClipSubtitleScale 专管（拖动/拖角）；此函数只碰三个档位轴。
 * 纯不可变、返回新项目（撑撤销/重做）；找不到该 id 原样返回同引用（绝不抛）。
 */
export function setClipSubtitleStyle(project: Project, clipId: string, patch: Partial<Pick<SubtitleStyle, 'color' | 'pos' | 'size'>>): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const cur = clipSubtitleStyle(loc.clip);
  const next: SubtitleStyle = {
    color: patch.color && _SUB_COLORS.has(patch.color) ? patch.color : cur.color,
    pos: patch.pos && _SUB_POS.has(patch.pos) ? patch.pos : cur.pos,
    size: patch.size && _SUB_SIZE.has(patch.size) ? patch.size : cur.size,
  };
  // 自由位置：没显式选位置档就沿用（改颜色/字号不丢拖好的位置）；显式选了位置档＝回到该槽、清掉自由位置。
  if (patch.pos === undefined && cur.x !== undefined && cur.y !== undefined) { next.x = cur.x; next.y = cur.y; }
  // 自由缩放：没显式选字号档就沿用；显式选了字号档＝回到该档、清掉自由缩放。
  if (patch.size === undefined && cur.scale !== undefined) { next.scale = cur.scale; }
  const clips = loc.track.clips.map((c) => {
    if (c.id !== clipId) return c;
    if (isDefaultSubtitleStyle(next)) {
      if (!c.style) return c;
      const nc = { ...c };
      delete nc.style;
      return nc;
    }
    return { ...c, style: next };
  });
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 把字幕拖到自由位置（归一中心 x/y·用户 2026-07-18「字幕可在预览里拖动位置」）：写 style.x/y（成对·夹 0..1），其余外观轴（颜色/字号/自由缩放）沿用。
 * 单一可信来源走 normalizeSubtitleStyle 收口夹取；坐标非有限数一律不写（绝不落脏值）。纯不可变、返回新项目（撑撤销/重做）；找不到该 id 原样返回。
 */
export function setClipSubtitlePos(project: Project, clipId: string, x: number, y: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return project; // 非有限坐标：绝不写脏值
  const cur = clipSubtitleStyle(loc.clip);
  const next = normalizeSubtitleStyle({ ...cur, x, y }); // 收口：成对夹 0..1、保留 color/pos/size 与已有 scale
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, style: next } : c));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 把字幕自由缩放到某倍率（scale·用户 2026-07-18「拖动四个角缩放大小」·1.0＝常规）：写 style.scale（须 >0·夹 0.1..10），其余外观轴沿用。
 * scale 一旦落上就**覆盖**字号档（subtitleEffectivePct 优先用 scale）——与引擎烧字幕逐字节同口径。非正/非有限一律不写。纯不可变、返回新项目；找不到该 id 原样返回。
 */
export function setClipSubtitleScale(project: Project, clipId: string, scale: number): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  if (!Number.isFinite(scale) || scale <= 0) return project; // 非正倍率：绝不写脏值
  const cur = clipSubtitleStyle(loc.clip);
  const next = normalizeSubtitleStyle({ ...cur, scale }); // 收口：夹 0.1..10、保留 color/pos/size 与已有自由位置
  const clips = loc.track.clips.map((c) => (c.id === clipId ? { ...c, style: next } : c));
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 恢复字幕默认摆放（去掉自由位置 x/y 与自由缩放 scale·回到「档位定位 + 档位字号」）：右侧「恢复默认位置大小」用。
 * 颜色/位置档/字号档保留原样；去掉自由轴后若回到全默认（白/底/常规）则连 style 字段一起清（旧工程 JSON 口径·往返无损）。纯不可变、返回新项目；找不到该 id 原样返回。
 */
export function resetClipSubtitleTransform(project: Project, clipId: string): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const cur = clipSubtitleStyle(loc.clip);
  const next: SubtitleStyle = { color: cur.color, pos: cur.pos, size: cur.size }; // 丢掉 x/y/scale
  const clips = loc.track.clips.map((c) => {
    if (c.id !== clipId) return c;
    if (isDefaultSubtitleStyle(next)) {
      if (!c.style) return c;
      const nc = { ...c };
      delete nc.style;
      return nc;
    }
    return { ...c, style: next };
  });
  return withClips(project, loc.trackIndex, clips);
}

/**
 * 把选中字幕段的**完整外观**（颜色/位置档/字号档 + 自由位置 x/y + 自由缩放 scale）一键套用到**全部字幕段**：
 * 用户 2026-07-18「选中某段字幕，拖动了位置和缩放大小后，点击套用到全部字幕，所有字幕都跟着移动同样的位置、缩放同样的大小」——
 *   套完后每一句字幕都和选中那句长得一模一样（同颜色、同位置、同大小），连拖到的自由位置与拖角缩放也一并统一（不再逐句各摆各的）。
 * 每段落一份**独立副本**（绝不共享引用·日后单独改某一句不牵连别句）。源段全默认（白/底/常规·且没拖过位置/大小）时给所有字幕段去掉 style 字段（等价于统一恢复缺省·旧工程 JSON 口径）。
 * 找不到源段原样返回同引用。纯不可变、返回新项目（撑撤销/重做）。
 */
export function applySubtitleStyleToAll(project: Project, clipId: string): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const src = clipSubtitleStyle(loc.clip); // 选中那句的完整外观：颜色/位置档/字号档 + 自由位置 x/y + 自由缩放 scale
  const isDefault = isDefaultSubtitleStyle(src);
  return {
    ...project,
    tracks: project.tracks.map((t) => {
      if (t.kind !== 'text') return t;
      return {
        ...t,
        clips: t.clips.map((c) => {
          if (isDefault) {
            // 源段全默认（白/底/常规·没拖过位置/大小）→ 全部字幕一起回缺省·去掉 style 字段（往返无损）
            if (!c.style) return c;
            const nc = { ...c };
            delete nc.style;
            return nc;
          }
          return { ...c, style: { ...src } }; // 每段一份独立副本·统一成和选中那句一模一样
        }),
      };
    }),
  };
}

// ————————————————————————————————————————————————————————————————————————
// 片段效果层（主流剪辑式非破坏叠加编辑）：给选中片段挂/删/调效果，全是纯不可变函数（撑撤销/重做的整份快照）。

/**
 * 真实拍摄/导入的视频片段的出厂默认效果（用户 2026-07-19「剪辑器默认选中锐化增清」）：
 * 新建录像片段、导入的视频片段默认挂一层「锐化增清」——非破坏效果层，随时可在右侧属性栏摘掉；分割/复制照常继承。
 * 只挂在「真实拍摄/导入的视频」上：AI 生成的配图/图生视频、音频、字幕不默认挂（生成内容保持原样、不二次加工）。
 * 每次调用返回新数组（绝不共享引用，免得两段片段共用同一份效果链）。
 */
export function defaultVideoClipEffects(): ClipEffect[] {
  return [{ type: 'sharpen' }];
}
// 同一逻辑只留一处：属性栏、预览近似、导出烧片都读这里的 clipEffects，绝不各自维护一份效果清单。
// ————————————————————————————————————————————————————————————————————————

/** 效果显示名（属性栏「已挂效果」列表用）——中文名字典。 */
const EFFECT_LABELS: Record<ClipEffectType, string> = {
  get speed() { return uiText('变速'); }, get vertical() { return uiText('转竖屏'); }, get autocrop() { return uiText('去黑边'); }, get beautify() { return uiText('美化衬底'); }, get sharpen() { return uiText('锐化增清'); },
  get fade() { return uiText('首尾淡入淡出'); }, get progress() { return uiText('加进度条'); }, get freeze() { return uiText('定格结尾'); }, get boomerang() { return uiText('来回循环'); },
  get mute() { return uiText('去掉声音'); }, get denoise() { return uiText('清理杂音'); }, get loudnorm() { return uiText('统一音量'); },
};

/** 所有合法片段效果类型的运行时集合（由 EFFECT_LABELS 的键派生·与 ClipEffectType 联合类型编译期强绑一致，单一可信来源不会漂移）。 */
const CLIP_EFFECT_TYPES: ReadonlySet<string> = new Set(Object.keys(EFFECT_LABELS));

/** 运行时判定某值是否合法片段效果类型（工程存档解码/任何拿到不可信 JSON 处校验用·绝不放非法类型进领域模型）。 */
export function isClipEffectType(v: unknown): v is ClipEffectType {
  return typeof v === 'string' && CLIP_EFFECT_TYPES.has(v);
}

/** 读某片段挂着的效果链（没挂过＝空数组·向后兼容没有 effects 字段的旧工程）。纯读不改。 */
export function clipEffects(clip: Clip): ClipEffect[] {
  return clip.effects ?? [];
}

/** 该片段是否已挂某类效果（属性栏按钮高亮「已挂上」、toggle 判断都靠它）。 */
export function hasClipEffect(clip: Clip, type: ClipEffectType): boolean {
  return clipEffects(clip).some((e) => e.type === type);
}

/** 内部：返回去掉 effects 字段的干净片段副本（挂空后不留 effects:[] ·保持旧工程 JSON 口径）。 */
function stripEffects(clip: Clip): Clip {
  if (!clip.effects) return clip;
  const c = { ...clip };
  delete c.effects;
  return c;
}

/**
 * 给片段挂上/更新某类效果（upsert）：该类型没挂过＝追加到效果链末尾；已挂过＝原位替换其参数（保持原套用顺序·不重排）。
 * 同一 type 至多一层（叠的是不同功能）。params 省略/空＝无参效果。纯不可变、返回新项目；找不到片段原样返回（绝不抛）。
 */
export function setClipEffect(project: Project, clipId: string, type: ClipEffectType, params?: ClipEffectParams): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const eff: ClipEffect = params && Object.keys(params).length ? { type, params } : { type };
  const clips = loc.track.clips.map((c) => {
    if (c.id !== clipId) return c;
    const cur = clipEffects(c);
    const i = cur.findIndex((e) => e.type === type);
    const effects = i >= 0 ? cur.map((e, k) => (k === i ? eff : e)) : [...cur, eff];
    return { ...c, effects };
  });
  return withClips(project, loc.trackIndex, clips);
}

/** 从片段上摘掉某类效果（属性栏点「删除这层」）；摘光后连 effects 字段一起去掉。纯不可变、返回新项目；找不到/本就没挂原样返回。 */
export function removeClipEffect(project: Project, clipId: string, type: ClipEffectType): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  const clips = loc.track.clips.map((c) => {
    if (c.id !== clipId) return c;
    const kept = clipEffects(c).filter((e) => e.type !== type);
    return kept.length ? { ...c, effects: kept } : stripEffects(c);
  });
  return withClips(project, loc.trackIndex, clips);
}

/** 一键开关某类效果（没挂＝挂上·已挂＝摘掉）：给「去掉声音/转竖屏/去黑边」这类无参开关型效果用。纯不可变、返回新项目。 */
export function toggleClipEffect(project: Project, clipId: string, type: ClipEffectType, params?: ClipEffectParams): Project {
  const loc = findClip(project, clipId);
  if (!loc) return project;
  return hasClipEffect(loc.clip, type) ? removeClipEffect(project, clipId, type) : setClipEffect(project, clipId, type, params);
}

/** 效果显示名（属性栏用）：变速带上倍率如「变速 2×」，其余取中文名。认不出的 type 退回原样字符串（绝不抛）。 */
export function effectLabel(effect: ClipEffect): string {
  const base = EFFECT_LABELS[effect.type] ?? effect.type;
  if (effect.type === 'speed') {
    const rate = effect.params?.rate;
    if (typeof rate === 'number' && rate > 0) return `${base} ${rate}×`;
  }
  return base;
}

/** 变速倍率的下/上限（与引擎 screencut._SPEED_MIN / _SPEED_MAX 同一套·夹取口径必须一致，否则前端算的成片时长与引擎烧出来的对不上）。 */
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 8;

/** 定格结尾默认停 2 秒 / 最长 60 秒（与引擎 screencut._FREEZE_HOLD_S / _FREEZE_MAX_HOLD 同一套·夹取口径必须一致，否则前端算的成片时长与引擎烧出来的对不上）。 */
export const FREEZE_DEFAULT_HOLD = 2;
export const FREEZE_MAX_HOLD = 60;

/**
 * 读某片段的变速倍率：没挂变速 / 参数非法（非数、≤0、非有限）/ 恰为 1 → 一律返回 1（＝原速·零影响）；合法值夹到 [SPEED_MIN, SPEED_MAX]。
 * 与引擎 _seg_speed_rate 同一套规则（前端算成片时长、字幕重映射都靠它，必须和引擎逐段烧出来的时长分毫一致）。纯读不改。
 */
export function clipSpeedRate(clip: Clip): number {
  for (const e of clipEffects(clip)) {
    if (e.type !== 'speed') continue;
    const r = e.params?.rate;
    if (typeof r === 'number' && Number.isFinite(r) && r > 0) return Math.max(SPEED_MIN, Math.min(SPEED_MAX, r));
    return 1;
  }
  return 1;
}

/**
 * 读某片段的「定格结尾」多停秒数：挂了定格 → 用参数 hold（合法>0 夹到 (0, FREEZE_MAX_HOLD]，否则回落默认 FREEZE_DEFAULT_HOLD）；没挂 → 0（不定格·零影响）。
 * 与引擎 _seg_freeze_hold 同一套规则（前端算成片时长、字幕对轴都靠它，必须和引擎逐段烧出来的时长分毫一致）。纯读不改。
 */
export function clipFreezeHold(clip: Clip): number {
  for (const e of clipEffects(clip)) {
    if (e.type !== 'freeze') continue;
    const h = e.params?.hold;
    if (typeof h === 'number' && Number.isFinite(h) && h > 0) return Math.min(FREEZE_MAX_HOLD, h);
    return FREEZE_DEFAULT_HOLD;
  }
  return 0;
}

/**
 * 读某片段是否挂了「来回循环」：挂了 → true（该段正放接着倒放、成片时长翻倍、这段自动静音）；没挂 → false（零影响）。
 * 与引擎 _seg_has_boomerang 同口径（前端算成片时长、字幕重映射都靠它，必须和引擎逐段烧出来的时长分毫一致）。纯读不改。
 */
export function clipHasBoomerang(clip: Clip): boolean {
  return hasClipEffect(clip, 'boomerang');
}

/**
 * 某片段导出到成片里实际占用的时长（秒）——变速、来回循环、定格结尾都会改变成片时长：
 * 2× 快进 6 秒素材只占 3 秒、0.5× 慢放占 12 秒；挂了来回循环则正放一遍再倒放一遍、时长翻倍；再挂 2 秒定格结尾则片尾多停 2 秒。
 * ＝ 片段时间线时长 ÷ 变速倍率 ×（来回循环 ? 2 : 1）＋ 定格秒数（合成顺序 变速→来回循环→定格，与引擎逐段完全对齐）。
 * 字幕重映射、成片总时长、预览进度都读这一处（单一口径·与引擎逐段 (e−s)/rate ×loops ＋hold 完全对齐）。
 * 时长非正/非有限的片段按 0 处理（与建轨过滤一致·不会进导出·也不给它凭空加定格尾）。纯。
 */
export function clipOutputDuration(clip: Clip): number {
  const src = Number.isFinite(clip.duration) && clip.duration > 0 ? clip.duration : 0;
  if (src <= 0) return 0;
  const loops = clipHasBoomerang(clip) ? 2 : 1; // 来回循环：正放一遍再倒放一遍·时长翻倍（在变速之后·定格之前）
  return (src / clipSpeedRate(clip)) * loops + clipFreezeHold(clip);
}

// ————————————————————————————————————————————————————————————————————————
// 整片输出效果（项目级·主流剪辑式非破坏）：勾上就一直挂着·导出时才对整条成片整体套一遍。全是纯不可变函数（撑撤销/重做整份快照）。
// 与逐段片段效果同理·同一逻辑只留一处：工具栏高亮、导出请求都读这里，绝不各自维护一份清单。
// ————————————————————————————————————————————————————————————————————————

/** 整片输出效果的固定叠加顺序：先美化衬底、后加进度条（与后端 STUDIO_OUTPUT_EFFECT_ORDER / 引擎 _OUTPUT_EFFECT_ORDER 一致·回执不撒谎）。 */
export const OUTPUT_EFFECT_ORDER: readonly OutputEffectType[] = ['beautify', 'progress'];

/** 读项目挂着的整片输出效果（去重、按固定顺序·向后兼容没有 outputEffects 字段的旧工程）。纯读不改。 */
export function outputEffectList(project: Project): OutputEffectType[] {
  const raw = project.outputEffects ?? [];
  const seen = new Set<OutputEffectType>();
  for (const t of raw) if (OUTPUT_EFFECT_ORDER.includes(t)) seen.add(t);
  return OUTPUT_EFFECT_ORDER.filter((t) => seen.has(t));
}

/** 项目是否已挂某类整片效果（工具栏按钮高亮「已勾上」、toggle 判断都靠它）。 */
export function hasOutputEffect(project: Project, type: OutputEffectType): boolean {
  return outputEffectList(project).includes(type);
}

/**
 * 一键开关某类整片输出效果（没勾＝挂上·已勾＝摘掉）：纯不可变、返回新项目（撑撤销/重做）。
 * 挂上后恒按固定顺序排列；摘光后连 outputEffects 字段一起去掉（保持旧工程 JSON 口径·没勾任何效果就不带这字段）。
 */
export function toggleOutputEffect(project: Project, type: OutputEffectType): Project {
  if (!OUTPUT_EFFECT_ORDER.includes(type)) return project;
  const cur = new Set(outputEffectList(project));
  if (cur.has(type)) cur.delete(type);
  else cur.add(type);
  const next = OUTPUT_EFFECT_ORDER.filter((t) => cur.has(t));
  if (next.length === 0) {
    if (!project.outputEffects) return project;
    const p = { ...project };
    delete p.outputEffects;
    return p;
  }
  return { ...project, outputEffects: next };
}

/** 项目是否已开「去黑边」（工具栏按钮高亮「已勾上」、导出时是否走探测裁边都靠它）。向后兼容没这字段的旧工程＝false。纯读不改。 */
export function hasAutoDeblack(project: Project): boolean {
  return project.autoDeblack === true;
}

/**
 * 一键开关「去黑边」（关＝开·开＝关）：纯不可变、返回新项目（撑撤销/重做）。
 * 关掉时连 autoDeblack 字段一起去掉（保持旧工程 JSON 口径·没开就不带这字段）。
 */
export function toggleAutoDeblack(project: Project): Project {
  if (project.autoDeblack === true) {
    const p = { ...project };
    delete p.autoDeblack;
    return p;
  }
  return { ...project, autoDeblack: true };
}

/**
 * 导出时提取字幕 cue：扫所有 text 轨的片段 → {start, end, text}，按时间线起点升序（同起点保持稳定序）。
 * 跳过空文字/零时长段（与建轨口径一致）。无字幕轨返回空数组（绝不产假 cue）。纯。
 */
export function subtitleCues(project: Project): SubtitleCue[] {
  const out: SubtitleCue[] = [];
  for (const t of project.tracks) {
    if (t.kind !== 'text') continue;
    for (const c of t.clips) {
      const text = (c.text ?? '').trim();
      if (!text || c.duration <= EPS) continue;
      const cue: SubtitleCue = { start: c.start, end: c.start + c.duration, text };
      const style = clipSubtitleStyle(c);
      if (!isDefaultSubtitleStyle(style)) cue.style = style; // 非默认外观才随 cue 带上（默认＝不带·与旧口径一字不差）
      out.push(cue);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * 导出叠字重映射：把「时间线绝对秒」的字幕 cue 搬到「导出成片(压缩后)秒」。
 * 导出会按视频片段在时间线上的先后顺序拼接、抹掉片段之间的空档（见 timelineExportSegments）——字幕若还按时间线原始秒烧，
 * 整体就会对不上画面。做法：把每句 cue 与每个视频片段的**时间线区间** [clip.start, clip.start+duration] 求交集，
 * 交集部分按「该片段在成片里的起点(前面所有片段**成片时长**之和) + 片内偏移÷变速倍率」落到压缩时间：
 *   导出秒 = 片段压缩偏移 + (交集端点 − 片段时间线起点) ÷ 变速倍率
 * 变速让片段在成片里的时长变了（2× 快进 6 秒素材只占 3 秒），故推进量与片内偏移都必须用「成片时长」而非时间线时长——
 * 否则一旦有片段变速，其后所有字幕就整体错位。片内偏移同样按倍率压缩：快进后字幕也提前、慢放后字幕也拉开，始终贴画面。
 * 落在片段之间空档、或没有任何视频片段覆盖的字幕部分不进成片（那里根本没有画面，烧了也无处安放）。
 * 一句 cue 跨多个片段时按片段拆成多段落进各自压缩区间（在成片里首尾相接·视觉连续）。
 * 注：视频片段的 inPoint（从素材第几秒取）不影响字幕时刻——字幕只认它在成片里第几秒出现，和素材内坐标无关。
 * 纯：不改原项目。返回按导出起点升序、只含正长度片段的 cue 列表（单位：秒）。无视频轨 / 无字幕轨 → []。
 */
export function exportSubtitleCues(project: Project): SubtitleCue[] {
  const vt = project.tracks.find((t) => t.kind === 'video');
  if (!vt) return [];
  const cues = subtitleCues(project);
  if (cues.length === 0) return [];
  const vids = vt.clips
    .slice()
    .sort((a, b) => a.start - b.start)
    .filter((c) => c.duration > EPS);
  const out: SubtitleCue[] = [];
  for (const cue of cues) {
    // 底轨开头空档（第一段 start>0·如封面全轨后移 1 秒）：成片开头补了等长空白段，字幕时间从空档末尾起算（与叠加层映射/引擎黑场段同一口径·绝不早 1 秒）
    let offset = vids.length && vids[0].start > EPS ? vids[0].start : 0;
    for (const v of vids) {
      const vStart = v.start;
      const vEnd = v.start + v.duration;
      const rate = clipSpeedRate(v);
      const s = Math.max(cue.start, vStart);
      const e = Math.min(cue.end, vEnd);
      if (e - s > EPS) {
        const frag: SubtitleCue = { start: offset + (s - vStart) / rate, end: offset + (e - vStart) / rate, text: cue.text };
        if (cue.style) frag.style = cue.style; // 逐句外观随片段拆分后的每一小段一并带过（在成片里首尾相接的各段沿用同一外观）
        out.push(frag);
      }
      offset += clipOutputDuration(v);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 轨/段类型 → 人话标签：text 叫「字幕」（绝不把内部英文枚举漏给用户看）；认不出的类型原样带回，绝不崩。纯。 */
export function trackKindLabel(kind: TrackKind): string {
  switch (kind) {
    case 'video':
      return '视频';
    case 'audio':
      return '音频';
    case 'text':
      return '字幕';
    case 'sticker':
      return '贴纸';
    default:
      return kind;
  }
}

/**
 * 片段/轨道给用户看的「类型人话」标签：图片素材虽落在视频轨上作叠加（主画面只能是视频·见 materialMustOverlay），
 * 类型却该显示「图片」而非「视频」（用户 2026-07-18：把图片放进时间线，轨道/片段标签不该显示「视频」）。
 * 其余按轨道类型（视频/音频/字幕/贴纸）。materialKind 省略或查不到＝按轨道类型显（零回归·老工程/视频段一字不变）。
 * 单一可信来源——时间线片段块标签、属性面板头共用这一处，绝不各处各判 kind。
 */
export function clipKindLabel(kind: TrackKind, materialKind?: MaterialKind): string {
  if (kind === 'video' && materialKind === 'image') return uiText('图片');
  return trackKindLabel(kind);
}

/**
 * 时间线上一个片段块该显示的标签：字幕段显示它的真文字（空文字给「（空字幕）」占位·仍可见可点，不显 undefined）；
 * 其余段显类型人话（视频/图片/音频/贴纸）——图片段（视频轨上引用图片素材）走 clipKindLabel 显「图片」。
 * materialKind＝该段引用素材的类型（供把「视频轨上的图片段」正确显示成「图片」）；省略＝按轨道类型显（零回归）。
 * 纯——供时间线渲染，绝不在模板里散落 kind 判断。
 */
export function clipLabel(kind: TrackKind, clip: Clip, materialKind?: MaterialKind): string {
  if (kind === 'text') {
    const t = (clip.text ?? '').trim();
    return t || uiText('（空字幕）');
  }
  return clipKindLabel(kind, materialKind);
}

/**
 * 手动新建一段文字：就近落到「最后一条已存在的字幕(text)轨」；一条都没有才新建一条（不每点一次多开一条轨·免时间线塞满空轨）。
 * start 夹到 >=0；非正/非有限时长兜底 2 秒（手动新建至少给个看得见的时长）。inPoint 恒 0、materialId 空（字幕不引用视频素材）。
 * 新段 id 按同轨现有 `-txt-N` 的最大号 +1（删了再加也不撞·撑撤销/重做定位）。纯：原项目不变，返回新项目 + 新段 id（供界面选中）。
 */
export function addTextClip(
  project: Project,
  start: number,
  duration: number,
  text: string,
): { project: Project; clipId: string } {
  let trackId = '';
  let p = project;
  for (let i = project.tracks.length - 1; i >= 0; i--) {
    if (project.tracks[i].kind === 'text') {
      trackId = project.tracks[i].id;
      break;
    }
  }
  if (!trackId) {
    const added = addTrack(project, 'text');
    p = added.project;
    trackId = added.trackId;
  }
  const track = p.tracks.find((t) => t.id === trackId)!;
  let maxN = 0;
  for (const c of track.clips) {
    const m = /-txt-(\d+)$/.exec(c.id);
    if (m) maxN = Math.max(maxN, Number(m[1]));
  }
  const clipId = `${trackId}-txt-${maxN + 1}`;
  const s = Math.max(0, Number.isFinite(start) ? start : 0);
  const d = isPosFinite(duration) ? duration : 2;
  // 新建字幕出厂＝小字(xsmall·NEW_SUBTITLE_STYLE·用户 2026-07-18「添加的所有字幕默认是小字」)；一份独立 style 对象。
  //   addTitleCardClip 会在此之后 setClipSubtitleStyle 覆写成「靠上·巨大」——标题不受出厂小字影响（后写的赢）。
  return { project: addClip(p, trackId, { id: clipId, materialId: '', start: s, duration: d, inPoint: 0, text: (text ?? '').toString(), style: { ...NEW_SUBTITLE_STYLE } }), clipId };
}

/**
 * 把一句话做成「顶部大标题」文字段（智能海报凝练出的主标题 → 清晰可编辑的视频大字·用户 2026-07-17）：
 * 复用 addTextClip 落到字幕轨（就近同一条·没有才新建），再套上「靠上·大字」外观（setClipSubtitleStyle）——
 *   它就是一段普通字幕：预览实时叠字、导出走 libass + 内置开源字体清晰烧录，清清楚楚（海报图本身只做干净背景、不画标题——生图模型画中文常发糊，标题一律走这条清晰烧录）。
 * start 恒 0（标题从片头起）；duration 非正/非有限时由 addTextClip 兜底成可见时长（调用方通常传整条时间线总长·让标题默认铺满全片·贴合常驻的背景海报标题位）。
 * 文字 trim 后为空 → 不建段（返回原项目 + 空 clipId·绝不建空标题）。纯不可变、返回新项目 + 新段 id（供界面选中），与 addTextClip 同形。
 */
export function addTitleCardClip(project: Project, text: string, duration: number): { project: Project; clipId: string } {
  const t = (text ?? '').toString().trim();
  if (!t) return { project, clipId: '' };
  const added = addTextClip(project, 0, duration, t);
  const styled = setClipSubtitleStyle(added.project, added.clipId, { pos: 'top', size: 'large' });
  return { project: styled, clipId: added.clipId };
}

/**
 * 单槽取词（带外观·兼容旧调用）：站在绝对时刻 t，返回此刻全局该显示的那句字幕 { 文字, 外观 }（顶层字幕轨优先·自 tracks[0] 起找第一句非空的）。
 * 外观逐句独立（clipSubtitleStyle 归一·缺省白/底/常规）——和导出烧录同一份逐句数据。
 * 注：剪辑器**实时预览**现已改用下方多位版 activeSubtitleCuesAt（顶部标题 + 底部字幕同框·与导出一致）；本单槽版保留给只要取一句的旧调用。
 * 区间左闭右开 [start, start+duration)：越过片尾即不再显示（不硬拖着上一句），空档/无字幕轨返回 null。纯、零 DOM。
 */
export function activeSubtitleCueAt(project: Project, t: number): { text: string; style: SubtitleStyle } | null {
  for (let ti = 0; ti < project.tracks.length; ti++) {
    const tr = project.tracks[ti];
    if (tr.kind !== 'text') continue;
    for (const c of tr.clips) {
      if (t >= c.start && t < c.start + c.duration) {
        const s = (c.text ?? '').trim();
        if (s) return { text: s, style: clipSubtitleStyle(c) };
      }
    }
  }
  return null;
}

/**
 * 把一条字幕段的多行按字数比例平铺到它的 [start,end] 区间，返回 playhead 时刻 t 落在的那一行文字
 * （与引擎 studio.one_line_cues 同一套比例切分：长行停留久、短行一闪而过·各段首尾相接铺满整段）。
 * 只一行 → 直接返回那行；纯函数、零 DOM。
 */
function subtitleLineAt(lines: string[], start: number, end: number, t: number): string {
  if (lines.length <= 1) return lines[0] ?? '';
  const total = lines.reduce((a, ln) => a + _cpLen(ln), 0) || 1;
  const dur = Math.max(0, end - start);
  let cursor = start;
  for (let i = 0; i < lines.length - 1; i++) {
    const segEnd = Math.min(Math.max(cursor + (dur * _cpLen(lines[i])) / total, cursor), end);
    if (t < segEnd) return lines[i];
    cursor = segEnd;
  }
  return lines[lines.length - 1]; // 末行兜到段尾（消除浮点漂移·与引擎末段钉死同口径）
}

/**
 * 预览叠字（多位并存·与导出 libass 同框口径）：站在绝对时刻 t，返回此刻**每个位置各自**该显示的那句字幕 { 文字, 外观 }——
 * 顶部一句、底部一句可同时并存（顶部大标题 + 底部字幕同框·正是导出成片里两行同时烧上去的样子）。
 * 每个位置(top/bottom)只取**优先级最高**的那一句（顶层字幕轨优先·自 tracks[0] 起、同轨按片段先后）——
 *   同位置多句重叠时绝不叠成一团（只显最优先那句），不同位置则各显各的。
 * **每个字幕只显示一行·绝不换行**（用户 2026-07-18）：一行放不下的按当前画布切成多行，再据 playhead 落在哪一行只显那一行，
 *   一行行顺序显示（横竖版自适应·切竖版一行放得少自动多切几段·与导出烧字幕 layout_subtitles 逐字节同一套断行·所见即所得）。
 *   一行放几个字按**有效字号** subtitleEffectivePct（拖四角放大后一行放得少·与导出切分同口径），非只看档位。
 * 自由摆放（拖过位置 x/y）的字幕各占一格（槽 key 用 clipId·多条自由字幕可同时并存互不顶替）；档位定位的仍按槽(top/bottom)去重、每槽只显最优先一句。
 * 返回带 **clipId**（预览层据它把「拖动/拖角缩放」的指针事件落到正确那段字幕上·所见即所得）。
 * 区间左闭右开 [start, start+duration)；空档/无字幕轨返回 []（空数组·不是 null）。纯、零 DOM。
 * 与 activeSubtitleCueAt（只取全局第一句·兼容旧调用）同一套优先级规则，只是按位置分槽、可并存两句。
 */
export function activeSubtitleCuesAt(project: Project, t: number): { clipId: string; text: string; style: SubtitleStyle }[] {
  const cw = project.canvas?.width ?? 0;
  const ch = project.canvas?.height ?? 0;
  const bySlot = new Map<string, { clipId: string; text: string; style: SubtitleStyle }>();
  for (let ti = 0; ti < project.tracks.length; ti++) {
    const tr = project.tracks[ti];
    if (tr.kind !== 'text') continue;
    for (const c of tr.clips) {
      if (t >= c.start && t < c.start + c.duration) {
        const s = (c.text ?? '').trim();
        if (!s) continue;
        const style = clipSubtitleStyle(c);
        const free = style.x !== undefined && style.y !== undefined;
        const slot = free ? `free:${c.id}` : style.pos; // 自由字幕 key 唯一（都显·各摆各的）；档位字幕按槽去重
        if (bySlot.has(slot)) continue; // 同槽只认最优先的第一句·后来者不覆盖（绝不同位叠团）
        const lines = splitTextToLines(s, maxCplForCanvas(cw, ch, subtitleEffectivePct(style)));
        const text = subtitleLineAt(lines, c.start, c.start + c.duration, t) || s; // 断不出行（异常）兜底原句·绝不显空
        bySlot.set(slot, { clipId: c.id, text, style });
      }
    }
  }
  return [...bySlot.values()];
}

/**
 * 预览叠字（只要文字·兼容旧调用）：委托 activeSubtitleCueAt，取其文字；无字幕返回空串。纯、零 DOM。
 */
export function activeSubtitleAt(project: Project, t: number): string {
  return activeSubtitleCueAt(project, t)?.text ?? '';
}
