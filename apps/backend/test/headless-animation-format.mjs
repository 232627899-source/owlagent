// 「我的记忆 → 三维动画」页签·无头浏览器验收：隔离实例 + 临时数据根 + 显式造出来的「组件在 / 不在」两种现场（不依赖本机真的带没带）。
//   ① 页签在、点得开，现状卡如实显示「已内置」与片子放在哪；② 开关和各选项（含「正式渲染前先问我」、资料包署名与出 PDF）改了真落到服务端，刷新后还在；
//   ③ 工作目录填相对路径：服务端拒、原因留在页面上、界面退回真正生效的值；填能用的目录：保存并显示新位置；
//   ④ 组件不在时如实显示「没带」，不报错、设置照样能改；⑤ 页面不横向溢出，选项卡一行排得下；
//   ⑥ 图纸上用哪个标志如实显示：「品牌风格」里没上传 → 说用自带的；上传以后（真走上传接口）→ 写出上传的那一张叫什么。
//   ⑨ 效果示例：标题栏、参数表页眉、展示片片尾、方案 PPT 封面四处摆着实际会用的标志和署名；公司名一边打字一边变（没保存也变）；
//      标志换了示例跟着换；填了署名却没打开开关时如实说还没生效；标志落在标题栏左边那一格里、三张小样排成一行。
//   ⑦ 页签讲的是「一套产品资料八样」：八样按顺序列全；三维动画、方案 PPT 可以不放进整套，勾掉真落盘。
//   ⑧ 页面是新版、后端还是旧版（设置接口 404）：不说「不在了」、不摆没存上的开关，说清要重启并给「重启后端」按钮；重启好自动读出设置。
import { freePort, artifactsDir } from './_iso-guard.mjs';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { chromium } from 'playwright';
import { finishSmoke, registerSmokeCleanup } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const artifacts = artifactsDir('headless-animation-format');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let pass = 0;
let fail = 0;
const assertions = [];
const failures = [];
function ok(condition, label, evidence) {
  assertions.push({ label, ok: !!condition, ...(evidence === undefined ? {} : { evidence }) });
  if (condition) {
    pass++;
    console.log('  PASS', label);
  } else {
    fail++;
    failures.push(label);
    console.log('  FAIL', label, evidence === undefined ? '' : JSON.stringify(evidence).slice(0, 300));
  }
}

/** 造一张纯色的真 PNG（标志的替身：要有看得见的内容，示例才摆得出来）。 */
function makePng(width, height, [r, g, b]) {
  const row = width * 4 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set([r, g, b, 255], y * row + 1 + x * 4);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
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
  const token = `e2e-animation-${Math.random().toString(16).slice(2)}`;
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-animation-format-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const filesRoot = path.join(dataRoot, 'files');
  const mmRoot = path.join(dataRoot, 'mm-empty');
  const bundle = path.join(dataRoot, 'bundle');
  const workDir = path.join(dataRoot, '我的三维动画');
  for (const dir of [appData, agentData, filesRoot, mmRoot, path.join(bundle, 'app')]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(appData, '.token'), token, 'utf8');
  // 「组件在」的现场：清单 + 程序入口 + 渲染内核都齐了，后端才报已内置
  writeFileSync(path.join(bundle, 'app', 'jsfilm.py'), '# fixture\n', 'utf8');
  // 渲染内核也要在：只有程序、没有内核时做不了动画，后端会如实报没装好
  const kernel = { win32: ['blender.exe'], darwin: ['Blender.app/Contents/MacOS/Blender', 'Blender.app/Contents/Resources/5.2/python/bin/python3.13'], linux: ['blender', '5.2/python/bin/python3.13'] }[process.platform];
  for (const file of kernel.map((rel) => path.join(bundle, 'runtime', 'blender', rel))) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, 'x', { mode: 0o755 }); }
  writeFileSync(path.join(bundle, 'bundle.json'), JSON.stringify({ sourceNote: '无头验收用组件' }), 'utf8');
  // 自带的标志（红色，宽扁）和自带的署名：页签的效果示例在没上传标志、没填署名时摆的就是它们
  mkdirSync(path.join(bundle, 'lib', 'modelkit', 'logo'), { recursive: true });
  writeFileSync(path.join(bundle, 'lib', 'modelkit', 'logo', '自带标志.png'), makePng(90, 20, [231, 36, 32]));
  mkdirSync(path.join(bundle, 'seed', '资料包'), { recursive: true });
  writeFileSync(path.join(bundle, 'seed', '资料包', '设置.json'), JSON.stringify({ 公司: '自带示例机器人有限公司', 作者: '自带作者', 图纸版权说明: '版权归自带示例机器人有限公司所有。仅供方案交流。' }), 'utf8');

  const backendFd = openSync(path.join(artifacts, 'backend.log'), 'w');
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
      OWLAGENT_ANIMATION3D_HOME: bundle,
      OWLAGENT_ANIMATION3D_LISTEN: path.join(dataRoot, 'no-listen'),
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
    const response = await fetch(base + route, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 由调用方判断 */ }
    return { status: response.status, json, text };
  };
  const saved = async () => {
    const result = await api('GET', '/api/memory/animation-format');
    if (result.status !== 200 || !result.json?.format) throw new Error(`GET /animation-format 失败：${result.status} ${result.text.slice(0, 200)}`);
    return result.json;
  };

  let browser;
  let page;
  let exitCode = 1;
  const evidence = { base, artifacts };
  try {
    if (!existsSync(DIST_ENTRY) || !(await waitReady(base, server))) {
      exitCode = 2;
      throw new Error('SERVER_NOT_READY');
    }
    const provider = await api('POST', '/api/models/providers', {
      type: 'openai-compatible', name: '合成无头模型', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'synthetic-not-a-real-key', models: ['synthetic-model'],
    });
    const providerId = provider.json?.provider?.id;
    if (!providerId) throw new Error(`模型夹具失败：${provider.status} ${provider.text.slice(0, 200)}`);
    await api('POST', '/api/models/default', { providerId, model: 'synthetic-model' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();
    page.on('pageerror', (error) => console.log('  [pageerror]', String(error).slice(0, 240)));
    page.on('dialog', (dialog) => { void dialog.accept(); });
    await page.addInitScript((value) => {
      window.localStorage.setItem('owlagent.token', value);
      window.localStorage.setItem('owlagent.tourDone', '1');
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);

    async function openTab() {
      await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
      await page.locator('.composer-input').first().waitFor({ timeout: 60000 });
      const skip = page.locator('button.skip', { hasText: '跳过' });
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
      await page.locator('[data-testid="animation-tab"]').click();
      await page.locator('[data-testid="animation-status"]').waitFor({ timeout: 15000 });
    }
    const idle = () => page.waitForFunction(() => !document.querySelector('.af-editor .toggle')?.disabled, null, { timeout: 15000 });

    // —— ① 页签与现状卡
    await openTab();
    const tabs = await page.locator('.tabs .tab').allInnerTexts();
    ok(tabs.join('|') === '记忆条目|品牌风格|PPT 格式|文档格式|视频格式|三维动画', '选项卡齐全且「三维动画」排在最后', tabs);
    const tabBoxes = await page.locator('.tabs .tab').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    ok(new Set(tabBoxes).size === 1, '六个选项卡排在同一行（没被挤换行）', tabBoxes);
    const statusText = await page.locator('[data-testid="animation-status"]').innerText();
    ok(statusText.includes('三维动画组件已装好'), '现状卡：组件在时显示已装好', statusText);
    ok(statusText.includes(path.join(appData, 'workspace', 'animation-')), '现状卡：显示片子放在账号自带的工作目录', statusText);
    ok(statusText.includes('这台电脑没带'), '现状卡：听写核对没带时如实说（配音照常）', statusText);
    // —— ⑦ 八样资料列全、顺序对
    const items = await page.locator('[data-testid="animation-items"] .item-text b').allInnerTexts();
    ok(items.join('|') === 'CAD 图|二维图|效果图|三维模型|三维动画|参数表|方案 PPT|说明', '一套资料八样按顺序列全', items);
    const hintText = await page.locator('.af-editor .hint').innerText();
    ok(['CAD 图', '二维图', '效果图', '三维模型', '三维动画', '参数表', '方案 PPT', '说明', '只做其中一样'].every((w) => hintText.includes(w)), '页签开头就说清能做哪八样、也可以只做一样', hintText);
    ok((await page.locator('[data-testid="animation-pack-film"]').isChecked()) && (await page.locator('[data-testid="animation-pack-ppt"]').isChecked()), '出厂：整套里带三维动画、带方案 PPT');
    ok((await page.locator('[data-testid="animation-items"] input[type="checkbox"]').count()) === 2, '只有三维动画、方案 PPT 两样能从整套里拿掉，其余六样每套都有');
    const itemBoxes = await page.locator('[data-testid="animation-items"] .item').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); const t = e.querySelector('.item-text i'); return { top: Math.round(r.top), w: Math.round(r.width), clipped: t ? t.scrollWidth > t.clientWidth + 1 : false }; }));
    ok(new Set(itemBoxes.map((b) => b.top)).size === 2 && itemBoxes.every((b) => b.w > 90 && !b.clipped), '八样排成两行四列，说明文字没有被截断', itemBoxes);
    const logoLine = page.locator('[data-testid="animation-logo-source"]');
    ok((await logoLine.innerText()).includes('还没上传') && (await saved()).status.brandLogo === false, '品牌风格里没上传标志时，如实说现在用的是自带的', await logoLine.innerText());
    await page.screenshot({ path: path.join(artifacts, '01-tab.png') });

    // —— ② 开关与选项真落盘
    // —— ⑨ 效果示例：没上传标志、没填署名时摆的是自带的
    const fxLogo = page.locator('[data-testid="animation-fx-logo"]');
    await fxLogo.waitFor({ state: 'attached', timeout: 15000 });
    const bundledHref = await fxLogo.getAttribute('href');
    ok(typeof bundledHref === 'string' && bundledHref.startsWith('data:image/png;base64,') && bundledHref.length > 100, '示例里摆出了自带的标志', String(bundledHref).slice(0, 40));
    const fxText = async () => ({ company: (await page.locator('[data-testid="animation-fx-company"]').textContent()) || '', notice: (await page.locator('[data-testid="animation-fx-notice"]').textContent()) || '' });
    const fx0 = await fxText();
    ok(fx0.company === '自带示例机器人有限公司' && fx0.notice.includes('自带示例机器人有限公司'), '没填公司名称时，示例里是自带的署名和版权说明', fx0);
    ok((await page.locator('[data-testid="animation-fx"] figcaption').first().innerText()).includes('自带作者'), '示例里写出 PDF 文档属性里的作者');
    const fxGeo = await page.evaluate(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
      const card = box(document.querySelector('[data-testid="animation-fx-card"]'));
      const tb = box(document.querySelector('[data-testid="animation-fx-titleblock"]'));
      const logo = box(document.querySelector('[data-testid="animation-fx-logo"]'));
      const company = box(document.querySelector('[data-testid="animation-fx-company"]'));
      const minis = [...document.querySelectorAll('[data-testid="animation-fx"] .fx-row figure')].map(box);
      return { card, tb, logo, company, minis };
    });
    ok(fxGeo.logo.w > 20 && fxGeo.logo.l >= fxGeo.tb.l && fxGeo.logo.r <= fxGeo.tb.l + fxGeo.tb.w * (62 / 180) + 2 && fxGeo.logo.b <= fxGeo.company.t + 2, '标志落在标题栏左边那一格里、公司名的上方', fxGeo);
    ok(fxGeo.minis.length === 3 && new Set(fxGeo.minis.map((m) => Math.round(m.t))).size === 1 && fxGeo.minis.every((m) => m.l >= fxGeo.card.l && m.r <= fxGeo.card.r + 1 && m.w > 100), '参数表页眉、展示片片尾、方案 PPT 封面三张小样排成一行、都在卡片里', fxGeo.minis);
    ok(fxGeo.tb.w / fxGeo.tb.h > 4.5 && fxGeo.tb.w / fxGeo.tb.h < 5.2, '标题栏示例是 180 × 36 的比例，没有被拉伸', { w: fxGeo.tb.w, h: fxGeo.tb.h });
    // 填了公司名却没打开开关：填的不生效，示例照旧，并且说出来
    await page.locator('[data-testid="animation-company"]').fill('还没生效的公司');
    await page.waitForFunction(() => !!document.querySelector('[data-testid="animation-fx-idle"]'), null, { timeout: 5000 });
    ok((await fxText()).company === '自带示例机器人有限公司', '没打开开关时填的公司名不生效，示例里仍是自带的');
    await page.locator('[data-testid="animation-company"]').fill('');
    ok((await page.locator('[data-testid="animation-fx-idle"]').count()) === 0, '清空以后那句提醒就收起来');
    ok((await saved()).customized === false, '打开页签本身不产生任何保存');
    await page.locator('.af-editor .toggle').click();
    await page.waitForFunction(() => document.querySelector('.af-editor .toggle')?.getAttribute('aria-checked') === 'true', null, { timeout: 15000 });
    await idle();
    await page.locator('[data-testid="animation-language"]').selectOption('cn');
    await idle();
    await page.locator('[data-testid="animation-preview"]').selectOption('fast');
    await idle();
    await page.locator('[data-testid="animation-still"]').selectOption('fine');
    await idle();
    await page.locator('[data-testid="animation-voice"]').uncheck();
    await idle();
    await sleep(300);
    const after = (await saved()).format;
    ok(after.enabled === true && after.language === 'cn' && after.previewQuality === 'fast' && after.stillQuality === 'fine' && after.voice === false, '开关、语言、预览清晰度、效果图质量、配音都落到了服务端', after);

    // —— ②b 全程自动是出厂做法；「先问我」和资料包的署名、出 PDF 都真落盘
    const askFirst = page.locator('[data-testid="animation-ask-first"]');
    ok((await askFirst.isChecked()) === false && after.confirmBeforeRender === false, '出厂不勾「正式渲染前先问我」＝预览自检无误就直接出成片', after.confirmBeforeRender);
    ok((await page.locator('[data-testid="animation-pack-pdf"]').isChecked()) === true && after.packPdf === true, '出厂勾着「图纸和参数表同时出 PDF」', after.packPdf);
    await askFirst.check();
    await idle();
    const company = page.locator('[data-testid="animation-company"]');
    await company.fill('  无头验收机器人有限公司  ');
    // 实时：字刚打进去、还没离开输入框（还没保存），示例已经跟着变了
    const live = await fxText();
    ok(live.company === '无头验收机器人有限公司' && live.notice.includes('版权归无头验收机器人有限公司所有') && !live.notice.includes('自带示例'), '公司名一打进去，标题栏和版权说明立刻跟着变（不用等保存）', live);
    ok((await saved()).format.company === '', '这时服务端还没存（确实是打字时实时变的）');
    await company.blur();
    await idle();
    const author = page.locator('[data-testid="animation-author"]');
    await author.fill('验收员');
    await author.blur();
    await idle();
    await page.locator('[data-testid="animation-pack-pdf"]').uncheck();
    await idle();
    await sleep(300);
    const pack = (await saved()).format;
    ok(pack.confirmBeforeRender === true && pack.company === '无头验收机器人有限公司' && pack.author === '验收员' && pack.packPdf === false, '先问我、公司、作者、出 PDF 都落到了服务端（公司名首尾空白去掉）', pack);
    ok(pack.language === 'cn' && pack.voice === false, '改资料包这几项不冲掉前面存的语言与配音', pack);
    ok(pack.packFilm === true && pack.packPpt === true, '没动过的「整套带三维动画 / 方案 PPT」仍是带', pack);
    await page.locator('[data-testid="animation-pack-film"]').uncheck();
    await idle();
    await sleep(300);
    const lean = (await saved()).format;
    ok(lean.packFilm === false && lean.packPpt === true, '整套不带三维动画落到了服务端，方案 PPT 不受影响', lean);

    // —— ③ 工作目录：拒的要说原因并退回，能用的保存并显示
    const dirInput = page.locator('[data-testid="animation-workdir"]');
    await dirInput.fill('相对/目录');
    await dirInput.blur();
    await page.locator('[data-testid="animation-error"]').waitFor({ timeout: 15000 });
    const reason = await page.locator('[data-testid="animation-error"]').innerText();
    ok(reason.includes('完整路径'), '相对路径被拒，原因显示在页面上', reason);
    await idle();
    ok((await dirInput.inputValue()) === '', '被拒后输入框退回真正生效的值（空）', await dirInput.inputValue());
    ok((await saved()).format.workDir === '' && (await saved()).format.language === 'cn', '被拒的那次没有改动服务端任何一项');
    await dirInput.fill(workDir);
    await dirInput.blur();
    await page.waitForFunction((dir) => document.querySelector('[data-testid="animation-status"]')?.textContent?.includes(dir), workDir, { timeout: 15000 });
    ok((await saved()).format.workDir === workDir, '能用的目录保存成功', (await saved()).format.workDir);
    ok(existsSync(workDir), '保存时把目录真建出来（建不出来才会被拒）');
    ok((await page.locator('[data-testid="animation-error"]').count()) === 0, '保存成功后不再挂着上一次的错误');

    // —— 刷新后还在
    await openTab();
    ok((await page.locator('.af-editor .toggle').getAttribute('aria-checked')) === 'true', '刷新后开关仍是开的');
    ok((await page.locator('[data-testid="animation-language"]').inputValue()) === 'cn', '刷新后语言仍是只出中文');
    ok((await page.locator('[data-testid="animation-pack-film"]').isChecked()) === false && (await page.locator('[data-testid="animation-pack-ppt"]').isChecked()) === true, '刷新后「整套不带三维动画」还在');
    ok((await page.locator('[data-testid="animation-workdir"]').inputValue()) === workDir, '刷新后工作目录还在');
    ok((await page.locator('[data-testid="animation-ask-first"]').isChecked()) === true, '刷新后「正式渲染前先问我」仍勾着');
    ok((await page.locator('[data-testid="animation-company"]').inputValue()) === '无头验收机器人有限公司' && (await page.locator('[data-testid="animation-author"]').inputValue()) === '验收员', '刷新后公司与作者还在');
    ok((await page.locator('[data-testid="animation-pack-pdf"]').isChecked()) === false, '刷新后「同时出 PDF」仍是关的');
    const cards = await page.locator('.af-editor .card .sub').allInnerTexts();
    ok(['一套资料八样', '图纸、效果图、参数表', '三维动画', '工作目录'].every((name) => cards.some((t) => t.startsWith(name))), '四张卡都在：一套资料八样 / 图纸、效果图、参数表 / 三维动画 / 工作目录', cards);
    const overflow = await page.evaluate(() => {
      const el = document.querySelector('.af-editor');
      return el ? el.scrollWidth - el.clientWidth : -1;
    });
    ok(overflow >= 0 && overflow <= 1, '编辑区不横向溢出', overflow);
    await page.screenshot({ path: path.join(artifacts, '02-saved.png') });

    // —— ⑥ 在「品牌风格」里真上传一张标志（走上传接口），页签上的说法跟着变
    const uploaded = await api('POST', '/api/memory/brand-style/logo', { b64: makePng(40, 40, [30, 110, 200]).toString('base64'), name: '验收标志.png' });
    ok(uploaded.status === 200, '夹具：标志经上传接口存进品牌风格', uploaded.text.slice(0, 200));
    ok((await saved()).status.brandLogo === true, '上传以后服务端如实报「有标志」');
    await openTab();
    ok((await page.locator('[data-testid="animation-logo-source"]').innerText()).includes('用的是「品牌风格」里上传的「验收标志.png」'), '页签上写出用的是品牌风格里上传的哪一张', await page.locator('[data-testid="animation-logo-source"]').innerText());
    await page.locator('[data-testid="animation-fx-logo"]').waitFor({ state: 'attached', timeout: 15000 });
    const ownHref = await page.locator('[data-testid="animation-fx-logo"]').getAttribute('href');
    ok(typeof ownHref === 'string' && ownHref.startsWith('data:image/png;base64,') && ownHref !== bundledHref, '标志换了，示例里的标志跟着换成上传的那一张');
    const squareGeo = await page.evaluate(() => { const r = document.querySelector('[data-testid="animation-fx-logo"]').getBoundingClientRect(); const t = document.querySelector('[data-testid="animation-fx-titleblock"]').getBoundingClientRect(); return { w: r.width, h: r.height, room: t.height * (14.5 / 38) }; });
    ok(squareGeo.h > 10 && squareGeo.h <= squareGeo.room + 1.5, '方形的标志也放得进那一格（最高 14.5 毫米的比例）', squareGeo);
    await page.locator('[data-testid="animation-fx-card"]').scrollIntoViewIfNeeded();
    await page.locator('[data-testid="animation-fx-card"]').screenshot({ path: path.join(artifacts, '05-fx.png') });
    const lineBox = await page.locator('[data-testid="animation-logo-source"]').evaluate((el) => { const r = el.getBoundingClientRect(); const c = el.closest('.card').getBoundingClientRect(); return { inside: r.left >= c.left && r.right <= c.right + 1 && r.bottom <= c.bottom + 1, h: Math.round(r.height) }; });
    ok(lineBox.inside && lineBox.h > 0, '标志说明那一行完整落在「产品资料包」卡片里', lineBox);
    await page.screenshot({ path: path.join(artifacts, '02b-logo.png') });

    // —— 恢复出厂
    await page.locator('.af-editor .foot .btn').click();
    await page.waitForFunction(() => document.querySelector('.af-editor .toggle')?.getAttribute('aria-checked') === 'false', null, { timeout: 15000 });
    const reset = await saved();
    ok(reset.customized === false && reset.format.workDir === '' && reset.format.language === 'both', '恢复出厂：服务端回到默认、不再算定制过', reset.format);
    ok(reset.format.confirmBeforeRender === false && reset.format.packPdf === true && reset.format.company === '' && reset.format.author === '', '恢复出厂：回到全程自动、出 PDF、署名用自带的', reset.format);
    ok(reset.format.packFilm === true && reset.format.packPpt === true && (await page.locator('[data-testid="animation-pack-film"]').isChecked()), '恢复出厂：整套资料回到八样都做');
    ok((await page.locator('[data-testid="animation-ask-first"]').isChecked()) === false && (await page.locator('[data-testid="animation-company"]').inputValue()) === '', '恢复出厂后界面跟着回到出厂');
    ok(existsSync(workDir), '恢复出厂不删用户的工作目录（里面可能有片子）');

    // —— ④ 组件不在：如实显示，不报错
    await page.route(`${base}/api/memory/animation-format`, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.status = { ...body.status, installed: false, note: '' };
      await route.fulfill({ response, json: body });
    });
    await openTab();
    const missingText = await page.locator('[data-testid="animation-status"]').innerText();
    ok(missingText.includes('没带三维动画组件'), '组件不在时现状卡如实说没带', missingText);
    ok((await page.locator('[data-testid="animation-error"]').count()) === 0, '组件不在不算出错');
    ok(await page.locator('.af-editor .toggle').isEnabled(), '组件不在时设置照样能先定好');
    await page.screenshot({ path: path.join(artifacts, '03-missing.png') });
    await page.unroute(`${base}/api/memory/animation-format`);

    // —— ⑧ 页面是新版、后端还是旧版：设置接口 404（用户 2026-11-21 真机就是这个现场）
    let restartAsked = 0;
    const oldBackend = async (route) => { await route.fulfill({ status: 404, contentType: 'text/html', body: '<pre>Cannot GET /api/memory/animation-format</pre>' }); };
    await page.route(`${base}/api/memory/animation-format`, oldBackend);
    await page.route(`${base}/api/chat/system/restart-backend`, async (route) => {
      restartAsked++;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, note: '后端正在重启：约 15~25 秒后回来' }) });
    });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.locator('.composer-input').first().waitFor({ timeout: 60000 });
    await page.keyboard.press('ControlOrMeta+k');
    await page.locator('.cp-input').fill('我的记忆');
    await page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: '我的记忆' }) }).first().click();
    await page.locator('[data-testid="animation-tab"]').click();
    const notice = page.locator('[data-testid="animation-unavailable"]');
    await notice.waitFor({ timeout: 15000 });
    const noticeText = await notice.innerText();
    const wholeText = await page.locator('.af-editor').innerText();
    ok(!wholeText.includes('不在了'), '后端是旧版时不再出现「要找的内容已经不在了」', wholeText.slice(0, 200));
    ok(noticeText.includes('要重启后端才能用') && noticeText.includes('旧版本') && noticeText.includes('存不上'), '说清：后端是旧版、要重启、现在改了也存不上', noticeText);
    ok((await page.locator('.af-editor .toggle').count()) === 0 && (await page.locator('.af-editor select').count()) === 0 && (await page.locator('[data-testid="animation-logo-source"]').count()) === 0, '设置没读到时不摆任何开关，也不乱说标志用的哪张');
    await page.screenshot({ path: path.join(artifacts, '04-old-backend.png') });
    await page.locator('[data-testid="animation-retry"]').click();
    await sleep(800);
    ok((await notice.count()) === 1 && restartAsked === 0, '点「重试」只重读一次，不会顺手重启');
    await page.locator('[data-testid="animation-restart"]').click();
    await page.locator('[data-testid="animation-restart-note"]').waitFor({ timeout: 10000 });
    ok(restartAsked === 1 && (await page.locator('[data-testid="animation-restart-note"]').innerText()).includes('正在重启'), '点「重启后端」发起了一次重启，并把后端的回话显示出来');
    ok(await page.locator('[data-testid="animation-restart"]').isDisabled(), '重启期间按钮不能连点');
    await page.unroute(`${base}/api/memory/animation-format`, oldBackend); // 新后端起来了
    await page.locator('[data-testid="animation-status"]').waitFor({ timeout: 20000 });
    ok((await notice.count()) === 0 && (await page.locator('[data-testid="animation-items"]').count()) === 1, '后端回来以后自动读出设置，不用手动刷新');
    ok(restartAsked === 1, '自动重读期间没有重复发起重启', restartAsked);

    // —— ⑩ 设置读得到、但后端比页面旧（没有「用的是哪张标志」这一项）：不摆空壳示例，说清要重启；重启好示例自己出来
    const olderBackend = async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      delete body.status.logo;
      delete body.status.signature;
      await route.fulfill({ response, json: body });
    };
    await page.route(`${base}/api/memory/animation-format`, olderBackend);
    await openTab();
    const staleCard = page.locator('[data-testid="animation-stale"]');
    await staleCard.waitFor({ timeout: 15000 });
    ok((await staleCard.innerText()).includes('效果示例要重启后端才显示') && (await page.locator('[data-testid="animation-fx-card"]').count()) === 0, '后端比页面旧时不摆空壳示例，说清要重启', await staleCard.innerText());
    ok((await page.locator('[data-testid="animation-items"]').count()) === 1 && (await page.locator('.af-editor .toggle').isEnabled()), '这时别的设置照常能用（它们旧后端也认得）');
    ok((await page.locator('[data-testid="animation-logo-source"]').innerText()).includes('上传的那一张'), '旧后端说不出名字时，退回只说「上传的那一张」，不乱编', await page.locator('[data-testid="animation-logo-source"]').innerText());
    restartAsked = 0;
    await page.locator('[data-testid="animation-restart"]').click();
    await page.locator('[data-testid="animation-restart-note"]').waitFor({ timeout: 10000 });
    await sleep(3600); // 旧后端退出前还会应答：这期间读得到也不能算好
    ok(restartAsked === 1 && (await staleCard.count()) === 1 && (await page.locator('[data-testid="animation-restart"]').isDisabled()), '旧后端还在应答时不误报「重启好了」', restartAsked);
    await page.unroute(`${base}/api/memory/animation-format`, olderBackend); // 新后端起来了
    await page.locator('[data-testid="animation-fx-card"]').waitFor({ timeout: 20000 });
    ok((await staleCard.count()) === 0 && (await page.locator('[data-testid="animation-fx-logo"]').count()) === 1, '新后端回来以后，效果示例自己摆出来');
    await page.unroute(`${base}/api/chat/system/restart-backend`);
    exitCode = fail ? 1 : 0;
  } catch (error) {
    fail++;
    failures.push(`异常中断：${error?.message || error}`);
    console.error('HEADLESS_ERROR', error);
    evidence.exception = error?.stack || String(error);
    if (page) {
      try {
        await page.screenshot({ path: path.join(artifacts, 'failure.png') });
      } catch { /* ignore */ }
    }
  } finally {
    evidence.assertions = assertions;
    evidence.pass = pass;
    evidence.fail = fail;
    evidence.failures = failures;
    writeFileSync(path.join(artifacts, 'report.json'), JSON.stringify(evidence, null, 2), 'utf8');
    try { await browser?.close(); } catch { /* ignore */ }
    console.log(`\n通过 ${pass} · 失败 ${fail}`);
    if (failures.length) console.log('失败项：\n - ' + failures.join('\n - '));
    console.log(`工件：${artifacts}`);
  }
  return finishSmoke(exitCode, [server], [dataRoot]);
}

main();
