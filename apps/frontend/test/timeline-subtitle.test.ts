// C25-D · timeline.ts 字幕族单测。
//
// 这一族有一堆「与引擎逐字节同一套」的算法：断行、每行字数、标点清洗、字号百分比、竖直安全区。
// 前端预览按前端这套算、导出由引擎按它那套烧——两边一旦漂开，症状就是「预览里好好的，导出来断行不一样/字幕位置不对」。
// 所以本支把这些口径逐条钉住；同时把用户几条明令过的规矩钉成断言（标点绝不落句首、竖版字幕上移、新加字幕默认小字）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject, addTrack, addClip, findClip,
  DEFAULT_SUBTITLE_STYLE, NEW_SUBTITLE_STYLE, SUBTITLE_SIZE_SCALE, subtitleSizePct,
  DEFAULT_MAX_CPL, SUBTITLE_SPLIT_K, maxCplForCanvas,
  LINE_LEAD_PUNCT, stripLeadPunct, splitTextToLines,
  SUBTITLE_FONT_HEIGHT_DIVISOR, SUBTITLE_PORTRAIT_VMARGIN_PCT, SUBTITLE_LANDSCAPE_VMARGIN_PCT, subtitleVMarginPct,
  normalizeSubtitleStyle, clipSubtitleStyle, isDefaultSubtitleStyle, subtitleEffectivePct,
  remapCuesToTimeline, keptSegmentsOfMaterial, addSubtitleTrack, cleanSubtitleText,
  splitScriptIntoSegments, splitScriptIntoCues, applySubtitleStyleToAll,
  exportSubtitleCues, activeSubtitleCueAt, activeSubtitleCuesAt,
  type Project, type SubtitleCue, type Material,
} from '../src/utils/timeline';

const snap = (p: Project): string => JSON.stringify(p);

test('C25·字幕①字号档：四档缩放与百分比一一对应（与引擎 SUBTITLE_SIZE_PCT 同一套，绝不各调各的）', () => {
  assert.deepEqual({ ...SUBTITLE_SIZE_SCALE }, { xsmall: 0.6, small: 0.8, normal: 1, large: 1.4 }, '★四档缩放钉字面量');
  assert.deepEqual([subtitleSizePct('xsmall'), subtitleSizePct('small'), subtitleSizePct('normal'), subtitleSizePct('large')], [60, 80, 100, 140], '百分比由缩放 ×100 得来（单一真源）');
  assert.equal(SUBTITLE_FONT_HEIGHT_DIVISOR, 22, '★基准字号＝画面高 ÷ 22（与引擎烧字幕 font_size 同口径）');
  assert.deepEqual({ ...DEFAULT_SUBTITLE_STYLE }, { color: 'white', pos: 'bottom', size: 'normal' }, '缺省外观＝白/底/常规（老工程读回来就是它）');
  assert.deepEqual({ ...NEW_SUBTITLE_STYLE }, { color: 'white', pos: 'bottom', size: 'xsmall' }, '★新加字幕出厂＝小字（用户 2026-07-18「添加的所有字幕默认是小字」）');
});

test('C25·字幕②一行最多几个字：只认宽高比与字号（分辨率无关），脏值退兜底绝不算出 0 把字幕挤没', () => {
  assert.equal(SUBTITLE_SPLIT_K, 18, '★换算系数与引擎 SUBTITLE_SPLIT_K 同值');
  assert.equal(DEFAULT_MAX_CPL, 20, '兜底值与引擎 DEFAULT_MAX_CPL 同值');
  // 分辨率无关：同一宽高比、同一字号，1080P 与 4K 必须给出同一个数
  assert.equal(maxCplForCanvas(1920, 1080, 100), maxCplForCanvas(3840, 2160, 100), '★同比例不同分辨率结果一致（分辨率两边约掉）');
  assert.equal(maxCplForCanvas(1920, 1080, 100), Math.floor((18 * 1920 * 100) / (1080 * 100)), '横版按公式算');
  assert.ok(maxCplForCanvas(1080, 1920, 100) < maxCplForCanvas(1920, 1080, 100), '竖版一行放得比横版少');
  assert.ok(maxCplForCanvas(1920, 1080, 140) < maxCplForCanvas(1920, 1080, 100), '字号越大一行放得越少');
  assert.ok(maxCplForCanvas(9999, 1, 1) >= 6, '极端比例也不低于 6');
  for (const [w, h, p] of [[0, 1080, 100], [1920, 0, 100], [1920, 1080, 0], [NaN, 1080, 100], [1920, 1080, NaN]] as const) {
    assert.equal(maxCplForCanvas(w, h, p), DEFAULT_MAX_CPL, `脏入参 (${w},${h},${p}) → 兜底 20`);
  }
});

test('C25·字幕③★标点绝不落句首（用户 2026-07-19 明令）：段首标点挪回上一段段尾', () => {
  assert.deepEqual(stripLeadPunct(['今天天气不错', '，我们出发吧']), ['今天天气不错，', '我们出发吧'], '★段首逗号挪回上一段末尾');
  assert.deepEqual(stripLeadPunct(['，开头就是标点']), ['开头就是标点'], '全文以标点开头 → 剥掉');
  assert.deepEqual(stripLeadPunct(['正文', '。！？']), ['正文。！？'], '整段全是标点 → 并入上一段，不单独成一句');
  assert.deepEqual(stripLeadPunct(['', '  ', '正文']), ['正文'], '空段/纯空白丢弃');
  assert.deepEqual(stripLeadPunct([]), [], '空数组');
  for (const ch of '，。！？；、：') assert.ok(LINE_LEAD_PUNCT.includes(ch), `${ch} 应在句首禁用标点表里`);
});

test('C25·字幕④CJK 感知断行：中文按字断、英文词整体不拆（绝不被劈成 OwlAgen/t），且断完不以标点开头', () => {
  assert.deepEqual(splitTextToLines('一二三四五六七八九十', 4), ['一二三四', '五六七八', '九十'], '中文按字断');
  const en = splitTextToLines('use OwlAgent now', 5);
  assert.ok(en.every((l) => !l.includes('OwlAgen') || l.includes('OwlAgent')), '★英文词整体不拆（比 maxCpl 长也允许独占一行）');
  assert.ok(en.some((l) => l === 'OwlAgent'), `长词独占一行，实得 ${JSON.stringify(en)}`);
  const withPunct = splitTextToLines('前面四个字，后面也四个字', 4);
  assert.ok(withPunct.every((l) => !LINE_LEAD_PUNCT.includes(l[0]!)), `★没有一行以标点开头，实得 ${JSON.stringify(withPunct)}`);
  assert.deepEqual(splitTextToLines('', 10), [], '空串 → 空数组');
  assert.deepEqual(splitTextToLines('   ', 10), [], '纯空白 → 空数组');
  assert.deepEqual(splitTextToLines('abc', NaN), ['abc'], '脏 maxCpl 兜底成 1，长词仍独占一行、不丢字');
  // 断行绝不丢字：把结果拼回去（去掉空白）必须与原文（去掉空白与被挪动的标点无关）字数一致
  const src = '这是一段用来验证断行绝不丢字的中文句子';
  assert.equal(splitTextToLines(src, 6).join('').replace(/\s/g, ''), src, '★断行拼回逐字相等（绝不丢字）');
});

test('C25·字幕⑤竖直安全区：竖版 24%（上移三连调之后）、横版/方形 6%（不动·零回归）', () => {
  assert.equal(SUBTITLE_PORTRAIT_VMARGIN_PCT, 24, '★竖版 24%——用户三次「再往上挪」之后的定值，调回去就是把字幕又压回手机系统 UI 上');
  assert.equal(SUBTITLE_LANDSCAPE_VMARGIN_PCT, 6, '横版历史 6%');
  assert.equal(subtitleVMarginPct(1080, 1920), 24, '竖版');
  assert.equal(subtitleVMarginPct(1920, 1080), 6, '横版');
  assert.equal(subtitleVMarginPct(1080, 1080), 6, '方形算横版');
  assert.equal(subtitleVMarginPct(0, 0), 6, '脏尺寸 → 退横版 6%（绝不因脏数据把竖版字幕顶到屏幕外）');
});

test('C25·字幕⑥外观规整：认不得的轴退默认；自由位置成对才认、自由缩放夹 0.1..10（与引擎逐条同口径）', () => {
  assert.deepEqual(normalizeSubtitleStyle(null), { ...DEFAULT_SUBTITLE_STYLE }, 'null → 默认');
  assert.deepEqual(normalizeSubtitleStyle({ color: 'pink', pos: 'middle', size: 'huge' }), { ...DEFAULT_SUBTITLE_STYLE }, '认不得的值逐轴退默认');
  assert.deepEqual(normalizeSubtitleStyle({ color: 'yellow', pos: 'top', size: 'large' }), { color: 'yellow', pos: 'top', size: 'large' }, '合法值原样');
  assert.deepEqual(normalizeSubtitleStyle({ x: 0.3 }), { ...DEFAULT_SUBTITLE_STYLE }, '★只有 x 没有 y → 不认（缺一个＝没自由定位）');
  const free = normalizeSubtitleStyle({ x: -1, y: 5 });
  assert.deepEqual([free.x, free.y], [0, 1], '自由位置夹到画面内 0..1');
  assert.equal(normalizeSubtitleStyle({ scale: 0.01 }).scale, 0.1, '自由缩放夹到下限 0.1（防拖成 0 看不见）');
  assert.equal(normalizeSubtitleStyle({ scale: 99 }).scale, 10, '夹到上限 10');
  assert.equal(normalizeSubtitleStyle({ scale: 0 }).scale, undefined, '非正缩放不认');
  assert.equal(normalizeSubtitleStyle({ scale: NaN }).scale, undefined, '脏缩放不认');

  assert.equal(isDefaultSubtitleStyle({ color: 'white', pos: 'bottom', size: 'normal' }), true, '全默认');
  assert.equal(isDefaultSubtitleStyle({ color: 'white', pos: 'bottom', size: 'normal', x: 0.5, y: 0.5 }), false, '★拖过位置就不是默认（必须带上外观进 ASS 精确摆放）');
  assert.equal(isDefaultSubtitleStyle({ color: 'white', pos: 'bottom', size: 'normal', scale: 1.2 }), false, '拖过大小也不是默认');

  assert.equal(subtitleEffectivePct({ color: 'white', pos: 'bottom', size: 'large' }), 140, '按档位');
  assert.equal(subtitleEffectivePct({ color: 'white', pos: 'bottom', size: 'large', scale: 2 }), 200, '★自由缩放覆盖档位');
  assert.deepEqual(clipSubtitleStyle({ id: 'c', materialId: '', start: 0, duration: 1, inPoint: 0 }), { ...DEFAULT_SUBTITLE_STYLE }, '没设过 style 的段 → 默认外观');
  assert.deepEqual(clipSubtitleStyle({ id: 'c', materialId: '', start: 0, duration: 1, inPoint: 0, style: { color: 'nope' } as never }), { ...DEFAULT_SUBTITLE_STYLE }, '脏 style → 安全退默认，绝不抛');
});

test('C25·字幕⑦标点清洗：中间标点换空格、结尾标点直接没掉；数字里的小数点特意保住（1.5倍不能变成 1 5倍）', () => {
  assert.equal(cleanSubtitleText('今天，我们出发。'), '今天 我们出发', '★中间逗号变空格、结尾句号被 trim 掉');
  assert.equal(cleanSubtitleText('速度调到1.5倍，版本2.0'), '速度调到1.5倍 版本2.0', '★数字间的小数点是数不是句读，必须原样保住');
  assert.equal(cleanSubtitleText('。，、！'), '', '整行全是标点 → 洗空后删掉那行');
  assert.equal(cleanSubtitleText('第一行。\n第二行！'), '第一行\n第二行', '多行的行结构保留');
  assert.equal(cleanSubtitleText('多个   空格'), '多个 空格', '行内连续空格收成一个');
  assert.equal(cleanSubtitleText(''), '', '空串');
  assert.equal(cleanSubtitleText('   '), '', '纯空白');
});

test('C25·字幕⑧整段讲解词断句：句末标点必断、攒够 12 字遇停顿也断，且每段都不以标点开头', () => {
  assert.deepEqual(splitScriptIntoSegments('第一句。第二句！第三句？'), ['第一句。', '第二句！', '第三句？'], '★句末标点必断，标点留在句尾');
  assert.deepEqual(splitScriptIntoSegments('短，句'), ['短，句'], '不到 12 字的逗号不断（防碎成两三字一句）');
  const long = splitScriptIntoSegments('这是一段足够长的句子内容，后面还有更多的内容在这里');
  assert.ok(long.length >= 2, `★攒够 12 字遇逗号断开，实得 ${JSON.stringify(long)}`);
  assert.ok(long[0]!.endsWith('，'), '断点处标点留在上一段段尾');
  assert.deepEqual(splitScriptIntoSegments('第一行\n第二行'), ['第一行', '第二行'], '换行当硬分隔');
  assert.deepEqual(splitScriptIntoSegments(''), [], '空串 → 空数组');
  for (const seg of splitScriptIntoSegments('。开头标点。正常一句。')) {
    assert.ok(!LINE_LEAD_PUNCT.includes(seg[0]!), `「${seg}」不许以标点开头`);
  }
});

test('C25·字幕⑨按时长自动分段：长句停留久、各句首尾相接铺满整段，末句精确钉在总时长（消除浮点漂移）', () => {
  const cues = splitScriptIntoCues('短句。这是一个明显更长的句子内容在这里。', 10);
  assert.equal(cues.length, 2, '断出两句');
  assert.equal(cues[0]!.start, 0, '从 0 开始');
  assert.equal(cues[1]!.start, cues[0]!.end, '★首尾相接、无缝无叠');
  assert.equal(cues[1]!.end, 10, '★末句结尾精确钉在总时长（逐句累加会漂）');
  assert.ok(cues[1]!.end - cues[1]!.start > cues[0]!.end - cues[0]!.start, '长句停留更久（贴合真实讲解节奏）');
  assert.deepEqual(splitScriptIntoCues('', 10), [], '断不出句 → 空（上层如实提示，绝不建空轨）');
  assert.deepEqual(splitScriptIntoCues('有内容。', 0), [], '总时长 0 → 空（绝不建倒挂段）');
  assert.deepEqual(splitScriptIntoCues('有内容。', NaN), [], '脏时长 → 空');
});

test('C25·字幕⑩建字幕轨：一句一段、各段独立 style（改一句绝不牵连别句），空句/倒挂句丢弃', () => {
  const p = createProject(1080, 1920);
  const before = snap(p);
  const { project: out, trackId } = addSubtitleTrack(p, [
    { start: 0, end: 2, text: '第一句。' },
    { start: 2, end: 4, text: '   ' },          // 空句 → 丢
    { start: 5, end: 5, text: '零时长' },        // 倒挂/零时长 → 丢
    { start: 6, end: 8, text: '第二句！' },
  ]);
  assert.equal(snap(p), before, '★addSubtitleTrack 不改入参工程');
  const clips = out.tracks.find((t) => t.id === trackId)!.clips;
  assert.equal(clips.length, 2, '只留两句有效的');
  assert.deepEqual(clips.map((c) => c.text), ['第一句', '第二句'], '★文字过了标点清洗（结尾标点没掉）');
  assert.deepEqual(clips[0]!.style, { ...NEW_SUBTITLE_STYLE }, '出厂小字');
  assert.notEqual(clips[0]!.style, clips[1]!.style, '★每段一份独立 style 对象（共享引用＝改一句全变）');
  assert.equal(clips[0]!.materialId, '', '字幕段不引用视频素材');
  assert.equal(clips[0]!.inPoint, 0, '字幕不从素材取帧，入点恒 0');
});

test('C25·字幕⑪把一句的外观套到全部：同轨每句都换成同一套外观，且各句仍是独立对象', () => {
  const { project: p, trackId } = addSubtitleTrack(createProject(1080, 1920), [
    { start: 0, end: 2, text: '甲' }, { start: 2, end: 4, text: '乙' }, { start: 4, end: 6, text: '丙' },
  ]);
  const srcId = p.tracks.find((t) => t.id === trackId)!.clips[0]!.id;
  const styled = { ...p, tracks: p.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (c.id === srcId ? { ...c, style: { color: 'yellow' as const, pos: 'top' as const, size: 'large' as const } } : c)) })) };
  const before = snap(styled);
  const out = applySubtitleStyleToAll(styled, srcId);
  assert.equal(snap(styled), before, '★applySubtitleStyleToAll 不改入参工程');
  const clips = out.tracks.find((t) => t.id === trackId)!.clips;
  for (const c of clips) assert.deepEqual(clipSubtitleStyle(c), { color: 'yellow', pos: 'top', size: 'large' }, `${c.text} 拿到同一套外观`);
  assert.notEqual(clips[0]!.style, clips[1]!.style, '★各句仍是独立对象（不共享引用）');
});

test('C25·字幕⑫剪辑后重映射：cue 平移到保留段的时间线上，落在被剪掉区间的丢弃；未剪辑时逐条恒等', () => {
  const cues: SubtitleCue[] = [
    { start: 0, end: 2, text: '开头' },
    { start: 5, end: 7, text: '被剪掉的中段' },
    { start: 12, end: 14, text: '后段' },
  ];
  // 保留了源 [0,4) 与源 [10,16)，后者接在时间线 4 秒处
  const segs = [{ timelineStart: 0, sourceIn: 0, duration: 4 }, { timelineStart: 4, sourceIn: 10, duration: 6 }];
  const out = remapCuesToTimeline(cues, segs);
  assert.deepEqual(out.map((c) => c.text), ['开头', '后段'], '★落在被剪掉区间的那句丢弃（画面都没了字幕也不该在）');
  assert.deepEqual([out[0]!.start, out[0]!.end], [0, 2], '第一句不动');
  assert.deepEqual([out[1]!.start, out[1]!.end], [6, 8], '★后段平移：源 12 秒 → 时间线 4+(12−10)=6 秒');
  // 尾端截齐：cue 尾超出保留段的部分砍掉
  const spill = remapCuesToTimeline([{ start: 3, end: 99, text: '超长' }], [{ timelineStart: 0, sourceIn: 0, duration: 4 }]);
  assert.equal(spill[0]!.end, 4, '尾端截到保留段末尾');
  // 未剪辑：逐条恒等
  const identity = remapCuesToTimeline(cues, [{ timelineStart: 0, sourceIn: 0, duration: 100 }]);
  assert.deepEqual(identity, cues, '★未剪辑的时间线逐条恒等（零行为变化）');
  assert.deepEqual(remapCuesToTimeline(cues, []), cues, '没有可映射的段 → 原样返回，绝不误删');
});

test('C25·字幕⑬收集某素材的保留段：只看视频轨（字幕轨没有源时间），按源入点升序', () => {
  let p = createProject(1920, 1080);
  const v = addTrack(p, 'video'); p = v.project;
  const tx = addTrack(p, 'text'); p = tx.project;
  p = addClip(p, v.trackId, { id: 'b', materialId: 'm1', start: 4, duration: 6, inPoint: 10 });
  p = addClip(p, v.trackId, { id: 'a', materialId: 'm1', start: 0, duration: 4, inPoint: 0 });
  p = addClip(p, tx.trackId, { id: 's', materialId: '', start: 0, duration: 2, inPoint: 0, text: '字幕' });
  const materials: Material[] = [{ id: 'm1', name: 'v', kind: 'video', url: '/api/media/v.mp4' }];
  assert.deepEqual(keptSegmentsOfMaterial(p, materials, '/api/media/v.mp4'), [
    { timelineStart: 0, sourceIn: 0, duration: 4 },
    { timelineStart: 4, sourceIn: 10, duration: 6 },
  ], '★按源入点升序（重映射按顺序找段，乱序会找错）');
  assert.deepEqual(keptSegmentsOfMaterial(p, materials, ''), [], '空 URL → 空数组');
  assert.deepEqual(keptSegmentsOfMaterial(p, materials, '/别的.mp4'), [], '别的素材 → 空数组');
});

test('C25·字幕⑭导出与预览取句：按时间线升序、跳过空句零时长句；预览取当下那句（左闭右开）', () => {
  // 导出映射要有底轨才谈得上「成片第几秒」——先铺一条覆盖全程的视频轨（未变速＝时间线秒即成片秒）
  const v = addTrack(createProject(1080, 1920), 'video');
  const withVideo = addClip(v.project, v.trackId, { id: 'base', materialId: 'm', start: 0, duration: 10, inPoint: 0 });
  const { project: p } = addSubtitleTrack(withVideo, [
    { start: 4, end: 6, text: '后一句' }, { start: 0, end: 2, text: '前一句' },
  ]);
  const cues = exportSubtitleCues(p);
  assert.deepEqual(cues.map((c) => c.text), ['前一句', '后一句'], '★按导出起点升序（顺序错了导出的 ASS 就乱了）');
  assert.deepEqual([cues[0]!.start, cues[0]!.end], [0, 2], '未变速时成片秒＝时间线秒');
  assert.deepEqual(exportSubtitleCues(createProject(1, 1)), [], '没有视频轨 → 空数组（绝不产假 cue）');
  assert.deepEqual(exportSubtitleCues(withVideo), [], '没有字幕轨 → 空数组');

  assert.equal(activeSubtitleCueAt(p, 1)!.text, '前一句', '此刻该显示的那句');
  assert.equal(activeSubtitleCueAt(p, 3), null, '空档 → null');
  assert.equal(activeSubtitleCueAt(p, 2), null, '★正好在句尾：不再显示（左闭右开，避免与下一句叠字）');
  assert.deepEqual(activeSubtitleCuesAt(p, 5).map((c) => c.text), ['后一句'], '同刻多句版本');
  assert.deepEqual(activeSubtitleCuesAt(p, 3), [], '空档 → 空数组');
});

test('断句保留设备型号、尺寸链和带小数的计量单位', () => {
  for (const token of ['JS-F1400-SSC-03', '1.25 米', '90–1600mm', '1750×1020×1850mm', '1.5m/s']) {
    const lines = splitTextToLines('先核对' + token + '再进叉', 5);
    assert.ok(lines.includes(token), JSON.stringify(lines));
  }
});

test('竖版按停顿分句，不让一个字在最后闪一下，混排仍保留数值和型号', () => {
  assert.deepEqual(splitTextToLines('取出托盘，向后退出货位。', 10), ['取出托盘，', '向后退出货位。']);
  assert.deepEqual(splitTextToLines('货叉抬起托盘，整托退出。', 10), ['货叉抬起托盘，', '整托退出。']);
  assert.deepEqual(splitTextToLines('一二三四五六七八九十甲', 10), ['一二三四五六', '七八九十甲']);
  for (const word of ['1.25 米', '90–1600mm', 'JS-F1400-SSC-03', '1.5m/s', '1750×1020×1850mm']) {
    const text = '确认' + word + '，再把托盘放回原位。';
    const parts = splitTextToLines(text, 10);
    assert.ok(parts.some(s => s.includes(word)));
    assert.equal(parts.join(''), text);
  }
  assert.deepEqual(splitTextToLines('  甲  乙\n丙', 10), ['甲 乙 丙']);
});
