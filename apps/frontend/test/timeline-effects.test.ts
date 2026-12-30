// C25-D · timeline.ts 效果层族单测（片段效果 + 整片输出效果 + 去黑边）。
//
// 这一族最要命的地方：clipOutputDuration 的算法必须与引擎逐段烧出来的时长**分毫一致**。
// 对不上的症状是「字幕对不上口型、越到后面偏得越多」——前端按自己的算法排字幕，引擎按自己的烧片。
// 所以 SPEED_MIN/MAX、FREEZE_MAX_HOLD 这几个夹取口径逐个钉成字面量：它们与引擎那边是一套，谁改谁两边一起改。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, addTrack, addClip, findClip,
  defaultVideoClipEffects, isClipEffectType, clipEffects, hasClipEffect,
  setClipEffect, removeClipEffect, toggleClipEffect, effectLabel, applyLookToTrackClips,
  SPEED_MIN, SPEED_MAX, FREEZE_DEFAULT_HOLD, FREEZE_MAX_HOLD,
  clipSpeedRate, clipFreezeHold, clipHasBoomerang, clipOutputDuration,
  OUTPUT_EFFECT_ORDER, outputEffectList, hasOutputEffect, toggleOutputEffect,
  hasAutoDeblack, toggleAutoDeblack,
  type Project, type Clip, type ClipEffect,
} from '../src/utils/timeline';

const snap = (p: Project): string => JSON.stringify(p);
const mk = (effects?: ClipEffect[], duration = 6): Clip =>
  ({ id: 'a', materialId: 'm', start: 0, duration, inPoint: 0, ...(effects ? { effects } : {}) });

function proj(clips: Clip[]): Project {
  const { project, trackId } = addTrack(createProject(1920, 1080), 'video');
  return clips.reduce((p, c) => addClip(p, trackId, c), project);
}

test('C25·时间线·效果①出厂默认＝锐化增清，且每次返回新数组（共享引用会让两段片段共用一条效果链）', () => {
  assert.deepEqual(defaultVideoClipEffects(), [{ type: 'sharpen' }], '真实拍摄/导入的视频默认挂锐化增清（用户 2026-07-19）');
  const a = defaultVideoClipEffects();
  const b = defaultVideoClipEffects();
  assert.notEqual(a, b, '★两次调用不是同一个数组');
  a.push({ type: 'mute' });
  assert.deepEqual(defaultVideoClipEffects(), [{ type: 'sharpen' }], '改了一份不影响下一份');
});

test('C25·时间线·效果②类型校验：十二种合法类型全认，非法值一律拒（脏 JSON 绝不放进领域模型）', () => {
  const all = ['speed', 'vertical', 'autocrop', 'beautify', 'sharpen', 'fade', 'progress', 'freeze', 'boomerang', 'mute', 'denoise', 'loudnorm'];
  for (const t of all) assert.equal(isClipEffectType(t), true, `${t} 应是合法效果类型`);
  assert.equal(all.length, 12, '★效果类型共 12 种——加了新效果这条要一起改（防清单与实现悄悄脱节）');
  for (const bad of ['', 'SPEED', 'nope', null, undefined, 42, {}, ['speed']]) {
    assert.equal(isClipEffectType(bad), false, `${JSON.stringify(bad)} 不该被当成合法类型`);
  }
});

test('C25·时间线·效果③挂/换/摘：同一类型至多一层、原位替换不重排、摘光后连字段一起去掉', () => {
  const p = proj([mk()]);
  const before = snap(p);
  const withTwo = setClipEffect(setClipEffect(p, 'a', 'sharpen'), 'a', 'speed', { rate: 2 });
  assert.equal(snap(p), before, '★setClipEffect 不改入参工程');
  assert.deepEqual(clipEffects(findClip(withTwo, 'a')!.clip), [{ type: 'sharpen' }, { type: 'speed', params: { rate: 2 } }], '按挂的先后排');

  const replaced = setClipEffect(withTwo, 'a', 'sharpen'); // 已挂过 → 原位替换
  assert.deepEqual(clipEffects(findClip(replaced, 'a')!.clip).map((e) => e.type), ['sharpen', 'speed'], '★原位替换、绝不重排（重排就改了套用顺序）');
  assert.equal(clipEffects(findClip(replaced, 'a')!.clip).filter((e) => e.type === 'sharpen').length, 1, '同一类型至多一层');

  const rmOne = removeClipEffect(withTwo, 'a', 'sharpen');
  assert.deepEqual(clipEffects(findClip(rmOne, 'a')!.clip), [{ type: 'speed', params: { rate: 2 } }], '摘掉一层，另一层还在');
  const rmAll = removeClipEffect(rmOne, 'a', 'speed');
  assert.equal('effects' in findClip(rmAll, 'a')!.clip, false, '★摘光后连 effects 字段一起去掉（保持旧工程 JSON 口径）');
  assert.equal(setClipEffect(p, '并不存在', 'mute'), p, '查无片段 → 同引用');
  assert.equal(removeClipEffect(p, '并不存在', 'mute'), p, '同上');
});

test('C25·时间线·效果④一键开关：没挂就挂上、已挂就摘掉（去掉声音/转竖屏这类按钮）', () => {
  const p = proj([mk()]);
  const on = toggleClipEffect(p, 'a', 'mute');
  assert.equal(hasClipEffect(findClip(on, 'a')!.clip, 'mute'), true, '第一次点 → 挂上');
  const off = toggleClipEffect(on, 'a', 'mute');
  assert.equal(hasClipEffect(findClip(off, 'a')!.clip, 'mute'), false, '再点一次 → 摘掉');
  assert.equal('effects' in findClip(off, 'a')!.clip, false, '摘光后字段一起去掉');
  assert.equal(toggleClipEffect(p, '并不存在', 'mute'), p, '查无片段 → 同引用');
  assert.deepEqual(clipEffects(mk()), [], '没挂过 → 空数组（不是 undefined，调用方不用到处判空）');
});

test('C25·时间线·效果⑤显示名：变速带上倍率，认不出的类型退回原样字符串（绝不抛）', () => {
  assert.equal(effectLabel({ type: 'sharpen' }), '锐化增清', '中文名');
  assert.equal(effectLabel({ type: 'speed', params: { rate: 2 } }), '变速 2×', '★变速要带倍率，不然属性栏两层变速看不出差别');
  assert.equal(effectLabel({ type: 'speed' }), '变速', '没参数就只显示名字');
  assert.equal(effectLabel({ type: 'speed', params: { rate: -1 } }), '变速', '脏倍率不显示');
  assert.equal(effectLabel({ type: 'nope' as 'mute' }), 'nope', '认不出的退回原样，不抛');
});

test('C25·时间线·效果⑥★变速/定格的夹取口径钉成字面量（与引擎同一套，对不上字幕就错位）', () => {
  assert.equal(SPEED_MIN, 0.25, '★最慢 0.25×（与引擎 _SPEED_MIN 同值——两边必须一起改）');
  assert.equal(SPEED_MAX, 8, '★最快 8×（与引擎 _SPEED_MAX 同值）');
  assert.equal(FREEZE_DEFAULT_HOLD, 2, '定格结尾默认停 2 秒');
  assert.equal(FREEZE_MAX_HOLD, 60, '★定格最长 60 秒（与引擎 _FREEZE_MAX_HOLD 同值）');

  assert.equal(clipSpeedRate(mk()), 1, '没挂变速 → 原速');
  assert.equal(clipSpeedRate(mk([{ type: 'speed', params: { rate: 2 } }])), 2, '挂了就用它');
  assert.equal(clipSpeedRate(mk([{ type: 'speed', params: { rate: 99 } }])), SPEED_MAX, '超上限夹到 8');
  assert.equal(clipSpeedRate(mk([{ type: 'speed', params: { rate: 0.01 } }])), SPEED_MIN, '低于下限夹到 0.25');
  assert.equal(clipSpeedRate(mk([{ type: 'speed', params: { rate: -1 } }])), 1, '非正倍率 → 当原速（不是当 0，那会除零）');
  assert.equal(clipSpeedRate(mk([{ type: 'speed' }])), 1, '没参数 → 原速');
  assert.equal(clipSpeedRate(mk([{ type: 'speed', params: { rate: 'fast' } }])), 1, '脏参数 → 原速');

  assert.equal(clipFreezeHold(mk()), 0, '没挂定格 → 0');
  assert.equal(clipFreezeHold(mk([{ type: 'freeze' }])), FREEZE_DEFAULT_HOLD, '挂了没给参数 → 默认 2 秒');
  assert.equal(clipFreezeHold(mk([{ type: 'freeze', params: { hold: 5 } }])), 5, '给了就用');
  assert.equal(clipFreezeHold(mk([{ type: 'freeze', params: { hold: 999 } }])), FREEZE_MAX_HOLD, '超上限夹到 60');
  assert.equal(clipFreezeHold(mk([{ type: 'freeze', params: { hold: 0 } }])), FREEZE_DEFAULT_HOLD, '0 秒当没给 → 默认 2 秒');

  assert.equal(clipHasBoomerang(mk()), false, '没挂来回循环');
  assert.equal(clipHasBoomerang(mk([{ type: 'boomerang' }])), true, '挂了');
});

test('C25·时间线·效果⑦★成片时长算法：变速 → 来回循环 → 定格，顺序与引擎逐段完全对齐', () => {
  assert.equal(clipOutputDuration(mk(undefined, 6)), 6, '什么都没挂 → 原时长');
  assert.equal(clipOutputDuration(mk([{ type: 'speed', params: { rate: 2 } }], 6)), 3, '2× 快进：6 秒只占 3 秒');
  assert.equal(clipOutputDuration(mk([{ type: 'speed', params: { rate: 0.5 } }], 6)), 12, '0.5× 慢放：占 12 秒');
  assert.equal(clipOutputDuration(mk([{ type: 'boomerang' }], 6)), 12, '来回循环：时长翻倍');
  assert.equal(clipOutputDuration(mk([{ type: 'freeze', params: { hold: 2 } }], 6)), 8, '定格结尾：片尾多停 2 秒');
  // 三样一起：(6 / 2) × 2 + 2 = 8 —— 顺序错了会算成 (6/2+2)×2 = 10
  assert.equal(
    clipOutputDuration(mk([{ type: 'speed', params: { rate: 2 } }, { type: 'boomerang' }, { type: 'freeze', params: { hold: 2 } }], 6)),
    8,
    '★变速 → 来回循环 → 定格：(6÷2)×2+2 = 8。顺序换一下就是 10，字幕从这一段起全错位',
  );
  assert.equal(clipOutputDuration(mk(undefined, 0)), 0, '零时长 → 0');
  assert.equal(clipOutputDuration(mk([{ type: 'freeze', params: { hold: 3 } }], 0)), 0, '★零时长的段不许凭空长出一个定格尾');
  assert.equal(clipOutputDuration(mk(undefined, NaN)), 0, '脏时长 → 0');
});

test('C25·时间线·效果⑧「套用到全部段」：同轨其余段被套上同一份效果链，且各段深拷不共享引用', () => {
  const p = proj([
    { ...mk([{ type: 'speed', params: { rate: 2 } }, { type: 'sharpen' }]), id: 'src', start: 0 },
    { ...mk(undefined), id: 'b', start: 6 },
    { ...mk([{ type: 'mute' }]), id: 'c', start: 12 },
  ]);
  const before = snap(p);
  const { project: out, changed } = applyLookToTrackClips(p, 'src');
  assert.equal(snap(p), before, '★applyLookToTrackClips 不改入参工程');
  assert.equal(changed, 2, '同轨另外两段都被套上');
  for (const id of ['b', 'c']) {
    assert.deepEqual(clipEffects(findClip(out, id)!.clip), [{ type: 'speed', params: { rate: 2 } }, { type: 'sharpen' }], `${id} 拿到同一份效果链`);
    assert.notEqual(findClip(out, id)!.clip.effects, findClip(out, 'src')!.clip.effects, `★${id} 与源段不共享同一个数组（共享的话改一段全变）`);
  }
  assert.equal(applyLookToTrackClips(p, '并不存在').changed, 0, '查无片段 → 什么都不改');
});

test('C25·时间线·整片效果⑨去重 + 固定顺序：恒「先美化衬底、后加进度条」（与后端/引擎同一顺序，回执不撒谎）', () => {
  assert.deepEqual([...OUTPUT_EFFECT_ORDER], ['beautify', 'progress'], '★固定叠加顺序钉住');
  const p = createProject(1920, 1080);
  assert.deepEqual(outputEffectList(p), [], '没这字段的旧工程 → 空数组');
  const messy: Project = { ...p, outputEffects: ['progress', 'beautify', 'progress', 'nope' as 'progress'] };
  assert.deepEqual(outputEffectList(messy), ['beautify', 'progress'], '★重复的去掉、非法的滤掉、顺序按固定序重排');
  assert.equal(hasOutputEffect(messy, 'beautify'), true, '已勾判定');
  assert.equal(hasOutputEffect(p, 'beautify'), false, '没勾判定');
});

test('C25·时间线·整片效果⑩开关：勾上按固定序排、摘光后连字段一起去掉；非法类型一律不受理', () => {
  const p = createProject(1920, 1080);
  const before = snap(p);
  const on1 = toggleOutputEffect(p, 'progress');
  assert.equal(snap(p), before, '★toggleOutputEffect 不改入参工程');
  assert.deepEqual(on1.outputEffects, ['progress'], '勾上一个');
  const on2 = toggleOutputEffect(on1, 'beautify');
  assert.deepEqual(on2.outputEffects, ['beautify', 'progress'], '★后勾的美化排到前面（固定序，不是按点击顺序）');
  const off1 = toggleOutputEffect(on2, 'progress');
  assert.deepEqual(off1.outputEffects, ['beautify'], '摘掉一个');
  const off2 = toggleOutputEffect(off1, 'beautify');
  assert.equal('outputEffects' in off2, false, '★摘光后连字段一起去掉（与旧工程 JSON 口径一致）');
  assert.equal(toggleOutputEffect(p, 'nope' as 'progress'), p, '非法类型 → 同引用，什么都不做');
});

test('C25·时间线·去黑边⑪开关：开＝加字段、关＝连字段一起去掉；旧工程没这字段＝关', () => {
  const p = createProject(1920, 1080);
  assert.equal(hasAutoDeblack(p), false, '旧工程没这字段 → 关');
  const before = snap(p);
  const on = toggleAutoDeblack(p);
  assert.equal(snap(p), before, '★toggleAutoDeblack 不改入参工程');
  assert.equal(on.autoDeblack, true, '开');
  assert.equal(hasAutoDeblack(on), true, '判定为开');
  const off = toggleAutoDeblack(on);
  assert.equal('autoDeblack' in off, false, '★关掉时连字段一起去掉');
  assert.equal(hasAutoDeblack({ ...p, autoDeblack: 'yes' as unknown as boolean }), false, '只有严格 true 才算开（脏值不当开）');
});
