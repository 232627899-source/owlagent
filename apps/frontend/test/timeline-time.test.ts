// C25-D · timeline.ts 时间/缩放/取帧族单测。
// 这一族决定「播放头走到哪、预览该显示哪一帧、时间线怎么缩放」。
// 其中 MIN_PX_PER_SEC / MAX_PX_PER_SEC 这类上限常量逐个钉成字面量——
// 它们是能力边界（0.05 是「10 小时录像点一下适应也能一眼看全」那条），只许放宽不许收窄；
// 谁想调小，先得改这里的断言并解释一句。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, addTrack, addClip,
  totalDuration, trackEndTime, clipEdges, prevEdge, nextEdge,
  timeToPx, pxToTime, snapTime, fitPxPerSec, rulerStepSec,
  MIN_PX_PER_SEC, MAX_PX_PER_SEC,
  clipsActiveAt, sourceTimeAt, baseVideoFrameAt, nextBaseVideoStartAfter, firstClipStart, tailClockStep,
  resolveClipDuration, needDurationPriming,
  type Project, type Clip, type TrackKind,
} from '../src/utils/timeline';

const clip = (id: string, start: number, duration: number, inPoint = 0, materialId = 'm1'): Clip =>
  ({ id, materialId, start, duration, inPoint });

/** 造一个多轨工程：[[轨类型, 片段…], …]，轨序即 tracks 序（tracks[0]＝最上层）。 */
function multi(spec: Array<[TrackKind, Clip[]]>): Project {
  let p = createProject(1920, 1080);
  for (const [kind, cs] of spec) {
    const r = addTrack(p, kind);
    p = cs.reduce((acc, c) => addClip(acc, r.trackId, c), r.project);
  }
  return p;
}

test('C25·时间线·时间①总时长＝最远的那个末端（跨所有轨），空工程为 0', () => {
  assert.equal(totalDuration(createProject(1, 1)), 0, '空工程 0');
  const p = multi([['video', [clip('a', 0, 5)]], ['audio', [clip('m', 2, 20)]]]);
  assert.equal(totalDuration(p), 22, '★配乐比视频长时以配乐末端为准（否则预览会在主视频结尾早停）');
  assert.equal(trackEndTime(p, p.tracks[0]!.id), 5, '单轨末端各算各的');
});

test('C25·时间线·时间②剪辑点集合：所有片头片尾并入 0 点、去重升序（跳上/下一个剪辑点靠它）', () => {
  const p = multi([['video', [clip('a', 2, 3), clip('b', 5, 4)]], ['audio', [clip('m', 0, 9)]]]);
  assert.deepEqual(clipEdges(p), [0, 2, 5, 9], '★2 与 5 的相接点只出现一次（去重），9 是共同末端');
  assert.deepEqual(clipEdges(createProject(1, 1)), [0], '空工程也至少含 0');
});

test('C25·时间线·时间③上/下一个剪辑点：严格早于/晚于当前时刻；到头就停住，绝不越界也绝不虚构末点', () => {
  const p = multi([['video', [clip('a', 2, 3), clip('b', 5, 4)]]]);
  assert.equal(prevEdge(p, 6), 5, '往前跳到 5');
  assert.equal(prevEdge(p, 5), 2, '正站在 5 上 → 跳到更早的 2（不原地打转）');
  assert.equal(prevEdge(p, 0), 0, '已在 0 → 停在 0（不回跳成负数）');
  assert.equal(nextEdge(p, 0), 2, '往后跳到 2');
  assert.equal(nextEdge(p, 9), 9, '★已在最后一个剪辑点 → 原地不动（绝不虚构一个更晚的点）');
  assert.equal(nextEdge(p, 100), 100, '在所有片段之后 → 原地不动');
});

test('C25·时间线·缩放④上下限常量钉成字面量：只许放宽不许收窄（改了先改这条断言并解释）', () => {
  assert.equal(MIN_PX_PER_SEC, 0.05, '★下限 0.05——10 小时录像点「适应」也只要 1800px、一眼看全整条轨道（用户 2026-07-20）。调大＝长片再也看不全，是弱化');
  assert.equal(MAX_PX_PER_SEC, 400, '★上限 400——放到最大能逐帧对齐。调小＝精细剪辑做不了，是弱化');
});

test('C25·时间线·缩放⑤适应缩放：正好铺满、绝不 round（round 一下就铺不满、又冒出横向滚动条）', () => {
  assert.equal(fitPxPerSec(1530, 100), 15.3, '★保留小数（15.3 若 round 成 15，末尾那截就滑出可视区了）');
  assert.equal(fitPxPerSec(0, 100), 80, '可视宽为 0（面板还没量到）→ 兜底 80，绝不 NaN');
  assert.equal(fitPxPerSec(1000, 0), 80, '空工程 → 兜底 80');
  assert.equal(fitPxPerSec(1000, -5), 80, '脏时长 → 兜底 80');
  assert.equal(fitPxPerSec(1800, 36000), MIN_PX_PER_SEC, '10 小时录像：夹到下限 0.05（正好 1800px）');
  assert.equal(fitPxPerSec(4000, 1), MAX_PX_PER_SEC, '极短片：夹到上限 400');
});

test('C25·时间线·缩放⑥刻度步长：缩得越小步长越大（秒→分→时），刻度绝不糊成一片；高倍率档与旧版逐字节一致', () => {
  const table: Array<[number, number]> = [
    [400, 1], [120, 1], [119, 2], [60, 2], [59, 5], [30, 5], [29, 10], [8, 10],
    [7, 30], [4, 30], [3, 60], [2, 60], [1.5, 120], [1, 120], [0.9, 300], [0.5, 300],
    [0.4, 600], [0.25, 600], [0.2, 900], [0.12, 900], [0.1, 1800], [0.06, 1800], [0.05, 3600],
  ];
  for (const [pps, step] of table) assert.equal(rulerStepSec(pps), step, `pxPerSec=${pps} → 步长 ${step} 秒`);
});

test('C25·时间线·缩放⑦秒⇄像素互转：pxPerSec<=0 时返回 0（绝不 NaN/Infinity 把界面画烂）', () => {
  assert.equal(timeToPx(3, 80), 240, '3 秒 × 80px/s');
  assert.equal(pxToTime(240, 80), 3, '反向一致');
  assert.equal(pxToTime(240, 0), 0, '★除零 → 0 而不是 Infinity');
  assert.equal(pxToTime(240, -5), 0, '负缩放 → 0');
  assert.equal(timeToPx(0, 80), 0, '0 秒 → 0px');
});

test('C25·时间线·缩放⑧吸附：吸到阈值内最近的候选点；无候选或都超阈值就原样返回（不硬吸）', () => {
  assert.equal(snapTime(5.08, [0, 5, 10], 0.2), 5, '在阈值内 → 吸到 5');
  assert.equal(snapTime(5.5, [0, 5, 10], 0.2), 5.5, '超出阈值 → 不动');
  assert.equal(snapTime(5.08, [], 0.2), 5.08, '没有候选 → 不动');
  assert.equal(snapTime(5.1, [5, 5.15], 0.2), 5.15, '★两个都在阈值内时吸到更近的那个');
});

test('C25·时间线·取帧⑨此刻活跃的片段：区间左闭右开（终点不算活跃，避免与下一段起点重叠双画）', () => {
  const p = multi([['video', [clip('a', 0, 3), clip('b', 3, 3)]]]);
  assert.deepEqual(clipsActiveAt(p, 0).map((x) => x.clip.id), ['a'], '起点算活跃');
  assert.deepEqual(clipsActiveAt(p, 2.999).map((x) => x.clip.id), ['a'], '快到终点仍是前一段');
  assert.deepEqual(clipsActiveAt(p, 3).map((x) => x.clip.id), ['b'], '★正好在 3 秒：只有后一段活跃（左闭右开）');
  assert.deepEqual(clipsActiveAt(p, 6), [], '末端之后没有活跃片段');
});

test('C25·时间线·取帧⑩活跃片段的层序「自下而上」：下层在前先画、上层在后压上', () => {
  // tracks[0]＝最上层；clipsActiveAt 从最后一条轨往前扫，故返回顺序是「最下层在前」
  const p = multi([['video', [clip('top', 0, 5)]], ['video', [clip('bottom', 0, 5)]]]);
  assert.deepEqual(clipsActiveAt(p, 1).map((x) => x.clip.id), ['bottom', 'top'], '★顺序反了，画中画就会被底轨盖住');
});

test('C25·时间线·取帧⑪预览取帧时间＝入点 + 已走时长（裁过头、平移过都由这一条式子统一算对）', () => {
  const p = multi([['video', [clip('a', 5, 10, 3)]]]);
  const f = sourceTimeAt(p, 8)!;
  assert.equal(f.clip.id, 'a', '找到那一段');
  assert.equal(f.sourceTime, 6, '★入点 3 + 已走 (8−5)=3 → 取素材第 6 秒（算错就是「明明拖过进度条，画面却从头开始」）');
  assert.equal(sourceTimeAt(p, 5)!.sourceTime, 3, '刚进片段＝入点本身');
  assert.equal(sourceTimeAt(p, 100), null, '落在所有片段之外 → null（预览由界面决定定格/黑场）');
  assert.equal(sourceTimeAt(createProject(1, 1), 0), null, '空工程 → null');
});

test('C25·时间线·取帧⑫底轨专用取帧：只认第一条视频轨，绝不被配乐/画中画带偏', () => {
  // 第一条轨是音频（配乐），第二条才是视频底轨
  const p = multi([['audio', [clip('bgm', 0, 30, 0, 'mAudio')]], ['video', [clip('base', 0, 10, 0, 'mVideo')]]]);
  assert.equal(sourceTimeAt(p, 20)!.clip.id, 'bgm', '（对照）sourceTimeAt 会把配乐也算进来');
  assert.equal(baseVideoFrameAt(p, 20), null, '★底轨此刻没画面 → null（返回配乐会让底轨 <video> 指到一个没画面的源，当场乱套）');
  assert.equal(baseVideoFrameAt(p, 5)!.clip.id, 'base', '底轨有片段时正常取回');
  assert.equal(baseVideoFrameAt(multi([['audio', [clip('a', 0, 5)]]]), 1), null, '一条视频轨都没有 → null');
  // 不变量：底轨此刻有片段时，两者必须给出同一帧
  const both = multi([['video', [clip('base', 0, 10, 2)]], ['audio', [clip('bgm', 0, 30)]]]);
  assert.deepEqual(baseVideoFrameAt(both, 4), sourceTimeAt(both, 4), '★底轨有片段时两者逐字段一致（预览零回归的关键不变量）');
});

test('C25·时间线·取帧⑬尾段时钟：交回底轨优先于收尾；到末尾按 loop 决定回头还是停住', () => {
  // 底轨两段（0~5、10~15），配乐到 20 秒
  const p = multi([['video', [clip('v1', 0, 5), clip('v2', 10, 5)]], ['audio', [clip('bgm', 0, 20)]]]);
  assert.deepEqual(tailClockStep(p, 6, 0.1, false), { playhead: 6.1, action: 'run' }, '底轨空档里继续走（配乐/画中画照放）');
  assert.deepEqual(tailClockStep(p, 9.95, 0.1, false), { playhead: 10, action: 'resume' }, '★撞上底轨下一段起点 → 精确落到片头交回底轨（不冲过头）');
  assert.deepEqual(tailClockStep(p, 19.95, 0.1, false), { playhead: 20, action: 'stop' }, '到整条末尾且没开循环 → 停在末尾');
  assert.deepEqual(tailClockStep(p, 19.95, 0.1, true), { playhead: 0, action: 'loop' }, '开了循环 → 回到整条开头');
  assert.deepEqual(tailClockStep(p, 6, -1, false), { playhead: 6, action: 'run' }, '负步长按 0（时钟绝不倒着走）');
  assert.equal(nextBaseVideoStartAfter(p, 0), 10, '底轨下一段起点');
  assert.equal(nextBaseVideoStartAfter(p, 12), Infinity, '后面没有了 → Infinity');
  assert.equal(firstClipStart(p), 0, '整条最靠前的起点');
  assert.equal(firstClipStart(createProject(1, 1)), 0, '空工程 → 0');
});

test('C25·时间线·取帧⑭建首帧片段该用多长：外部时长 > 视频自报 > 探末尾催出的；都拿不到就 0（绝不虚构）', () => {
  assert.equal(resolveClipDuration(12, 8, 5), 12, '外部真实时长优先');
  assert.equal(resolveClipDuration(0, 8, 5), 8, '外部没给 → 用视频自报');
  assert.equal(resolveClipDuration(0, Infinity, 5), 5, '★录像常报 Infinity → 落到催出来的时长');
  assert.equal(resolveClipDuration(NaN, NaN, NaN), 0, '★都拿不到 → 0（诚实：无法确定时长绝不编一个）');
  assert.equal(resolveClipDuration(-3, 0, 0), 0, '负数不算有效时长');

  assert.equal(needDurationPriming(12, Infinity), false, '外部已给正时长 → 不必催');
  assert.equal(needDurationPriming(0, Infinity), true, '★录像 duration=Infinity → 必须催，否则片段建不出来、根本播不了');
  assert.equal(needDurationPriming(0, NaN), true, 'NaN 同样要催');
  assert.equal(needDurationPriming(0, 8), false, '视频自报了有限正时长 → 不必催');
});
