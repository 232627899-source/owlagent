// 复制 / 编辑 / 反馈·主对话与外部通道记录页同款 无头真跑验收（2026-09-17）
//
// 为什么有这支：外部通道记录页的这些功能是照主对话抄过去的，主对话后来修过的几处副本没跟上，而此前只有
//   「读源码看写法在不在」的检查，真用起来的毛病谁也看不见。这里用真浏览器真点、把剪贴板读回来断言：
//   ① 主对话「复制此回复」：纯文本不带 ** # | 排版记号、富文本带表格与全部图片、第一张图以 PNG 一并放进去（收口公用前后零回归）；
//   ② 主对话大图「复制」JPEG：以 PNG 进剪贴板（Chromium 写剪贴板只收 image/png）；
//   ③ 通道页「复制」与右键「复制这条」：同①不带排版记号、同样带富文本（此前复制出的是原始 ** 标记）；
//   ④ 通道页「复制图片」JPEG：成功、以 PNG 进剪贴板（此前原样写 image/jpeg 直接失败弹窗）；
//   ⑤ 通道页「编辑并重发」：输入法选字时的回车不当成重发（此前没有这道判断，拼音打到一半按回车就重发了）；Esc 照常取消；
//      正常按回车照常重发、重发的是改过的那句（守卫只拦输入法、不误伤正常提交——放在最后验，重发会截掉后面的记录）；
//   ⑥ 通道页「踩 → 记住并改进」：原因存进这条踩（此前只记进长期偏好，反馈记录里原因是空的），长期偏好照记。
//
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome。绝不碰 8787 与真实数据；
//   无头浏览器用的是自己独立的剪贴板（2026-09-17 实测：页面写入读回一致、系统剪贴板纹丝不动），不会冲掉本机剪贴板、并行跑互不干扰。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-copy-parity.mjs`。
import { freePort, artifactsDir } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

// 带排版记号的回复：加粗 + 表格——复制后纯文本里不该再看见 ** 与 | --- |
const MD = '**加粗要点**：三件事\n\n| 项目 | 数量 |\n| --- | --- |\n| 苹果 | 17 |';

async function readClipboard(page) {
  return page.evaluate(async () => {
    const out = { types: [], plain: '', html: '', pngBytes: 0 };
    for (const it of await navigator.clipboard.read()) {
      for (const t of it.types) {
        out.types.push(t);
        if (t === 'text/plain') out.plain = await (await it.getType(t)).text();
        if (t === 'text/html') out.html = await (await it.getType(t)).text();
        if (t === 'image/png') out.pngBytes = (await it.getType(t)).size;
      }
    }
    return out;
  });
}
const resetClipboard = (page) => page.evaluate(async () => { await navigator.clipboard.writeText('（清空占位）'); });

async function waitReady(base, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-copyparity-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-copyparity-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' },
    stdio: 'ignore',
  });
  registerSmokeCleanup([server], [dataRoot]);

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); return finishSmoke(2, [server], [dataRoot]); }
    const auth = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
    const api = (m, p, b) => fetch(BASE + p, { method: m, headers: auth, body: b ? JSON.stringify(b) : undefined });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    const dialogs = [];
    page.on('dialog', async (d) => { dialogs.push(d.message()); await d.dismiss().catch(() => {}); });

    // 现编一张 PNG、一张 JPEG（浏览器画布出图，不依赖外部库）——用正常尺寸：缩略图太小时正中点下去会落在右上角「图」角标上（那是开画布改图）
    await page.goto('about:blank');
    const [PNG, JPEG] = await page.evaluate(() => {
      const mk = (type, color) => { const c = document.createElement('canvas'); c.width = 320; c.height = 200; const x = c.getContext('2d'); x.fillStyle = color; x.fillRect(0, 0, 320, 200); x.fillStyle = '#fff'; x.fillRect(40, 40, 120, 80); return c.toDataURL(type, 0.9); };
      return [mk('image/png', '#36c'), mk('image/jpeg', '#c33')];
    });

    // —— 种子：主对话一条带排版记号 + 两张图（PNG、JPEG）的回复 ——
    const now = Date.now();
    const convId = 'copy-parity-conv';
    await api('PUT', `/api/chat/conversations/${convId}`, { id: convId, title: '复制同款验收', updatedAt: now, messages: [
      { role: 'user', content: '整理一下', at: now - 5000 },
      { role: 'assistant', content: MD, images: [PNG, JPEG], at: now - 4000 },
    ] });
    // —— 种子：外部通道（钉钉·凭据是假的，不连外网）一条对方来话 + 一条带排版记号的回复 + 一张 JPEG 图 ——
    const cr = await (await api('POST', '/api/channels', { platform: 'dingtalk', name: '验收钉钉通道', credentials: { client_id: 'x', client_secret: 'y' } })).json();
    const ch = cr.channel || cr;
    await api('POST', `/api/channels/${ch.id}/reply`, { text: '帮我整理一下要点' });
    await api('POST', `/api/channels/${ch.id}/cancel`, {});
    await sleep(800);
    const msgFile = path.join(appData, 'channel-messages.json');
    const store = JSON.parse(readFileSync(msgFile, 'utf8'));
    let seeded = false;
    for (const u of Object.values(store.users || {})) {
      const arr = u.channels?.[ch.id];
      if (!arr) continue;
      arr.push({ id: 'out-md', direction: 'out', text: MD, ts: now + 1 });
      arr.push({ id: 'img-jpeg', direction: 'out', text: '[图片]', ts: now + 2, kind: 'image', url: JPEG });
      seeded = true;
    }
    writeFileSync(msgFile, JSON.stringify(store), 'utf8');
    if (!seeded) throw new Error('通道消息种子没写进去（夹具失效，下面的断言会空转）');

    await page.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.tourDone', '1');
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const skip = page.locator('button.skip:has-text("稍后设置")');
    if (await skip.count() > 0) { await skip.first().click(); await sleep(600); }

    // ══ 主对话 ══
    console.log('\n【主对话】复制此回复 / 大图复制 JPEG');
    const item = page.locator(`.cs-item[data-id="${convId}"]`);
    if (await item.count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
    await item.first().click();
    await sleep(2000);
    const ai = page.locator('.msg.assistant').last();
    await resetClipboard(page);
    await ai.locator('.msg-copy').first().click();
    await sleep(1500);
    const c1 = await readClipboard(page);
    ok(c1.plain.includes('加粗要点') && !c1.plain.includes('**') && !c1.plain.includes('| ---'), `① 纯文本不带排版记号（${JSON.stringify(c1.plain.slice(0, 40))}）`);
    ok(c1.types.includes('text/html') && c1.html.includes('<table') && (c1.html.match(/<img /g) || []).length === 2, `① 富文本带表格与两张图（类型 ${c1.types.join(',')}）`);
    ok(c1.types.includes('image/png') && c1.pngBytes > 0, `① 第一张图以 PNG 一并进剪贴板（${c1.pngBytes} 字节）`);
    await resetClipboard(page);
    await ai.locator('.img-card').nth(1).click();
    await page.waitForSelector('.lightbox-copy', { timeout: 4000 });
    await page.locator('.lightbox-copy').click();
    await sleep(1500);
    const c2 = await readClipboard(page);
    ok(c2.types.includes('image/png') && c2.pngBytes > 0, `② 大图「复制」JPEG 以 PNG 进剪贴板（类型 ${c2.types.join(',')}）`);
    await page.keyboard.press('Escape');
    await sleep(400);

    // ══ 外部通道记录页 ══
    console.log('\n【外部通道记录页】复制 / 复制图片 / 编辑并重发 / 记住并改进');
    if (await page.locator('.cs-channels').count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
    await page.locator('.cs-channels').first().click({ timeout: 30000 });
    await page.waitForSelector('.cr-input', { timeout: 10000 });
    await sleep(1500);
    const mdMsg = page.locator('.cr-thread .msg.assistant', { hasText: '加粗要点' }).last();
    await resetClipboard(page);
    await mdMsg.locator('.msg-copy').first().click();
    await sleep(1000);
    const c3 = await readClipboard(page);
    ok(c3.plain.includes('加粗要点') && !c3.plain.includes('**') && !c3.plain.includes('| ---'), `③「复制」不带排版记号（${JSON.stringify(c3.plain.slice(0, 40))}）`);
    ok(c3.types.includes('text/html') && c3.html.includes('<table'), `③「复制」同时带富文本（粘到文档里表格仍是表格）`);
    await resetClipboard(page);
    await mdMsg.click({ button: 'right' });
    await page.locator('.cr-menu-item', { hasText: '复制这条' }).click();
    await sleep(800);
    const c4 = await readClipboard(page);
    ok(c4.plain.includes('加粗要点') && !c4.plain.includes('**'), `③ 右键「复制这条」不带排版记号（${JSON.stringify(c4.plain.slice(0, 40))}）`);
    await resetClipboard(page);
    const dBefore = dialogs.length;
    await page.locator('.cr-img-copy').last().click();
    await sleep(1500);
    const c5 = await readClipboard(page);
    ok(c5.types.includes('image/png') && c5.pngBytes > 0 && dialogs.length === dBefore, `④「复制图片」JPEG 成功、以 PNG 进剪贴板（类型 ${c5.types.join(',') || '空'}；弹窗 ${dialogs.slice(dBefore).join(' / ') || '无'}）`);

    const inMsg = page.locator('.cr-thread .msg.user', { hasText: '帮我整理一下要点' }).first();
    await inMsg.click({ button: 'right' });
    await page.locator('.cr-menu-item', { hasText: '编辑并重发' }).click();
    await page.waitForSelector('.cr-edit-area', { timeout: 4000 });
    await page.locator('.cr-edit-area').fill('帮我整理一下要点 zhong');
    // 输入法选字时的回车：浏览器给的 keydown 带 isComposing（部分输入法只给 keyCode 229）——两种都不许当成重发
    await page.locator('.cr-edit-area').evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    });
    await sleep(500);
    const editOpen = async () => (await page.locator('.cr-edit-area').count()) === 1;
    ok(await editOpen(), '⑤ 输入法选字（isComposing）时按回车，编辑框还在、没被当成重发');
    if (await editOpen()) {
      await page.locator('.cr-edit-area').evaluate((el) => {
        const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'keyCode', { get: () => 229 });
        el.dispatchEvent(ev);
      });
      await sleep(500);
    }
    ok(await editOpen(), '⑤ 只给 keyCode 229 的输入法回车同样不当成重发');
    if (await editOpen()) {
      await page.locator('.cr-edit-area').evaluate((el) => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      });
      await sleep(400);
      ok(!(await editOpen()), '⑤ Esc 照常取消编辑');
    } else {
      ok(false, '⑤ Esc 照常取消编辑（编辑框已被前面的回车提前提交，无从验）');
    }

    await mdMsg.locator('[title="需改进"]').click();
    await page.waitForSelector('.msg-fb-input', { timeout: 4000 });
    await page.locator('.msg-fb-input').fill('表格要带合计行');
    await page.locator('.msg-fb-learn').click();
    await sleep(1500);
    const msgs = (await (await api('GET', `/api/channels/${ch.id}/messages`)).json()).messages || [];
    const fb = msgs.find((m) => m.id === 'out-md')?.feedback;
    ok(fb?.rating === 'down' && fb?.reason === '表格要带合计行', `⑥「记住并改进」后原因存进这条踩（${JSON.stringify(fb)}）`);
    const mems = await (await api('GET', '/api/memory')).json().catch(() => ({}));
    ok(JSON.stringify(mems).includes('表格要带合计行'), '⑥ 同时记进了长期偏好（原有行为不变）');

    // ⑤b 守卫只拦输入法、不误伤正常提交：真按回车照常重发。放最后做——重发会从这条起把后面的记录截掉重跑（会带走上面验过的回复）
    await inMsg.click({ button: 'right' });
    await page.locator('.cr-menu-item', { hasText: '编辑并重发' }).click();
    await page.waitForSelector('.cr-edit-area', { timeout: 4000 });
    await page.locator('.cr-edit-area').fill('帮我整理一下要点（改过）');
    await page.locator('.cr-edit-area').press('Enter');
    await sleep(1500);
    ok(!(await editOpen()), '⑤ 正常按回车照常重发（编辑框收起）');
    const afterResend = (await (await api('GET', `/api/channels/${ch.id}/messages`)).json()).messages || [];
    ok(afterResend.some((m) => m.direction === 'in' && m.text === '帮我整理一下要点（改过）'), '⑤ 重发出去的是改过的那句');

    const shot = path.join(artifactsDir('headless-copy-parity'), 'copy-parity-proof.png');
    await page.screenshot({ path: shot, fullPage: false });
    console.log('  现场截图：' + shot);
  } catch (e) {
    console.error('E2E 异常：', e);
    fail++; fails.push('异常中断：' + (e && e.message));
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：\n - ' + fails.join('\n - '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
