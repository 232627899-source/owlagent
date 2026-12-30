/**
 * 拖拽框归一换算（2026-08-24 从 StudioEditor 等价拆出·纯函数零依赖）：
 * 画中画框（boxDragResult）与裁剪框（cropDragResult）共用同一套数学——
 * move 平移整框、四角各自固定对角改大小；位移按区域尺寸归一。写回时由调用方再统一收口（画布内/原图内/至少留 2%）。
 * 独立单测见 test/dragmath.test.ts。
 */

export interface DragBoxState {
  kind: 'move' | 'nw' | 'ne' | 'sw' | 'se';
  startX: number;
  startY: number;
  /** 区域宽（舞台像素宽 boxDrag=stageW / 原图区域宽 cropDrag=areaW）。 */
  areaW: number;
  /** 区域高。 */
  areaH: number;
  origBox: { x: number; y: number; w: number; h: number };
}

/** 把一次拖拽换算成「新归一框」（纯·从 origBox 起算）：move 平移整框、四角各自固定对角改大小。 */
export function dragBoxResult(d: DragBoxState, clientX: number, clientY: number): { x: number; y: number; w: number; h: number } {
  const dx = (clientX - d.startX) / d.areaW; // 归一位移
  const dy = (clientY - d.startY) / d.areaH;
  const o = d.origBox;
  if (d.kind === 'move') return { x: o.x + dx, y: o.y + dy, w: o.w, h: o.h };
  let { x, y, w, h } = o; // 缩放：拖的那角动、对角固定
  if (d.kind === 'se') { w = o.w + dx; h = o.h + dy; }            // 拖右下：只长宽高
  else if (d.kind === 'ne') { w = o.w + dx; y = o.y + dy; h = o.h - dy; } // 拖右上：宽随右、上边随之
  else if (d.kind === 'sw') { x = o.x + dx; w = o.w - dx; h = o.h + dy; } // 拖左下：左边随之、高随下
  else { x = o.x + dx; w = o.w - dx; y = o.y + dy; h = o.h - dy; }        // 拖左上（nw）：左上两边都随
  return { x, y, w, h };
}

// —— 字幕拖拽几何（2026-08-24 从 StudioEditor 等价随迁·与上方框拖拽同一族）：move 平移中心到新点；
//    四角按「指针到中心的距离比」以中心为轴对称缩放（钉住中心不跑位）。位置/缩放落域操作复用 timeline 的 setClipSubtitlePos/Scale。 ——
import { setClipSubtitlePos, setClipSubtitleScale, type Project } from './timeline';

export type SubDragKind = 'move' | 'nw' | 'ne' | 'sw' | 'se';
export interface SubDragState {
  kind: SubDragKind;
  clipId: string;
  startX: number; startY: number;   // 按下时的 client 坐标
  stageW: number; stageH: number;   // 按下那刻画布像素宽高（位移换算成归一）
  captionW?: number; captionH?: number;
  baseCX: number; baseCY: number;   // 按下时实测的字幕中心（归一 0..1·移动从它起算、缩放钉在它上）
  centerClientX: number; centerClientY: number; // 按下时实测的字幕中心（client 像素·缩放按到它的距离比算倍率）
  startDist: number;                // 按下时指针到中心的像素距离（缩放基准·拖远＝放大、拖近＝缩小）
  baseScale: number;                // 按下时的有效缩放倍率（档位或已有 scale ÷100）
  baseSnapshot: string;             // 按下时的项目 JSON（松手当「改前快照」压栈）
  base: Project;                    // 按下时的项目对象（每次 pointermove 从它重算·非累积）
  origStyleJSON: string;            // 按下时该句外观 JSON（松手比对·没净变化不进历史）
  moved: boolean;                   // 是否已拖过阈值（纯点击不转自由定位·只选中）
}
/** 把一次字幕拖拽换算成「新项目」（纯·从 base 起算·非累积）：move 平移中心到新点；四角按「指针到中心的距离比」以中心为轴对称缩放（钉住中心不跑位）。 */
export function subDragResult(d: SubDragState, clientX: number, clientY: number): Project {
  const within = (value: number, extent: number | undefined, stage: number, ratio = 1) => {
    if (!extent || stage <= 0) return value;
    const edge = Math.min(.5, .02 + extent * ratio / (2 * stage));
    return Math.max(edge, Math.min(1 - edge, value));
  };
  if (d.kind === 'move') {
    const nx = d.baseCX + (clientX - d.startX) / d.stageW; // 归一新中心（setClipSubtitlePos 内部再夹 0..1）
    const ny = d.baseCY + (clientY - d.startY) / d.stageH;
    return setClipSubtitlePos(d.base, d.clipId, within(nx, d.captionW, d.stageW), within(ny, d.captionH, d.stageH));
  }
  // 四角缩放：中心钉在实测中心（先把这句钉成自由定位到中心·缩放才不跑位），倍率＝当前指针到中心距离 ÷ 起拖时距离
  const dist = Math.hypot(clientX - d.centerClientX, clientY - d.centerClientY);
  const ratio = d.startDist > 0 ? dist / d.startDist : 1;
  const scale = d.baseScale * ratio; // setClipSubtitleScale 内部再夹 0.1..10
  const effective = Math.min(10, Math.max(.1, scale)) / d.baseScale;
  let p = setClipSubtitlePos(d.base, d.clipId,
    within(d.baseCX, d.captionW, d.stageW, effective), within(d.baseCY, d.captionH, d.stageH, effective));
  p = setClipSubtitleScale(p, d.clipId, scale);
  return p;
}
