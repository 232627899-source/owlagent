/* 三维动画格式·行为门禁（2026-11-20·「我的记忆 → 三维动画」页签）：不扫源码文本，全部真跑——
   ① 归一 / 合并：枚举写错回落默认、文字去控制字符并限长、只认已知字段；
   ② 存取：没改过不落盘、改了才算「定制过」、恢复默认把字段删掉；按工作区键隔离；
   ③ 下发：每个账号自带的工作目录落在 <数据根>/workspace/animation-<键>；自己指定的目录本机版生效、云端版一律不认；
   ④ 路由：读的时候带上「组件在不在、片子放在哪」；指定了写不进去 / 相对路径 / 程序文件夹里的目录 → 400 且不落盘；
   ④b 品牌标志：「品牌风格」里上传了标志就告诉引擎「有」；品牌主题关着时字节随这里下发，开着时不重复带（它已随品牌风格下发）；
   ⑤ 同步脚本的取舍规则：不能给第三方的扫描人物、网页预览导出数据、画面帧、与本系统重复的视频处理组件一律不带；
      听写核对组件单独放；样板进 seed、别的片子只带脚本当示例；空跑不写盘、真跑写清单并按目录形态认出渲染内核。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { MemoryStore } from '../../src/memory/store.js';
import { MediaStore } from '../../src/media/store.js';
import { ANIMATION_FORMAT_DEFAULTS, mergeAnimationFormat, normalizeAnimationFormat } from '../../src/memory/animation-format.js';
import { animationLogoImage, animationRuntimeStatus, animationWorkDirProblem, animationWorkspaceRoot, resolveAnimationFormat } from '../../src/chat/animation-format.js';
import { registerAnimationFormatRoutes } from '../../src/memory/animation-routes.js';
import { PROGRAM_ROOT } from '../../src/config/paths.js';
import { hexSafeSeg } from '../../src/core/strbits.js';
import { lastHandlerFor, mockRes, callHandler } from '../regression-helpers.js';

const tmpDir = (tag: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `owl-a3d-${tag}-`));

/** 临时把几个环境变量改成给定值跑一段，跑完原样放回（未设的删掉）。 */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('三维动画格式·归一与合并：写错的枚举回落默认，文字去控制字符并限长，不认识的字段不进库', () => {
  assert.deepEqual(normalizeAnimationFormat(null), ANIMATION_FORMAT_DEFAULTS);
  const messy = normalizeAnimationFormat({
    enabled: 'yes', language: 'jp', voice: 'no', previewQuality: 'ultra', stillQuality: 7, workDir: 12,
  });
  assert.equal(messy.enabled, false, '只有布尔 true 才算开启');
  assert.equal(messy.language, 'both');
  assert.equal(messy.voice, true);
  assert.equal(messy.previewQuality, 'standard');
  assert.equal(messy.stillQuality, 'standard');
  assert.equal(messy.workDir, '');
  assert.equal(normalizeAnimationFormat({ workDir: '  D:\\三维\u0000动画\n  ' }).workDir, 'D:\\三维 动画', '路径里的控制字符换成空格、首尾空白去掉');
  assert.equal(normalizeAnimationFormat({ workDir: 'D:\\' + 'x'.repeat(400) }).workDir.length, 260, '超长截断');
  // 出厂＝整套资料八样都做（三维动画、方案 PPT 都带）
  assert.equal(ANIMATION_FORMAT_DEFAULTS.packFilm, true);
  assert.equal(ANIMATION_FORMAT_DEFAULTS.packPpt, true);
  assert.deepEqual(
    [normalizeAnimationFormat({ packFilm: false }).packFilm, normalizeAnimationFormat({ packPpt: false }).packPpt],
    [false, false], '关掉要真存下来');
  assert.deepEqual(
    [normalizeAnimationFormat({ packFilm: 'no' }).packFilm, normalizeAnimationFormat({ packPpt: 0 }).packPpt, normalizeAnimationFormat({}).packFilm],
    [true, true, true], '写错的、没写的都回到「带」——绝不因为脏数据把整套资料悄悄少做一样');
  // 出厂＝全程自动（预览自检无误直接出成片）、图纸与参数表带 PDF、署名用自带的
  assert.equal(ANIMATION_FORMAT_DEFAULTS.confirmBeforeRender, false);
  assert.equal(ANIMATION_FORMAT_DEFAULTS.packPdf, true);
  assert.equal(normalizeAnimationFormat({ confirmBeforeRender: 'true' }).confirmBeforeRender, false, '只有布尔 true 才算「先问我」');
  assert.equal(normalizeAnimationFormat({ confirmBeforeRender: true }).confirmBeforeRender, true);
  assert.equal(normalizeAnimationFormat({ packPdf: 0 }).packPdf, true, '写错的开关回落默认');
  assert.equal(normalizeAnimationFormat({ packPdf: false }).packPdf, false);
  const signed = normalizeAnimationFormat({ company: '  某某\u0007机器人\r\n有限公司 ', author: '张'.repeat(60) });
  assert.equal(signed.company, '某某 机器人  有限公司', '署名里的控制字符换成空格——它要进图纸标题栏和文档属性');
  assert.equal(signed.author.length, 40);
  assert.equal(normalizeAnimationFormat({ company: '公'.repeat(200) }).company.length, 80);
  assert.equal(normalizeAnimationFormat({ company: 123, author: null }).company, '');

  const merged = mergeAnimationFormat(ANIMATION_FORMAT_DEFAULTS, { enabled: true, language: 'cn', voice: false, extra: 'x', dataRoot: 'C:/evil' });
  assert.deepEqual(merged, { ...ANIMATION_FORMAT_DEFAULTS, enabled: true, language: 'cn', voice: false });
  assert.ok(!('extra' in merged) && !('dataRoot' in merged), '补丁里不认识的字段（含 dataRoot）不能混进库里');
  const again = mergeAnimationFormat(merged, { previewQuality: 'fine' });
  assert.equal(again.language, 'cn', '只改一项，其余原样');
  assert.equal(again.previewQuality, 'fine');
});

test('三维动画格式·存取：没改过不落盘，改了才算定制过，恢复默认删字段，按工作区键隔离', () => {
  const root = tmpDir('store');
  try {
    const memory = new MemoryStore(root);
    assert.deepEqual(memory.animationFormats.get('甲'), ANIMATION_FORMAT_DEFAULTS);
    assert.equal(memory.animationFormats.customized('甲'), false);
    memory.animationFormats.set('甲', { enabled: true, language: 'en' });
    assert.equal(memory.animationFormats.customized('甲'), true);
    assert.equal(memory.animationFormats.customized('乙'), false, '甲改了不能让乙也变成定制过');
    assert.equal(memory.animationFormats.get('乙').language, 'both');
    // 换一个实例从盘上读回来：真落盘了
    memory.animationFormats.set('甲', { confirmBeforeRender: true, packPdf: false, company: '甲公司', author: '甲' });
    memory.animationFormats.set('甲', { packFilm: false });
    assert.deepEqual(
      [new MemoryStore(root).animationFormats.get('甲').packFilm, new MemoryStore(root).animationFormats.get('甲').packPpt, memory.animationFormats.get('乙').packFilm],
      [false, true, true], '整套不带三维动画真落盘；没动的那一样、别的账号不受影响');
    const reread = new MemoryStore(root).animationFormats.get('甲');
    assert.equal(reread.enabled, true);
    assert.equal(reread.language, 'en');
    assert.deepEqual(
      { ask: reread.confirmBeforeRender, pdf: reread.packPdf, company: reread.company, author: reread.author },
      { ask: true, pdf: false, company: '甲公司', author: '甲' },
      '先问我 / 出 PDF / 署名都真落盘，且不冲掉先前存的那几项',
    );
    assert.equal(memory.animationFormats.get('乙').company, '', '甲的署名不能串到乙');
    assert.deepEqual(memory.animationFormats.reset('甲'), ANIMATION_FORMAT_DEFAULTS);
    assert.equal(new MemoryStore(root).animationFormats.customized('甲'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('三维动画格式·下发：账号自带的工作目录在数据根的 workspace 下；自己指定的目录本机版生效、云端版不认', () => {
  const root = tmpDir('resolve');
  const custom = tmpDir('custom');
  try {
    withEnv({ OWLAGENT_APP_DATA: root, OWLAGENT_PUBLIC_MODE: undefined }, () => {
      const memory = new MemoryStore(root);
      const expected = path.join(path.resolve(root), 'workspace', 'animation-' + hexSafeSeg('张三'));
      assert.equal(animationWorkspaceRoot('张三'), expected);
      const plain = resolveAnimationFormat(memory, '张三');
      assert.equal(plain.dataRoot, expected);
      assert.equal(plain.enabled, false, '没开启也照样下发工作目录——片子放哪与格式开不开无关');
      assert.equal(plain.confirmBeforeRender, false, '没设过＝全程自动：下发给引擎的也是「不用先问」');
      memory.animationFormats.set('李四', { confirmBeforeRender: true, company: '李四的公司' });
      const asked = resolveAnimationFormat(memory, '李四');
      assert.equal(asked.confirmBeforeRender, true, '勾了「正式渲染前先问我」要原样下发到引擎');
      assert.equal(asked.company, '李四的公司');
      assert.notEqual(resolveAnimationFormat(memory, '李四').dataRoot, expected, '两个账号各一份');

      memory.animationFormats.set('张三', { workDir: custom, enabled: true });
      assert.equal(resolveAnimationFormat(memory, '张三').dataRoot, path.resolve(custom));
      withEnv({ OWLAGENT_PUBLIC_MODE: '1' }, () => {
        const pub = resolveAnimationFormat(memory, '张三');
        assert.equal(pub.dataRoot, expected, '云端版：库里存着自定义目录也不认，回到账号自带的那一份');
        assert.equal(pub.workDir, '');
        assert.equal(animationRuntimeStatus(memory, '张三').customDirAllowed, false);
      });
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(custom, { recursive: true, force: true });
  }
});

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('三维动画格式·品牌标志：上传了就告诉引擎有；主题关着带字节、开着不重复带；没上传 / 读不到如实说没有', () => {
  const root = tmpDir('logo');
  try {
    withEnv({ OWLAGENT_APP_DATA: root, OWLAGENT_PUBLIC_MODE: undefined }, () => {
      const memory = new MemoryStore(path.join(root, 'memory'));
      const media = new MediaStore(path.join(root, 'media'));
      // 没上传：明说没有（引擎据此回到程序自带的标志）
      const none = resolveAnimationFormat(memory, '甲', media);
      assert.equal(none.brandLogo, false);
      assert.equal(none.logoB64, undefined);
      assert.equal(animationRuntimeStatus(memory, '甲', media).brandLogo, false);

      const url = media.saveFileB64('default', TINY_PNG, 'png', 'image/png', '标志.png');
      memory.addBrandLogo('甲', { url, name: '标志.png' });
      // 品牌主题关着：标志照样用（与文档格式、视频格式取默认标志同一口径），字节随这里下发
      memory.setBrandStyle('甲', { enabled: false });
      const off = resolveAnimationFormat(memory, '甲', media);
      assert.equal(off.brandLogo, true);
      assert.equal(off.logoB64, TINY_PNG);
      assert.equal(animationRuntimeStatus(memory, '甲', media).brandLogo, true, '页签上要能看到「用的是品牌风格里的标志」');
      // 品牌主题开着：标志已经随品牌风格下发，这里只说「有」，不再带第二份
      memory.setBrandStyle('甲', { enabled: true });
      const on = resolveAnimationFormat(memory, '甲', media);
      assert.equal(on.brandLogo, true);
      assert.equal(on.logoB64, undefined);
      // 别的账号不受影响；没给媒体库（极简调用方）时不报错、按没有算
      assert.equal(resolveAnimationFormat(memory, '乙', media).brandLogo, false);
      assert.equal(resolveAnimationFormat(memory, '甲').brandLogo, false);
      // 标志文件没了：不能说有
      memory.setBrandStyle('甲', { enabled: false });
      const file = fs.readdirSync(path.join(root, 'media'), { recursive: true }).map(String).find((f) => f.endsWith('.png'));
      assert.ok(file, '夹具：标志文件应当已落盘');
      fs.rmSync(path.join(root, 'media', file));
      const lost = resolveAnimationFormat(memory, '甲', media);
      assert.equal(lost.brandLogo, false, '文件读不到 → 如实说没有，三维动画照常做');
      assert.equal(lost.logoB64, undefined);
      assert.equal(typeof lost.dataRoot, 'string');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('三维动画格式·用的是哪一张标志：写得出名字，取得到这张图；上传了却用不上的说清原因并退回自带的', () => {
  // 用户 2026-11-21：页签上要直接写出当前用的是哪一张标志，并实时显示效果示例（他当前角色里传的并不是他以为的那张）。
  const root = tmpDir('which-logo');
  const bundle = path.join(root, 'bundle');
  const bundledPng = Buffer.from(TINY_PNG, 'base64');
  try {
    // 显式造「组件在」的现场：自带的标志放在随包组件出图用的位置
    fs.mkdirSync(path.join(bundle, 'lib', 'modelkit', 'logo'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'lib', 'modelkit', 'logo', '自带标志.png'), Buffer.concat([bundledPng, Buffer.from('bundled')]));
    fs.mkdirSync(path.join(bundle, 'seed', '资料包'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'seed', '资料包', '设置.json'), '\uFEFF' + JSON.stringify({ 公司: '自带公司', 作者: '自带作者', 图纸版权说明: '版权归自带公司所有。' }));
    const env = { OWLAGENT_APP_DATA: root, OWLAGENT_PUBLIC_MODE: undefined, OWLAGENT_ANIMATION3D_HOME: bundle };
    withEnv(env, () => {
      const memory = new MemoryStore(path.join(root, 'memory'));
      const media = new MediaStore(path.join(root, 'media'));
      // ① 没上传：用自带的；图取得到，是自带的那一张
      const none = animationRuntimeStatus(memory, '甲', media);
      assert.deepEqual(none.logo, { source: 'bundled', name: '', problem: '', rev: 'bundled' });
      assert.ok(animationLogoImage(memory, '甲', media)?.data.subarray(-7).equals(Buffer.from('bundled')), '没上传时示例里放的是自带的那张');
      assert.deepEqual(none.signature, { company: '自带公司', author: '自带作者', notice: '版权归自带公司所有。' }, '没用过时署名取随包组件自带的（带 BOM 的文件也读得了）');

      // ② 上传了：写得出名字，取到的就是上传的那张；品牌主题关着也一样
      const url = media.saveFileB64('default', TINY_PNG, 'png', 'image/png', '我们的标志.png');
      memory.addBrandLogo('甲', { url, name: '我们的标志.png' });
      for (const enabled of [true, false]) {
        memory.setBrandStyle('甲', { enabled });
        const st = animationRuntimeStatus(memory, '甲', media);
        assert.equal(st.logo.source, 'brand');
        assert.equal(st.logo.name, '我们的标志.png');
        assert.match(st.logo.rev, /^brand-\d+-\d+$/, '图变了 rev 跟着变，页面据此重取示例图');
        const image = animationLogoImage(memory, '甲', media);
        assert.equal(image?.mime, 'image/png');
        assert.ok(image?.data.equals(bundledPng), '示例里放的就是上传的那一张，一个字节不差');
      }
      assert.equal(animationRuntimeStatus(memory, '乙', media).logo.source, 'bundled', '别的账号不受影响');

      // ③ 上传的不是能用的图片（矢量图）：说清原因，示例和资料上都退回自带的；引擎仍会收到并在回执里说明
      const svg = media.saveFileB64('default', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'), 'svg', 'image/svg+xml', '矢量标志.svg');
      memory.addBrandLogo('丙', { url: svg, name: '矢量标志.svg' });
      const bad = animationRuntimeStatus(memory, '丙', media);
      assert.deepEqual({ source: bad.logo.source, name: bad.logo.name, problem: bad.logo.problem }, { source: 'bundled', name: '矢量标志.svg', problem: 'format' });
      assert.ok(animationLogoImage(memory, '丙', media)?.data.subarray(-7).equals(Buffer.from('bundled')));
      assert.equal(resolveAnimationFormat(memory, '丙', media).brandLogo, true);

      // ④ 用过以后：署名以工作目录里资料包的共用设置为准
      const dataRoot = resolveAnimationFormat(memory, '甲', media).dataRoot;
      fs.mkdirSync(path.join(dataRoot, '资料包'), { recursive: true });
      fs.writeFileSync(path.join(dataRoot, '资料包', '设置.json'), JSON.stringify({ 公司: '用过的公司', 作者: '', 图纸版权说明: '版权归用过的公司所有。' }));
      assert.deepEqual(animationRuntimeStatus(memory, '甲', media).signature, { company: '用过的公司', author: '', notice: '版权归用过的公司所有。' });
      fs.writeFileSync(path.join(dataRoot, '资料包', '设置.json'), '{ 坏了');
      assert.equal(animationRuntimeStatus(memory, '甲', media).signature.company, '自带公司', '工作目录里那份读不了就退回自带的，不报错');
    });
    // ⑤ 组件没带、也没上传：如实说没有，取图是空
    withEnv({ ...env, OWLAGENT_ANIMATION3D_HOME: path.join(root, 'nothing-here') }, () => {
      const memory = new MemoryStore(path.join(root, 'memory2'));
      const st = animationRuntimeStatus(memory, '丁', new MediaStore(path.join(root, 'media2')));
      assert.deepEqual(st.logo, { source: 'none', name: '', problem: '', rev: 'none' });
      assert.deepEqual(st.signature, { company: '', author: '', notice: '' });
      assert.equal(animationLogoImage(memory, '丁', new MediaStore(path.join(root, 'media2'))), null);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('三维动画格式·取示例图的接口：给图片字节和类型、不缓存；没有可用的标志回 404 并说清', async () => {
  const root = tmpDir('logo-route');
  const bundle = path.join(root, 'bundle');
  try {
    fs.mkdirSync(path.join(bundle, 'lib', 'modelkit', 'logo'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'lib', 'modelkit', 'logo', '自带标志.png'), Buffer.from(TINY_PNG, 'base64'));
    const memory = new MemoryStore(root);
    const router = Router();
    registerAnimationFormatRoutes(router, { memory, media: new MediaStore(path.join(root, 'media')) });
    const handler = lastHandlerFor(router, 'get', '/animation-format/logo');
    const auth = { username: '王五', workspaceKey: '王五', role: 'user', profileDir: 'default', permissions: { memory: true } };
    const fakeRes = () => {
      const res = {
        locals: { auth }, statusCode: 200, headers: {} as Record<string, string>, sent: null as Buffer | null, body: undefined as unknown,
        status(code: number) { res.statusCode = code; return res; },
        json(o: unknown) { res.body = o; return res; },
        setHeader(name: string, value: string) { res.headers[name.toLowerCase()] = value; return res; },
        end(data: Buffer) { res.sent = data; return res; },
      };
      return res;
    };
    const ok = fakeRes();
    await withEnv({ OWLAGENT_APP_DATA: root, OWLAGENT_PUBLIC_MODE: undefined, OWLAGENT_ANIMATION3D_HOME: bundle }, () => callHandler(handler, {}, ok));
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['content-type'], 'image/png');
    assert.equal(ok.headers['cache-control'], 'no-store', '标志随时会换，示例图不许缓存');
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.ok(ok.sent?.equals(Buffer.from(TINY_PNG, 'base64')));
    const none = fakeRes();
    await withEnv({ OWLAGENT_APP_DATA: root, OWLAGENT_PUBLIC_MODE: undefined, OWLAGENT_ANIMATION3D_HOME: path.join(root, 'nothing-here') }, () => callHandler(handler, {}, none));
    assert.equal(none.statusCode, 404);
    assert.match((none.body as { error?: string }).error || '', /没有可用的标志/);
    assert.equal(none.sent, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('效果示例·标志整理：白底变透明、四周空白裁掉、本来就透明的和有底色的原样——与出图时整理标志的规则一致', async () => {
  const { prepareLogoPixels } = await import('../../../frontend/src/utils/logoPrepare.js');
  const make = (w: number, h: number, paint: (x: number, y: number) => [number, number, number, number]): Uint8ClampedArray => {
    const px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set(paint(x, y), (y * w + x) * 4);
    return px;
  };
  const alphaAt = (px: Uint8ClampedArray, w: number, x: number, y: number): number => px[(y * w + x) * 4 + 3];
  // ① 白底不透明的图（照片式的标志）：白的变全透明，深色的留住，裁到深色那一块
  const white = make(10, 8, (x, y) => (x >= 3 && x <= 6 && y >= 2 && y <= 5 ? [200, 30, 30, 255] : [255, 255, 255, 255]));
  assert.deepEqual(prepareLogoPixels(white, 10, 8), { left: 3, top: 2, width: 4, height: 4 });
  assert.equal(alphaAt(white, 10, 0, 0), 0, '白底变透明');
  assert.equal(alphaAt(white, 10, 4, 3), 255, '深色的部分完全留住');
  // 浅灰的过渡按深浅给透明度（边缘才柔和）：最浅那一道 (255−230−10)×255÷38 向下取整＝100
  const soft = make(5, 3, (x) => (x === 2 ? [230, 230, 230, 255] : [255, 255, 255, 255]));
  prepareLogoPixels(soft, 5, 3);
  assert.equal(alphaAt(soft, 5, 2, 1), 100);
  // ② 本来就带透明的：透明度一个不动，只裁空白
  const clear = make(6, 6, (x, y) => (x === 2 && y === 4 ? [0, 90, 200, 255] : [255, 255, 255, 0]));
  assert.deepEqual(prepareLogoPixels(clear, 6, 6), { left: 2, top: 4, width: 1, height: 1 });
  assert.equal(alphaAt(clear, 6, 2, 4), 255);
  // ③ 有底色的图（四个角不是白的）：整张原样留着，不抠底
  const solid = make(4, 4, (x, y) => (x === 1 && y === 1 ? [255, 255, 255, 255] : [40, 120, 220, 255]));
  assert.deepEqual(prepareLogoPixels(solid, 4, 4), { left: 0, top: 0, width: 4, height: 4 });
  assert.equal(alphaAt(solid, 4, 1, 1), 255, '底不是白的就不抠——里面的白字要留着');
  // ④ 整张都是空的：如实说没有
  assert.equal(prepareLogoPixels(make(3, 3, () => [255, 255, 255, 255]), 3, 3), null);
  assert.equal(prepareLogoPixels(new Uint8ClampedArray(0), 0, 0), null);
});

test('三维动画格式·工作目录把关：相对路径、程序文件夹里、云端版都拒；能写的目录放行并真建出来', () => {
  const parent = tmpDir('dir');
  try {
    withEnv({ OWLAGENT_PUBLIC_MODE: undefined }, () => {
      assert.equal(animationWorkDirProblem(''), '', '留空＝用账号自带的，不算问题');
      assert.match(animationWorkDirProblem('三维动画'), process.platform === 'win32' ? /完整路径，比如 D:\\三维动画。/ : /完整路径，比如 \/(Users|home)\//);
      assert.match(animationWorkDirProblem(path.join(PROGRAM_ROOT, 'data', '三维动画')), /程序文件夹/);
      assert.match(animationWorkDirProblem(PROGRAM_ROOT), /程序文件夹/);
      const fresh = path.join(parent, '新的', '三维动画');
      assert.equal(animationWorkDirProblem(fresh), '');
      assert.ok(fs.statSync(fresh).isDirectory(), '放行的目录要真建出来（建不出来才算有问题）');
      const blocked = path.join(parent, '占位');
      fs.writeFileSync(blocked, 'x');
      assert.match(animationWorkDirProblem(path.join(blocked, '里面')), /写不进去|建不了/, '父级是个文件 → 建不了');
    });
    withEnv({ OWLAGENT_PUBLIC_MODE: '1' }, () => {
      assert.match(animationWorkDirProblem(path.join(parent, '任意')), /云端版/);
    });
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('三维动画格式·路由：读带现状；改一项回新值；写不进去的工作目录 400 且不落盘；恢复默认', async () => {
  const root = tmpDir('route');
  const bundle = tmpDir('bundle');
  const custom = tmpDir('work');
  try {
    // 显式造一个「组件在」的现场：清单 + 程序入口（不依赖这台机器上真的带没带）
    fs.mkdirSync(path.join(bundle, 'app'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'app', 'jsfilm.py'), '# fixture\n');
    fs.writeFileSync(path.join(bundle, 'bundle.json'), JSON.stringify({ sourceNote: '测试用组件 v1' }));
    const runtime = path.join(bundle, 'runtime', 'blender');
    const python = path.join(runtime, '5.2', 'python', 'bin');
    fs.mkdirSync(python, { recursive: true });
    const kernel = path.join(runtime, process.platform === 'win32' ? 'blender.exe' : 'blender');
    for (const file of [kernel, path.join(python, 'python3.13')]) fs.writeFileSync(file, 'x', { mode: 0o755 });
    const env = { OWLAGENT_APP_DATA: root, OWLAGENT_PUBLIC_MODE: undefined, OWLAGENT_ANIMATION3D_HOME: bundle, OWLAGENT_ANIMATION3D_LISTEN: path.join(bundle, 'no-listen') };
    const memory = new MemoryStore(root);
    const router = Router();
    registerAnimationFormatRoutes(router, { memory });
    const auth = { username: '王五', workspaceKey: '王五', role: 'user', permissions: { memory: true } };
    const get = lastHandlerFor(router, 'get', '/animation-format');
    const put = lastHandlerFor(router, 'put', '/animation-format');
    type Body = { ok?: boolean; error?: string; customized?: boolean; format: Record<string, unknown>; status: { installed: boolean; kernelMissing: boolean; hint: string; note: string; listenModel: boolean; dataDir: string; customDirAllowed: boolean; brandLogo: boolean } };

    const first = mockRes(auth);
    await withEnv(env, () => callHandler(get, {}, first));
    const b1 = first.body as Body;
    assert.equal(b1.customized, false);
    assert.deepEqual(b1.format, ANIMATION_FORMAT_DEFAULTS);
    assert.equal(b1.status.installed, true);
    assert.equal(b1.status.note, '测试用组件 v1');
    assert.equal(b1.status.listenModel, false);
    assert.equal(b1.status.customDirAllowed, true);
    assert.equal(b1.status.brandLogo, false, '没上传标志时如实报没有');
    assert.equal(b1.status.dataDir, path.join(path.resolve(root), 'workspace', 'animation-' + hexSafeSeg('王五')));

    const saved = mockRes(auth);
    await withEnv(env, () => callHandler(put, { body: { format: { enabled: true, language: 'en', workDir: custom } } }, saved));
    const b2 = saved.body as Body;
    assert.equal(saved.statusCode, 200);
    assert.equal(b2.format.language, 'en');
    assert.equal(b2.status.dataDir, path.resolve(custom), '改了工作目录，回包里的现状跟着变');

    const bad = mockRes(auth);
    await withEnv(env, () => callHandler(put, { body: { format: { workDir: '相对/路径', language: 'cn' } } }, bad));
    assert.equal(bad.statusCode, 400);
    assert.match((bad.body as Body).error || '', /完整路径/);
    assert.equal(memory.animationFormats.get('王五').language, 'en', '被拒的那次整笔不落盘（连同一起发来的语言）');
    assert.equal(memory.animationFormats.get('王五').workDir, custom);

    const gone = mockRes(auth);
    await withEnv({ ...env, OWLAGENT_ANIMATION3D_HOME: path.join(bundle, 'nothing-here') }, () => callHandler(get, {}, gone));
    assert.equal((gone.body as Body).status.installed, false, '组件不在 → 如实报没带，不报错');
    assert.equal((gone.body as Body).status.kernelMissing, false);
    assert.ok((gone.body as Body).status.hint, '没装时要告诉用户怎么装');

    // 只有程序、没有渲染内核（安装中断、只拷了文件夹）：不能说「已装好」，否则一用就报组件不完整
    fs.rmSync(kernel);
    const half = mockRes(auth);
    await withEnv({ ...env, OWLAGENT_BLENDER: undefined, OWLAGENT_COMPONENTS_DIR: path.join(bundle, 'none'), PATH: '' }, () => callHandler(get, {}, half));
    const status = (half.body as Body).status;
    if (!status.installed) { // 这台机器自己装了 5.2 版渲染程序的，确实能用，不验这一段
      assert.equal(status.kernelMissing, true);
      assert.ok(status.hint);
    }

    const reset = mockRes(auth);
    await withEnv(env, () => callHandler(put, { body: { reset: true } }, reset));
    assert.deepEqual((reset.body as Body).format, ANIMATION_FORMAT_DEFAULTS);
    assert.equal(memory.animationFormats.customized('王五'), false);
  } finally {
    for (const d of [root, bundle, custom]) fs.rmSync(d, { recursive: true, force: true });
  }
});

interface SyncStats { files: number; bytes: number; copied: number }
interface RuntimeSync {
  isListenPackage(name: string): boolean;
  isBlockedPackage(name: string): boolean;
  pruneDir(rel: string, opts?: { withListen?: boolean }): boolean;
  mapEntry(rel: string, opts?: { withListen?: boolean }, size?: number): { to: 'bundle' | 'listen'; rel: string } | null;
  detectKernel(root: string): { kernel: string; python: string } | null;
  sync(o: { source: string; dest: string; listenDest: string; withListen?: boolean; prune?: boolean; dryRun?: boolean }): {
    stats: { bundle: SyncStats; listen: SyncStats; skippedBig: number };
    extras: string[];
    pruned: number;
    manifest: { id: string; kernel: string; python: string; files: number; sourceNote: string } | null;
  };
}
const syncMod: RuntimeSync = await import(new URL('../../../../scripts/prepare-animation-runtime.mjs', import.meta.url).href);

test('三维动画运行时同步·取舍规则：不该带的一律不带，听写核对单独放，样板进 seed，别的片子只带脚本', () => {
  const { mapEntry, pruneDir, isListenPackage, isBlockedPackage } = syncMod;
  // 程序与素材：原样
  assert.deepEqual(mapEntry('app/jsfilm.py'), { to: 'bundle', rel: 'app/jsfilm.py' });
  assert.deepEqual(mapEntry('lib/assets/people/a.blend'), { to: 'bundle', rel: 'lib/assets/people/a.blend' });
  assert.deepEqual(mapEntry('runtime/pylib/PIL/Image.py'), { to: 'bundle', rel: 'runtime/pylib/PIL/Image.py' });
  // 不能给第三方的扫描人物：素材文件夹和用它的那个程序文件都不带
  assert.equal(mapEntry('lib/assets/people_scan/w1.blend'), null);
  assert.equal(mapEntry('lib/kit/people_scan.py'), null);
  assert.equal(mapEntry('影片/搬车机器人/person_scan.py', {}, 100), null);
  assert.equal(pruneDir('lib/assets/people_scan'), true);
  // 网页预览的导出数据、只给查看器看的模型、与本系统重复的视频处理组件、缓存与备份场景
  assert.equal(mapEntry('app/web/films/u/a.glb'), null);
  assert.equal(mapEntry('app/web/models/x.glb'), null);
  assert.deepEqual(mapEntry('app/web/lib/three/build/three.module.min.js'), { to: 'bundle', rel: 'app/web/lib/three/build/three.module.min.js' });
  assert.equal(mapEntry('lib/assets_extra/m.glb'), null);
  assert.equal(mapEntry('runtime/ffmpeg/ffmpeg.exe'), null);
  assert.equal(mapEntry('lib/kit/__pycache__/core.cpython-313.pyc'), null);
  assert.equal(mapEntry('lib/modelkit/kit.blend1'), null);
  // 46GB 的画面帧靠整目录剪掉：不能等走进去再一个个判
  for (const dir of ['影片/搬车机器人/frames', '影片/搬车机器人/frames_旧1', '影片/搬车机器人/work', '影片/搬车机器人/out', '资料包/某型号/输出', '输出', '日志']) {
    assert.equal(pruneDir(dir), true, `${dir} 应整目录不进`);
  }
  assert.equal(pruneDir('影片/搬车机器人'), false);
  assert.equal(pruneDir('lib/kit'), false);
  // 样板 → seed；别的片子 / 资料包只带文字类脚本当示例，太大的不带
  assert.deepEqual(mapEntry('影片/新片模板/film.py'), { to: 'bundle', rel: 'seed/影片/新片模板/film.py' });
  assert.equal(mapEntry('影片/新片模板/frames/f_0001.png'), null);
  assert.deepEqual(mapEntry('资料包/_新建用的样板/模板/产品.json'), { to: 'bundle', rel: 'seed/资料包/_新建用的样板/模板/产品.json' });
  assert.deepEqual(mapEntry('资料包/设置.json'), { to: 'bundle', rel: 'seed/资料包/设置.json' });
  assert.deepEqual(mapEntry('影片/搬车机器人/film.py', {}, 2000), { to: 'bundle', rel: 'examples/影片/搬车机器人/film.py' });
  assert.equal(mapEntry('影片/搬车机器人/scene.blend', {}, 2000), null, '示例只带文字类脚本');
  assert.equal(mapEntry('影片/搬车机器人/big.json', {}, 600 * 1024), null, '示例里太大的数据不带');
  assert.equal(mapEntry('影片/搬车机器人/music.wav', {}, 10), null);
  assert.deepEqual(mapEntry('资料包/某型号/产品.json', {}, 100), { to: 'bundle', rel: 'examples/资料包/某型号/产品.json' });
  // 顶层只带说明文档；启动用的批处理不带
  assert.deepEqual(mapEntry('版本和来源.txt'), { to: 'bundle', rel: 'docs/版本和来源.txt' });
  assert.equal(mapEntry('jsfilm.bat'), null);
  // 许可与本产品不兼容的出图组件：任何开关下都不带（连同它捎带的小包和它的登记目录）
  for (const name of ['pymupdf', 'fitz', 'pymupdf4llm', 'pymupdf-2.1.dist-info', 'PyMuPDF.libs']) assert.ok(isBlockedPackage(name), `${name} 应判为绝不随包`);
  assert.ok(!isBlockedPackage('pypdf') && !isBlockedPackage('fitzgerald') && !isBlockedPackage('ezdxf'));
  for (const opts of [{}, { withListen: true }]) {
    assert.equal(mapEntry('runtime/pylib/pymupdf/__init__.py', opts), null);
    assert.equal(mapEntry('runtime/pylib/fitz/__init__.py', opts), null);
    assert.equal(pruneDir('runtime/pylib/pymupdf-2.1.dist-info', opts), true);
  }
  // 换上来的出图组件照常带；原程序里「换库前的备份」文件夹整个不进（里面留着旧组件，万一有人把它放回程序文件夹也带不出来）
  for (const rel of ['lib/modelkit/pdfout.py', 'lib/modelkit/logotrace.py', 'lib/modelkit/ppt/section_clean.jpg', 'runtime/pylib/reportlab/__init__.py', 'runtime/pylib/pypdfium2_raw/pdfium.dll', 'runtime/pylib/pypdf/__init__.py']) {
    assert.deepEqual(mapEntry(rel), { to: 'bundle', rel }, `${rel} 应带上`);
  }
  assert.equal(pruneDir('_备份_出图换库_20261120'), true);
  assert.equal(pruneDir('_备份_标志图_20261120'), true);
  assert.equal(mapEntry('_备份_出图换库_20261120/runtime_pylib_旧出图库/pymupdf/__init__.py'), null);
  assert.equal(mapEntry('_备份_出图换库_20261120/lib/modelkit/sheet.py'), null);
  // 听写核对：模型和它专用的库是一个整体——要么一起放到单独的位置，要么一起不带
  assert.ok(isListenPackage('faster_whisper') && isListenPackage('av.libs') && isListenPackage('ctranslate2-4.9.0.dist-info'));
  assert.ok(!isListenPackage('PIL') && !isListenPackage('available') && !isListenPackage('shapely.libs'));
  assert.equal(mapEntry('runtime/whisper/large-v3-turbo/model.bin'), null);
  assert.equal(mapEntry('runtime/pylib/faster_whisper/__init__.py'), null);
  assert.deepEqual(mapEntry('runtime/whisper/large-v3-turbo/model.bin', { withListen: true }), { to: 'listen', rel: 'model/large-v3-turbo/model.bin' });
  assert.deepEqual(mapEntry('runtime/pylib/faster_whisper/__init__.py', { withListen: true }), { to: 'listen', rel: 'pylib/faster_whisper/__init__.py' });
});

test('三维动画运行时同步·真跑一棵小树：空跑不写盘；真跑写清单、认出渲染内核、再跑一遍不重拷；不像生成程序的文件夹直接拒', () => {
  const base = tmpDir('sync');
  const src = path.join(base, 'src');
  const dest = path.join(base, 'dest');
  const listenDest = path.join(base, 'listen');
  const put = (rel: string, text = 'x') => {
    const f = path.join(src, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };
  try {
    assert.throws(() => syncMod.sync({ source: base, dest, listenDest }), /不像三维动画生成程序/);
    put('app/jsfilm.py');
    put('app/jsf/common.py');
    put('app/web/films/u/big.bin');
    put('lib/kit/core.py');
    put('lib/kit/people_scan.py');
    put('lib/assets/people_scan/w.blend');
    put('lib/assets/car.blend');
    put('runtime/pylib/PIL/Image.py');
    put('runtime/pylib/faster_whisper/__init__.py');
    put('runtime/pylib/pymupdf/__init__.py');
    put('runtime/pylib/fitz/__init__.py');
    put('runtime/whisper/large-v3-turbo/model.bin');
    put('runtime/ffmpeg/ffmpeg.exe');
    put('runtime/fonts/a.otf');
    put('runtime/kern/kern.exe');
    put('runtime/kern/v9/python/bin/python.exe');
    put('影片/新片模板/film.json', '{}');
    put('影片/新片模板/frames/f_0001.png');
    put('影片/老片/film.py', 'print(1)');
    put('影片/老片/frames/f_0001.png');
    put('资料包/_新建用的样板/模板/产品.json', '{}');
    put('资料包/设置.json', '{}');
    put('版本和来源.txt', '某程序 版本说明（测试）\n第二行');

    const dry = syncMod.sync({ source: src, dest, listenDest, dryRun: true });
    assert.equal(fs.existsSync(dest), false, '空跑一个字节都不写');
    assert.equal(dry.manifest, null);
    assert.equal(dry.stats.listen.files, 0, '没要听写核对 → 不算它');

    const real = syncMod.sync({ source: src, dest, listenDest, withListen: true });
    const has = (rel: string) => fs.existsSync(path.join(dest, rel));
    for (const rel of ['app/jsfilm.py', 'lib/kit/core.py', 'lib/assets/car.blend', 'runtime/pylib/PIL/Image.py', 'runtime/fonts/a.otf', 'seed/影片/新片模板/film.json', 'seed/资料包/_新建用的样板/模板/产品.json', 'seed/资料包/设置.json', 'examples/影片/老片/film.py', 'docs/版本和来源.txt', 'bundle.json']) {
      assert.ok(has(rel), `应带上 ${rel}`);
    }
    for (const rel of ['app/web/films', 'lib/kit/people_scan.py', 'lib/assets/people_scan', 'runtime/ffmpeg', 'runtime/whisper', 'runtime/pylib/faster_whisper', 'runtime/pylib/pymupdf', 'runtime/pylib/fitz', 'seed/影片/新片模板/frames', 'examples/影片/老片/frames']) {
      assert.ok(!has(rel), `不应带上 ${rel}`);
    }
    assert.ok(fs.existsSync(path.join(listenDest, 'model', 'large-v3-turbo', 'model.bin')));
    assert.ok(fs.existsSync(path.join(listenDest, 'pylib', 'faster_whisper', '__init__.py')));
    assert.ok(!fs.existsSync(path.join(listenDest, 'pylib', 'pymupdf')), '听写核对那一处也不能捎上出图组件');
    assert.deepEqual(syncMod.detectKernel(dest), { kernel: 'runtime/kern/kern.exe', python: 'runtime/kern/v9/python/bin/python.exe' });
    assert.equal(real.manifest?.kernel, 'runtime/kern/kern.exe');
    // macOS / Linux 的官方目录形态也要认得；.app 里指向同伴的链接照样带上，指到外面的不带
    for (const [name, files, expected] of [
      ['mac', ['Blender.app/Contents/MacOS/Blender', 'Blender.app/Contents/Resources/5.2/python/bin/python3.13'], ['runtime/blender/Blender.app/Contents/MacOS/Blender', 'runtime/blender/Blender.app/Contents/Resources/5.2/python/bin/python3.13']],
      ['linux', ['blender', '5.2/python/bin/python3.13'], ['runtime/blender/blender', 'runtime/blender/5.2/python/bin/python3.13']],
    ] as Array<[string, string[], string[]]>) {
      const from = path.join(base, `src-${name}`);
      const to = path.join(base, `dest-${name}`);
      for (const rel of ['app/jsfilm.py', 'lib/kit/core.py', 'runtime/pylib/PIL/Image.py', ...files.map((f) => `runtime/blender/${f}`), 'runtime/blender/lib/libx.1.so']) {
        fs.mkdirSync(path.dirname(path.join(from, rel)), { recursive: true });
        fs.writeFileSync(path.join(from, rel), 'x', { mode: 0o755 });
      }
      if (process.platform !== 'win32') {
        fs.symlinkSync('libx.1.so', path.join(from, 'runtime/blender/lib/libx.so'));
        fs.symlinkSync('/etc', path.join(from, 'runtime/blender/lib/outside'));
      }
      const made = syncMod.sync({ source: from, dest: to, listenDest: path.join(base, 'none') });
      assert.deepEqual([made.manifest?.kernel, made.manifest?.python], expected);
      if (process.platform !== 'win32') {
        assert.equal(fs.readlinkSync(path.join(to, 'runtime/blender/lib/libx.so')), 'libx.1.so');
        assert.ok(!fs.existsSync(path.join(to, 'runtime/blender/lib/outside')));
        assert.ok(fs.statSync(path.join(to, expected[0]!)).mode & 0o100, '可执行位不能丢');
      }
    }
    assert.equal(real.manifest?.sourceNote, '某程序 版本说明（测试）');
    assert.equal(real.stats.bundle.copied, real.stats.bundle.files);

    const again = syncMod.sync({ source: src, dest, listenDest, withListen: true });
    assert.equal(again.stats.bundle.copied, 0, '没变的文件不重拷');
    // 源里删掉一个文件：目标里多出来的要报出来，带 prune 才清；运行中攒下的缓存不算多出来的
    fs.rmSync(path.join(src, 'lib/assets/car.blend'));
    fs.mkdirSync(path.join(dest, 'lib/cache/gem_tts'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'lib/cache/gem_tts/take.wav'), 'x');
    const stale = syncMod.sync({ source: src, dest, listenDest, withListen: true });
    assert.deepEqual(stale.extras, ['lib/assets/car.blend']);
    assert.ok(has('lib/assets/car.blend'), '不带 prune 不删');
    syncMod.sync({ source: src, dest, listenDest, withListen: true, prune: true });
    assert.ok(!has('lib/assets/car.blend'));
    assert.ok(!has('lib/assets'), '清空了的文件夹一并收掉，不留空壳');
    assert.ok(has('lib/cache/gem_tts/take.wav'), '合成过的旁白录音是用户攒下的，同步时绝不清');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
