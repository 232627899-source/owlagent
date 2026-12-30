// 视频创作台·请求负载解析族（2026-08-23 从 studio/routes.ts 拆出）：时间线片段/效果白名单/导出画布/字幕 cues/
// 覆盖层/音频轨/多素材下标等前端送来的一切脏值，全部在这里清洗成引擎能信的干净结构——纯函数·绝不抛错·
// 脏值一律回安全缺省（绝不把脏数据透进引擎）。routes.ts 保留路由工厂与流式骨架，并再导出本族（消费方 import 路径不变）。

/** 时间线片段「效果层」白名单：只放**引擎导出路径已真能烧出来**的效果类型。
 *  主流剪辑式非破坏叠加——每个片段可挂若干效果（如「去掉声音」「锐化增清」「变速」），导出时引擎按段翻成 ffmpeg filter 一次性烧进成片。
 *  每上线一个新效果的真实 burn（screencut 逐段能烧），就往这里加一个类型；引擎烧不了的绝不放进来假装转发（诚实边界）。
 *  声音组 mute/denoise/loudnorm 往音频链尾烧；画面组 sharpen 往视频链尾烧一条逐帧 unsharp（不改尺寸/时长·可与声音效果同段叠加）；
 *  fade「首尾淡入淡出」画面 + 声音一起淡（按该段自身时长把淡出放到段尾·单段即等同老「整段片头淡入/片尾淡出」·多段成段间过黑转场）；
 *  变时长组 speed/freeze/boomerang（变速 / 定格结尾 / 来回循环）——改的是该段**输出时长**：引擎 _seg_speed_rate（setpts + 同步 atempo 保音调）/ _seg_freeze_hold（片尾 tpad 克隆末帧多停）/ _seg_has_boomerang（正放接倒放并静音）逐段读参数烧，合成顺序恒为「变速→来回循环→定格」；
 *    前端 clipOutputDuration 用同一套算法把字幕重映射到变化后的时间轴（两端分毫不差·字幕不跑偏）。params 里的 rate/hold 交给引擎夹取上下限（后端只原样透标量·绝不第三处再抄一份夹取常量·防漂移）。
 *  注：转竖屏 / 去黑边属**整片画布 / 探测**选项（走 canvas / deblack 参数）、加进度条属**整片输出效果**（走 STUDIO_OUTPUT_EFFECT_ORDER）——都不是逐段效果，故不在本白名单里（各按各的路透进引擎）。
 *  美化衬底 2026-07-22 起**双轨**：整片输出效果（没选中段时点·走 output_effects）＋**逐段效果**（用户「选中某个素材点美化衬底，只有这个素材生效」——选中段时点挂到该段·走本白名单进引擎逐段烧）。 */
export const STUDIO_EFFECT_TYPES: ReadonlySet<string> = new Set(['mute', 'denoise', 'loudnorm', 'sharpen', 'fade', 'speed', 'freeze', 'boomerang', 'beautify']);

export type StudioSegEffect = { type: string; params?: Record<string, number | string | boolean> };

/** 把前端送来的某段效果清单**清洗成只含白名单效果**的干净数组（模块级纯函数·可单测）：
 *  丢掉未知/引擎烧不了的类型、同类只留一个（单实例语义：叠加＝不同效果各一层，不是同种叠两次）、params 只留原始标量。
 *  非数组/脏值一律返回 []（绝不抛错、绝不把脏数据透进引擎）。 */
export function sanitizeStudioEffects(raw: unknown): StudioSegEffect[] {
  if (!Array.isArray(raw)) return [];
  const out: StudioSegEffect[] = [];
  const seen = new Set<string>();
  for (const it of raw) {
    if (!it || typeof it !== 'object') continue;
    const type = String((it as { type?: unknown }).type ?? '');
    if (!STUDIO_EFFECT_TYPES.has(type) || seen.has(type)) continue; // 未知效果丢弃·同类只留一个
    seen.add(type);
    const eff: StudioSegEffect = { type };
    const p = (it as { params?: unknown }).params;
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      const params: Record<string, number | string | boolean> = {};
      for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
        if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') params[k] = v;
      }
      if (Object.keys(params).length) eff.params = params;
    }
    out.push(eff);
  }
  return out;
}

/** 整片输出效果白名单：导出时对「拼好的整段成片」整体套一遍的美化（不是逐段挂在片段上的实时效果）。
 *  只认 beautify（美化衬底）与 progress（加进度条），且固定顺序恒为「先衬底后进度条」（与引擎 _OUTPUT_EFFECT_ORDER 一致·回执不撒谎）。
 *  每上线一个新的整片效果的真实渲染（screencut._apply_output_effects 里认得），就往这里加一个；引擎套不了的绝不放进来假装转发（诚实边界）。 */
export const STUDIO_OUTPUT_EFFECT_ORDER: readonly string[] = ['beautify', 'progress'];

/** 把前端送来的整片输出效果清单清洗成只含白名单、去重、按固定顺序排列的字符串数组（模块级纯函数·可单测）。
 *  元素可是字符串或 {type:…} 对象（与逐段效果同形，前端好复用）；非数组/脏值/空一律返回 []（→导出不套任何整片效果·零回归）。绝不臆造。 */
export function sanitizeStudioOutputEffects(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const it of raw) {
    const type = typeof it === 'string' ? it : it && typeof it === 'object' ? String((it as { type?: unknown }).type ?? '') : '';
    if (STUDIO_OUTPUT_EFFECT_ORDER.includes(type)) seen.add(type);
  }
  return STUDIO_OUTPUT_EFFECT_ORDER.filter((t) => seen.has(t));
}

// ============ 导出请求的共用解析器（单素材 /timeline-export 与多素材 /timeline-export-multi 共用·同一逻辑只留一处） ============
//   都吃**已解析好的值**（unknown）——单素材侧从查询串 JSON.parse 出来、多素材侧从请求体首行 JSON 头里取出来，各自的传输差异留在各自端点，
//   解析/清洗/白名单这套逻辑只在这里写一份。脏/缺一律安全退（绝不抛、绝不把脏数据透进引擎）。

/** 安全 JSON 解析：空/未定义→返回 fallback；坏 JSON→返回 fallback（绝不抛）。单素材侧把查询串里的各字段解析成值再喂给下面的共用解析器。 */
export function safeJsonParse(str: string | undefined | null, fallback: unknown): unknown {
  if (str == null || str === '') return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/** 单素材时间线片段：[start,end]（源内秒）或带该段效果层的 [start,end,effects]。
 *  逐段：两端强转数字、时长 <=0.02s 丢弃、effects 走 sanitizeStudioEffects 白名单清洗（无效果的段仍是 2 元组·与引擎逐字节零回归）。 */
export function parseTimelineSegments(
  raw: unknown,
): Array<[number, number] | [number, number, StudioSegEffect[]]> {
  const segments: Array<[number, number] | [number, number, StudioSegEffect[]]> = [];
  if (!Array.isArray(raw)) return segments;
  for (const it of raw) {
    if (Array.isArray(it) && it.length >= 2) {
      const s = Number(it[0]);
      const e = Number(it[1]);
      if (Number.isFinite(s) && Number.isFinite(e) && e - s > 0.02) {
        const effects = it.length > 2 ? sanitizeStudioEffects(it[2]) : [];
        segments.push(effects.length ? [s, e, effects] : [s, e]);
      }
    }
  }
  return segments;
}

/** 底轨画面框放大上限（画布的 8 倍）：必须与前端 timeline.ts 的 MAX_BOX_SCALE、引擎 screencut.py 的 _BOX_MAX_SCALE 同值——
 *  下游（本清洗）的上限绝不能小于上游（前端）产出，否则「放大到超出画布看局部」会在导出这一环被悄悄砍回铺满（5e 串接管道铁律·全链上限一起抬）。 */
const MAX_EXPORT_BOX_SCALE = 8;

/** 清洗底轨画面框（W6·[source,s,e,effects,box] 的第 5 位·归一 {x,y,w,h}）：底轨这段在预览里被拖成画中画小窗（四周留黑）、或**放大到超出画布只看放大后的局部**（w/h>1·用户 2026-07-18）时才带。
 *  非对象/任一轴非有限数→null（只丢框、退回「铺满画布」老渲染·绝不因脏框丢整段视频）。
 *  w/h 夹 [0.02, 8]（至少留面积·至多放大到画布 8 倍·与前端 MAX_BOX_SCALE / 引擎 _BOX_MAX_SCALE 同口径——**绝不把放大框砍回铺满**，否则导出这环把「放大看局部」悄悄失效）；
 *  x/y 按「主流剪辑式放大即平移」夹：没放大（size<1）→[0, 1−size]（与老口径一字不变·零回归）；放大（size≥1）→[1−size, 0]（可负·放大后平移决定看哪块局部·画布恒被填满不露黑边）。
 *  与前端 clampBoxPos / 引擎 _box_pos_norm 同一式；精细收口再交引擎 _seg_box_norm 防御纵深。 */
export function sanitizeExportBox(raw: unknown): { x: number; y: number; w: number; h: number } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const x = Number(o.x), y = Number(o.y), w = Number(o.w), h = Number(o.h);
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null; // 有任何非有限数→丢框（退回铺满·不炸）
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  // 放大即平移（与前端 clampBoxPos / 引擎 _box_pos_norm 同一式）：size<1 → pos∈[0,1−size]（零回归·老框原样）；size≥1 → pos∈[1−size,0]（可负·放大后平移看局部）。
  const clampPos = (pos: number, size: number): number => clamp(pos, Math.min(0, 1 - size), Math.max(0, 1 - size));
  const cw = clamp(w, 0.02, MAX_EXPORT_BOX_SCALE);
  const ch = clamp(h, 0.02, MAX_EXPORT_BOX_SCALE);
  return { x: clampPos(x, cw), y: clampPos(y, ch), w: cw, h: ch };
}

/** 清洗叠加层的**源图裁剪框**（用户 2026-07-18「图片在线实时剪切」·归一 {x,y,w,h}·相对**素材本身** 0..1·左上原点·与画布上的叠加框是两回事）：从原素材裁出哪块矩形再叠上。
 *  非对象/任一轴非有限数/满幅 {0,0,1,1}（整幅都要·没真裁）→ null＝不裁（该层导出与没有裁剪逐字节一致·零回归·绝不因缺它丢层）。
 *  与前端 resolveCrop / 引擎 _crop_norm 同一套口径：w/h 夹 [0.02, 1]（不能裁得比整幅大·至少留 2%）；x/y 夹 [0, 1−w]／[0, 1−h]（裁剪框整块落在源图内·绝不越界让 ffmpeg 炸）。 */
export function sanitizeExportCrop(raw: unknown): { x: number; y: number; w: number; h: number } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const x = Number(o.x), y = Number(o.y), w = Number(o.w), h = Number(o.h);
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null; // 有任何非有限数→不裁（退回整幅·不炸）
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  const cw = clamp(w, 0.02, 1);
  const ch = clamp(h, 0.02, 1);
  const cx = clamp(x, 0, 1 - cw);
  const cy = clamp(y, 0, 1 - ch);
  if (cw >= 1 - 1e-6 && ch >= 1 - 1e-6 && cx <= 1e-6 && cy <= 1e-6) return null; // 满幅＝没真裁·当不裁（零回归）
  return { x: cx, y: cy, w: cw, h: ch };
}

/** 多素材时间线片段：[source,start,end]（source＝取自第几个素材·0 基整数；start/end 是**该素材内**的秒）或带效果层的 [source,start,end,effects]；
 *  底轨这段被拖成画中画框（W6）时带第 5 位归一框 [source,start,end,effects,box]（此时 effects 恒在位·可空数组·占位对齐）。
 *  逐段：source 必须是 [0,srcCount) 的整数、两端强转数字、时长 <=0.02s 丢弃、effects 白名单清洗（无效果的段仍是 3 元组）、box 结构清洗（脏框只丢框退回铺满·不丢段）。source 越界的段整段丢弃（绝不指向不存在的素材）。 */
export function parseTimelineSegmentsMulti(
  raw: unknown,
  srcCount: number,
): Array<[number, number, number] | [number, number, number, StudioSegEffect[]] | [number, number, number, StudioSegEffect[], { x: number; y: number; w: number; h: number }]> {
  const segments: Array<[number, number, number] | [number, number, number, StudioSegEffect[]] | [number, number, number, StudioSegEffect[], { x: number; y: number; w: number; h: number }]> = [];
  if (!Array.isArray(raw) || !Number.isInteger(srcCount) || srcCount <= 0) return segments;
  for (const it of raw) {
    if (Array.isArray(it) && it.length >= 3) {
      const p = Number(it[0]);
      const s = Number(it[1]);
      const e = Number(it[2]);
      if (Number.isInteger(p) && p >= 0 && p < srcCount && Number.isFinite(s) && Number.isFinite(e) && e - s > 0.02) {
        const effects = it.length > 3 ? sanitizeStudioEffects(it[3]) : [];
        const box = it.length > 4 ? sanitizeExportBox(it[4]) : null; // 底轨这段被拖成画中画框（W6）→ 带上；脏框只丢框、退回铺满画布（绝不丢整段视频）
        if (box) segments.push([p, s, e, effects, box]);
        else segments.push(effects.length ? [p, s, e, effects] : [p, s, e]);
      }
    }
  }
  return segments;
}

/** 画中画叠加层清单：[{source,s,e,t,x,y,w,h[,rotate][,opacity]},…]（source＝取自第几个素材·0 基整数；s/e＝该素材内秒；t＝出现在成片的秒；x/y/w/h＝画布归一框 0..1·左上原点·占画布宽/高比例）。
 *  rotate＝画中画整体旋转角度（度·正数顺时针·缺省 0＝不转）；opacity＝画中画整体不透明度（0..1·缺省 1＝全不透明）。这两项是**可选变换**：不填/非有限数一律当缺省（绝不因缺它们丢层）。
 *  逐层：source 必须是 [0,srcCount) 的整数、s/e/t/x/y/w/h 全强转有限数、时长 <=0.02s 或 w<=0/h<=0 的空层整层丢；越界 source / 非法数一律整层丢
 *  （绝不指向不存在的素材·绝不把脏框透进引擎）。坐标越界的精细夹紧留给引擎 export_composite（防御纵深·这里先挡结构性脏值）。非数组一律 []。
 *  **零回归红线**：rotate/opacity 只在**真设过（非缺省）**时才写进条目——没设旋转/透明度的老工程/老导出计划逐字节维持 {source,s,e,t,x,y,w,h}（与引擎 export_composite 同口径）。 */
export function parseOverlays(
  raw: unknown,
  srcCount: number,
): Array<{ source: number; s: number; e: number; t: number; x: number; y: number; w: number; h: number; rotate?: number; opacity?: number; crop?: { x: number; y: number; w: number; h: number }; effects?: string[]; shape?: string; border?: string; rate?: number }> {
  const overlays: Array<{ source: number; s: number; e: number; t: number; x: number; y: number; w: number; h: number; rotate?: number; opacity?: number; crop?: { x: number; y: number; w: number; h: number }; effects?: string[]; shape?: string; border?: string }> = [];
  if (!Array.isArray(raw) || !Number.isInteger(srcCount) || srcCount <= 0) return overlays;
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const o = it as Record<string, unknown>;
    const source = Number(o.source);
    const s = Number(o.s);
    const e = Number(o.e);
    const t = Number(o.t);
    const x = Number(o.x);
    const y = Number(o.y);
    const w = Number(o.w);
    const h = Number(o.h);
    if (!Number.isInteger(source) || source < 0 || source >= srcCount) continue; // source 越界/非整→整层丢
    if (![s, e, t, x, y, w, h].every((n) => Number.isFinite(n))) continue; // 有任何非有限数→整层丢（绝不透脏框）
    if (e - s <= 0.02 || w <= 0 || h <= 0) continue; // 空层（零时长/零面积）丢弃
    const ov: { source: number; s: number; e: number; t: number; x: number; y: number; w: number; h: number; rotate?: number; opacity?: number; crop?: { x: number; y: number; w: number; h: number }; effects?: string[]; shape?: string; border?: string; rate?: number } = { source, s, e, t, x, y, w, h };
    // 旋转/不透明度（可选变换）：非有限数一律当缺省（rotate 0·opacity 1）·只在真设过（非缺省）时才写进条目·夹到合法范围（精细收口再交引擎防御纵深）
    const rotate = Number(o.rotate);
    if (Number.isFinite(rotate) && Math.abs(rotate) > 1e-6) ov.rotate = clamp(rotate, -360, 360);
    const opacity = Number(o.opacity);
    if (Number.isFinite(opacity) && opacity < 1 - 1e-6) ov.opacity = clamp(opacity, 0, 1);
    // 源图裁剪框（可选·用户 2026-07-18「图片在线实时剪切」）：只在真裁过（非满幅/结构合法）时才写进条目·脏框/满幅一律不带（退回整幅·零回归·绝不因缺它丢层）
    const crop = sanitizeExportCrop(o.crop);
    if (crop) ov.crop = crop;
    // 叠加层效果（可选）：白名单放行 'mute'（原声不混进成片）/'beautify'（小窗级裱衬底）/'sharpen'（锐化增清）/'fade'（首尾淡入淡出·用户 2026-07-23 画中画效果也要所见即所得）；其余一律丢弃（诚实不臆造）
    if (Array.isArray(o.effects)) {
      const effs = o.effects.filter((x): x is string => x === 'mute' || x === 'beautify' || x === 'sharpen' || x === 'fade');
      if (effs.length) ov.effects = effs;
    }
    // 变速倍率（可选·用户 2026-07-23 画中画变速也要真生效）：有限正数且 ≠1 才透给引擎（按倍率缩放素材区间·脏值一律当原速）
    const rate = Number(o.rate);
    if (Number.isFinite(rate) && rate > 0 && Math.abs(rate - 1) > 1e-6) ov.rate = Math.min(4, Math.max(0.25, rate));
    // 画中画外形（可选·用户 2026-07-20「圆角、圆形按钮」）：白名单只放行 rounded/circle；其余一律当矩形（零回归·绝不透脏值）
    if (o.shape === 'rounded' || o.shape === 'circle') ov.shape = o.shape;
    // 画中画边框（可选·用户 2026-07-20「流动玻璃质感」）：白名单只放行 glass；其余一律当无边框（零回归）
    if (o.border === 'glass') ov.border = 'glass';
    overlays.push(ov);
  }
  return overlays;
}

/** 纯音频轨清单（字幕配音/配乐等·无画面·只贡献声音）：[{source,s,e,t},…]（source＝取自第几个素材·0 基整数；s/e＝该音频内秒；t＝在成片时间轴出现的秒·字幕配音对齐它那句字幕的出现时刻）。
 *  逐条：source 必须是 [0,srcCount) 的整数、s/e/t 全强转有限数、时长 <=0.02s 的空段整条丢；越界 source / 非法数一律整条丢
 *  （绝不指向不存在的素材·绝不把脏值透进引擎）。精细夹紧（s/e 夹到素材真实时长、t 夹 >=0）留给引擎 export_composite（防御纵深·这里先挡结构性脏值）。非数组一律 []。 */
export function parseAudios(
  raw: unknown,
  srcCount: number,
): Array<{ source: number; s: number; e: number; t: number; rate?: number; fade?: boolean }> {
  const audios: Array<{ source: number; s: number; e: number; t: number; rate?: number; fade?: boolean }> = [];
  if (!Array.isArray(raw) || !Number.isInteger(srcCount) || srcCount <= 0) return audios;
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const o = it as Record<string, unknown>;
    const source = Number(o.source);
    const s = Number(o.s);
    const e = Number(o.e);
    const t = Number(o.t);
    if (!Number.isInteger(source) || source < 0 || source >= srcCount) continue; // source 越界/非整→整条丢
    if (![s, e, t].every((n) => Number.isFinite(n))) continue; // 有任何非有限数→整条丢（绝不透脏值）
    if (e - s <= 0.02) continue; // 切不出实长的配音/配乐丢弃（绝不混一段空声）
    const au: { source: number; s: number; e: number; t: number; rate?: number; fade?: boolean } = { source, s, e, t };
    const rate = Number(o.rate); // 变速倍率（可选·与叠加层同口径）：有限正数且 ≠1 才透
    if (Number.isFinite(rate) && rate > 0 && Math.abs(rate - 1) > 1e-6) au.rate = Math.min(4, Math.max(0.25, rate));
    if (o.fade === true) au.fade = true; // 首尾淡入淡出（可选·引擎 afade·与叠加层同口径）
    audios.push(au);
  }
  return audios;
}

/** 静态图源下标清单（字幕一键配图落成的图片素材·[下标…]）：只留 [0,srcCount) 内的整数、去重、丢非法/越界。
 *  这些下标对应的素材是单张图片（无「时长」概念）——引擎 export_composite 会跳过探测、以 -loop 1 -t 把图循环成
 *  定长视频流当画中画叠上（复用现成叠加链）。非数组一律 []（零回归·全按视频素材处理）。 */
export function parseImageSources(raw: unknown, srcCount: number): number[] {
  if (!Array.isArray(raw) || !Number.isInteger(srcCount) || srcCount <= 0) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const v of raw) {
    // 数组元素本身就是「素材下标」，只认真正的数字：绝不用 Number() 强转——那会把 null/''/false 悄悄变成 0、把 '2' 变成 2，
    // 反而凭空造出一个错误的图源下标（Number(null)===0）。宁可漏认一个脏值，也绝不误指到某个素材上。
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= srcCount || seen.has(v)) continue; // 非数字/非整/越界/重复→丢（1.5 这类小数也丢·绝不四舍五入误指·与 parseAudios/parseOverlays 同口径）
    seen.add(v);
    out.push(v);
  }
  return out;
}

/** 智能海报背景素材下标（草稿参数一键按字幕/讲解生成的背景图·**单个**下标·非画中画）：只认 [0,srcCount) 内的整数，其余一律 undefined。
 *  引擎 export_composite 会把它当静态图（不探测·哨兵时长·无声）·仅 contain 装框时垫到底面每段的黑边留白处（cover/blur 铺满无黑边则弃用）。
 *  与 parseImageSources 同口径「绝不用 Number() 强转」——宁可漏认脏值，也绝不把 null/''/false 悄悄变成下标 0 误指到某素材上。 */
export function parsePosterSource(raw: unknown, srcCount: number): number | undefined {
  if (!Number.isInteger(srcCount) || srcCount <= 0) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw >= srcCount) return undefined; // 非数字/非整/越界（1.5 小数也丢·不四舍五入误指）→ 无海报
  return raw;
}

/** 目标画布（竖/横/方切换）：脏/缺一律 undefined（单素材→按素材原尺寸导出·零回归；多素材→引擎会如实报 no_canvas）。
 *  宽高强转正偶数（H.264 要偶数·与实际输出尺寸一致回执才不撒谎），fit 只认 cover/blur 其余一律 contain。 */
export function parseExportCanvas(
  raw: unknown,
): { width: number; height: number; fit: 'contain' | 'cover' | 'blur' } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cw = Math.round(Number((raw as { width?: unknown }).width));
  const ch = Math.round(Number((raw as { height?: unknown }).height));
  const rawFit = (raw as { fit?: unknown }).fit;
  const cf: 'contain' | 'cover' | 'blur' = rawFit === 'cover' || rawFit === 'blur' ? rawFit : 'contain';
  if (Number.isFinite(cw) && Number.isFinite(ch) && cw >= 2 && ch >= 2) {
    return { width: cw - (cw % 2), height: ch - (ch % 2), fit: cf };
  }
  return undefined;
}

/** 逐句字幕外观（清洗后转发给引擎的 style·引擎读 c["style"] 再 normalize_subtitle_look 编成内联标签）：
 *  三档 color/pos/size 是底子；x/y＝自由位置（归一中心·用户 2026-07-18「字幕可在预览里拖动位置」）；scale＝自由缩放（拖四角改大小）。 */
type ExportCueStyle = { color: string; pos: string; size: string; x?: number; y?: number; scale?: number };

/** 可编辑字幕轨（前端已按导出压缩时间重映射成秒·[{start,end,text,style?}]）：脏/缺/空一律 undefined（→不烧字幕·零回归）。
 *  最终归一（秒→毫秒·丢空句·排序·坐标夹取）在引擎 normalize_export_cues / normalize_subtitle_look 里做，这里只安全解析+清洗白名单（同一逻辑只留一处·绝不在此重复夹取）。
 *  style＝逐句外观：颜色 white/yellow/black·位置 bottom/top·字号 xsmall/small/normal/large 三轴都在白名单才当一条完整逐句外观带上（缺一轴＝当没给·该句用整片默认）；
 *  自由位置 x/y（归一中心·成对且有限才转发）与自由缩放 scale（有限正数才转发）是可选加成——用户 2026-07-18「字幕也要能在预览里拖动位置、拖四角缩放大小」，
 *  两者只在**已有合法三档**的基础上附加，绝不单独成style（与前端 normalizeSubtitleStyle / 引擎 normalize_subtitle_look 成对/正数口径一致·防脏值透进引擎）。 */
export function parseExportCues(
  raw: unknown,
): Array<{ start: number; end: number; text: string; style?: ExportCueStyle }> | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const cleaned: Array<{ start: number; end: number; text: string; style?: ExportCueStyle }> = [];
  for (const it of raw) {
    if (it && typeof it === 'object') {
      const s = Number((it as { start?: unknown }).start);
      const e = Number((it as { end?: unknown }).end);
      const t = String((it as { text?: unknown }).text ?? '').trim();
      if (Number.isFinite(s) && Number.isFinite(e) && t) {
        const cue: { start: number; end: number; text: string; style?: ExportCueStyle } = { start: s, end: e, text: t };
        const rawStyle = (it as { style?: unknown }).style;
        if (rawStyle && typeof rawStyle === 'object') {
          const color = String((rawStyle as { color?: unknown }).color ?? '');
          const pos = String((rawStyle as { pos?: unknown }).pos ?? '');
          const size = String((rawStyle as { size?: unknown }).size ?? '');
          if (
            (color === 'white' || color === 'yellow' || color === 'black') &&
            (pos === 'bottom' || pos === 'top') &&
            (size === 'xsmall' || size === 'small' || size === 'normal' || size === 'large')
          ) {
            const style: ExportCueStyle = { color, pos, size };
            // 自由位置 x/y：归一中心·成对且有限才转发（缺一个＝当没自由定位）；不在此夹 0..1，交引擎 normalize_subtitle_look 单一收口（同一逻辑只留一处）。
            const x = Number((rawStyle as { x?: unknown }).x);
            const y = Number((rawStyle as { y?: unknown }).y);
            if (Number.isFinite(x) && Number.isFinite(y)) { style.x = x; style.y = y; }
            // 自由缩放 scale：有限正数才转发（拖四角改大小·覆盖字号档）；不在此夹 0.1..10，同样交引擎收口。
            const scale = Number((rawStyle as { scale?: unknown }).scale);
            if (Number.isFinite(scale) && scale > 0) { style.scale = scale; }
            cue.style = style;
          }
        }
        cleaned.push(cue);
      }
    }
  }
  return cleaned.length ? cleaned : undefined;
}

/** 字幕整轨颜色/位置样式（cueStyle）：只认白名单值（颜色 white/yellow/black·位置 bottom/top），脏/缺/两轴都无一律 undefined（→引擎默认白字底部·零回归）。 */
export function parseExportCueStyle(raw: unknown): { color?: string; position?: string; fontSize?: number; marginV?: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const color = String((raw as { color?: unknown }).color ?? '');
  const position = String((raw as { position?: unknown }).position ?? '');
  const fontSize = Number((raw as { fontSize?: unknown }).fontSize);
  const marginV = Number((raw as { marginV?: unknown }).marginV);
  const st: { color?: string; position?: string; fontSize?: number; marginV?: number } = {};
  if (color === 'white' || color === 'yellow' || color === 'black') st.color = color;
  if (position === 'bottom' || position === 'top') st.position = position;
  if (Number.isInteger(fontSize) && fontSize >= 6 && fontSize <= 200) st.fontSize = fontSize;
  if (Number.isInteger(marginV) && marginV >= 0 && marginV <= 500) st.marginV = marginV;
  return Object.keys(st).length ? st : undefined;
}
