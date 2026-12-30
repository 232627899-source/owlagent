// C25-D · timeline.ts 素材族单测（素材库解析 / 格式识别 / 音画分离 / 抠黑底）。
// 这一族的共同性质：都在「用户导入了一个奇怪格式的文件」「源没跟着工程存下来」这类现实情况下决定成败，
// 而失败往往是静默的（画面变黑、声音没了、LOGO 被抠掉一块），所以逐条钉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, addTrack, addClip, findClip,
  findMaterialById, resolveMaterialUrl, addMaterialToList, resolveSubtitleAudioSources,
  classifyMediaFile, materialMustOverlay, detachClipAudio, hasClipEffect, keyOutDarkBackground,
  type Project, type Clip, type Material,
} from '../src/utils/timeline';

const snap = (p: Project): string => JSON.stringify(p);
const c = (id: string, start: number, duration: number, inPoint = 0, materialId = 'm1', extra: Partial<Clip> = {}): Clip =>
  ({ id, materialId, start, duration, inPoint, ...extra });

const mats: Material[] = [
  { id: 'mV', name: '录屏.mp4', kind: 'video', url: '/api/media/v.mp4', hasAudio: true },
  { id: 'mSilent', name: '无声屏录.mp4', kind: 'video', url: '/api/media/s.mp4', hasAudio: false },
  { id: 'mCam', name: '摄像头.mp4', kind: 'video', url: '/api/media/c.mp4' }, // hasAudio 未知
  { id: 'mNoUrl', name: '源没存下来.mp4', kind: 'video' },
];

test('C25·素材①按 id 查、解析地址：查不到或没地址就退 fallback，两者都没有返回空串（绝不硬凑假地址）', () => {
  assert.equal(findMaterialById(mats, 'mV')!.name, '录屏.mp4', '查得到');
  assert.equal(findMaterialById(mats, '查无此素材'), null, '查不到 → null（绝不抛）');
  assert.equal(findMaterialById([], 'mV'), null, '空素材库 → null');

  assert.equal(resolveMaterialUrl(mats, 'mV'), '/api/media/v.mp4', '有地址就用它');
  assert.equal(resolveMaterialUrl(mats, 'mNoUrl', '/fallback.mp4'), '/fallback.mp4', '★素材在但没地址（老工程没随存源视频）→ 退 fallback');
  assert.equal(resolveMaterialUrl(mats, '查无此素材', '/fallback.mp4'), '/fallback.mp4', '查不到 → 退 fallback');
  assert.equal(resolveMaterialUrl(mats, 'mNoUrl'), '', '★两者都没有 → 空串（上层据此如实提示「源缺失·画面无法恢复」，绝不假装）');
});

test('C25·素材②追加素材是纯操作：返回新数组、原数组不动（导入素材这一动作也要能撤销）', () => {
  const before = [...mats];
  const out = addMaterialToList(mats, { id: 'mNew', name: 'n.mp4', kind: 'video' });
  assert.deepEqual(mats, before, '★原数组一个元素没变');
  assert.equal(out.length, mats.length + 1, '新数组多一条');
  assert.notEqual(out, mats, '不是同一个数组');
  assert.equal(out[out.length - 1]!.id, 'mNew', '新素材追在末尾');
});

test('C25·素材③★格式识别：MIME 优先、缺 MIME 退扩展名，认不出才是 unknown（用户：不论什么格式都要能识别）', () => {
  // MIME 优先
  assert.equal(classifyMediaFile({ name: '随便.bin', type: 'image/png' }), 'image', 'MIME 说是图就是图');
  assert.equal(classifyMediaFile({ name: '随便.bin', type: 'audio/mpeg' }), 'audio', 'MIME 说是音频');
  assert.equal(classifyMediaFile({ name: '随便.bin', type: 'video/mp4' }), 'video', 'MIME 说是视频');
  // 缺 MIME 的常见格式（.mkv/.rmvb/.heic/.flac 系统多半不给 type）——正是这条兜住「什么格式都能识别」
  for (const n of ['a.mkv', 'a.rmvb', 'a.flv', 'a.wmv', 'a.m2ts', 'a.divx', 'a.MOV']) {
    assert.equal(classifyMediaFile({ name: n }), 'video', `${n} → 视频`);
  }
  for (const n of ['a.heic', 'a.avif', 'a.jfif', 'a.apng', 'a.TIFF']) {
    assert.equal(classifyMediaFile({ name: n }), 'image', `${n} → 图片`);
  }
  for (const n of ['a.flac', 'a.opus', 'a.amr', 'a.ape', 'a.WMA']) {
    assert.equal(classifyMediaFile({ name: n }), 'audio', `${n} → 音频`);
  }
  assert.equal(classifyMediaFile({ name: '没有扩展名' }), 'unknown', '认不出 → unknown（交给探测兜底，不瞎猜）');
  assert.equal(classifyMediaFile({ name: 'a.docx' }), 'unknown', '不是媒体 → unknown');
});

test('C25·素材④只有静态图必须作画中画（主预览是 <video>，喂它 PNG 会整块显黑还把播放时钟卡住）', () => {
  assert.equal(materialMustOverlay('image'), true, '★图只能作叠加层');
  assert.equal(materialMustOverlay('video'), false, '视频可作主画面');
  assert.equal(materialMustOverlay('audio'), false, '音频落音频轨，与「叠加与否」无关');
});

test('C25·素材⑤一键自动字幕抽哪路音：选中即抽它；选中的确定没声就改抽全部混合（真机踩过的坑）', () => {
  let p = createProject(1920, 1080);
  const v1 = addTrack(p, 'video'); p = v1.project;
  const v2 = addTrack(p, 'video'); p = v2.project;
  const tx = addTrack(p, 'text'); p = tx.project;
  p = addClip(p, v1.trackId, c('screen', 0, 10, 0, 'mSilent'));  // 屏幕录制：确定没声
  p = addClip(p, v2.trackId, c('cam', 0, 10, 0, 'mCam'));        // 摄像头：讲解声在这
  p = addClip(p, tx.trackId, c('sub', 0, 2, 0, '', { text: '字幕' }));

  assert.deepEqual(resolveSubtitleAudioSources(p, 'cam', mats), ['/api/media/c.mp4'], '选中摄像头 → 只抽它（指哪打哪）');
  assert.deepEqual(
    resolveSubtitleAudioSources(p, 'screen', mats),
    ['/api/media/s.mp4', '/api/media/c.mp4'],
    '★选中的那段「确定没声」（hasAudio===false）→ 不单抽它，改把时间线上所有视频混起来识别（否则必然抽出空音频、白报一次「抽取音频失败」）',
  );
  assert.deepEqual(resolveSubtitleAudioSources(p, null, mats), ['/api/media/s.mp4', '/api/media/c.mp4'], '没选 → 全抽混合');
  assert.deepEqual(resolveSubtitleAudioSources(p, 'sub', mats), ['/api/media/s.mp4', '/api/media/c.mp4'], '选中的是字幕段 → 当没选，全抽');
  assert.deepEqual(resolveSubtitleAudioSources(createProject(1, 1), null, mats), [], '一条视频都没有 → 空数组（上层如实提示）');
  // 去重且保序
  let dup = createProject(1920, 1080);
  const dv = addTrack(dup, 'video'); dup = dv.project;
  dup = addClip(dup, dv.trackId, c('x1', 0, 5, 0, 'mV'));
  dup = addClip(dup, dv.trackId, c('x2', 5, 5, 0, 'mV'));
  assert.deepEqual(resolveSubtitleAudioSources(dup, null, mats), ['/api/media/v.mp4'], '同一素材的多段只送一次（去重·保序）');
});

test('C25·素材⑥音画分离：复用同一条素材拆出音频轨 + 源片段去声，不新增素材、不落任何文件', () => {
  const t = addTrack(createProject(1920, 1080), 'video');
  const p = addClip(t.project, t.trackId, c('v', 2, 6, 1, 'mV'));
  const before = snap(p);
  const { project: out, audioClipId } = detachClipAudio(p, 'v', true);
  assert.equal(snap(p), before, '★detachClipAudio 不改入参工程');
  assert.equal(audioClipId, 'v-audio', '新音频片段的 id');
  const audio = findClip(out, 'v-audio')!;
  assert.equal(audio.track.kind, 'audio', '落在音频轨上');
  assert.equal(audio.clip.materialId, 'mV', '★复用同一条素材（不另抽 MP3、不新增素材、不落文件）');
  assert.deepEqual([audio.clip.start, audio.clip.duration, audio.clip.inPoint], [2, 6, 1], '起点/时长/入点与源段完全对齐（声画不会错位）');
  assert.equal(hasClipEffect(findClip(out, 'v')!.clip, 'mute'), true, '★源片段被挂上「去声」（不挂就会双份声音、音量翻倍）');
});

test('C25·素材⑦音画分离的幂等护栏：确定没声 / 已去声 都不拆；连续分离也绝不撞 id', () => {
  const t = addTrack(createProject(1920, 1080), 'video');
  const p = addClip(t.project, t.trackId, c('v', 0, 5, 0, 'mV'));
  assert.deepEqual(detachClipAudio(p, 'v', false), { project: p, audioClipId: '' }, '★确定没声 → 原样返回（绝不拆出一条静音轨）');
  const once = detachClipAudio(p, 'v', true).project;
  assert.deepEqual(detachClipAudio(once, 'v', true), { project: once, audioClipId: '' }, '★已去声 → 不再拆第二条（不叠双倍音量）');
  assert.deepEqual(detachClipAudio(p, '查无此段', true), { project: p, audioClipId: '' }, '查无片段 → 原样返回');
  // 先手动恢复声音（摘掉 mute）再分离：新 id 必须顺延不撞
  const unmuted: Project = { ...once, tracks: once.tracks.map((tr) => ({ ...tr, clips: tr.clips.map((x) => (x.id === 'v' ? { ...x, effects: [] } : x)) })) };
  assert.equal(detachClipAudio(unmuted, 'v', true).audioClipId, 'v-audio2', '★连续分离顺延成 v-audio2（撞 id 会让选中/撤销全乱）');
});

test('C25·素材⑧抠黑底：只清与边界相连的那片黑，LOGO 笔画内部的黑完整保留（绝不把 LOGO 自己的黑吃掉）', () => {
  // 造一张 5×5：整片黑底，正中间一个亮点当「LOGO 主体」，主体旁边再嵌一个「内部的黑」
  const W = 5, H = 5;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x: number, y: number, v: number) => {
    const i = (y * W + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = v;
    data[i + 3] = 255;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, 0);       // 全黑底
  for (const [x, y] of [[1, 1], [2, 1], [3, 1], [1, 2], [3, 2], [1, 3], [2, 3], [3, 3]]) set(x, y, 255); // 亮环
  set(2, 2, 0); // ★环心那格是黑的——它被亮环围住、与边界不相连，必须保留

  const cleared = keyOutDarkBackground(data, W, H, { near: 40, feather: 0 });
  assert.ok(cleared > 0, '确实清掉了黑底');
  const alphaAt = (x: number, y: number) => data[(y * W + x) * 4 + 3];
  assert.equal(alphaAt(0, 0), 0, '四角的黑底被清成透明');
  assert.equal(alphaAt(4, 4), 0, '对角同样');
  assert.equal(alphaAt(1, 1), 255, '亮环（LOGO 主体）一点不动');
  assert.equal(alphaAt(2, 2), 255, '★环心那格黑得很，但被主体围住、与边界不相连 → 完整保留（吃掉它 LOGO 就破了个洞）');
});

test('C25·素材⑧b 抠黑底的羽化环：介于「近黑」与「主体」之间的边缘像素给部分透明（少了它抠像边缘会像剪刀剪的一样生硬）', () => {
  const W = 3, H = 3;
  const d = new Uint8ClampedArray(W * H * 4);
  const set = (x: number, y: number, v: number) => {
    const i = (y * W + x) * 4;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, 0);
  set(1, 0, 50); // 亮度 50：落在 (near=40, near+feather=64] 的羽化带里，不是纯背景也不是主体
  set(1, 1, 200); // 主体：亮度远超羽化带，一点不动

  const cleared = keyOutDarkBackground(d, W, H, { near: 40, feather: 24 });
  assert.ok(cleared > 0, '确实动了像素');
  const alphaAt = (x: number, y: number) => d[(y * W + x) * 4 + 3];
  assert.equal(alphaAt(0, 0), 0, '纯黑底 → 全透明');
  const edge = alphaAt(1, 0);
  assert.ok(edge > 0 && edge < 255, `★羽化带上的像素要拿到「部分透明」（0<α<255），实得 ${edge}——退化成 255 就是没羽化、边缘生硬；退化成 0 就是把边缘一刀切掉`);
  assert.equal(edge, Math.round((255 * (50 - 40)) / 24), '羽化 α 按亮度在带内的位置线性给（与源码同式）');
  assert.equal(alphaAt(1, 1), 255, '主体一点不动');
});

test('C25·素材⑨抠黑底的自检：不是黑底就一个像素都不改（白底/彩底/已透明的 LOGO 绝不误伤）', () => {
  const W = 4, H = 4;
  const mk = (fill: number, alpha = 255) => {
    const d = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = fill; d[i * 4 + 3] = alpha; }
    return d;
  };
  const white = mk(255);
  assert.equal(keyOutDarkBackground(white, W, H), 0, '★白底：返回 0，一个像素都不改');
  assert.equal(white.every((v, i) => (i % 4 === 3 ? v === 255 : v === 255)), true, '白底像素原样');
  const transparent = mk(0, 0);
  assert.equal(keyOutDarkBackground(transparent, W, H), 0, '★已透明（本就没黑底）→ 不动');
  // 只有一角不黑也不动（诚实：不确定就别下手）
  const oneCornerBright = mk(0);
  oneCornerBright[(0 * W + (W - 1)) * 4] = 255;
  oneCornerBright[(0 * W + (W - 1)) * 4 + 1] = 255;
  oneCornerBright[(0 * W + (W - 1)) * 4 + 2] = 255;
  assert.equal(keyOutDarkBackground(oneCornerBright, W, H), 0, '★四角里有一处不近黑 → 判定不是黑底，一个像素都不改');
  // 脏入参不抛
  assert.equal(keyOutDarkBackground(new Uint8ClampedArray(4), 0, 0), 0, '零尺寸 → 0');
  assert.equal(keyOutDarkBackground(new Uint8ClampedArray(4), 100, 100), 0, '数据长度不够 → 0（绝不越界读）');
});
