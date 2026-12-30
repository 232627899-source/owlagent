// dragmath 拖拽框归一换算行为测试：move 平移、四角各自固定对角缩放、归一位移按区域尺寸折算。
import { test } from 'node:test';
import assert from 'node:assert';
import { dragBoxResult, subDragResult, type DragBoxState, type SubDragState } from '../src/utils/dragmath';
import type { Project } from '../src/utils/timeline';

const base: DragBoxState = { kind: 'move', startX: 100, startY: 100, areaW: 800, areaH: 400, origBox: { x: 0.2, y: 0.3, w: 0.4, h: 0.5 } };

/** 近似比较（浮点误差容差 1e-9·归一换算的浮点不可避免）。 */
function closeTo(actual: { x: number; y: number; w: number; h: number }, expected: { x: number; y: number; w: number; h: number }): void {
  for (const k of ['x', 'y', 'w', 'h'] as const) {
    assert.ok(Math.abs(actual[k] - expected[k]) < 1e-9, `${k} 期望 ${expected[k]} 实得 ${actual[k]}`);
  }
}

test('move 平移：整框随指针位移（归一按区域尺寸折算）', () => {
  closeTo(dragBoxResult(base, 100 + 80, 100 + 40), { x: 0.3, y: 0.4, w: 0.4, h: 0.5 });
  closeTo(dragBoxResult(base, 100 - 80, 100 - 40), { x: 0.1, y: 0.2, w: 0.4, h: 0.5 });
});

test('se 缩放：只长宽和高，左上角不动', () => {
  closeTo(dragBoxResult({ ...base, kind: 'se' }, 100 + 80, 100 + 40), { x: 0.2, y: 0.3, w: 0.5, h: 0.6 });
});

test('ne 缩放：宽随右、上边随之（y 下移则 h 减）', () => {
  closeTo(dragBoxResult({ ...base, kind: 'ne' }, 100 + 80, 100 + 40), { x: 0.2, y: 0.4, w: 0.5, h: 0.4 });
});

test('sw 缩放：左边随之、高随下', () => {
  closeTo(dragBoxResult({ ...base, kind: 'sw' }, 100 + 80, 100 + 40), { x: 0.3, y: 0.3, w: 0.3, h: 0.6 });
});

test('nw 缩放：左上两边都随', () => {
  closeTo(dragBoxResult({ ...base, kind: 'nw' }, 100 + 80, 100 + 40), { x: 0.3, y: 0.4, w: 0.3, h: 0.4 });
});

test('负位移（反向拖）', () => {
  closeTo(dragBoxResult({ ...base, kind: 'se' }, 100 - 160, 100 - 80), { x: 0.2, y: 0.3, w: 0.2, h: 0.3 });
});

// —— subDragResult 字幕拖拽几何（2026-08-24 随迁）：move 归一平移中心、四角按到中心距离比钉轴缩放 ——
function mkProject(): Project {
  return {
    canvas: { width: 1920, height: 1080, background: '#000' },
    tracks: [
      { id: 't1', kind: 'text', clips: [{ id: 'c1', materialId: 'm1', start: 0, duration: 5, inPoint: 0, text: '字幕一句' }] },
    ],
  };
}
function style(project: Project) {
  const current = project.tracks[0].clips[0].style;
  assert.ok(current && typeof current.x === 'number' && typeof current.y === 'number');
  return { x: current.x, y: current.y, scale: current.scale };
}

const subBase: SubDragState = {
  kind: 'move', clipId: 'c1',
  startX: 500, startY: 300, stageW: 1000, stageH: 500,
  baseCX: 0.5, baseCY: 0.6, centerClientX: 500, centerClientY: 300,
  startDist: 100, baseScale: 1,
  baseSnapshot: '', base: mkProject(), origStyleJSON: '', moved: true,
};

test('字幕 move：指针位移按画布尺寸归一平移中心（从实测中心起算）', () => {
  const p = subDragResult(subBase, 500 + 100, 300 - 50);
  const st = style(p);
  assert.ok(Math.abs(st.x - 0.6) < 1e-9, `x 期望 0.6 实得 ${st.x}`);
  assert.ok(Math.abs(st.y - 0.5) < 1e-9, `y 期望 0.5 实得 ${st.y}`);
});

test('字幕四角缩放：钉住中心不动·按指针到中心距离比对称缩放', () => {
  // 起拖时距中心 100px；拖到距中心 200px → 倍率 ×2
  const p = subDragResult({ ...subBase, kind: 'se' }, 500 + 200, 300);
  const st = style(p);
  assert.ok(Math.abs(st.x - 0.5) < 1e-9 && Math.abs(st.y - 0.6) < 1e-9, '中心钉住不跑位');
  assert.ok(typeof st.scale === 'number' && Math.abs(st.scale - 2) < 1e-9, `scale 期望 2 实得 ${st.scale}`);
  // 拖近到 50px → 倍率 ×0.5
  const p2 = subDragResult({ ...subBase, kind: 'nw' }, 500 + 50, 300);
  const st2 = style(p2);
  assert.ok(typeof st2.scale === 'number' && Math.abs(st2.scale - 0.5) < 1e-9, `scale 期望 0.5 实得 ${st2.scale}`);
});

test('字幕缩放 startDist=0 兜底：倍率不变、绝不除零炸出 NaN', () => {
  const p = subDragResult({ ...subBase, kind: 'se', startDist: 0 }, 500 + 200, 300);
  const st = style(p);
  assert.ok(typeof st.scale === 'number' && Math.abs(st.scale - 1) < 1e-9, `startDist=0 时 scale 应仍为 1 实得 ${st.scale}`);
});

test('字幕靠近边缘时给整块文字和底板留出画面空间', () => {
  const d = { ...subBase, captionW: 400, captionH: 50 };
  const target = style(subDragResult(d, 1600, -20));
  assert.ok(Math.abs(target.x - .78) < 1e-8);
  assert.ok(Math.abs(target.y - .07) < 1e-8);
  const opposite = style(subDragResult(d, -1000, 2200));
  assert.ok(Math.abs(opposite.x - .22) < 1e-8);
  assert.ok(Math.abs(opposite.y - .93) < 1e-8);
  const resized = style(subDragResult({ ...d, kind: 'se', baseCX: .72 }, 700, 300));
  assert.ok(Math.abs(resized.x - .58) < 1e-8);
  const wide = style(subDragResult({ ...d, captionW: 1010 }, 1600, 0));
  assert.equal(wide.x, .5);
});
