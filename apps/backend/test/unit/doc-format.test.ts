// 文档格式（2026-10-17）——记忆面板「文档格式」页签，后端这一侧的门禁。
// 钉四件事：①归一化（越界夹紧、脏值回出厂、空标题回落「目录」）；②部分更新只动给出的字段；
// ③存储（落盘/读回/隔离/重置/是否改过）；④接线（路由在、对话链与导出都随负载下发、引擎读同一个键）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { MemoryStore } from '../../src/memory/store.js';
import { MediaStore } from '../../src/media/store.js';
import { normalizeDocFormat, mergeDocFormat, DOC_FORMAT_DEFAULTS, DOC_FORMAT_PRESET_STANDARD, enableDocFormatDefaults, DEFAULT_BG_URL, DEFAULT_COVER_URL } from '../../src/memory/docformat.js';
import { systemWithDocStyle, resolveDocFormat } from '../../src/chat/doc-format.js';

test('归一化：默认＝现有出稿版式；越界夹紧；脏值回出厂；空目录名回落「目录」', () => {
  const d = normalizeDocFormat({});
  assert.equal(d.enabled, false, '默认关闭（不配就不改变任何产出）');
  // 出厂值＝品牌模板实测值（Normal 11pt/段后 8pt；标题 21.5/17/14；页边距 1.27cm；近黑标题）
  assert.equal(d.sizeBody, 11);
  assert.equal(d.sizeH1, 21.5);
  assert.equal(d.sizeH2, 17);
  assert.equal(d.sizeH3, 14);
  assert.equal(d.lineSpacing, 1.3);
  assert.equal(d.spaceAfter, 8);
  assert.equal(d.firstLineIndent, 0);
  assert.equal(d.fontZh, '思源黑体 Light');
  assert.equal(d.cover.enabled, true, '封面页默认开（模板有封面）');
  assert.equal(d.toc.autoPages, true, '新默认开启自动补页码（随包 LibreOffice/Poppler）');
  assert.equal(normalizeDocFormat({ toc: { autoPages: true } }).toc.autoPages, true, '显式打开生效');
  assert.equal(normalizeDocFormat({ toc: { autoPages: false } }).toc.autoPages, false, '已有用户显式关闭的偏好保留');
  assert.equal(d.background.enabled, true, '背景图默认开');
  assert.equal(d.background.image?.url, DEFAULT_BG_URL, '默认背景图＝随包模板底图');
  assert.match(d.writing.style, /用户指定的语言/, '默认风格先尊重用户指定的语言');
  assert.match(d.writing.style, /missing details/, '通用提示同样覆盖英文写作');
  assert.equal(d.fontEn, 'Calibri');
  assert.deepEqual(d.headings, { h1: '#1A1A1A', h2: '#1A1A1A', h3: '#1A1A1A' });
  assert.deepEqual(d.page, { top: 1.27, bottom: 1.27, left: 1.27, right: 1.27 });
  assert.deepEqual(d.toc, { enabled: true, levels: 2, title: '目录', autoPages: true });
  const wild = normalizeDocFormat({ enabled: true, sizeBody: 999, sizeH1: 1, lineSpacing: -3, spaceAfter: 99, firstLineIndent: 9, page: { top: 0, left: 99 }, toc: { levels: 9, title: '   ' }, fontZh: 123 });
  assert.equal(wild.sizeBody, 16, '正文字号上限 16pt');
  assert.equal(wild.sizeH1, 12, '一级标题下限 12pt');
  assert.equal(wild.lineSpacing, 1, '行距下限 1.0');
  assert.equal(wild.spaceAfter, 24, '段后上限 24pt');
  assert.equal(wild.firstLineIndent, 4, '缩进上限 4 字符');
  assert.equal(wild.page.top, 0.5, '页边距下限 0.5cm');
  assert.equal(wild.page.left, 6, '页边距上限 6cm');
  assert.equal(wild.toc.levels, 3, '目录级数上限 3');
  assert.equal(wild.toc.title, '目录', '空标题回落「目录」');
  assert.equal(wild.fontZh, DOC_FORMAT_DEFAULTS.fontZh, '字体非字符串 → 回出厂');
  assert.equal(normalizeDocFormat({ writing: { style: '' } }).writing.style, '', '明确清空写作风格＝不额外要求，不能被默认值覆盖');
});

test('部分更新：只动给出的字段，其余保持原值（含 toc/page 子结构浅合并）', () => {
  const base = normalizeDocFormat({ enabled: true, sizeBody: 12, toc: { enabled: true, levels: 3, title: '总目录' } });
  const p1 = mergeDocFormat(base, { lineSpacing: 1.8 });
  assert.equal(p1.lineSpacing, 1.8);
  assert.equal(p1.sizeBody, 12, '没给出的字段不动');
  assert.equal(p1.toc.title, '总目录');
  const p2 = mergeDocFormat(p1, { toc: { levels: 1 } });
  assert.equal(p2.toc.levels, 1);
  assert.equal(p2.toc.title, '总目录', 'toc 子结构浅合并，不丢别的键');
  assert.equal(p2.toc.enabled, true);
  const p3 = mergeDocFormat(p2, { page: { left: 3 } });
  assert.equal(p3.page.left, 3);
  assert.equal(p3.page.top, 1.27, 'page 子结构同样浅合并');
});

test('整页背景：显式 image:null ＝移除默认图，后续局部更新不复活', () => {
  const base = normalizeDocFormat({ background: { enabled: true, color: '#F2F6FC' } });
  const removed = mergeDocFormat(base, { background: { image: null } });
  assert.equal(removed.background.image, null, '显式传 null 必须移除，不能补回默认图');
  assert.equal(removed.background.removed, true, '移除标记要随配置持久化');
  assert.equal(removed.background.color, '#F2F6FC', '只移除图片，不动其他背景设置');
  const recolored = mergeDocFormat(removed, { background: { color: '#FFFFFF' } });
  assert.equal(recolored.background.image, null, '后续局部更新不能让背景图复活');
  assert.equal(normalizeDocFormat(recolored).background.image, null, '落盘读回归一后也不得复活');
  const restored = mergeDocFormat(recolored, { background: { image: { url: '/api/media/doc-bg.png' }, removed: false } });
  assert.equal(restored.background.image?.url, '/api/media/doc-bg.png', '重新上传后恢复有图状态');
  assert.equal(restored.background.removed, undefined);
});

test('整页背景：归一化直收 image:null 并真实落库，重传不沿用旧移除标记', () => {
  const direct = normalizeDocFormat({ background: { image: null } });
  assert.equal(direct.background.image, null, '归一化直接收到 null 也不能回退默认图');
  assert.equal(direct.background.removed, true, '直接移除也要保留显式移除状态');
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-docformat-bg-remove-'));
  try {
    const store = new MemoryStore(appRoot);
    store.setDocFormat('wang', { background: { enabled: true, image: { url: '/api/media/doc-bg.png' } } });
    const removed = store.setDocFormat('wang', { background: { image: null } });
    assert.equal(removed.background.image, null);
    assert.equal(new MemoryStore(appRoot).getDocFormat('wang').background.image, null, '重开存储后默认背景图不得复活');
    const restored = store.setDocFormat('wang', { background: { image: { url: '/api/media/doc-bg-new.png' } } });
    assert.equal(restored.background.image?.url, '/api/media/doc-bg-new.png', '重新上传必须恢复有图状态');
    assert.equal(restored.background.removed, undefined, '有效新图必须清除旧的 removed 标记');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('封面 LOGO：默认用随包图；显式移除后保持为空，重新上传可恢复', () => {
  const base = normalizeDocFormat({ enabled: true });
  assert.equal(base.cover.image?.url, DEFAULT_COVER_URL);
  const removed = mergeDocFormat(base, { cover: { image: null } });
  assert.equal(removed.cover.image, null, '显式传 null 时不能补回默认封面 LOGO');
  const edited = mergeDocFormat(removed, { cover: { subtitle: '客户接待手册' } });
  assert.equal(edited.cover.image, null, '修改其他封面字段时不能复活默认图');
  assert.equal(edited.cover.subtitle, '客户接待手册');
  assert.equal(normalizeDocFormat(edited).cover.image, null, '落盘读回归一后仍跟随页眉 LOGO');
  const restored = mergeDocFormat(edited, { cover: { image: { url: '/api/media/cover-logo.png' } } });
  assert.equal(restored.cover.image?.url, '/api/media/cover-logo.png');
});

test('品牌 LOGO：默认追加；replaceFirst 只替换首项并保留其他品牌资产', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-brandlogo-replace-'));
  try {
    const store = new MemoryStore(appRoot);
    const keepA = { url: '/api/media/keep-a.png', name: '素材 A', scene: '页眉', warning: '保留提醒' };
    const keepB = { url: '/api/media/keep-b.png', name: '素材 B', scene: '深色背景' };
    store.setBrandStyle('wang', {
      enabled: true,
      logos: [{ url: '/api/media/original-first.png', name: '原首项' }, keepA, keepB],
      colors: { brand: '#123456' },
      fonts: { zh: '思源黑体' },
      forbidden: ['保留守则'],
    });

    const appended = store.addBrandLogo('wang', { url: '/api/media/appended.png', name: '追加素材' });
    assert.deepEqual(
      appended.logos.map((logo) => logo.url),
      ['/api/media/original-first.png', '/api/media/keep-a.png', '/api/media/keep-b.png', '/api/media/appended.png'],
      '未传 replaceFirst 时仍追加，不替换首项',
    );

    const replaced = store.addBrandLogo('wang', { url: '/api/media/b.png', name: 'B' }, true);
    assert.equal(replaced.logos[0]?.url, '/api/media/b.png', 'replaceFirst=true 后首项是 B');
    assert.equal(replaced.logos.length, appended.logos.length, '替换首项不增加 LOGO 总数');
    assert.deepEqual(replaced.logos.slice(1), appended.logos.slice(1), '后续 LOGO 及其字段全部保留');

    const replacedAgain = store.addBrandLogo('wang', { url: '/api/media/c.png', name: 'C' }, true);
    assert.equal(replacedAgain.logos[0]?.url, '/api/media/c.png');
    assert.equal(replacedAgain.logos.length, replaced.logos.length, '重复替换不会无限追加');
    assert.deepEqual(replacedAgain.logos.slice(1), replaced.logos.slice(1), '重复替换仍保留全部后续素材');

    const reread = new MemoryStore(appRoot).getBrandStyle('wang');
    assert.deepEqual(reread.logos, replacedAgain.logos, '重开存储后替换结果与后续素材仍可读回');
    assert.equal(reread.enabled, true);
    assert.equal(reread.colors.brand, '#123456');
    assert.equal(reread.fonts.zh, '思源黑体');
    assert.deepEqual(reread.forbidden, ['保留守则'], '替换 LOGO 不影响其他品牌配置');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('标准版式预设：思源黑体 Light + Calibri、不倾斜、目录到二级（与那套正式文档一致）', () => {
  assert.equal(DOC_FORMAT_PRESET_STANDARD.fontZh, '思源黑体 Light');
  assert.equal(DOC_FORMAT_PRESET_STANDARD.fontEn, 'Calibri');
  assert.equal(DOC_FORMAT_PRESET_STANDARD.noItalic, true);
  assert.equal(DOC_FORMAT_PRESET_STANDARD.toc?.levels, 2);
  assert.equal(DOC_FORMAT_PRESET_STANDARD.sizeBody, 11);
  assert.equal(DOC_FORMAT_PRESET_STANDARD.sizeH1, 21.5);
});

test('存储：设了就落盘、读得回、跨工作区隔离、重置回出厂、customized 随落盘变', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-docformat-'));
  try {
    const vault = new Vault(appRoot);
    const models = new MemoryStore(appRoot);
    assert.equal(models.isDocFormatCustomized('wang'), false);
    assert.equal(models.getDocFormat('wang').enabled, false, '没设过＝出厂（关闭）');
    const saved = models.setDocFormat('wang', { enabled: true, sizeBody: 13, toc: { levels: 2 } });
    assert.equal(saved.enabled, true);
    assert.equal(saved.sizeBody, 13);
    assert.equal(models.isDocFormatCustomized('wang'), true);
    const again = new MemoryStore(appRoot); // 同一目录重开：必须读得回（真落盘）
    assert.equal(again.getDocFormat('wang').sizeBody, 13);
    assert.equal(again.getDocFormat('wang').toc.levels, 2);
    assert.equal(again.getDocFormat('other').enabled, false, '别的角色不受影响');
    const reset = models.resetDocFormat('wang');
    assert.equal(reset.enabled, false);
    assert.equal(models.isDocFormatCustomized('wang'), false);
    assert.equal(models.getDocFormat('wang').sizeBody, 11);
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('接线：路由在、对话与导出都随负载下发、引擎读的键一字不差', () => {
  const routes = fs.readFileSync(new URL('../../src/memory/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /r\.get\('\/doc-format'/, 'GET /doc-format 在');
  assert.match(routes, /r\.put\('\/doc-format'/, 'PUT /doc-format 在');
  assert.match(routes, /r\.post\('\/doc-format\/cover-logo'/, '封面 LOGO 上传路由在');
  assert.match(routes, /preset === 'standard'/, '一键标准版式在');
  const chat = fs.readFileSync(new URL('../../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.match(chat, /const docFormat = resolveDocFormat\(memory, media, a\.workspaceKey, brandStyle, mediaAccess\)/, '对话链要读文档格式（含背景图字节）');
  assert.match(chat, /logo, brandStyle, docFormat, pptFormat, fastLane/, '对话 payload 要带上它');
  assert.match(chat, /brandStyle, docFormat, pptFormat \}\)/, '导出 docgen 也要带上它');
  const py = fs.readFileSync(new URL('../../../../engine/owlagent_engine/cli.py', import.meta.url), 'utf8');
  assert.match(py, /_docfmt\.set_doc_format\(req\.get\("docFormat"\)\)/, '引擎读同一个键 docFormat');
  const cliDoc = fs.readFileSync(new URL('../../../../engine/owlagent_engine/cli_doc.py', import.meta.url), 'utf8');
  assert.match(cliDoc, /_df\.set_doc_format\(req\.get\("docFormat"\)\)/, '导出命令也读同一个键');
});

test('写作风格注入：配了才拼进系统提示，且原系统提示一字不改；清空＝不注入', () => {
  assert.equal(systemWithDocStyle('你是助手', undefined), '你是助手');
  assert.equal(systemWithDocStyle('你是助手', { writing: { style: '' } }), '你是助手');
  assert.equal(systemWithDocStyle('你是助手', { writing: { style: '   ' } }), '你是助手');
  const out = systemWithDocStyle('你是助手', { writing: { style: '用大白话，句子要短' } }) || '';
  assert.ok(out.startsWith('你是助手\n\n【写作风格】'), '原系统提示原样在前、风格块追加在后');
  assert.match(out, /用大白话，句子要短/);
  assert.match(out, /绝不为风格改动事实、数据与来源/);
  const only = systemWithDocStyle(undefined, { writing: { style: '用大白话' } }) || '';
  assert.match(only, /^【写作风格】/, '没有人设时风格块自己就是系统提示');
});

test('一开总开关＝整套模板到位：背景/目录/封面/页码/禁倾斜/写作风格都默认开启', () => {
  const p1 = enableDocFormatDefaults({ enabled: true });
  assert.equal(p1.background && (p1.background as Record<string, unknown>).enabled, true);
  assert.equal(p1.cover && (p1.cover as Record<string, unknown>).enabled, true);
  assert.equal(p1.toc && (p1.toc as Record<string, unknown>).enabled, true);
  assert.equal(p1.footer && (p1.footer as Record<string, unknown>).pageNumber, true);
  assert.equal(p1.noItalic, true);
  assert.equal((p1.writing as Record<string, unknown>).style, normalizeDocFormat({}).writing.style, '缺少写作设置时应用公共的默认说明');
  // 用户同时给了封面副标题 → 保留；只把 enabled 打开
  const p2 = enableDocFormatDefaults({ enabled: true, cover: { enabled: false, subtitle: '客户接待手册' } } as Record<string, unknown>);
  assert.equal((p2.cover as Record<string, unknown>).enabled, true);
  assert.equal((p2.cover as Record<string, unknown>).subtitle, '客户接待手册');
  // 不是「打开总开关」的那次保存：原样不动（之后单项关掉不会被强行打开）
  const p3 = enableDocFormatDefaults({ cover: { enabled: false } } as Record<string, unknown>);
  assert.deepEqual(p3, { cover: { enabled: false } });
});

test('默认背景图：走随包 seed 资产时也能读出字节（引擎据此铺整页底图）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-docbg-'));
  try {
    const store = new MemoryStore(appRoot);
    store.setDocFormat('wang', { enabled: true, background: { enabled: true, image: { url: DEFAULT_BG_URL } } });
    const out = resolveDocFormat(store, undefined, 'wang') as Record<string, unknown>;
    assert.equal(typeof out.backgroundB64, 'string');
    assert.ok(String(out.backgroundB64).length > 500, '默认底图要从 seed 读进来');
    store.setDocFormat('wang', { enabled: false });
    const off = resolveDocFormat(store, undefined, 'wang') as Record<string, unknown>;
    assert.equal(off.backgroundB64, undefined);
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('封面 LOGO 下发：默认/自定义图字节正确；移除后无封面字节、仍有页眉 LOGO', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-coverlogo-'));
  try {
    const store = new MemoryStore(appRoot);
    const media = new MediaStore(appRoot);
    const defaultCover = fs.readFileSync(new URL('../../seed/docformat/cover.png', import.meta.url));
    store.setDocFormat('wang', { enabled: true });
    const initial = resolveDocFormat(store, media, 'wang') as Record<string, unknown>;
    assert.equal(initial.coverB64, defaultCover.toString('base64'), '默认红色 LOGO 原样下发');

    const custom = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const customUrl = media.saveFileB64('default', custom.toString('base64'), 'png', 'image/png', '自定义封面');
    store.setDocFormat('wang', { cover: { image: { url: customUrl } } });
    const customized = resolveDocFormat(store, media, 'wang') as Record<string, unknown>;
    assert.equal(customized.coverB64, custom.toString('base64'), '自定义封面 LOGO 从媒体目录读字节');

    const headerUrl = media.saveFileB64('default', defaultCover.toString('base64'), 'png', 'image/png', '页眉 LOGO');
    store.setBrandStyle('wang', { enabled: false, logos: [{ url: headerUrl, name: '页眉 LOGO' }] });
    store.setDocFormat('wang', { cover: { image: null } });
    assert.equal(new MemoryStore(appRoot).getDocFormat('wang').cover.image, null, '重开存储后仍保持移除');
    const removed = resolveDocFormat(store, media, 'wang', null) as Record<string, unknown>;
    assert.equal(removed.coverB64, undefined, '移除后不再下发独立封面图');
    assert.equal(removed.logoB64, defaultCover.toString('base64'), '品牌主题关闭也要下发页眉 LOGO 供封面回退');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('公开模式格式资源：别的用户的背景图不能借出稿配置越过属主闸', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-docformat-owner-'));
  try {
    const memory = new MemoryStore(root);
    const media = new MediaStore(root);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const foreign = media.saveFileB64('other', png.toString('base64'), 'png', 'image/png', '别人的背景');
    memory.setDocFormat('wang', { enabled: true, background: { enabled: true, image: { url: foreign } } });
    const access = { username: 'wang', role: 'user', profileDir: 'wang', publicMode: true } as const;
    assert.throws(() => resolveDocFormat(memory, media, 'wang', undefined, access), /无权读取该媒体/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('长篇默认写作说明只跟随稿件和续写，用户设置始终保留', () => {
  for (const format of [normalizeDocFormat({}), normalizeDocFormat(DOC_FORMAT_DEFAULTS)]) {
    for (const prompt of ['你好', '你是什么大模型', '请为测试报告交接写三条简短的核对事项，每条不超过12个字，只写中文正文，不需要调用工具。', '1+3=?']) {
      assert.equal(systemWithDocStyle('采购', format, prompt), '采购', prompt);
    }
    for (const prompt of ['起草一封英文邮件', '写产品方案', '帮我写份年终总结', '请按我的写作习惯处理', 'Draft a field report', '做一个PPT']) {
      assert.ok(systemWithDocStyle('采购', format, prompt)?.includes(format.writing.style.trim()), prompt);
    }
    assert.match(systemWithDocStyle('采购', format, '继续精简', '做 Word 交接方案')!, /写作风格/);
    assert.equal(systemWithDocStyle('采购', format, '继续', '计算 2+2'), '采购');
  }
  assert.match(systemWithDocStyle('采购', { writing: { style: '使用我方固定术语' } }, '你好')!, /使用我方固定术语/);
});
