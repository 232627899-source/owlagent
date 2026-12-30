/**
 * 视频创作台·工程存档「编解码」纯核——把剪辑器里「要长期存下、影响成片」的那部分状态，
 * 与提交给后端的「工程内容信封」互相转换。零 DOM、零 Vue、零网络，供界面接线与后端一致性门禁共用。
 *
 * 设计文档 §7.1 数据模型 / §7.2 原子落盘（后端只做信封＋原子＋隔离＋上限，不认内部形状）/ §7.4 自动保存与恢复。
 *   单一可信来源＝前端领域模型 timeline.ts 的 Project（画布＋轨道）。字幕不另存一份——字幕就是 text 轨上的片段，
 *   故信封里的 subtitles 恒不填（保留字段·防与轨道各存一份对不上）。
 *
 * 两条铁律：
 *   ①编码无损——凡「影响成片」的状态（画布、轨道、字幕全局样式、素材真实分辨率）都要存，一个不丢；
 *     一次性界面态（播放头、选中、缩放、倍速、静音）一律不存——那是每次打开都该重来的东西，存了反成负担。
 *   ②解码不崩——老工程缺字段、损坏工程字段错乱、被手改过的文件，一律给安全缺省、丢坏留好，绝不抛异常把整个剪辑器带崩；
 *     这是设计文档 §7.4「打开即恢复」在前端这一侧的落地：宁可少几条坏片段，也不让用户开不了工程。
 */
import { isClipEffectType, OUTPUT_EFFECT_ORDER, normalizeSubtitleStyle, isDefaultSubtitleStyle, resolveOverlayBox, resolveClipRotate, resolveClipOpacity, resolveCrop } from './timeline.js';
import type { Project, Track, Clip, CanvasFit, TrackKind, ClipEffect, ClipEffectParams, OutputEffectType, Material, MaterialKind } from './timeline.js';

/** 字幕颜色档（对整条字幕轨统一生效·随成片一起烧录）。 */
export type SubColor = 'white' | 'yellow' | 'black';
/** 字幕位置档（对整条字幕轨统一生效·随成片一起烧录）。 */
export type SubPos = 'bottom' | 'top';

/** 剪辑器里「要随工程一起存」的状态（影响成片的那部分·区别于播放头/选中/缩放等一次性界面态）。 */
export interface StudioEditorState {
  project: Project;
  subColor: SubColor;
  subPos: SubPos;
  /** 素材真实分辨率宽（竖/横/方切换都从它推·丢了再切方向就算歪，故必须随工程存）。 */
  srcW: number;
  /** 素材真实分辨率高（同上）。 */
  srcH: number;
  /** 素材来源同源地址（/api/…·打开工程时据它把源视频重新喂回剪辑器；本机 blob: 源不可持久，存档时置空由界面拦截）。 */
  srcUrl: string;
  /** 素材时长（秒·打开工程时用于时间线总长与建轨兜底）。 */
  srcDurSec: number;
  /** 素材有没有声音（导出/音轨判断用·未知一律按无声 false 存，绝不瞎报有声）。 */
  hasAudio: boolean;
  /** 素材库快照（摄像头/导入/生成的素材·随工程存下、重开恢复画面与声音；主素材 rec-0 由 srcUrl 单独持久·不在此列）。
   *  只存能长期打开的同源地址——本机临时地址（blob:/data:）在存档前由界面先把字节上传换成同源地址、换不到则 url 置空（重开诚实标缺失·绝不存开不了的地址）。 */
  materials: Material[];
}

/** 工程存档「参数信封」：字幕样式 + 素材分辨率/来源等非轨道结构的可持久参数（后端只当不透明 JSON 存）。 */
export interface StudioProjectParams {
  subColor?: SubColor;
  subPos?: SubPos;
  srcW?: number;
  srcH?: number;
  srcUrl?: string;
  srcDurSec?: number;
  hasAudio?: boolean;
  /** 整片输出效果（beautify 美化衬底 / progress 加进度条·影响成片故随工程存·无则不写这字段·向后兼容旧工程）。
   *  放进 params（后端不透明存的参数袋）而非新加顶层信封字段：后端 doc 结构一字不动、前后端信封字段集不漂移，params 本就是「非轨道结构的可持久参数」的家。 */
  outputEffects?: OutputEffectType[];
  /** 去黑边（导出时探测源四周纯黑边并在装画布前裁掉·影响成片故随工程存·false/无则不写这字段·向后兼容旧工程）。
   *  同 outputEffects 放进 params（非轨道结构的可持久参数的家），后端 doc 结构一字不动。 */
  autoDeblack?: boolean;
  /** 素材库快照（摄像头/导入/生成的素材·用户 2026-07-17：画中画/导入/生成素材随工程存下、重开能恢复）。放 params（后端不透明存），后端 doc 结构一字不动。
   *  只含能长期打开的同源地址的素材登记；本机临时地址一律不写 url（重开由界面诚实标「画面无法恢复·请重新导入」）。无素材则不写这字段（向后兼容旧工程）。 */
  materials?: Material[];
}

/** 提交给后端的完整工程内容信封（与后端 StudioProjectContent 同构·后端只做信封＋原子＋隔离＋上限，不认内部形状）。 */
export interface StudioProjectContent {
  name?: string;
  canvas?: Project['canvas'];
  tracks?: Project['tracks'];
  /** 保留字段：字幕即 text 轨上的片段（单一可信来源＝tracks），前端不另存一份，编码时恒不填。 */
  subtitles?: unknown;
  params?: StudioProjectParams;
}

const DEFAULT_W = 1280;
const DEFAULT_H = 720;
const DEFAULT_BG = '#000000';

const isFit = (v: unknown): v is CanvasFit => v === 'contain' || v === 'cover' || v === 'blur';
/** 海报地址能不能长期存下：本机 blob:/data: 是本次会话临时的（同源视频不可持久·海报同理），存档一律丢掉；只有同源/网络地址（/api… 或 http(s)）才留。空/非串一律不留。 */
const isPersistablePoster = (v: unknown): v is string =>
  typeof v === 'string' && !!v && !v.startsWith('blob:') && !v.startsWith('data:');

/**
 * 源视频地址能不能「长期存下、下次打开还能播」：同源 /api… 与 http(s) 存得住；本机文件的 blob:/data: 是一次性的（关掉/重开就失效）。
 *   录屏刚录完先进剪辑器的是 blob: 临时地址，后台把它存进「我的录像」后会拿到一条同源地址——优先用那条（persistUrl）当可持久源，
 *   没有再看播放地址本身是不是同源；都不可持久则返回空串（存工程时据此诚实拦下、指路先存进「我的录像」）。
 * 纯函数、零 DOM，供剪辑器（判能不能保存工程 / 存档时该写哪条源地址）与后端一致性门禁共用。
 */
export function persistableSourceUrl(playUrl: string, persistUrl?: string): string {
  const ok = (u?: string): u is string => !!u && !u.startsWith('blob:') && !u.startsWith('data:');
  if (ok(persistUrl)) return persistUrl;
  if (ok(playUrl)) return playUrl;
  return '';
}
const isSubColor = (v: unknown): v is SubColor => v === 'white' || v === 'yellow' || v === 'black';
const isSubPos = (v: unknown): v is SubPos => v === 'bottom' || v === 'top';
const isTrackKind = (v: unknown): v is TrackKind =>
  v === 'video' || v === 'audio' || v === 'text' || v === 'sticker';
const isMaterialKind = (v: unknown): v is MaterialKind => v === 'video' || v === 'audio' || v === 'image';
/** 素材地址能不能长期存下（同 isPersistablePoster 口径）：本机 blob:/data: 是本次会话临时的（关掉/重开就失效），存档一律丢掉·url 置空；只有同源 /api… 与 http(s) 网络地址才留。 */
const isPersistableMaterialUrl = (v: unknown): v is string =>
  typeof v === 'string' && !!v && !v.startsWith('blob:') && !v.startsWith('data:');

/** 有限数才收（NaN/Infinity 一律退缺省）；用于坐标/时长等可为 0 的字段。 */
const finite = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

/** 正整数才收（宽高/分辨率不能是 0/负/NaN）；向下取整、退缺省。 */
const posInt = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;

/**
 * 解码：宽容重建片段效果链（主流剪辑式非破坏叠加·影响成片故必须随工程存下、重开不丢）——
 *   非数组→空；只留白名单效果类型（isClipEffectType）、同类只留一层（与 setClipEffect 单实例语义一致）、params 只留标量；
 *   坏值一律丢弃、绝不抛。空链返回 []（调用方据此决定不挂 effects 字段·保持旧工程 JSON 口径）。
 */
function sanitizeEffects(input: unknown): ClipEffect[] {
  if (!Array.isArray(input)) return [];
  const out: ClipEffect[] = [];
  const seen = new Set<string>();
  for (const e of input) {
    if (!e || typeof e !== 'object') continue;
    const type = (e as Record<string, unknown>).type;
    if (!isClipEffectType(type) || seen.has(type)) continue; // 未知/非法类型丢弃·同类只留一个
    seen.add(type);
    const eff: ClipEffect = { type };
    const p = (e as Record<string, unknown>).params;
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      const params: ClipEffectParams = {};
      for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
        if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') params[k] = v;
      }
      if (Object.keys(params).length) eff.params = params;
    }
    out.push(eff);
  }
  return out;
}

/**
 * 解码：宽容重建「整片输出效果」清单（项目级·影响成片故必须随工程存下、重开不丢）——
 *   非数组→空；只留白名单（beautify/progress）、去重、按固定顺序（先衬底后进度条）；坏值丢弃、绝不抛。空→[]（调用方据此不挂字段）。
 */
function sanitizeOutputEffects(input: unknown): OutputEffectType[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<OutputEffectType>();
  for (const t of input) if (OUTPUT_EFFECT_ORDER.includes(t as OutputEffectType)) seen.add(t as OutputEffectType);
  return OUTPUT_EFFECT_ORDER.filter((t) => seen.has(t));
}

/**
 * 编解码共用：宽容净化「素材库快照」（用户 2026-07-17：画中画/导入/生成素材随工程存下、重开能恢复）——
 *   非数组→空；无 id / 未知 kind / 非对象丢弃；同 id 只留一条；rec-0（主素材·由 srcUrl 单独持久）一律不收（防与派生的主素材重复）；
 *   url 只收得进能长期打开的同源/网络地址——本机临时地址（blob:/data:）一律丢掉、url 缺失（重开由界面诚实标「画面无法恢复·请重新导入」，绝不存开不了的地址）；
 *   宽/高只收正整数、时长只收正有限数、hasAudio 只认布尔（未知不写·绝不据未知瞎报有无声）；坏值一律丢弃、绝不抛。空→[]（调用方据此不挂字段·与旧工程 JSON 一字不差）。
 */
function sanitizeMaterials(input: unknown): Material[] {
  if (!Array.isArray(input)) return [];
  const out: Material[] = [];
  const seen = new Set<string>();
  for (const it of input) {
    if (!it || typeof it !== 'object') continue;
    const r = it as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id : '';
    if (!id || id === 'rec-0' || seen.has(id) || !isMaterialKind(r.kind)) continue; // 无 id / 主素材 / 重复 / 未知类型 → 丢
    seen.add(id);
    const m: Material = { id, name: typeof r.name === 'string' ? r.name : '素材', kind: r.kind };
    if (isPersistableMaterialUrl(r.url)) m.url = r.url; // 只收长期可开的地址·临时地址丢→url 缺失（重开诚实标缺失）
    const w = posInt(r.width, 0); if (w) m.width = w;
    const h = posInt(r.height, 0); if (h) m.height = h;
    const d = finite(r.durationSec, 0); if (d > 0) m.durationSec = d;
    if (r.hasAudio === true) m.hasAudio = true;
    else if (r.hasAudio === false) m.hasAudio = false;
    out.push(m);
  }
  return out;
}

/** 解码：宽容重建片段数组——非数组→空；无 id 丢弃；数值字段有限化；text 仅在确为字符串时保留；effects 只留白名单效果（空则连字段都不挂）。 */
function sanitizeClips(input: unknown): Clip[] {
  if (!Array.isArray(input)) return [];
  const out: Clip[] = [];
  for (const c of input) {
    if (!c || typeof c !== 'object') continue;
    const cl = c as Record<string, unknown>;
    const id = typeof cl.id === 'string' ? cl.id : '';
    if (!id) continue;
    const clip: Clip = {
      id,
      materialId: typeof cl.materialId === 'string' ? cl.materialId : '',
      start: finite(cl.start, 0),
      duration: finite(cl.duration, 0),
      inPoint: finite(cl.inPoint, 0),
    };
    if (typeof cl.text === 'string') clip.text = cl.text;
    const effects = sanitizeEffects(cl.effects);
    if (effects.length) clip.effects = effects; // 无效果的段不挂 effects 字段——与领域模型 stripEffects 口径一致（旧工程 JSON 不变）
    const style = normalizeSubtitleStyle(cl.style);
    if (!isDefaultSubtitleStyle(style)) clip.style = style; // 逐句字幕外观（颜色/位置/字号）：非默认才挂 style 字段（默认白/底/常规＝不挂·与旧工程 JSON 一字不差·往返无损）
    // 画中画/底轨画面框（位置+大小·REQ 4e 预览里拖拽改位缩放 / W6 底轨拖动写的字段·影响成片故必须随工程存下、重开不丢）：
    //   有显式框对象才挂（按 resolveOverlayBox 单一口径夹紧·脏轴退默认）；没框/框是数组等坏值的段不挂 box 字段（缺省框由 resolveClipBox 兜底·与旧工程 JSON 一字不差）。
    if (cl.box && typeof cl.box === 'object' && !Array.isArray(cl.box)) clip.box = resolveOverlayBox({ box: cl.box } as Clip);
    // 画中画整体旋转（度·绕框中心·所见即所得·影响成片故随工程存下、重开不丢）：非缺省（|角度|>0）才挂·夹到一整圈内（复用 resolveClipRotate 单一口径）。缺省 0＝不挂（旧工程 JSON 一字不差）。
    const rot = resolveClipRotate({ rotate: cl.rotate } as Clip);
    if (Math.abs(rot) > 1e-6) clip.rotate = rot;
    // 画中画整体不透明度（0..1·所见即所得·影响成片故随工程存下、重开不丢）：非缺省（<1）才挂·夹到 [0,1]（复用 resolveClipOpacity 单一口径）。
    //   **缺省 1＝不挂**（旧工程 JSON 一字不差·且绝不把没设过透明度的老叠加层存成隐形＝毁灭性回归的另一面）。显式 0（全透明）仍如实挂。
    const op = resolveClipOpacity({ opacity: cl.opacity } as Clip);
    if (op < 1 - 1e-6) clip.opacity = op;
    // 源图裁剪框（用户 2026-07-18「图片在线实时剪切」·相对素材本身 0..1·所见即所得·影响成片故随工程存下、重开不丢）：真裁过（resolveCrop 非 null·非满幅）才挂·按 resolveCrop 单一口径收口。
    //   没裁 / 满幅 {0,0,1,1} / 坏值＝不挂 crop 字段（缺省不裁·与旧工程 JSON 一字不差·往返无损）。
    const crop = resolveCrop({ crop: cl.crop } as Clip);
    if (crop) clip.crop = crop;
    // 生成这段的来源字幕（图生视频要一并交给视频大模型的那句·用户明令图+来源字幕都给·影响后续再加工故随工程存下、重开不丢）：确为字符串才挂（与 text 同口径·旧工程没这字段＝不挂）。
    if (typeof cl.sourceText === 'string') clip.sourceText = cl.sourceText;
    // 画中画外形（圆角矩形 rounded / 圆形 circle·用户 2026-07-20「圆角、圆形按钮」·所见即所得·影响成片故随工程存下、重开不丢）：
    //   白名单只放行这两个值；缺省/脏值＝不挂 shape 字段（矩形·与旧工程 JSON 一字不差）。
    if (cl.shape === 'rounded' || cl.shape === 'circle') clip.shape = cl.shape;
    // 画中画边框（玻璃质感 glass·用户 2026-07-20「流动玻璃质感的边框」·影响成片故随工程存下、重开不丢）：白名单只放行 glass；缺省/脏值＝不挂（无边框·零回归）。
    if (cl.border === 'glass') clip.border = 'glass';
    out.push(clip);
  }
  return out;
}

/** 解码：宽容重建轨道数组——非数组→空；坏轨（无 id / 未知 kind / 非对象）丢弃；其余原样带过（clips 再逐条净化）。 */
function sanitizeTracks(input: unknown): Track[] {
  if (!Array.isArray(input)) return [];
  const out: Track[] = [];
  for (const t of input) {
    if (!t || typeof t !== 'object') continue;
    const tr = t as Record<string, unknown>;
    const id = typeof tr.id === 'string' ? tr.id : '';
    if (!id || !isTrackKind(tr.kind)) continue;
    out.push({ id, kind: tr.kind, clips: sanitizeClips(tr.clips) });
  }
  return out;
}

/**
 * 编码：把剪辑器状态打成提交给后端的内容信封。
 *   只装「影响成片」的状态；subtitles 恒不填（字幕＝text 轨片段·单一可信来源在 tracks）。name 可选（改工程名时才带）。
 */
export function toProjectContent(state: StudioEditorState, name?: string): StudioProjectContent {
  // 画布整体带过；但「智能海报」若是本机会话临时地址（blob:/data:）就地丢掉——同源视频不可持久·海报同理，绝不把开不了的临时地址存进工程。
  const canvas: Project['canvas'] = { ...state.project.canvas };
  if (!isPersistablePoster(canvas.poster)) delete canvas.poster;
  const content: StudioProjectContent = {
    canvas,
    tracks: state.project.tracks,
    params: {
      subColor: state.subColor,
      subPos: state.subPos,
      srcW: state.srcW,
      srcH: state.srcH,
      srcUrl: state.srcUrl,
      srcDurSec: state.srcDurSec,
      hasAudio: state.hasAudio,
    },
  };
  // 整片输出效果：挂了才写进 params.outputEffects（没挂就不带·与旧工程 JSON 一字不差·往返无损）。放 params 里＝后端不透明存、前后端信封字段集不漂移。
  const oe = sanitizeOutputEffects(state.project.outputEffects);
  if (oe.length && content.params) content.params.outputEffects = oe;
  // 去黑边：开了才写进 params.autoDeblack（没开就不带·与旧工程 JSON 一字不差·往返无损）。
  if (state.project.autoDeblack === true && content.params) content.params.autoDeblack = true;
  // 素材库快照：有素材才写进 params.materials（用户 2026-07-17 画中画/导入/生成素材随工程存下、重开恢复）。
  //   只留同源地址——本机临时地址（blob:/data:）在此丢掉、url 置空（界面已在存档前把能上传的换成同源地址；换不到的诚实标缺失）。rec-0 主素材由 srcUrl 单独持久、不重复存。
  const mats = sanitizeMaterials(state.materials);
  if (mats.length && content.params) content.params.materials = mats;
  if (name !== undefined) content.name = name;
  return content;
}

/**
 * 解码：把后端存回的内容信封（可能来自老版本 / 损坏 / 手改）重建成剪辑器状态。
 *   缺字段→安全缺省（画布 1280×720 黑底、字幕白字底部、素材分辨率退画布尺寸）；坏轨/坏片段丢坏留好；绝不抛异常。
 */
export function fromProjectContent(content: StudioProjectContent | null | undefined): StudioEditorState {
  const c = content ?? {};
  const canvasIn = (c.canvas ?? {}) as Record<string, unknown>;
  const width = posInt(canvasIn.width, DEFAULT_W);
  const height = posInt(canvasIn.height, DEFAULT_H);
  const background =
    typeof canvasIn.background === 'string' && canvasIn.background ? canvasIn.background : DEFAULT_BG;
  const canvas: Project['canvas'] = { width, height, background };
  if (isFit(canvasIn.fit)) canvas.fit = canvasIn.fit;
  // 智能海报：只收得进能长期开的同源/网络地址；本机临时地址（blob:/data:）早在存档时就丢了，这里再兜一层，绝不把开不了的地址塞回画布。
  if (isPersistablePoster(canvasIn.poster)) canvas.poster = canvasIn.poster;

  const params = (c.params ?? {}) as StudioProjectParams;
  const project: Project = { canvas, tracks: sanitizeTracks(c.tracks) };
  const outputEffects = sanitizeOutputEffects(params.outputEffects);
  if (outputEffects.length) project.outputEffects = outputEffects; // 挂了才带这字段（没挂就不带·与旧工程 JSON 一字不差）
  if (params.autoDeblack === true) project.autoDeblack = true; // 开了才带这字段（没开就不带·向后兼容旧工程）
  return {
    project,
    subColor: isSubColor(params.subColor) ? params.subColor : 'white',
    subPos: isSubPos(params.subPos) ? params.subPos : 'bottom',
    srcW: posInt(params.srcW, width),
    srcH: posInt(params.srcH, height),
    srcUrl: typeof params.srcUrl === 'string' ? params.srcUrl : '',
    srcDurSec: Math.max(0, finite(params.srcDurSec, 0)),
    hasAudio: params.hasAudio === true,
    // 素材库快照：宽容重建（缺/坏/老工程→空数组·丢坏留好·只收长期可开地址）。rec-0 主素材由上面 srcUrl 重建、不在此列。
    materials: sanitizeMaterials(params.materials),
  };
}
