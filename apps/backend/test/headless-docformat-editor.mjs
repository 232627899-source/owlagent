import { freePort, artifactsDir } from './_iso-guard.mjs';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { finishSmoke, registerSmokeCleanup } from './_smoke-teardown.mjs';
import { seenContrast } from './_contrast.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const DEFAULT_COVER = '/api/memory/doc-format/default-cover';
const artifacts = artifactsDir('headless-docformat-editor');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let pass = 0;
let fail = 0;
const assertions = [];
const failures = [];
function ok(condition, label, evidence) {
  const item = { label, ok: !!condition, ...(evidence === undefined ? {} : { evidence }) };
  assertions.push(item);
  if (condition) {
    pass++;
    console.log('  PASS', label);
  } else {
    fail++;
    failures.push(label);
    console.log('  FAIL', label);
  }
}

async function waitReady(base, server, ms = 60000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (server.exitCode !== null || server.signalCode) return false;
    try {
      const response = await fetch(`${base}/api/models/state`);
      if (response.status === 200 || response.status === 401) return true;
    } catch { /* retry */ }
    await sleep(250);
  }
  return false;
}

async function main() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = `e2e-docformat-${Math.random().toString(16).slice(2)}`;
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-docformat-editor-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const filesRoot = path.join(dataRoot, 'files');
  const mmRoot = path.join(dataRoot, 'mm-empty');
  const fixtures = path.join(dataRoot, 'fixtures');
  for (const dir of [appData, agentData, filesRoot, mmRoot, fixtures]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(appData, '.token'), token, 'utf8');

  const backendLog = path.join(artifacts, 'backend.log');
  const backendFd = openSync(backendLog, 'w');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_FILES_ROOT: filesRoot,
      OWLAGENT_PORT: String(port),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_AUTOSTART_MM: '0',
      OWLAGENT_MM_AUTOSTART: '0',
      OWLAGENT_LOCAL_MM_DIR: mmRoot,
      OWLAGENT_ASR_URL: 'http://127.0.0.1:1',
      OWLAGENT_TTS_URL: 'http://127.0.0.1:1',
      OWLAGENT_VISION_CHECK: '0',
    },
    stdio: ['ignore', backendFd, backendFd],
  });
  closeSync(backendFd);
  registerSmokeCleanup([server], [dataRoot]);

  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const api = async (method, route, body) => {
    const response = await fetch(base + route, {
      method,
      headers: auth,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* handled by caller */ }
    return { status: response.status, json, text };
  };
  const getFormat = async () => {
    const result = await api('GET', '/api/memory/doc-format');
    if (result.status !== 200 || !result.json?.format) throw new Error(`GET /doc-format 失败：${result.status} ${result.text.slice(0, 200)}`);
    return result.json.format;
  };

  let browser;
  let page;
  let exitCode = 1;
  const evidence = { base, artifacts, uploads: [], removals: [], reloads: [] };
  try {
    if (!existsSync(DIST_ENTRY) || !(await waitReady(base, server))) {
      exitCode = 2;
      throw new Error('SERVER_NOT_READY');
    }
    const provider = await api('POST', '/api/models/providers', {
      type: 'openai-compatible',
      name: '合成无头模型',
      baseURL: 'http://127.0.0.1:1/v1',
      apiKey: 'synthetic-not-a-real-key',
      models: ['synthetic-model'],
    });
    const providerId = provider.json?.provider?.id;
    if (!providerId) throw new Error(`模型夹具失败：${provider.status} ${provider.text.slice(0, 200)}`);
    await api('POST', '/api/models/default', { providerId, model: 'synthetic-model' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
    page = await context.newPage();
    page.on('pageerror', (error) => console.log('  [pageerror]', String(error).slice(0, 240)));
    await page.addInitScript((value) => {
      window.localStorage.setItem('owlagent.token', value);
      window.localStorage.setItem('owlagent.tourDone', '1');
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);

    const images = await page.evaluate(() => {
      const make = (color, accent, text) => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 100;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 160, 100);
        ctx.fillStyle = accent;
        ctx.fillRect(12, 12, 136, 76);
        ctx.fillStyle = color;
        ctx.font = 'bold 24px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(text, 80, 60);
        return canvas.toDataURL('image/png').split(',')[1];
      };
      return {
        header: make('#135fab', '#ffffff', 'HEADER-A'),
        headerB: make('#a03f72', '#ffffff', 'HEADER-B'),
        coverA: make('#12805c', '#ffffff', 'COVER-A'),
        coverB: make('#6c3fc5', '#ffffff', 'COVER-B'),
        backgroundA: make('#c64040', '#fff4c2', 'BG-A'),
        backgroundB: make('#184f86', '#d6f3ff', 'BG-B'),
      };
    });
    const file = {};
    for (const [key, b64] of Object.entries(images)) {
      file[key] = path.join(fixtures, `synthetic-${key}.png`);
      writeFileSync(file[key], Buffer.from(b64, 'base64'));
    }
    file.invalid = path.join(fixtures, 'synthetic-invalid.png');
    writeFileSync(file.invalid, Buffer.from('synthetic-invalid-png-upload', 'utf8'));
    file.corrupt = path.join(fixtures, 'synthetic-corrupt.png');
    writeFileSync(file.corrupt, Buffer.concat([readFileSync(file.backgroundA).subarray(0, 32), Buffer.from('broken-body')]));
    file.corruptJpg = path.join(fixtures, 'synthetic-corrupt.jpg');
    writeFileSync(file.corruptJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 73, 70]));

    async function openDocFormat() {
      await page.locator('.composer-input').first().waitFor({ timeout: 60000 });
      const skip = page.locator('button.skip', { hasText: '稍后设置' });
      if (await skip.count()) {
        await skip.first().click();
        await sleep(300);
      }
      await page.keyboard.press('ControlOrMeta+k');
      const palette = page.locator('.cp-input');
      await palette.waitFor({ timeout: 10000 });
      await palette.fill('我的记忆');
      await page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: '我的记忆' }) }).first().click();
      await page.locator('.overlay .ph strong', { hasText: '我的记忆' }).waitFor({ timeout: 10000 });
      await page.locator('[data-testid="docformat-tab"]').click();
      await page.locator('.df-editor > .empty').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
      await page.locator('.df-editor .dp-page').waitFor({ timeout: 15000 });
      // 设置项按类收在折叠组里，进来先把要用的两组点开
      for (const title of ['页面与目录', '封面与背景']) {
        const group = page.locator('.df-editor details.df-group').filter({ has: page.locator('summary strong', { hasText: title }) });
        if (!(await group.evaluate((el) => el.open))) await group.locator('summary').click();
      }
    }

    const section = (title) => page.locator('.df-editor section.df-fields').filter({ has: page.locator('.sub', { hasText: new RegExp(`^${title}`) }) }).first();
    const waitEnabled = async (locator) => {
      const handle = await locator.elementHandle();
      if (!handle) throw new Error('按钮不存在');
      await page.waitForFunction((element) => !element.disabled, handle, { timeout: 15000 });
    };
    const upload = async (button, route, filePath) => {
      await waitEnabled(button);
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 10000 });
      const responsePromise = page.waitForResponse((response) => response.url() === base + route && response.request().method() === 'POST', { timeout: 20000 });
      await button.click();
      const chooser = await chooserPromise;
      await chooser.setFiles(filePath);
      const response = await responsePromise;
      evidence.uploads.push({ file: path.basename(filePath), route, status: response.status() });
      return response;
    };
    const clickAndWaitPut = async (button) => {
      await waitEnabled(button);
      const responsePromise = page.waitForResponse((response) => response.url() === `${base}/api/memory/doc-format` && response.request().method() === 'PUT', { timeout: 20000 });
      await button.click();
      const response = await responsePromise;
      evidence.removals.push({ status: response.status() });
      return response;
    };
    const waitCover = async (src) => {
      await page.waitForFunction((expected) => document.querySelector('.df-editor .dp-cover-glyph')?.getAttribute('src') === expected, src, { timeout: 15000 });
      await page.waitForFunction(() => {
        const img = document.querySelector('.df-editor .dp-cover-glyph');
        return !!img && img.complete && img.naturalWidth > 0;
      }, null, { timeout: 15000 });
    };
    const coverGeometry = async () => {
      const img = await page.locator('.df-editor .dp-cover-glyph').boundingBox();
      const cover = await page.locator('.df-editor .dp-cover').boundingBox();
      const paper = await page.locator('.df-editor .dp-page').boundingBox();
      if (!img || !cover || !paper) return { centered: false, inCentralRegion: false };
      return {
        centered: Math.abs((img.x + img.width / 2) - (cover.x + cover.width / 2)) <= 2,
        inCentralRegion: img.y > paper.y + paper.height * 0.15 && img.y + img.height < paper.y + paper.height * 0.85,
      };
    };
    // 预览里的背景图是铺在纸面上的一张图，没有背景时这张图不存在。纸面自己的样式里也不许另藏一张
    const backgroundStyle = () => page.locator('.df-editor .dp-page').evaluate((element) => {
      const own = getComputedStyle(element).backgroundImage;
      return element.querySelector('img.dp-bg')?.getAttribute('src') || own;
    });
    const waitBackground = async (url) => {
      await page.waitForFunction((expected) => {
        const paper = document.querySelector('.df-editor .dp-page');
        const img = paper?.querySelector('img.dp-bg');
        if (!img || img.getAttribute('src') !== expected || !img.complete || !img.naturalWidth) return false;
        const a = img.getBoundingClientRect();
        const b = paper.getBoundingClientRect();
        return Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
      }, url, { timeout: 15000 });
    };
    const waitNoBackground = () => page.waitForFunction(() => {
      const paper = document.querySelector('.df-editor .dp-page');
      return !!paper && !paper.querySelector('img.dp-bg') && getComputedStyle(paper).backgroundImage === 'none';
    }, null, { timeout: 15000 });
    const screenshot = async (name) => {
      const target = path.join(artifacts, name);
      await page.locator('.df-editor .dp-page').scrollIntoViewIfNeeded();
      await page.screenshot({ path: target, fullPage: false });
      return target;
    };

    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await openDocFormat();
    await waitCover(DEFAULT_COVER);
    let format = await getFormat();
    ok(format.cover.image?.url === DEFAULT_COVER, '后端出厂封面是随包默认红色图形', format.cover.image);
    const defaultGeometry = await coverGeometry();
    ok(defaultGeometry.centered && defaultGeometry.inCentralRegion, '默认封面图真实加载并位于实时预览中央', defaultGeometry);
    evidence.defaultScreenshot = await screenshot('01-default-cover.png');

    console.log('\n【上传失败与按钮恢复】');
    const bgSection = section('整页背景');
    const badResponse = await upload(bgSection.locator('button.mini.add'), '/api/memory/doc-format/background', file.invalid);
    ok(badResponse.status() === 400, `损坏 PNG 上传被后端拒绝（${badResponse.status()}）`);
    await page.locator('.df-editor > .err').waitFor({ timeout: 10000 });
    const errorText = await page.locator('.df-editor > .err').innerText();
    ok(errorText.includes('背景图只支持 PNG / JPG'), '上传失败在页面上显示可见错误', errorText);
    await waitEnabled(bgSection.locator('button.mini.add'));
    ok(await bgSection.locator('button.mini.add').isEnabled(), '上传失败后上传按钮恢复可用，不是永久 disabled');
    const beforeCorruptBg = JSON.stringify(format.background);
    const corruptBgResponse = await upload(bgSection.locator('button.mini.add'), '/api/memory/doc-format/background', file.corrupt);
    ok(corruptBgResponse.status() === 400, `合法前缀但主体损坏的 PNG 也被拒绝（${corruptBgResponse.status()}）`);
    ok(JSON.stringify((await getFormat()).background) === beforeCorruptBg, '坏背景解码失败不改变已保存的背景配置');
    await waitEnabled(bgSection.locator('button.mini.add'));
    ok(await bgSection.locator('button.mini.add').isEnabled(), '坏背景解码失败后按钮仍可用');
    await bgSection.locator('button.mini.add').hover();
    await sleep(400);
    // 悬停时按钮换了底色，字也得跟着换，否则看不清
    const hoverContrast = (await seenContrast(bgSection.locator('button.mini.add'))).contrast;
    ok(hoverContrast >= 4.5, `鼠标停在上传按钮上时字看得清（对比度 ${hoverContrast.toFixed(1)}）`);
    evidence.errorScreenshot = await screenshot('02-upload-error.png');

    console.log('\n【页眉 LOGO → 移除独立封面 → 恢复独立封面】');
    const headerSection = section('页眉 LOGO');
    const headerResponse = await upload(headerSection.locator('button.mini.add'), '/api/memory/brand-style/logo', file.header);
    ok(headerResponse.status() === 200, `合成页眉 LOGO 真点击上传成功（${headerResponse.status()}）`);
    await page.waitForFunction(() => {
      const img = document.querySelector('.df-editor .dp-header .dp-logo');
      return !!img && img.getAttribute('src')?.startsWith('/api/media/') && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 15000 });
    const headerUrl = await page.locator('.df-editor .dp-header .dp-logo').getAttribute('src');
    ok(!!headerUrl && headerUrl !== DEFAULT_COVER, '页眉 LOGO 已换成合成图并真实加载', headerUrl);
    await waitEnabled(headerSection.locator('button.mini.add'));
    ok(await headerSection.locator('button.mini.add').isEnabled(), '页眉上传完成后更换按钮可用');

    const coverSection = section('封面 LOGO');
    const beforeCorruptCover = JSON.stringify(format.cover);
    const corruptCoverResponse = await upload(coverSection.locator('button.mini.add'), '/api/memory/doc-format/cover-logo', file.corruptJpg);
    ok(corruptCoverResponse.status() === 400, `合法前缀但主体损坏的 JPEG 也被拒绝（${corruptCoverResponse.status()}）`);
    ok(JSON.stringify((await getFormat()).cover) === beforeCorruptCover, '坏封面解码失败不改变已保存的封面配置');
    await waitEnabled(coverSection.locator('button.mini.add'));
    ok(await coverSection.locator('button.mini.add').isEnabled(), '坏封面解码失败后按钮仍可用');
    const removeCoverResponse = await clickAndWaitPut(coverSection.locator('button.mini').filter({ hasText: '移除' }));
    ok(removeCoverResponse.status() === 200, `真点击移除独立封面（${removeCoverResponse.status()}）`);
    await waitCover(headerUrl);
    format = await getFormat();
    ok(format.cover.image === null, '移除后 GET /doc-format 确认 cover.image===null', format.cover.image);
    ok((await coverGeometry()).centered, '移除独立封面后实时预览回退到页眉 LOGO', headerUrl);
    ok((await coverSection.innerText()).includes('当前跟随页眉 LOGO'), '封面卡明确显示当前跟随页眉 LOGO');
    evidence.fallbackScreenshot = await screenshot('03-cover-falls-back-to-header.png');

    const coverAResponse = await upload(coverSection.locator('button.mini.add'), '/api/memory/doc-format/cover-logo', file.coverA);
    ok(coverAResponse.status() === 200, `重新上传独立封面成功（${coverAResponse.status()}）`);
    format = await getFormat();
    const coverAUrl = format.cover.image?.url || '';
    await waitCover(coverAUrl);
    ok(!!coverAUrl && coverAUrl !== headerUrl && coverAUrl !== DEFAULT_COVER, '上传后封面恢复为独立图片而非页眉/默认图', coverAUrl);
    ok((await coverGeometry()).centered && (await coverGeometry()).inCentralRegion, '恢复的独立封面仍在预览中央真实加载');

    const coverBResponse = await upload(coverSection.locator('button.mini.add'), '/api/memory/doc-format/cover-logo', file.coverB);
    ok(coverBResponse.status() === 200, `更换独立封面成功（${coverBResponse.status()}）`);
    format = await getFormat();
    const coverBUrl = format.cover.image?.url || '';
    await waitCover(coverBUrl);
    ok(!!coverBUrl && coverBUrl !== coverAUrl, '更换后预览与后端都指向新独立封面', { before: coverAUrl, after: coverBUrl });
    await waitEnabled(coverSection.locator('button.mini.add'));
    ok(await coverSection.locator('button.mini.add').isEnabled(), '封面更换后更换按钮仍然可用');

    console.log('\n【第二次页眉上传：A 换 B → 移除独立封面回退 B】');
    const brandBeforeHeaderReplace = await api('GET', '/api/memory/brand-style');
    const logosBeforeHeaderReplace = brandBeforeHeaderReplace.json?.style?.logos || [];
    const headerBResponse = await upload(headerSection.locator('button.mini.add'), '/api/memory/brand-style/logo', file.headerB);
    ok(headerBResponse.status() === 200, `第二次页眉 LOGO 真点击更换成功（${headerBResponse.status()}）`);
    await page.waitForFunction((previous) => {
      const img = document.querySelector('.df-editor .dp-header .dp-logo');
      const src = img?.getAttribute('src');
      return !!img && !!src && src.startsWith('/api/media/') && src !== previous && img.complete && img.naturalWidth > 0;
    }, headerUrl, { timeout: 15000 });
    const headerBUrl = await page.locator('.df-editor .dp-header .dp-logo').getAttribute('src');
    const brandAfterHeaderReplace = await api('GET', '/api/memory/brand-style');
    const logosAfterHeaderReplace = brandAfterHeaderReplace.json?.style?.logos || [];
    ok(
      brandBeforeHeaderReplace.status === 200
        && brandAfterHeaderReplace.status === 200
        && logosAfterHeaderReplace[0]?.url === headerBUrl
        && logosAfterHeaderReplace.length === logosBeforeHeaderReplace.length
        && JSON.stringify(logosAfterHeaderReplace.slice(1)) === JSON.stringify(logosBeforeHeaderReplace.slice(1)),
      '第二次页眉上传后后端 logos[0] 换成 B，其他 LOGO 保留且不追加',
      { before: logosBeforeHeaderReplace, after: logosAfterHeaderReplace },
    );
    const headerCardBUrl = await headerSection.locator('img[alt="LOGO"]').getAttribute('src');
    ok(!!headerBUrl && headerBUrl !== headerUrl && headerCardBUrl === headerBUrl, '第二次页眉上传后缩略图与实时预览都换成 B', { before: headerUrl, after: headerBUrl, card: headerCardBUrl });

    const removeCoverAfterHeaderReplace = await clickAndWaitPut(coverSection.locator('button.mini').filter({ hasText: '移除' }));
    ok(removeCoverAfterHeaderReplace.status() === 200, `更换页眉后真点击移除独立封面（${removeCoverAfterHeaderReplace.status()}）`);
    await waitCover(headerBUrl);
    format = await getFormat();
    ok(format.cover.image === null, '更换页眉后移除独立封面，GET 仍确认 cover.image===null', format.cover.image);
    const fallbackBUrl = await page.locator('.df-editor .dp-cover-glyph').getAttribute('src');
    ok(fallbackBUrl === headerBUrl && (await coverGeometry()).centered, '移除独立封面后实时预览回退到新的页眉 B', { expected: headerBUrl, actual: fallbackBUrl });
    evidence.headerReplaceFallbackScreenshot = await screenshot('03b-cover-falls-back-to-replaced-header.png');

    console.log('\n【整页背景上传 → 移除 → 重载持久化 → 再上传】');
    const bgAResponse = await upload(bgSection.locator('button.mini.add'), '/api/memory/doc-format/background', file.backgroundA);
    ok(bgAResponse.status() === 200, `合成小图真点击上传为整页背景（${bgAResponse.status()}）`);
    format = await getFormat();
    const backgroundAUrl = format.background.image?.url || '';
    await waitBackground(backgroundAUrl);
    ok(!!backgroundAUrl && (await backgroundStyle()).includes(backgroundAUrl), '实时预览使用新上传背景图', backgroundAUrl);
    ok(format.background.removed !== true, '有效新背景不会保留 removed 标记', format.background);

    const removeBgResponse = await clickAndWaitPut(bgSection.locator('button.mini').filter({ hasText: '移除' }));
    ok(removeBgResponse.status() === 200, `真点击移除整页背景（${removeBgResponse.status()}）`);
    await waitNoBackground();
    ok((await backgroundStyle()) === 'none', '移除后实时预览无背景图', await backgroundStyle());
    format = await getFormat();
    ok(format.background.image === null, '移除后 GET /doc-format 确认 background.image===null', format.background);
    ok(format.background.removed === true, '后端记录显式移除，防止默认背景回落', format.background);
    evidence.removedScreenshot = await screenshot('04-background-removed.png');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await openDocFormat();
    await waitNoBackground();
    format = await getFormat();
    evidence.reloads.push({ background: format.background, previewBackground: await backgroundStyle() });
    ok(format.background.image === null && format.background.removed === true, '页面重载后 GET 仍确认背景已移除', format.background);
    ok((await backgroundStyle()) === 'none' && (await bgSection.locator('img[alt="背景图"]').count()) === 0, '页面重载后预览和缩略图仍无背景图');
    evidence.reloadedScreenshot = await screenshot('05-background-removed-after-reload.png');

    const bgBResponse = await upload(bgSection.locator('button.mini.add'), '/api/memory/doc-format/background', file.backgroundB);
    ok(bgBResponse.status() === 200, `移除后重新上传背景成功（${bgBResponse.status()}）`);
    format = await getFormat();
    const backgroundBUrl = format.background.image?.url || '';
    await waitBackground(backgroundBUrl);
    ok(!!backgroundBUrl && backgroundBUrl !== backgroundAUrl, '重新上传后后端与预览恢复新背景图', backgroundBUrl);
    ok(format.background.removed !== true && format.background.enabled === true, '有效新图清除 removed 并启用背景', format.background);
    await waitEnabled(bgSection.locator('button.mini.add'));
    ok(await bgSection.locator('button.mini.add').isEnabled(), '最终背景上传按钮仍可用');
    evidence.finalFormat = format;
    evidence.restoredScreenshot = await screenshot('06-background-restored.png');
    writeFileSync(path.join(artifacts, 'doc-format-final.json'), JSON.stringify(format, null, 2), 'utf8');

    console.log('\n【普通保存失败后回读仍显示真实错误】');
    const beforeSave = await getFormat();
    let putCount = 0;
    await page.route(`${base}/api/memory/doc-format`, async (route) => {
      if (route.request().method() !== 'PUT') { await route.continue(); return; }
      putCount += 1;
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '合成保存失败，请重试' }) });
    });
    try {
      const readback = page.waitForResponse((response) => response.url() === `${base}/api/memory/doc-format` && response.request().method() === 'GET' && response.status() === 200, { timeout: 20000 });
      await page.locator('.df-editor .switch-card label.toggle').click();
      await readback;
      await page.waitForFunction(() => document.querySelector('.df-editor > .err')?.textContent?.includes('合成保存失败'), null, { timeout: 15000 });
      const saveErrorText = await page.locator('.df-editor > .err').innerText();
      ok(saveErrorText.includes('合成保存失败'), '保存失败原因在成功回读后仍可见', saveErrorText);
      ok(putCount === 1, '失败保存只发出一次 PUT，不重复提交', putCount);
      ok((await getFormat()).enabled === beforeSave.enabled, '失败保存没有改变服务端已保存的开关');
      ok((await page.locator('.df-editor .switch-card input[type="checkbox"]').isChecked()) === beforeSave.enabled, '失败后界面回读服务端真实开关状态');
      evidence.saveFailure = { putCount, error: saveErrorText, before: beforeSave.enabled, after: (await getFormat()).enabled };
    } finally {
      await page.unroute(`${base}/api/memory/doc-format`);
    }
    exitCode = fail ? 1 : 0;
  } catch (error) {
    fail++;
    failures.push(`异常中断：${error?.message || error}`);
    console.error('HEADLESS_ERROR', error);
    evidence.exception = error?.stack || String(error);
    if (page) {
      try {
        evidence.failureScreenshot = path.join(artifacts, 'failure.png');
        await page.screenshot({ path: evidence.failureScreenshot, fullPage: false });
      } catch { /* ignore */ }
    }
  } finally {
    evidence.server = { exited: server.exitCode !== null || !!server.signalCode, exitCode: server.exitCode, signal: server.signalCode };
    evidence.assertions = assertions;
    evidence.pass = pass;
    evidence.fail = fail;
    evidence.failures = failures;
    evidence.artifactFiles = [];
    writeFileSync(path.join(artifacts, 'report.json'), JSON.stringify(evidence, null, 2), 'utf8');
    try { await browser?.close(); } catch { /* ignore */ }
    console.log(`\n通过 ${pass} · 失败 ${fail}`);
    if (failures.length) console.log('失败项：\n - ' + failures.join('\n - '));
    console.log(`工件：${artifacts}`);
    console.log(`隔离数据根（收尾删除）：${dataRoot}`);
  }
  return finishSmoke(exitCode, [server], [dataRoot]);
}

main();
