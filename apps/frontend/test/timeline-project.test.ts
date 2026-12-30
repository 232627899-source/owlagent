// C25-D · timeline.ts 工程/画布族单测（此前整份 timeline.ts 2809 行、197 个导出、零测试）。
// 这一族管的是「画布多大、成片导出成什么尺寸」。错了的症状是发到平台上尺寸不对、上下留黑边。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, createStudioProject, NEW_PROJECT_OUTPUT_EFFECTS,
  canvasPresetSize, canvasTierForKindSwitch, PORTRAIT_DEFAULT_TIER,
  setCanvas, setCanvasPoster, clearCanvasPoster, posterCoverZonesHint,
  addTrack, addClip, type Project,
} from '../src/utils/timeline';

/** 深比对用：把工程序列化成串，用来断言「入参对象没被就地改动」（撤销/重做的地基）。 */
const snap = (p: Project): string => JSON.stringify(p);

test('C25·时间线·工程①createProject：画布尺寸与底色原样，零轨道起步', () => {
  const p = createProject(1920, 1080);
  assert.deepEqual(p.canvas, { width: 1920, height: 1080, background: '#000000' }, '默认黑底');
  assert.deepEqual(p.tracks, [], '零轨道起步');
  assert.equal(p.outputEffects, undefined, '裸工程不带整片效果字段（与旧工程 JSON 口径一致）');
  assert.equal(createProject(1080, 1920, '#123456').canvas.background, '#123456', '底色可指定');
});

test('C25·时间线·工程②createStudioProject：新建剪辑工程默认勾「加进度条」，且不与出厂常量共享数组', () => {
  const p = createStudioProject(1080, 1920);
  assert.deepEqual(p.outputEffects, ['progress'], '新工程默认加进度条（用户 2026-07-19）');
  assert.deepEqual([...NEW_PROJECT_OUTPUT_EFFECTS], ['progress'], '出厂默认常量钉住');
  p.outputEffects!.push('beautify');
  assert.deepEqual([...NEW_PROJECT_OUTPUT_EFFECTS], ['progress'], '★改新工程绝不能污染出厂常量（共享同一个数组会让第二次新建带上第一次的效果）');
});

test('C25·时间线·画布③预设尺寸：横/竖/方 × 1080P/2K/4K 九种全钉字面量（发平台的标准尺寸，错一档观感就差一截）', () => {
  assert.deepEqual(canvasPresetSize('landscape', 0, 0, '1080'), { width: 1920, height: 1080 }, '横版 1080P');
  assert.deepEqual(canvasPresetSize('landscape', 0, 0, '2k'), { width: 2560, height: 1440 }, '横版 2K');
  assert.deepEqual(canvasPresetSize('landscape', 0, 0, '4k'), { width: 3840, height: 2160 }, '横版 4K');
  assert.deepEqual(canvasPresetSize('portrait', 0, 0, '1080'), { width: 1080, height: 1920 }, '竖版 1080P');
  assert.deepEqual(canvasPresetSize('portrait', 0, 0, '2k'), { width: 1440, height: 2560 }, '竖版 2K');
  assert.deepEqual(canvasPresetSize('portrait', 0, 0, '4k'), { width: 2160, height: 3840 }, '竖版 4K');
  assert.deepEqual(canvasPresetSize('square', 0, 0, '1080'), { width: 1080, height: 1080 }, '方形 1080');
  assert.deepEqual(canvasPresetSize('square', 0, 0, '2k'), { width: 1440, height: 1440 }, '方形 1440');
  assert.deepEqual(canvasPresetSize('square', 0, 0, '4k'), { width: 2160, height: 2160 }, '方形 2160');
  assert.deepEqual(canvasPresetSize('landscape', 0, 0), { width: 1920, height: 1080 }, '不给档＝1080P（旧行为·零回归）');
});

test('C25·时间线·画布④原始画布保留源真实像素，且宽高一律夹成 >=2 的偶数（H.264/yuv420p 硬要求）', () => {
  assert.deepEqual(canvasPresetSize('source', 1234, 567), { width: 1234, height: 566 }, '奇数向下取偶');
  assert.deepEqual(canvasPresetSize('source', 0, 0), { width: 1920, height: 1080 }, '源尺寸缺失兜底 1920×1080（绝不返回 0）');
  assert.deepEqual(canvasPresetSize('source', NaN, -5), { width: 1920, height: 1080 }, '脏值同样兜底');
  assert.deepEqual(canvasPresetSize('source', 1, 1), { width: 2, height: 2 }, '★保底 2（0 宽高会让 ffmpeg 当场失败）');
  assert.deepEqual(canvasPresetSize('source', 3840, 2160, '1080'), { width: 3840, height: 2160 }, '「原始」不吃清晰度档');
});

test('C25·时间线·画布⑤切竖版默认 2K；切别的方向沿用当前档（不抢用户手选的档）', () => {
  assert.equal(PORTRAIT_DEFAULT_TIER, '2k', '竖版默认档钉成 2K（用户 2026-07-20）');
  assert.equal(canvasTierForKindSwitch('portrait', 'landscape', '1080'), '2k', '横→竖：自动升到 2K');
  assert.equal(canvasTierForKindSwitch('portrait', 'source', '4k'), '2k', '原始→竖：也走默认 2K');
  assert.equal(canvasTierForKindSwitch('portrait', 'portrait', '4k'), '4k', '本就在竖版再点竖版：沿用 4K，不把用户手选的档抢掉');
  assert.equal(canvasTierForKindSwitch('landscape', 'portrait', '4k'), '4k', '竖→横：沿用');
  assert.equal(canvasTierForKindSwitch('square', 'landscape', '1080'), '1080', '→方形：沿用');
});

test('C25·时间线·画布⑥setCanvas 不可变：出新工程、轨道与底色纹丝不动，入参工程一个字节没改', () => {
  const withTrack = addClip(addTrack(createProject(1920, 1080, '#abcdef'), 'video').project, 'track-1',
    { id: 'c1', materialId: 'm1', start: 0, duration: 3, inPoint: 0 });
  const before = snap(withTrack);
  const out = setCanvas(withTrack, 1080, 1920, 'cover');
  assert.equal(snap(withTrack), before, '★入参工程未被就地改动（撤销/重做全靠这条）');
  assert.notEqual(out, withTrack, '返回的是新工程');
  assert.deepEqual(out.canvas, { width: 1080, height: 1920, background: '#abcdef', fit: 'cover' }, '只换宽高与 fit');
  assert.deepEqual(out.tracks, withTrack.tracks, '轨道内容一致');
  assert.equal(setCanvas(withTrack, 1081, 1921, 'blur').canvas.width, 1080, '宽高照样夹偶数');
  assert.equal(setCanvas(withTrack, 100, 100, 'contain').canvas.fit, 'contain', 'contain 原样');
  assert.equal(setCanvas(withTrack, 100, 100, 'nope' as 'contain').canvas.fit, 'contain', '认不得的 fit 兜底 contain');
});

test('C25·时间线·画布⑦海报：设 / 清 / 清空串 三条路都不可变，清完连字段一起去掉（与旧工程 JSON 逐字节一致）', () => {
  const p = createProject(1920, 1080);
  const before = snap(p);
  const withPoster = setCanvasPoster(p, '/api/media/poster.png');
  assert.equal(snap(p), before, '★入参工程未被就地改动');
  assert.equal(withPoster.canvas.poster, '/api/media/poster.png', '海报地址落进 canvas');

  const cleared = clearCanvasPoster(withPoster);
  assert.equal('poster' in cleared.canvas, false, '★清海报要把字段一起去掉，不是留个空串（留空串 JSON 就与旧工程不一致了）');
  assert.equal(withPoster.canvas.poster, '/api/media/poster.png', '原工程不受影响');
  assert.equal(setCanvasPoster(withPoster, '').canvas.poster, undefined, '传空串＝当清除');
  assert.equal('poster' in clearCanvasPoster(p).canvas, false, '本来就没海报：幂等');
  assert.notEqual(clearCanvasPoster(p), p, '幂等也返回新对象（撤销栈不共享引用）');
});

test('C25·时间线·画布⑧海报布局提示：按画中画落在九宫格哪一格说人话，无画中画＝空串（不给模型加废话）', () => {
  const base = createProject(1080, 1920);
  assert.equal(posterCoverZonesHint(base), '', '没有轨道 → 空串');
  // 第 1 条视频轨＝底轨（铺满画布·不算画中画），第 2 条起才是画中画
  const t1 = addTrack(base, 'video');
  const t2 = addTrack(t1.project, 'video');
  const onlyBase = addClip(t2.project, t1.trackId, { id: 'b', materialId: 'm', start: 0, duration: 5, inPoint: 0 });
  assert.equal(posterCoverZonesHint(onlyBase), '', '只有底轨 → 空串（底轨铺满这件事提示词里另有交代，不重复）');

  const withPip = addClip(onlyBase, t2.trackId, { id: 'p', materialId: 'm2', start: 0, duration: 5, inPoint: 0, box: { x: 0.7, y: 0.02, w: 0.25, h: 0.25 } });
  const hint = posterCoverZonesHint(withPip);
  assert.match(hint, /右上角/, '画中画在右上 → 提示右上角');
  assert.match(hint, /保持简洁/, '提示里要说清「这些位置留简洁」');
  // 同一格只说一次（叠加轨通常整轨一个框·不啰嗦）
  const t3 = addTrack(withPip, 'video');
  const twoPip = addClip(t3.project, t3.trackId, { id: 'p2', materialId: 'm3', start: 0, duration: 5, inPoint: 0, box: { x: 0.7, y: 0.02, w: 0.25, h: 0.25 } });
  assert.equal(posterCoverZonesHint(twoPip), hint, '两个画中画落同一格 → 只说一次');
});

test('C25·时间线·轨道⑨addTrack 取「最大编号 +1」：删过中间轨也绝不重号（重号＝两条轨的片段互相顶掉）', () => {
  let p = createProject(1920, 1080);
  const a = addTrack(p, 'video'); p = a.project;
  const b = addTrack(p, 'video'); p = b.project;
  const c = addTrack(p, 'video'); p = c.project;
  assert.deepEqual([a.trackId, b.trackId, c.trackId], ['track-1', 'track-2', 'track-3'], '连续新建按序编号');
  // 删掉中间那条，再加一条：按「轨数 +1」会得到 track-3 撞上现有的；按「最大编号 +1」得 track-4
  const removedMiddle: Project = { ...p, tracks: p.tracks.filter((t) => t.id !== 'track-2') };
  const d = addTrack(removedMiddle, 'video');
  assert.equal(d.trackId, 'track-4', '★删过中间轨后新建仍不重号');
  assert.equal(new Set(d.project.tracks.map((t) => t.id)).size, d.project.tracks.length, '全部轨 id 唯一');
});

test('C25·时间线·轨道⑩addTrack / addClip 都不可变：原工程与原轨的 clips 数组一个字节没改', () => {
  const p0 = createProject(1920, 1080);
  const before0 = snap(p0);
  const { project: p1, trackId } = addTrack(p0, 'audio');
  assert.equal(snap(p0), before0, '★addTrack 不改入参');
  const before1 = snap(p1);
  const p2 = addClip(p1, trackId, { id: 'c1', materialId: 'm1', start: 1, duration: 2, inPoint: 0 });
  assert.equal(snap(p1), before1, '★addClip 不改入参');
  assert.equal(p2.tracks[0]!.clips.length, 1, '新工程里有这一段');
  assert.equal(p1.tracks[0]!.clips.length, 0, '旧工程里仍是空轨');
  assert.notEqual(p2.tracks[0]!.clips, p1.tracks[0]!.clips, 'clips 是新数组，不与旧工程共享');
  assert.equal(addClip(p1, '并不存在的轨', { id: 'x', materialId: 'm', start: 0, duration: 1, inPoint: 0 }).tracks[0]!.clips.length, 0, '轨 id 不存在＝什么都不加，不抛');
});
