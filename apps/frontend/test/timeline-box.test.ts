// C25-D · timeline.ts 画面框 / 源图裁剪族单测。
// 这一族决定「画中画摆在画布哪、多大、从素材上取哪一块」。它的三条红线：
//  ① 缺省值不许变（老工程读回来一字不变——opacity 缺省若当 0，所有老叠加层当场全隐形）；
//  ② 上限常量 MAX_BOX_SCALE / MIN_BOX_SIZE / MIN_CROP_SIZE 只许放宽不许收窄；
//  ③ 一律纯函数，入参工程一个字节不改。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, addTrack, addClip, findClip,
  DEFAULT_PIP_BOX, FULL_CANVAS_BOX, FULL_FRAME_CROP,
  MAX_BOX_SCALE, MIN_BOX_SIZE, MIN_CROP_SIZE,
  clampBoxPos, resolveOverlayBox, hasExplicitClipBox, resolveClipBox,
  resolveClipRotate, resolveClipOpacity,
  resolveCrop, hasExplicitCrop, sameCropBox, setClipCrop, cropPreviewStyle, circleAutoCrop,
  logoPipBox, pipDefaultBox, pipTopCenterBox, baseFitBox, restoreBoxAspect, setClipBox,
  type Project, type Clip, type OverlayBox,
} from '../src/utils/timeline';

const snap = (p: Project): string => JSON.stringify(p);
const near = (a: number, b: number, eps = 1e-9): boolean => Math.abs(a - b) < eps;
const boxNear = (a: OverlayBox, b: OverlayBox, eps = 1e-9): void => {
  for (const k of ['x', 'y', 'w', 'h'] as const) {
    assert.ok(near(a[k], b[k], eps), `${k} 期望 ${b[k]} 实得 ${a[k]}`);
  }
};

/** 造「底轨 + 一条画中画轨」的工程；返回工程与两个 clip id。 */
function pipProject(baseClip: Partial<Clip> = {}, pipClip: Partial<Clip> = {}) {
  let p = createProject(1920, 1080);
  const t1 = addTrack(p, 'video'); p = t1.project;
  const t2 = addTrack(p, 'video'); p = t2.project;
  p = addClip(p, t1.trackId, { id: 'base', materialId: 'mb', start: 0, duration: 10, inPoint: 0, ...baseClip });
  p = addClip(p, t2.trackId, { id: 'pip', materialId: 'mp', start: 0, duration: 10, inPoint: 0, ...pipClip });
  return p;
}

test('C25·时间线·框①上限常量钉成字面量（只许放宽不许收窄，要改先改这条断言并解释）', () => {
  assert.equal(MAX_BOX_SCALE, 8, '★框最大可拖到画布 8 倍——这是「放大看局部细节」的能力上限，调小就是弱化');
  assert.equal(MIN_BOX_SIZE, 0.02, '★框最小 2%——再小就没面积了；调大＝小窗做不小，调小＝拖没了');
  assert.equal(MIN_CROP_SIZE, 0.02, '★源图裁剪最小边 2%（与引擎 _OVERLAY_CROP_MIN 同口径，两边必须一致）');
  assert.deepEqual({ ...DEFAULT_PIP_BOX }, { x: 0.64, y: 0.05, w: 0.32, h: 0.32 }, '缺省小窗＝右上角（老工程读回来就是这个位置）');
  assert.deepEqual({ ...FULL_CANVAS_BOX }, { x: 0, y: 0, w: 1, h: 1 }, '铺满画布框');
  assert.deepEqual({ ...FULL_FRAME_CROP }, { x: 0, y: 0, w: 1, h: 1 }, '满幅裁剪＝整幅都要');
});

test('C25·时间线·框②位置收口：没放大就留在画布内；放大了则可平移选看局部且画布恒被盖满（绝不露黑边）', () => {
  // size<1（没放大）：老口径 [0, 1−size]
  assert.equal(clampBoxPos(-0.5, 0.3), 0, '左越界夹到 0');
  assert.equal(clampBoxPos(0.9, 0.3), 0.7, '右越界夹到 1−size');
  assert.equal(clampBoxPos(0.2, 0.3), 0.2, '合法值不动');
  // size=1：两端都是 0（连续过渡）
  assert.equal(clampBoxPos(0.3, 1), 0, 'size=1 只能贴边');
  // size>1（放大了）：[1−size, 0]，两端都 ≤0
  assert.equal(clampBoxPos(0, 3), 0, '★放大后 x=0＝框左上角贴画布左上角（看左上那块）');
  assert.equal(clampBoxPos(-2, 3), -2, '往左推着看右边的局部');
  assert.equal(clampBoxPos(-5, 3), -2, '★推到头夹在 1−size＝−2（再推画布右边就露黑边了）');
  assert.equal(clampBoxPos(0.5, 3), 0, '★正数一律夹回 0（画布左边不许露黑边）');
});

test('C25·时间线·框③叠加框规整：脏 JSON / 缺字段 / 越界都安全落回合法域，绝不抛', () => {
  assert.deepEqual(resolveOverlayBox({ id: 'c', materialId: 'm', start: 0, duration: 1, inPoint: 0 }), { ...DEFAULT_PIP_BOX }, '没设 box → 缺省右上角小窗');
  assert.deepEqual(resolveOverlayBox({ id: 'c', materialId: 'm', start: 0, duration: 1, inPoint: 0, box: null as unknown as OverlayBox }), { ...DEFAULT_PIP_BOX }, 'box=null → 缺省');
  const dirty = resolveOverlayBox({ id: 'c', materialId: 'm', start: 0, duration: 1, inPoint: 0, box: { x: NaN, y: 'oops', w: 999, h: -1 } as unknown as OverlayBox });
  assert.equal(dirty.w, MAX_BOX_SCALE, '超大宽夹到上限 8');
  assert.equal(dirty.h, MIN_BOX_SIZE, '负高夹到下限 0.02');
  assert.ok(Number.isFinite(dirty.x) && Number.isFinite(dirty.y), '脏坐标退默认后仍是有限数');
  // 零回归：框在画布内时读回来一字不变
  const legal = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
  assert.deepEqual(resolveOverlayBox({ id: 'c', materialId: 'm', start: 0, duration: 1, inPoint: 0, box: legal }), legal, '★合法框读回来逐字段相等（老工程零回归）');
});

test('C25·时间线·框④底轨与叠加层的缺省不同：底轨没拖过＝铺满画布，叠加层没设过＝右上角小窗', () => {
  const p = pipProject();
  assert.equal(hasExplicitClipBox(findClip(p, 'base')!.clip), false, '底轨没设过框');
  assert.deepEqual(resolveClipBox(p, findClip(p, 'base')!.clip), { ...FULL_CANVAS_BOX }, '★底轨缺省铺满（与老行为一字不差）');
  assert.deepEqual(resolveClipBox(p, findClip(p, 'pip')!.clip), { ...DEFAULT_PIP_BOX }, '叠加层缺省右上角小窗');

  const dragged = pipProject({ box: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } });
  assert.equal(hasExplicitClipBox(findClip(dragged, 'base')!.clip), true, '底轨拖过之后就有显式框了');
  assert.deepEqual(resolveClipBox(dragged, findClip(dragged, 'base')!.clip), { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, '拖过就按那只框（四周留黑）');
});

test('C25·时间线·框⑤★不透明度缺省必须是 1：缺省当 0 会让所有没设过透明度的老叠加层全变隐形（毁灭性回归）', () => {
  const bare: Clip = { id: 'c', materialId: 'm', start: 0, duration: 1, inPoint: 0 };
  assert.equal(resolveClipOpacity(bare), 1, '★没设过 → 1（全不透明）');
  assert.equal(resolveClipOpacity({ ...bare, opacity: 0.35 }), 0.35, '设过就用设的');
  assert.equal(resolveClipOpacity({ ...bare, opacity: 0 }), 0, '真设成 0 时才是全透明');
  assert.equal(resolveClipOpacity({ ...bare, opacity: 5 }), 1, '越界夹到 1');
  assert.equal(resolveClipOpacity({ ...bare, opacity: -3 }), 0, '负值夹到 0');
  assert.equal(resolveClipOpacity({ ...bare, opacity: NaN }), 1, 'NaN → 缺省 1');

  assert.equal(resolveClipRotate(bare), 0, '旋转缺省 0（老工程不转）');
  assert.equal(resolveClipRotate({ ...bare, rotate: 45 }), 45, '设过就用设的');
  assert.equal(resolveClipRotate({ ...bare, rotate: 5000 }), 360, '夹到一整圈内');
  assert.equal(resolveClipRotate({ ...bare, rotate: -5000 }), -360, '反向同样');
  assert.equal(resolveClipRotate({ ...bare, rotate: Infinity }), 0, '脏值 → 缺省 0');
});

test('C25·时间线·裁剪⑥满幅＝不裁（零回归）：读回 null、写回连字段一起清掉', () => {
  const bare: Clip = { id: 'c', materialId: 'm', start: 0, duration: 1, inPoint: 0 };
  assert.equal(resolveCrop(bare), null, '没设 crop → null');
  assert.equal(resolveCrop({ ...bare, crop: { x: 0, y: 0, w: 1, h: 1 } }), null, '★满幅＝整幅都要＝没真裁 → null（与没有裁剪逐字节一致）');
  assert.equal(resolveCrop({ ...bare, crop: { x: 0, y: 0, w: 0.5, h: 1 } })!.w, 0.5, '真裁了才给框');
  assert.equal(resolveCrop({ ...bare, crop: { x: 0, y: 0, w: NaN, h: 1 } }), null, '缺任一有限数 → null（脏数据不当裁）');
  assert.equal(hasExplicitCrop({ ...bare, crop: { x: 0, y: 0, w: 1, h: 1 } }), false, '满幅不算「裁剪中」');
  assert.equal(hasExplicitCrop({ ...bare, crop: { x: 0.1, y: 0, w: 0.5, h: 1 } }), true, '真裁了才算');

  const p = pipProject({}, { crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } });
  const before = snap(p);
  const full = setClipCrop(p, 'pip', { x: 0, y: 0, w: 1, h: 1 });
  assert.equal(snap(p), before, '★setClipCrop 不改入参工程');
  assert.equal('crop' in findClip(full, 'pip')!.clip, false, '★拖回整幅 → 连字段一起清掉（工程存档不落这条冗余字段）');
});

test('C25·时间线·裁剪⑦部分改：只带要改的轴、其余维持；剪框整块恒落在源图内', () => {
  const p = pipProject({}, { crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 } });
  const moved = setClipCrop(p, 'pip', { x: 0.3 });
  assert.deepEqual(findClip(moved, 'pip')!.clip.crop, { x: 0.3, y: 0.2, w: 0.5, h: 0.4 }, '只有 x 变');
  // 越界收口：x 最大只能到 1−w
  assert.deepEqual(findClip(setClipCrop(p, 'pip', { x: 9 }), 'pip')!.clip.crop, { x: 0.5, y: 0.2, w: 0.5, h: 0.4 }, '★x 夹到 1−w＝0.5（剪框绝不越出源图右边）');
  assert.deepEqual(findClip(setClipCrop(p, 'pip', { y: -9 }), 'pip')!.clip.crop, { x: 0.1, y: 0, w: 0.5, h: 0.4 }, 'y 夹到 0');
  assert.equal(findClip(setClipCrop(p, 'pip', { w: 0.0001 }), 'pip')!.clip.crop!.w, MIN_CROP_SIZE, '★宽夹到下限 2%（再小就裁没了）');
  // 没裁过的片段：从满幅起改（首次拖角就从整幅缩进）
  const first = setClipCrop(pipProject(), 'pip', { w: 0.6 });
  assert.deepEqual(findClip(first, 'pip')!.clip.crop, { x: 0, y: 0, w: 0.6, h: 1 }, '首次裁：从满幅起改');
  assert.equal(setClipCrop(p, '并不存在', { w: 0.5 }), p, '查无片段 → 同引用（绝不抛）');
});

test('C25·时间线·裁剪⑧容差判等：认得出「这就是当初自动加的那只框」，用户手裁的绝不误认', () => {
  const auto = { x: 0.125, y: 0, w: 0.75, h: 1 };
  assert.equal(sameCropBox(auto, { x: 0.1251, y: 0.0002, w: 0.7499, h: 1 }), true, '浮点往返 / 手工微调不误判成两只框');
  assert.equal(sameCropBox(auto, { x: 0.3, y: 0, w: 0.5, h: 1 }), false, '★用户手裁的与自动那只不相等（否则换回矩形时会把用户的裁剪一并撤掉）');
  assert.equal(sameCropBox(auto, { x: 0.13, y: 0, w: 0.75, h: 1 }, 0.001), false, '收紧容差就更严');
});

test('C25·时间线·裁剪⑨圆形自动居中方形裁：长边两边居中裁成方形；本就方形/尺寸未知 → 不裁', () => {
  const c = circleAutoCrop(1920, 1080)!;
  boxNear(c, { x: (1920 - 1080) / 2 / 1920, y: 0, w: 1080 / 1920, h: 1 }, 1e-9);
  assert.ok(near(c.w * 1920, c.h * 1080), '★裁出来在像素上是正方形（不然「圆形」会被拉成椭圆）');
  const v = circleAutoCrop(1080, 1920)!;
  assert.ok(near(v.h * 1920, v.w * 1080), '竖片同理');
  assert.equal(circleAutoCrop(500, 500), null, '本就方形 → 不裁（维持原样）');
  assert.equal(circleAutoCrop(0, 1080), null, '尺寸未知 → 不裁，绝不乱缩');
  assert.equal(circleAutoCrop(-1, -1), null, '脏尺寸 → 不裁');
});

test('C25·时间线·裁剪⑩裁剪预览几何：视口等比装进叠加框并居中，源图偏移只露出选中那块（与引擎逐像素同口径）', () => {
  // 裁剪块比例正好等于叠加框比例 → 视口铺满框、不留白
  const s1 = cropPreviewStyle({ x: 0, y: 0, w: 0.5, h: 0.5 }, 1000, 1000, 1);
  assert.deepEqual([s1.boxWidthPct, s1.boxHeightPct], [100, 100], '同比例 → 铺满框');
  assert.deepEqual([s1.boxLeftPct, s1.boxTopPct], [0, 0], '不偏移');
  assert.deepEqual([s1.imgWidthPct, s1.imgHeightPct], [200, 200], '源图放大 2 倍（100/0.5）');
  assert.deepEqual([s1.imgLeftPct, s1.imgTopPct], [-0, -0], '从左上角起裁 → 不平移');
  // 裁剪块比叠加框更宽（裁块像素比例 2:1，框 1:1）→ 贴框宽、上下留白居中
  const s2 = cropPreviewStyle({ x: 0.25, y: 0, w: 0.5, h: 0.5 }, 2000, 1000, 1);
  assert.equal(s2.boxWidthPct, 100, '贴框宽');
  assert.equal(s2.boxHeightPct, 50, '上下留白（裁块 2:1 装进 1:1 的框，高只占一半）');
  assert.ok(near(s2.boxTopPct, 25), '★留白上下均分（居中——与引擎 overlay 居中偏移一致）');
  assert.ok(near(s2.imgLeftPct, -50), '左移 −(0.25/0.5)*100');
  // 裁剪块比叠加框更高 → 贴框高、左右留白居中
  const s2b = cropPreviewStyle({ x: 0, y: 0, w: 0.5, h: 0.5 }, 1000, 2000, 1);
  assert.equal(s2b.boxHeightPct, 100, '贴框高');
  assert.equal(s2b.boxWidthPct, 50, '左右留白');
  assert.ok(near(s2b.boxLeftPct, 25), '留白左右均分');
  // 脏尺寸：不抛、恒有限值
  const s3 = cropPreviewStyle({ x: 0, y: 0, w: 0.5, h: 0.5 }, 0, -1, NaN);
  for (const v of Object.values(s3)) assert.ok(Number.isFinite(v), '脏尺寸下每个返回值仍是有限数（绝不把界面画烂）');
});

test('C25·时间线·框⑪各种缺省框：LOGO / 画中画 / 摄像头上方居中 / 底轨信箱——都不许把画面压扁', () => {
  const cw = 1080, ch = 1920; // 竖版画布
  // LOGO：宽占 18%、锚右上、按 LOGO 比例算高
  const logo = logoPipBox(400, 100, cw, ch);
  assert.ok(near(logo.w, 0.18), 'LOGO 宽占 18%');
  assert.ok(near(logo.y, 0.04), '顶边留 4%（避开竖版主标题区）');
  assert.ok(near(logo.x, 1 - 0.04 - 0.18), '锚右上角');
  assert.ok(logo.h >= 0.04, '扁宽 LOGO 至少留 0.04 高');
  assert.ok(logoPipBox(100, 4000, cw, ch).h <= 0.4, '细高 LOGO 夹到 0.4 以内，不喧宾夺主');
  assert.deepEqual(logoPipBox(0, 0, cw, ch).h, 0.18, '探不到比例 → 方形小窗兜底');

  // 画中画：框比例＝素材比例（这样等比装框恰好铺满、既不变形也不留边）
  const pip = pipDefaultBox(1920, 1080, cw, ch);
  assert.ok(near((pip.w * cw) / (pip.h * ch), 1920 / 1080, 1e-6), '★框的像素比例＝素材比例（不等就会变形或留边）');
  assert.ok(pip.w <= 0.4 + 1e-9 && pip.h <= 0.4 + 1e-9, '默认最多占画布四成');
  assert.deepEqual(pipDefaultBox(0, 0, cw, ch), { ...DEFAULT_PIP_BOX }, '探不到素材比例 → 老的方形小窗兜底');

  // 摄像头小窗：上方居中 + 像素正方形（配「圆形」才是正圆）
  const cam = pipTopCenterBox(cw, ch);
  assert.ok(near(cam.w * cw, cam.h * ch), '★像素上是正方形（不然圆形会被拉成椭圆）');
  assert.ok(near(cam.x, (1 - cam.w) / 2), '水平居中');
  assert.ok(near(cam.y, 0.1), '顶边留 10%');

  // 底轨信箱：等比装满整块画布、居中
  const fit = baseFitBox(1920, 1080, cw, ch);
  assert.ok(near(fit.w, 1), '横片装进竖版画布：贴满宽');
  assert.ok(near(fit.h, (1080 / 1920) * (cw / ch)), '高按素材比例');
  assert.ok(near(fit.x, (1 - fit.w) / 2) && near(fit.y, (1 - fit.h) / 2), '居中信箱（与 object-fit:contain 的可视矩形重合）');
  assert.deepEqual(baseFitBox(0, 0, cw, ch), { ...FULL_CANVAS_BOX }, '尺寸未知 → 退铺满画布（老兜底）');
});

test('C25·时间线·框⑫恢复原始比例：中心不动、按素材比例收进当前框；尺寸未知就原样不动（绝不乱缩）', () => {
  const cw = 1080, ch = 1920;
  const stretched: OverlayBox = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }; // 被自由拉伸过
  const fixed = restoreBoxAspect(stretched, 1920, 1080, cw, ch);
  assert.ok(near((fixed.w * cw) / (fixed.h * ch), 1920 / 1080, 1e-6), '★恢复后框的像素比例＝素材比例');
  assert.ok(near(fixed.x + fixed.w / 2, stretched.x + stretched.w / 2, 1e-9), '★中心横向不动');
  assert.ok(near(fixed.y + fixed.h / 2, stretched.y + stretched.h / 2, 1e-9), '★中心纵向不动');
  assert.ok(fixed.w <= stretched.w + 1e-9 && fixed.h <= stretched.h + 1e-9, '收进当前框范围内，绝不超出');
  assert.deepEqual(restoreBoxAspect(stretched, 0, 0, cw, ch), stretched, '素材尺寸未知 → 原样返回（无从判断比例就不动）');
  assert.deepEqual(restoreBoxAspect(stretched, 1920, 1080, 0, 0), stretched, '画布尺寸未知 → 同样不动');
});

test('C25·时间线·框⑬setClipBox 部分改 + 收口 + 不可变（拖动只改位、拖角才改大小）', () => {
  const p = pipProject({}, { box: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 } });
  const before = snap(p);
  const moved = setClipBox(p, 'pip', { x: 0.5 });
  assert.equal(snap(p), before, '★setClipBox 不改入参工程');
  assert.deepEqual(findClip(moved, 'pip')!.clip.box, { x: 0.5, y: 0.2, w: 0.3, h: 0.3 }, '只有 x 变（其余维持原值）');
  assert.equal(findClip(setClipBox(p, 'pip', { w: 99 }), 'pip')!.clip.box!.w, MAX_BOX_SCALE, '★宽夹到上限 8（放大看局部的上限）');
  assert.equal(findClip(setClipBox(p, 'pip', { h: 0 }), 'pip')!.clip.box!.h, MIN_BOX_SIZE, '高夹到下限 0.02');
  assert.equal(findClip(setClipBox(p, 'pip', { x: 9 }), 'pip')!.clip.box!.x, 0.7, 'x 夹到 1−w（小窗不许被拖出画面外）');
  // 放大态：x 可以是负数（平移选看局部），但画布恒被盖满
  const big = setClipBox(p, 'pip', { w: 3, h: 3, x: -1.5, y: -1.5 });
  assert.deepEqual(findClip(big, 'pip')!.clip.box, { x: -1.5, y: -1.5, w: 3, h: 3 }, '★放大态允许负坐标（这正是「放大看中间那块」）');
  assert.equal(setClipBox(p, '并不存在', { x: 0.5 }), p, '查无片段 → 同引用');
});
