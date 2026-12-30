/**
 * 智能剪辑 · EDL 决策清单「落时间轴」纯核（开发计划二期 2.5）。
 *
 * 后端 /api/studio/edit 产出一份 EDL（剪辑决策清单，时间单位＝源视频毫秒）；本模块把其中「剪掉(cut)」的决策
 * 真正应用到时间线领域模型（timeline.ts 的 Project）——纯函数、零 DOM、零运行时依赖（只按 type 引 timeline，
 * 编译后被擦除），可被前端界面与后端回归门禁共用单测。
 *
 * 铁律（与 timeline.ts 一脉相承·开发文档§6.3）：入旧项目、出**新项目**，绝不就地改原对象——
 *   这样「应用 EDL」也是一次可撤销/可重做的编辑（撤销＝把上一版项目整份换回来），绝不做逐步逆操作。
 *
 * 口径统一（关键·防不同步错位）：cut 区间是「源视频时间」；先按视频轨各片段的 源→时间线 映射换算成
 *   「时间线时间」的剪掉区间并合并，再把这套剪掉区间**同时**作用到所有轨（视频/音频/字幕）——
 *   于是画面、声音、字幕一起前移，绝不各剪各的对不上（与 timeline.exportSubtitleCues 的交集重映射同一套思路）。
 *
 * 诚实边界 v1：只落地 action='cut'。keep 是隐含保留；speed/highlight/chapter 因领域模型 Clip 尚无
 *   变速/标记字段，本期**不自动应用**（summarizeEdl 如实计数，供界面提示用户手动处理），绝不假装已处理。
 */
import type { Project, Clip } from './timeline.js';

/** 亚毫秒级容差（秒）：与 timeline.ts 同口径，避免浮点误差把「恰在边界」误判成越界。 */
const EPS = 1e-6;

export type StudioEdlAction = 'keep' | 'cut' | 'speed' | 'highlight' | 'chapter';

/** 一条 EDL 决策（镜像引擎 studio.validate_edl 规整后的结构；start/end＝源视频**毫秒**）。 */
export interface StudioEdlSegment {
  segId: string;
  start: number;
  end: number;
  action: StudioEdlAction;
  factor?: number | null;
  reason?: string;
  locked?: boolean;
}

/** EDL 概览（供复核面板诚实展示：剪几段、约剪多少毫秒，以及本期不自动应用的标记数）。 */
export interface EdlSummary {
  /** 剪掉的段数（合并重叠前的原始 cut 条数）。 */
  cuts: number;
  /** 剪掉的总毫秒（源时间·合并重叠后，绝不因区间重叠而重复计数）。 */
  cutMs: number;
  /** keep 标记段数。 */
  kept: number;
  /** 变速段数（v1 暂不自动应用·计数用于诚实提示）。 */
  speed: number;
  /** 高亮段数（v1 暂不自动应用）。 */
  highlight: number;
  /** 章节标记段数（v1 暂不自动应用）。 */
  chapter: number;
}

/** 合并（秒）区间：排序并掉重叠/相邻，返回不相交升序。脏 / 零长区间丢弃。纯。 */
function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const valid = ranges
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e - s > EPS)
    .sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of valid) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + EPS) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** 时间线时刻 t（须落在保留区、不在任何 cut 内）压实（删掉其左侧所有剪掉区间）后落到的新时刻。纯。 */
function compactedTime(t: number, cuts: Array<[number, number]>): number {
  let shift = 0;
  for (const [cs, ce] of cuts) {
    if (ce <= t + EPS) shift += ce - cs;
    else break;
  }
  return Math.max(0, t - shift);
}

/** [clipStart,clipEnd] 内、剔除所有 cut 区间后剩下的保留子区间（时间线秒·升序）。纯。 */
function keptWithin(clipStart: number, clipEnd: number, cuts: Array<[number, number]>): Array<[number, number]> {
  const kept: Array<[number, number]> = [];
  let cur = clipStart;
  for (const [cs, ce] of cuts) {
    if (ce <= cur + EPS) continue; // 整段在游标左侧
    if (cs >= clipEnd - EPS) break; // 整段在片段右侧（后面只会更靠右）
    const cutS = Math.max(cs, clipStart);
    if (cutS - cur > EPS) kept.push([cur, cutS]);
    cur = Math.min(ce, clipEnd);
    if (cur >= clipEnd - EPS) break;
  }
  if (clipEnd - cur > EPS) kept.push([cur, clipEnd]);
  return kept;
}

/** 把「源视频毫秒」的 cut 区间，按视频轨各片段的 源→时间线 映射换算成「时间线秒」的剪掉区间并合并。纯。 */
function timelineCutRanges(project: Project, cutMsRanges: Array<[number, number]>): Array<[number, number]> {
  const vt = project.tracks.find((t) => t.kind === 'video');
  if (!vt) return [];
  const tl: Array<[number, number]> = [];
  for (const c of vt.clips) {
    const srcStart = c.inPoint;
    const srcEnd = c.inPoint + c.duration;
    for (const [csMs, ceMs] of cutMsRanges) {
      const s = Math.max(csMs / 1000, srcStart);
      const e = Math.min(ceMs / 1000, srcEnd);
      if (e - s > EPS) tl.push([c.start + (s - srcStart), c.start + (e - srcStart)]);
    }
  }
  return mergeRanges(tl);
}

/**
 * 把 EDL 的「剪掉(cut)」决策落到时间线：所有轨按同一套时间线剪掉区间删段并压实（画面/声音/字幕一起前移，不错位）。
 * 无视频轨、或没有任何有效 cut → 原样返回（不产空时间线；到底剪没剪由调用方按前后总时长判断）。纯不可变。
 */
export function applyEdlToTimeline(project: Project, segments: StudioEdlSegment[]): Project {
  const cutMs = mergeRanges(
    (segments || [])
      .filter((s) => s && s.action === 'cut' && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
      .map((s) => [s.start, s.end] as [number, number]),
  );
  if (cutMs.length === 0) return project;
  const cuts = timelineCutRanges(project, cutMs);
  if (cuts.length === 0) return project;

  const tracks = project.tracks.map((track) => {
    const clips: Clip[] = [];
    for (const c of track.clips) {
      const clipEnd = c.start + c.duration;
      const kept = keptWithin(c.start, clipEnd, cuts);
      if (kept.length === 0) continue; // 整段落在剪掉区间里 → 整段删掉
      const whole = kept.length === 1 && kept[0][0] <= c.start + EPS && kept[0][1] >= clipEnd - EPS;
      let n = 0;
      for (const [s, e] of kept) {
        n += 1;
        clips.push({
          ...c,
          id: whole ? c.id : `${c.id}~e${n}`,
          start: compactedTime(s, cuts),
          duration: e - s,
          inPoint: c.inPoint + (s - c.start),
        });
      }
    }
    return { ...track, clips };
  });

  return { ...project, tracks };
}

/** EDL 概览计数（供复核面板诚实展示）。cutMs＝合并重叠后的剪掉总毫秒（源时间）。纯。 */
export function summarizeEdl(segments: StudioEdlSegment[]): EdlSummary {
  const list = segments || [];
  const cutMerged = mergeRanges(
    list
      .filter((s) => s && s.action === 'cut' && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
      .map((s) => [s.start, s.end] as [number, number]),
  );
  const cutMs = cutMerged.reduce((sum, [s, e]) => sum + (e - s), 0);
  const count = (a: StudioEdlAction) => list.filter((s) => s && s.action === a).length;
  return {
    cuts: count('cut'),
    cutMs,
    kept: count('keep'),
    speed: count('speed'),
    highlight: count('highlight'),
    chapter: count('chapter'),
  };
}
