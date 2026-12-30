// C25-D · timeline.ts 导出计划族单测。
//
// 这一族是「点导出之后到底把什么交给引擎」的唯一真源。它错了不会报错，只会导出一条不对的成片——
// 画中画叠错时间、配音提前一秒、字幕整体错位。所以这里的断言全部是「逐字段比对整份计划」，
// 而不是只看条数。压轴那条是一整套工程（基础视频 + 画中画 + 字幕 + 音频 + 输出效果）走一遍全链。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, addTrack, addClip,
  timelineExportSegments, timelineExportPlanMulti, timelineExportPlanComposite,
  overlayFramesAt, audioFramesAt, imageSourcesOf, buildAutoSubMixSpec,
  totalDuration, addSubtitleTrack, toggleOutputEffect, outputEffectList,
  type Project, type Clip, type Material,
} from '../src/utils/timeline';

const snap = (p: Project): string => JSON.stringify(p);
const c = (id: string, start: number, duration: number, inPoint = 0, materialId = 'm1', extra: Partial<Clip> = {}): Clip =>
  ({ id, materialId, start, duration, inPoint, ...extra });

test('C25·导出①单素材顺拼：按时间线起点排序、映射成素材内区间，零时长段丢掉，无效果的段不带 effects 字段', () => {
  const t = addTrack(createProject(1920, 1080), 'video');
  let p = t.project;
  p = addClip(p, t.trackId, c('b', 10, 4, 20));
  p = addClip(p, t.trackId, c('a', 0, 5, 2));
  p = addClip(p, t.trackId, c('z', 20, 0, 0));            // 零时长 → 丢
  p = addClip(p, t.trackId, c('e', 30, 3, 1, 'm1', { effects: [{ type: 'sharpen' }] }));
  const before = snap(p);
  const segs = timelineExportSegments(p);
  assert.equal(snap(p), before, '★纯函数不改入参工程');
  assert.deepEqual(segs, [
    { start: 2, end: 7 },      // a：inPoint 2 起，切 5 秒
    { start: 20, end: 24 },    // b
    { start: 1, end: 4, effects: [{ type: 'sharpen' }] }, // e：挂了效果才带这一位
  ], '★按时间线起点排序，坐标是「素材内」而不是时间线坐标');
  assert.equal('effects' in segs[0]!, false, '★无效果的段连字段都不带（与 v1 形状逐字节一致，既有契约不破）');
  assert.deepEqual(timelineExportSegments(createProject(1, 1)), [], '没有视频轨 → 空数组（如实告知「没有可导出的片段」，绝不产假片）');
});

test('C25·导出②多素材计划：素材按首次出现登记、序号紧凑连续；无效果三元、有效果四元', () => {
  const t = addTrack(createProject(1920, 1080), 'video');
  let p = t.project;
  p = addClip(p, t.trackId, c('a', 0, 5, 0, 'mA'));
  p = addClip(p, t.trackId, c('b', 5, 5, 1, 'mB', { effects: [{ type: 'mute' }] }));
  p = addClip(p, t.trackId, c('c', 10, 5, 2, 'mA'));   // 复用第一条素材
  p = addClip(p, t.trackId, c('d', 20, 0, 0, 'mC'));   // 零时长 → 丢，mC 也不该占位
  const plan = timelineExportPlanMulti(p);
  assert.deepEqual(plan.materialIds, ['mA', 'mB'], '★只列真被有效段引用到的素材（mC 那段被丢了就不该占一个位）');
  assert.deepEqual(plan.segments, [[0, 0, 5], [1, 1, 6, [{ type: 'mute' }]], [0, 2, 7]], '无效果三元、有效果四元；复用素材指回序号 0');
  assert.deepEqual(timelineExportPlanMulti(createProject(1, 1)), { materialIds: [], segments: [] }, '空工程 → 空计划');
});

test('C25·导出③合成计划·单视频轨时与多素材计划逐字一致（零回归的关键不变量）', () => {
  const t = addTrack(createProject(1920, 1080), 'video');
  let p = t.project;
  p = addClip(p, t.trackId, c('a', 0, 5, 0, 'mA'));
  p = addClip(p, t.trackId, c('b', 5, 5, 1, 'mB', { effects: [{ type: 'sharpen' }] }));
  const multi = timelineExportPlanMulti(p);
  const comp = timelineExportPlanComposite(p);
  assert.deepEqual(comp.materialIds, multi.materialIds, '★素材清单逐字一致');
  assert.deepEqual(comp.segments, multi.segments, '★底轨段清单逐字一致');
  assert.deepEqual(comp.overlays, [], '没有第 2 条视频轨 → 无叠加层');
  assert.deepEqual(comp.audios, [], '没有音频轨 → 无音频条目');
  assert.equal(comp.leadGapS, 0, '底轨从 0 开始 → 开头无空档');
});

test('C25·导出④★时间线秒 → 成片秒：底轨空档被压掉，叠加层的出现时刻必须跟着压（不压就整体晚一截）', () => {
  let p = createProject(1920, 1080);
  const v1 = addTrack(p, 'video'); p = v1.project;
  const v2 = addTrack(p, 'video'); p = v2.project;
  // 底轨两段之间空了 5 秒（0~4 与 9~13）；成片里空档被压掉 → 第二段在成片里从第 4 秒起
  p = addClip(p, v1.trackId, c('b1', 0, 4, 0, 'mBase'));
  p = addClip(p, v1.trackId, c('b2', 9, 4, 0, 'mBase'));
  // 画中画落在时间线 10 秒（第二段内偏移 1 秒）→ 成片里应是 4+1=5 秒
  p = addClip(p, v2.trackId, c('pip', 10, 2, 3, 'mPip', { box: { x: 0.6, y: 0.05, w: 0.3, h: 0.3 } }));
  const plan = timelineExportPlanComposite(p);
  assert.deepEqual(plan.materialIds, ['mBase', 'mPip'], '底轨素材先登记、叠加层素材后补');
  assert.equal(plan.overlays.length, 1, '一条叠加层');
  assert.equal(plan.overlays[0]!.t, 5, '★时间线 10 秒 → 成片 5 秒（底轨那 5 秒空档被压掉了；不映射就会晚 5 秒出现）');
  assert.equal(plan.overlays[0]!.source, 1, '指向第二个素材');
  assert.deepEqual([plan.overlays[0]!.s, plan.overlays[0]!.e], [3, 5], '素材内区间＝[inPoint, inPoint+duration]');
  assert.deepEqual([plan.overlays[0]!.x, plan.overlays[0]!.y, plan.overlays[0]!.w, plan.overlays[0]!.h], [0.6, 0.05, 0.3, 0.3], '归一框原样带过');
});

test('C25·导出⑤开头空档单独记 leadGapS（智能封面让全轨后移 1 秒那件事，压掉就会在第 0 秒叠封面）', () => {
  const t = addTrack(createProject(1920, 1080), 'video');
  let p = t.project;
  p = addClip(p, t.trackId, c('b', 1, 5, 0, 'mBase')); // 底轨从第 1 秒才开始
  assert.equal(timelineExportPlanComposite(p).leadGapS, 1, '★开头那 1 秒空白必须如实带给引擎（没它引擎会从第 0 秒直接拼底轨）');
});

test('★Studio 审查②（2026-09-12）：底轨变速把成片压短，其后的画中画/配音必须落在**压后**的时刻（不落后整片错位）', () => {
  let p = createProject(1920, 1080);
  const v1 = addTrack(p, 'video'); p = v1.project;
  const v2 = addTrack(p, 'video'); p = v2.project;
  const au = addTrack(p, 'audio'); p = au.project;
  // 底轨第一段 10s 挂 2× 变速 → 成片里只占 5s；第二段原速 5s → 成片 5~10s
  p = addClip(p, v1.trackId, c('fast', 0, 10, 0, 'mBase', { effects: [{ type: 'speed', params: { rate: 2 } }] }));
  p = addClip(p, v1.trackId, c('slow', 10, 5, 0, 'mBase'));
  // 画中画落在时间线 10 秒（紧跟变速段之后）→ 成片必须在第 5 秒出现（不是 10）
  p = addClip(p, v2.trackId, c('pip', 10, 2, 1, 'mPip', { box: { x: 0.6, y: 0.05, w: 0.3, h: 0.3 } }));
  // 配音落在时间线 12 秒 → 成片第 7 秒
  p = addClip(p, au.trackId, c('vo', 12, 3, 0, 'mVo'));
  const plan = timelineExportPlanComposite(p);
  assert.equal(plan.overlays[0]!.t, 5, '★画中画必须落在压后的第 5 秒（原先按原时长累计会落到 10——底轨一变速其后全部错位）');
  assert.equal(plan.audios[0]!.t, 7, '★配音同理落在第 7 秒');
  // 零回归对偶：不挂变速时映射照旧逐秒相等
  let p2 = createProject(1920, 1080);
  const w1 = addTrack(p2, 'video'); p2 = w1.project;
  const w2 = addTrack(p2, 'video'); p2 = w2.project;
  p2 = addClip(p2, w1.trackId, c('a', 0, 10, 0, 'mBase'));
  p2 = addClip(p2, w2.trackId, c('pip2', 10, 2, 1, 'mPip', { box: { x: 0.6, y: 0.05, w: 0.3, h: 0.3 } }));
  assert.equal(timelineExportPlanComposite(p2).overlays[0]!.t, 10, '原速工程映射不变（零回归）');
});

test('C25·导出⑥叠加层层序自下而上：第 2 轨先叠（更下层）、末轨最后叠（最顶层），与引擎「后叠者在上」一致', () => {
  let p = createProject(1920, 1080);
  const v1 = addTrack(p, 'video'); p = v1.project;
  const v2 = addTrack(p, 'video'); p = v2.project;
  const v3 = addTrack(p, 'video'); p = v3.project;
  p = addClip(p, v1.trackId, c('b', 0, 10, 0, 'mBase'));
  p = addClip(p, v2.trackId, c('lower', 0, 10, 0, 'mLower'));
  p = addClip(p, v3.trackId, c('upper', 0, 10, 0, 'mUpper'));
  const plan = timelineExportPlanComposite(p);
  assert.deepEqual(plan.materialIds, ['mBase', 'mLower', 'mUpper'], '★素材顺序＝底轨、第 2 轨、第 3 轨');
  assert.deepEqual(plan.overlays.map((o) => o.source), [1, 2], '★叠加层按轨序自下而上（顺序反了画中画的遮挡关系就反了）');
});

test('C25·导出⑦音频轨混进成片：出现时刻同样走成片时间映射（配音必须对上它那句字幕）', () => {
  let p = createProject(1920, 1080);
  const v = addTrack(p, 'video'); p = v.project;
  const a = addTrack(p, 'audio'); p = a.project;
  p = addClip(p, v.trackId, c('b1', 0, 4, 0, 'mBase'));
  p = addClip(p, v.trackId, c('b2', 9, 4, 0, 'mBase'));
  p = addClip(p, a.trackId, c('voice', 10, 1.5, 0, 'mVoice'));
  const plan = timelineExportPlanComposite(p);
  assert.equal(plan.audios.length, 1, '一条音频条目');
  assert.equal(plan.audios[0]!.t, 5, '★配音的出现时刻同样被压到成片时间轴（不压就会晚 5 秒响）');
  assert.equal(plan.audios[0]!.source, 1, '指向配音素材');
  assert.deepEqual([plan.audios[0]!.s, plan.audios[0]!.e], [0, 1.5], '素材内区间');
});

test('C25·导出⑧★整套工程走一遍全链：基础视频 + 画中画 + 字幕 + 音频 + 输出效果，段数/条数/总长逐项对得上', () => {
  let p = createProject(1080, 1920);
  const v1 = addTrack(p, 'video'); p = v1.project;   // 底轨
  const v2 = addTrack(p, 'video'); p = v2.project;   // 画中画
  const au = addTrack(p, 'audio'); p = au.project;   // 配音
  p = addClip(p, v1.trackId, c('base1', 0, 6, 0, 'mBase'));
  p = addClip(p, v1.trackId, c('base2', 6, 6, 6, 'mBase'));
  p = addClip(p, v2.trackId, c('pip', 2, 4, 0, 'mPip', { box: { x: 0.6, y: 0.05, w: 0.3, h: 0.3 }, opacity: 0.8, rotate: 5 }));
  p = addClip(p, au.trackId, c('bgm', 0, 12, 0, 'mBgm'));
  const withSubs = addSubtitleTrack(p, [{ start: 0, end: 3, text: '第一句' }, { start: 3, end: 6, text: '第二句' }]);
  p = toggleOutputEffect(withSubs.project, 'beautify');

  const plan = timelineExportPlanComposite(p);
  assert.deepEqual(plan.materialIds, ['mBase', 'mPip', 'mBgm'], '素材清单：底轨 → 叠加层 → 音频，序号紧凑连续');
  assert.deepEqual(plan.segments, [[0, 0, 6], [0, 6, 12]], '★底轨两段顺拼（字幕轨绝不进底轨段清单）');
  assert.equal(plan.overlays.length, 1, '一条画中画');
  assert.equal(plan.overlays[0]!.t, 2, '底轨无空档 → 成片时间＝时间线时间');
  assert.equal(plan.overlays[0]!.opacity, 0.8, '真设过的不透明度才带上');
  assert.equal(plan.overlays[0]!.rotate, 5, '真设过的旋转才带上');
  assert.equal(plan.audios.length, 1, '一条音频（字幕轨与画中画都不该混进这里）');
  assert.equal(plan.leadGapS, 0, '开头无空档');
  // 总长自洽：底轨两段各 6 秒 → 成片 12 秒；工程总时长同样 12 秒（配乐正好等长）
  const outLen = plan.segments.reduce((sum, s) => sum + (s[2] - s[1]), 0);
  assert.equal(outLen, 12, '★底轨段总长＝12 秒');
  assert.equal(totalDuration(p), 12, '★与工程总时长一致（对不上就是有段没进导出，或多算了一段）');
  assert.deepEqual(outputEffectList(p), ['beautify'], '整片输出效果挂着（它作用于拼好的整条成片，不进 segments）');
});

test('C25·导出⑨预览的叠加层/音频活跃帧：与导出同一套「第一条视频轨＝底轨」划分，取帧按变速倍率推进', () => {
  let p = createProject(1920, 1080);
  const v1 = addTrack(p, 'video'); p = v1.project;
  const v2 = addTrack(p, 'video'); p = v2.project;
  const au = addTrack(p, 'audio'); p = au.project;
  p = addClip(p, v1.trackId, c('base', 0, 10, 0, 'mBase'));
  p = addClip(p, v2.trackId, c('pip', 2, 6, 1, 'mPip', { effects: [{ type: 'speed', params: { rate: 2 } }] }));
  p = addClip(p, au.trackId, c('bgm', 0, 10, 0, 'mBgm'));

  const of = overlayFramesAt(p, 4);
  assert.equal(of.length, 1, '此刻有一条叠加层活跃');
  assert.equal(of[0]!.clip.id, 'pip', '★底轨绝不出现在叠加层清单里（它走主预览 <video>）');
  assert.equal(of[0]!.sourceTime, 1 + (4 - 2) * 2, '★取帧按变速倍率推进（2× 快进：走了 2 秒要取素材 4 秒处）');
  assert.deepEqual(of[0]!.box, { x: 0.64, y: 0.05, w: 0.32, h: 0.32 }, '没拖过 → 缺省右上角小窗');
  assert.deepEqual(overlayFramesAt(p, 9), [], '空档 → 空数组');
  assert.deepEqual(overlayFramesAt(p, 8), [], '★正好在片尾：不再活跃（左闭右开）');

  const af = audioFramesAt(p, 3);
  assert.equal(af.length, 1, '音频轨活跃帧');
  assert.equal(af[0]!.clip.id, 'bgm', '只收 kind==audio 的轨');
  assert.equal(af[0]!.sourceTime, 3, '未变速时取帧时间＝已走时长');
  assert.deepEqual(audioFramesAt(p, 20), [], '空档 → 空数组');
});

test('C25·导出⑩标出「哪些源是静态图」：图要靠 -loop 循环成定长视频流，标错就叠不上去', () => {
  const materials: Material[] = [
    { id: 'mV', name: 'v.mp4', kind: 'video' },
    { id: 'mI', name: 'i.png', kind: 'image' },
    { id: 'mA', name: 'a.mp3', kind: 'audio' },
  ];
  assert.deepEqual(imageSourcesOf(['mV', 'mI', 'mA'], materials), [1], '★只标图，序号是它在 materialIds 里的下标');
  assert.deepEqual(imageSourcesOf(['mI', 'mV', 'mI'], materials), [0, 2], '同一张图出现两次各标一次');
  assert.deepEqual(imageSourcesOf(['查无此素材'], materials), [], '查无素材 → 跳过（宁可不标，绝不把视频误标成图）');
  assert.deepEqual(imageSourcesOf(['mI'], []), [], '空素材库 → 空（零回归·全按视频处理）');
});

test('C25·导出⑫一键自动字幕的混音规格：所有有声轨都切片混入，挂了「去掉声音」的跳过，按出现时刻排序', () => {
  let p = createProject(1080, 1920);
  const v1 = addTrack(p, 'video'); p = v1.project;   // 底轨（屏幕录制·常常没人声）
  const v2 = addTrack(p, 'video'); p = v2.project;   // 摄像头轨（人声在这）
  const au = addTrack(p, 'audio'); p = au.project;   // 配乐（被摘掉声音）
  const tx = addTrack(p, 'text'); p = tx.project;    // 字幕轨（没有音源）
  p = addClip(p, v1.trackId, c('screen', 4, 6, 2, 'mScreen'));
  p = addClip(p, v2.trackId, c('cam', 0, 4, 0, 'mCam', { effects: [{ type: 'speed', params: { rate: 2 } }] }));
  p = addClip(p, au.trackId, c('bgm', 0, 10, 0, 'mBgm', { effects: [{ type: 'mute' }] }));
  p = addClip(p, tx.trackId, c('sub', 0, 2, 0, '', { text: '一句字幕' }));
  p = addClip(p, v1.trackId, c('zero', 20, 0, 0, 'mGhost'));           // 零时长 → 跳过
  p = addClip(p, v1.trackId, c('noUrl', 30, 3, 0, 'mNoUrl'));          // 解析不出地址 → 跳过
  const materials: Material[] = [
    { id: 'mScreen', name: 's.mp4', kind: 'video', url: '/api/media/s.mp4' },
    { id: 'mCam', name: 'c.mp4', kind: 'video', url: '/api/media/c.mp4' },
    { id: 'mBgm', name: 'b.mp3', kind: 'audio', url: '/api/media/b.mp3' },
  ];
  const before = snap(p);
  const out = buildAutoSubMixSpec(p, materials);
  assert.equal(snap(p), before, '★纯函数不改入参工程');
  assert.deepEqual(out.materialIds, ['mScreen', 'mCam'], '★摄像头轨的人声照样切片混入（漏了它就是「明明在讲话却识别不出」）；被摘声音的配乐不进');
  assert.deepEqual(out.spec, [
    { source: 1, s: 0, e: 8, t: 0, rate: 2 },  // 摄像头（变速 2×：4s 槽吃 8s 素材·2026-09-12 ⑧ 修正——原先 e=4 把变速段后半段声音漏掉了）
    { source: 0, s: 2, e: 8, t: 4 },           // 屏幕轨
  ], '★按成片出现时刻排序；变速片段源内区间按倍率展宽+带上倍率（否则后半段声音不进识别、前段被压进半个时槽）');
  // 单段补字幕：只收指定那一段
  const only = buildAutoSubMixSpec(p, materials, 'cam');
  assert.deepEqual(only.materialIds, ['mCam'], '只收点名那一段的素材');
  assert.equal(only.spec.length, 1, '只有一条');
});
