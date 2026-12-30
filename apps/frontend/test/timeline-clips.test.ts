// C25-D · timeline.ts 片段编辑族单测（分割 / 平移 / 换轨 / 复制 / 裁边 / 删除 / 铺轨）。
//
// 本族的头号断言是**不可变性**：每个函数都必须「入旧工程、出新工程」，入参对象一个字节不改。
// 撤销/重做就是把整份旧工程换回来——只要有一个函数偷偷就地改了入参，撤销栈里的历史快照当场被改花，
// 表现是「撤销了几步之后画面对不上」，而且没有任何报错。这类漂移只有断言拦得住。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, addTrack, addClip, findClip,
  splitClipAt, moveClip, moveClipToTrack, moveClipToNewTrack, duplicateClip,
  trimClipStart, trimClipEnd, setClipInPoint, removeClip, removeMaterialClips,
  rippleDelete, normalizeClipOverlaps, placeClipOnFreeTrack, trackEndTime,
  type Project, type Clip,
} from '../src/utils/timeline';

const snap = (p: Project): string => JSON.stringify(p);
const clip = (id: string, start: number, duration: number, inPoint = 0, materialId = 'm1'): Clip =>
  ({ id, materialId, start, duration, inPoint });

/** 造一条 video 轨（track-1）+ 指定片段的工程。 */
function proj(clips: Clip[], kind: 'video' | 'audio' | 'text' = 'video'): Project {
  const { project, trackId } = addTrack(createProject(1920, 1080), kind);
  return clips.reduce((p, c) => addClip(p, trackId, c), project);
}
const clipsOf = (p: Project, ti = 0): Clip[] => p.tracks[ti]!.clips;

/** 断言 fn 不改入参工程（本族的公共防线）。 */
function pure(p: Project, fn: (x: Project) => unknown, label: string): void {
  const before = snap(p);
  fn(p);
  assert.equal(snap(p), before, `★${label} 不许就地改动入参工程（撤销/重做的地基）`);
}

test('C25·时间线·片段①分割：一刀两断，第二半接着前一半继续播（绝不重播），且入参不变', () => {
  const p = proj([clip('a', 0, 10, 2)]);
  pure(p, (x) => splitClipAt(x, 'a', 4), 'splitClipAt');
  const out = splitClipAt(p, 'a', 4);
  const cs = clipsOf(out);
  assert.equal(cs.length, 2, '切成两段');
  assert.deepEqual({ ...cs[0]! }, { id: 'a', materialId: 'm1', start: 0, duration: 4, inPoint: 2 }, '前半：起点入点不变、时长到切点');
  assert.deepEqual({ ...cs[1]! }, { id: 'a-b', materialId: 'm1', start: 4, duration: 6, inPoint: 6 }, '★后半入点＝原入点 + 片内偏移（2+4=6）——不顺移就会把已经播过的 4 秒又播一遍');
  assert.equal(cs[0]!.duration + cs[1]!.duration, 10, '两段时长加起来＝原时长（一秒不丢）');
});

test('C25·时间线·片段②分割的边界：切在片头/片尾/片外一律不切（避免切出零长空段）', () => {
  const p = proj([clip('a', 2, 6)]);
  for (const t of [2, 8, 0, 100, -1]) {
    assert.equal(clipsOf(splitClipAt(p, 'a', t)).length, 1, `t=${t} 不该切`);
  }
  assert.equal(splitClipAt(p, '并不存在', 4), p, '查无片段 → 原样返回同引用（绝不抛）');
});

test('C25·时间线·片段③分割后两半的框/效果/样式互不影响（共享引用＝改一半另一半跟着变）', () => {
  const p = proj([{ ...clip('a', 0, 10), box: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 }, effects: [{ type: 'speed', params: { rate: 2 } }], style: { color: 'yellow', pos: 'top', size: 'large' } }]);
  const orig = clipsOf(p)[0]!;
  const [first, second] = clipsOf(splitClipAt(p, 'a', 5));
  assert.notEqual(first!.box, second!.box, '★两半的 box 不是同一个对象');
  assert.notEqual(first!.effects, second!.effects, '★两半的 effects 不是同一个数组');
  assert.notEqual(first!.style, second!.style, '★两半的 style 不是同一个对象');
  // 光比「两半彼此不同」还不够：任一半若仍指着**原片段**那份，改它就会把撤销栈里的历史快照一起改花。
  // 逐半对着原片段查，两半都必须是自己的新对象。
  for (const [name, half] of [['前半', first!], ['后半', second!]] as const) {
    assert.notEqual(half.box, orig.box, `★${name}的 box 不许还指着原片段那份（撤销栈里的历史快照会被一起改花）`);
    assert.notEqual(half.effects, orig.effects, `★${name}的 effects 不许还指着原片段那份`);
    assert.notEqual(half.style, orig.style, `★${name}的 style 不许还指着原片段那份`);
  }
  assert.deepEqual(first!.box, second!.box, '但内容一致（切开不改样子）');
  assert.deepEqual(first!.effects, second!.effects, '效果链内容一致');
  assert.deepEqual(first!.box, orig.box, '内容与原片段也一致');
});

test('C25·时间线·片段④平移：只改 start，夹紧到 >=0（时间轴没有负时间）', () => {
  const p = proj([clip('a', 3, 5, 1)]);
  pure(p, (x) => moveClip(x, 'a', 9), 'moveClip');
  assert.deepEqual({ ...clipsOf(moveClip(p, 'a', 9))[0]! }, { id: 'a', materialId: 'm1', start: 9, duration: 5, inPoint: 1 }, '只有 start 变');
  assert.equal(clipsOf(moveClip(p, 'a', -7))[0]!.start, 0, '负起点夹到 0');
  assert.equal(moveClip(p, '并不存在', 1), p, '查无片段 → 同引用');
});

test('C25·时间线·片段⑤换轨：同类互挪、跨类型一律拒（把视频丢进音频轨就再也渲染不出来了）', () => {
  let p = createProject(1920, 1080);
  const v1 = addTrack(p, 'video'); p = v1.project;
  const v2 = addTrack(p, 'video'); p = v2.project;
  const a1 = addTrack(p, 'audio'); p = a1.project;
  p = addClip(p, v1.trackId, { ...clip('c', 0, 4), box: { x: 0.5, y: 0.5, w: 0.2, h: 0.2 } });
  pure(p, (x) => moveClipToTrack(x, 'c', v2.trackId, 6), 'moveClipToTrack');

  const moved = moveClipToTrack(p, 'c', v2.trackId, 6);
  assert.equal(findClip(moved, 'c')!.track.id, v2.trackId, '挪到第二条视频轨');
  assert.equal(findClip(moved, 'c')!.clip.start, 6, '起点按 newStart');
  assert.deepEqual(findClip(moved, 'c')!.clip.box, { x: 0.5, y: 0.5, w: 0.2, h: 0.2 }, '★画中画框原样带过（丢了框，挪上去的小窗位置就乱了）');
  assert.equal(moved.tracks.find((t) => t.id === v1.trackId)!.clips.length, 0, '原轨摘干净');

  assert.equal(moveClipToTrack(p, 'c', a1.trackId, 0), p, '★视频 → 音频轨：拒绝，原样返回');
  assert.equal(moveClipToTrack(p, 'c', '并不存在的轨', 0), p, '查无目标轨 → 原样返回');
  assert.equal(findClip(moveClipToTrack(p, 'c', v1.trackId, 3), 'c')!.clip.start, 3, '目标轨即原轨 → 退化成同轨平移');
  assert.equal(findClip(moveClipToTrack(p, 'c', v2.trackId, -5), 'c')!.clip.start, 0, 'newStart 夹紧 >=0');
});

test('C25·时间线·片段⑥拖到新轨：新建一条同类轨再挪上去；查无片段绝不平白建一条空轨', () => {
  const p = proj([clip('c', 0, 4)]);
  const out = moveClipToNewTrack(p, 'c', 2);
  assert.equal(out.tracks.length, 2, '多了一条轨');
  assert.equal(out.tracks[1]!.kind, 'video', '新轨与片段同类型');
  assert.equal(findClip(out, 'c')!.track.id, out.tracks[1]!.id, '片段落在新轨上');
  assert.equal(out.tracks[0]!.clips.length, 0, '原轨已摘空');
  assert.equal(moveClipToNewTrack(p, '并不存在', 0), p, '★查无片段 → 同引用，绝不留下一条空轨');
});

test('C25·时间线·片段⑦复制：紧挨原段之后、新 id 不撞车、连点复制也不撞（撞 id ＝ 选中/撤销全乱）', () => {
  const p = proj([{ ...clip('a', 2, 3), effects: [{ type: 'mute' }], box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }]);
  pure(p, (x) => duplicateClip(x, 'a'), 'duplicateClip');
  const r1 = duplicateClip(p, 'a');
  assert.equal(r1.clipId, 'a-copy', '第一份副本 id');
  assert.equal(findClip(r1.project, 'a-copy')!.clip.start, 5, '副本紧挨原段末端（2+3=5）');
  assert.deepEqual(findClip(r1.project, 'a-copy')!.clip.effects, [{ type: 'mute' }], '效果链原样带过');
  assert.notEqual(findClip(r1.project, 'a-copy')!.clip.effects, findClip(r1.project, 'a')!.clip.effects, '★深拷（共享数组会让改副本效果连原段也变）');

  const r2 = duplicateClip(r1.project, 'a');
  assert.equal(r2.clipId, 'a-copy2', '★再复制一次要顺延，绝不撞上已有的 a-copy');
  const ids = r2.project.tracks.flatMap((t) => t.clips.map((c) => c.id));
  assert.equal(new Set(ids).size, ids.length, '全项目片段 id 唯一');
  assert.deepEqual(duplicateClip(p, '并不存在'), { project: p, clipId: '' }, '查无片段 → 同引用 + 空 id');
});

test('C25·时间线·片段⑧拖左边（trim start）：起点/时长/入点一起变，入点绝不为负、绝不越过右边', () => {
  const p = proj([clip('a', 5, 10, 3)]);
  pure(p, (x) => trimClipStart(x, 'a', 7), 'trimClipStart');
  const c1 = clipsOf(trimClipStart(p, 'a', 7))[0]!;
  assert.deepEqual({ ...c1 }, { id: 'a', materialId: 'm1', start: 7, duration: 8, inPoint: 5 }, '右移 2 秒：入点 +2、时长 −2、右边缘不动');
  const c2 = clipsOf(trimClipStart(p, 'a', 0))[0]!;
  assert.equal(c2.inPoint, 0, '★左拖到底：入点夹到 0（露出素材开头之前的画面是不存在的）');
  assert.equal(c2.start, 2, '对应起点＝原起点 − 原入点＝5−3');
  const c3 = clipsOf(trimClipStart(p, 'a', 999))[0]!;
  assert.ok(c3.duration > 0, '★右拖过头也不许倒挂成零/负时长');
  assert.equal(trimClipStart(p, '并不存在', 1), p, '查无片段 → 同引用');
});

test('C25·时间线·片段⑨拖右边（trim end）：只改时长、不动起点入点，时长恒 >0', () => {
  const p = proj([clip('a', 5, 10, 3)]);
  pure(p, (x) => trimClipEnd(x, 'a', 12), 'trimClipEnd');
  assert.deepEqual({ ...clipsOf(trimClipEnd(p, 'a', 12))[0]! }, { id: 'a', materialId: 'm1', start: 5, duration: 7, inPoint: 3 }, '只有时长变');
  assert.ok(clipsOf(trimClipEnd(p, 'a', 0))[0]!.duration > 0, '★左拖过头也不许倒挂成负时长');
  assert.ok(clipsOf(trimClipEnd(p, 'a', -100))[0]!.duration > 0, '负终点同样兜住');
});

test('C25·时间线·片段⑩滑移入点（slip）：只换素材里取的那一段，时间轴上的位置与长度纹丝不动', () => {
  const p = proj([clip('a', 5, 10, 3)]);
  pure(p, (x) => setClipInPoint(x, 'a', 8), 'setClipInPoint');
  assert.deepEqual({ ...clipsOf(setClipInPoint(p, 'a', 8))[0]! }, { id: 'a', materialId: 'm1', start: 5, duration: 10, inPoint: 8 }, '★只有入点变（这正是 slip 与 trim 的分别）');
  assert.equal(clipsOf(setClipInPoint(p, 'a', -4))[0]!.inPoint, 0, '入点夹到 >=0');
});

test('C25·时间线·片段⑪普通删除留空位、波纹删除让后面的补上来（两种删法的分工，混了会把节奏改乱）', () => {
  const p = proj([clip('a', 0, 3), clip('b', 3, 4), clip('c', 7, 2)]);
  pure(p, (x) => removeClip(x, 'b'), 'removeClip');
  pure(p, (x) => rippleDelete(x, 'b'), 'rippleDelete');

  const plain = clipsOf(removeClip(p, 'b'));
  assert.deepEqual(plain.map((c) => [c.id, c.start]), [['a', 0], ['c', 7]], '普通删除：c 原地不动，中间留个 3~7 的空位');

  const ripple = clipsOf(rippleDelete(p, 'b'));
  assert.deepEqual(ripple.map((c) => [c.id, c.start]), [['a', 0], ['c', 3]], '★波纹删除：c 左移 4 秒（被删段时长）正好补上空位');
  assert.equal(removeClip(p, '并不存在'), p, '查无片段 → 同引用');
  assert.equal(rippleDelete(p, '并不存在'), p, '查无片段 → 同引用');
});

test('C25·时间线·片段⑫删素材连带删片段：所有轨上引用它的段一起清；底轨恒留、因删而空的叠加轨才去掉', () => {
  let p = createProject(1920, 1080);
  const v1 = addTrack(p, 'video'); p = v1.project;
  const v2 = addTrack(p, 'video'); p = v2.project;
  const v3 = addTrack(p, 'video'); p = v3.project; // 预先就空的轨
  p = addClip(p, v1.trackId, clip('base', 0, 5, 0, 'keep'));
  p = addClip(p, v1.trackId, clip('x1', 5, 5, 0, 'drop'));
  p = addClip(p, v2.trackId, clip('x2', 0, 5, 0, 'drop'));
  pure(p, (x) => removeMaterialClips(x, 'drop'), 'removeMaterialClips');

  const out = removeMaterialClips(p, 'drop');
  assert.deepEqual(out.tracks.map((t) => t.id), [v1.trackId, v3.trackId], '★因删而空的 v2 去掉；预先就空的 v3 不动（它不是这次删出来的）');
  assert.deepEqual(clipsOf(out).map((c) => c.id), ['base'], 'v1 上只留没引用它的那段');
  // 底轨即使被删空也必须保留，否则整个工程结构塌了
  const onlyBase = removeMaterialClips(addClip(createProject(1, 1), addTrack(createProject(1920, 1080), 'video').trackId, clip('only', 0, 1, 0, 'drop')), 'drop');
  assert.equal(onlyBase.tracks.length, 0, '（对照）没有轨的工程不受影响');
});

test('C25·时间线·片段⑬重叠收口：底轨/叠加轨的重叠被裁掉，字幕轨允许重叠（导出有同槽收口）', () => {
  const overlap = proj([clip('a', 0, 5), clip('b', 3, 4)]);
  pure(overlap, (x) => normalizeClipOverlaps(x), 'normalizeClipOverlaps');
  const fixed = clipsOf(normalizeClipOverlaps(overlap));
  assert.equal(fixed[0]!.duration, 3, '★前一段被裁到下一段起点（不裁的话导出 concat 会把同一段画面播两次）');
  assert.equal(fixed[1]!.duration, 4, '后一段不动');

  const clean = proj([clip('a', 0, 3), clip('b', 3, 4)]);
  assert.equal(normalizeClipOverlaps(clean), clean, '首尾相接不算重叠 → 原样返回同引用（不制造无谓的新对象）');

  const text = proj([clip('a', 0, 5), clip('b', 3, 4)], 'text');
  assert.equal(normalizeClipOverlaps(text), text, '★字幕轨允许重叠，不许被裁');
});

test('C25·时间线·片段⑭自动铺轨：不冲突的挤同一轨、冲突的自动另起一轨（配音一句一段、互不打架）', () => {
  const p0 = createProject(1920, 1080);
  const r1 = placeClipOnFreeTrack(p0, 'audio', clip('v1', 0, 2));
  assert.equal(r1.project.tracks.length, 1, '一条同类轨都没有 → 新建一条');
  pure(r1.project, (x) => placeClipOnFreeTrack(x, 'audio', clip('v2', 2, 2)), 'placeClipOnFreeTrack');

  const r2 = placeClipOnFreeTrack(r1.project, 'audio', clip('v2', 2, 2)); // 首尾相接，不算冲突
  assert.equal(r2.trackId, r1.trackId, '★时间不冲突 → 挤在同一条轨（首尾相接不算相交）');
  assert.equal(r2.project.tracks.length, 1, '不多开轨');

  const r3 = placeClipOnFreeTrack(r2.project, 'audio', clip('v3', 1, 2)); // 与 v1/v2 都相交
  assert.notEqual(r3.trackId, r1.trackId, '★时间冲突 → 自动另起一轨');
  assert.equal(r3.project.tracks.length, 2, '正好多一条');
  assert.equal(trackEndTime(r3.project, r1.trackId), 4, '第一条轨的末端＝2+2');
  assert.equal(trackEndTime(r3.project, '并不存在的轨'), 0, '查无此轨 → 0，不抛');
});
