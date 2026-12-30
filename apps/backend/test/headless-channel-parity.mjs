// 外部通道对话窗口·与主对话同款能力 无头浏览器亲验（稳定版：API 层 + 基础 UI 断言·无右键交互）
// 验：停止生成/排队/重跑/编辑重发 API 层 + 任务工作台/图片查看器/反馈/附件/语音/停止键 UI 层。
// 跑法：node test/_run-rpa-isolated.mjs headless-channel-parity.mjs 。退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const APP_DATA = process.env.OWLAGENT_APP_DATA || '';
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };

  // ① 建钉钉通道
  const cr = await (await fetch(BASE + '/api/channels', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ platform: 'dingtalk', name: '验收钉钉通道', credentials: { client_id: 'x', client_secret: 'y' } }),
  })).json();
  const ch = cr.channel || cr;
  ok(ch?.id, '钉钉通道已创建');

  // ② SSE 端点
  const ac = new AbortController();
  const sseResp = await fetch(BASE + `/api/channels/${ch.id}/stream`, { headers: auth, signal: ac.signal });
  ok(sseResp.status === 200 && (sseResp.headers.get('content-type') || '').includes('text/event-stream'), 'SSE 端点 200 text/event-stream');
  ac.abort();

  // ③ cancel 幂等
  const c0 = await (await fetch(BASE + `/api/channels/${ch.id}/cancel`, { method: 'POST', headers: auth, body: '{}' })).json();
  ok(c0.ok === true && c0.stopped === false, 'cancel 幂等（没在跑 → ok·stopped:false）');

  // ④ 种子：reply → cancel → in + 「已停止生成」out
  const rp = await (await fetch(BASE + `/api/channels/${ch.id}/reply`, { method: 'POST', headers: auth, body: JSON.stringify({ text: '你好，帮我看看这份资料' }) })).json();
  ok(rp.ok === true, 'reply ok');
  await sleep(1200);
  const c1 = await (await fetch(BASE + `/api/channels/${ch.id}/cancel`, { method: 'POST', headers: auth, body: '{}' })).json();
  ok(c1.ok === true && c1.stopped === true, '★ cancel 真停到在跑的生成');
  await sleep(2500);
  const msgs1 = (await (await fetch(BASE + `/api/channels/${ch.id}/messages`, { headers: auth })).json()).messages;
  ok(msgs1.some((m) => m.direction === 'in' && m.text.includes('你好，帮我看看这份资料')), 'in 记录已落');
  // ★T147 停止文案分层：这条走网页 cancel → 必须命中「后台」那一态，且附「再发一遍就继续」的下一步。
  ok(
    msgs1.some((m) => m.direction === 'out' && /（(你这边|后台)已停止生成，再发一遍就继续/.test(m.text)),
    '★ 停止后 out 落分层停止文案（含来源 + 下一步）',
  );

  // ④b 种子富化：codingPlan + sources + 图片卡
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3PUQkAIBTAwNfTKoY2giH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYBFONxpfZCJKUAAAAASUVORK5CYII=';
  const msgFile = path.join(APP_DATA, 'channel-messages.json');
  const md = JSON.parse(readFileSync(msgFile, 'utf8'));
  for (const u of Object.values(md.users || {})) {
    const arr = u.channels?.[ch.id];
    if (!arr) continue;
    const outM = arr.find((m) => m.direction === 'out');
    if (outM) {
      outM.envelope = {
        statuses: ['正在检索资料', '正在写大纲', '正在生成文档'],
        toolCalls: [{ name: 'web_search', args: '品牌 案例', summary: '找到 8 条相关资料' }, { name: 'make_document', summary: '出了 Word 文档' }],
        skills: [{ name: '品牌审查' }],
        sources: [{ source: 'mem', ref: '用户关注AI行业趋势', score: 7.2 }, { source: 'skill', ref: '行业分析' }],
        codingPlan: { kind: 'office', steps: [
          { text: '联网搜集 AI 行业最新动态', status: 'done', note: '搜集到 12 条' },
          { text: '撰写分析报告', status: 'done', note: '归纳为 5 大趋势' },
        ] },
      };
    }
    arr.push({ id: 'img-1', direction: 'out', text: '[图片]', ts: Date.now() + 2, kind: 'image', url: PNG });
    arr.push({ id: 'img-2', direction: 'out', text: '[图片]', ts: Date.now() + 3, kind: 'image', url: PNG });
  }
  writeFileSync(msgFile, JSON.stringify(md), 'utf8');
  ok(true, '种子富化完成（codingPlan+sources+图片卡）');

  // ⑤ UI 亲验
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    window.localStorage.setItem('owlagent.tourDone', '1');
    window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    window.localStorage.setItem('owlagent.voiceInput', '1');
  }, token);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  await page.locator('.stage .composer-input').first().fill('进入对话页');
  await page.locator('.stage .composer-input').first().press('Enter');
  await sleep(2000);
  if (await page.locator('.cs-handle').count()) await page.locator('.cs-handle').first().click();
  await page.locator('.cs-channels').first().click({ timeout: 30000 });
  await page.waitForSelector('.cr-input', { timeout: 10000 });
  ok(true, '外部通道记录视图已打开');

  // 基础 UI
  ok(await page.locator('.cr-attach-btn').isVisible(), '★ 📎 附件按钮可见');
  ok((await page.locator('.cr-mic-btn').isVisible()), '★ 🎤 语音输入按钮可见');
  ok((await page.locator('.cr-scroll-nav').count()) === 0, '滚动导航隐藏（内容一屏放得下）');

  // 任务工作台
  await page.waitForSelector('.cr-wb-fab', { timeout: 30000 });
  ok(true, '★ 任务工作台入口出现');
  await page.locator('.cr-wb-fab').click();
  await page.waitForSelector('.cr-wb-panel', { timeout: 4000 });
  // 阶段记录和工具调用平时收起，只露条数。先核对收起时的条数，再逐个点开看明细
  const fold = (name) => page.locator('.cr-wb-panel .cr-wb-task details.cr-history', { has: page.locator('summary', { hasText: name }) }).first();
  ok((await fold('阶段记录').locator('summary').innerText()).includes('3 条'), '工作台：阶段记录收起时写明 3 条');
  ok((await fold('工具调用').locator('summary').innerText()).includes('2 次'), '工作台：工具调用收起时写明 2 次');
  for (const name of ['阶段记录', '工具调用']) {
    if (!(await fold(name).evaluate((el) => el.open))) await fold(name).locator('summary').click();
  }
  const wbText = await page.locator('.cr-wb-panel').innerText();
  const stages = ['正在检索资料', '正在写大纲', '正在生成文档'].map((t) => wbText.indexOf(t));
  ok(stages.every((at, i) => at >= 0 && (i === 0 || at > stages[i - 1])), '★ 工作台：阶段时间线（三条都在，先后不乱）');
  ok(wbText.includes('联网搜索') || wbText.includes('生成文档'), '★ 工作台：工具轨迹（2026-09-04 改盯中文名——工作台 8-30 起与主对话同一 toolLabel 真源渲染）');
  ok(wbText.includes('品牌审查'), '★ 工作台：技能徽章');
  await page.locator('.cr-wb-x').click();
  ok((await page.locator('.cr-wb-panel').count()) === 0, '工作台可关闭');

  // 图片查看器
  await page.locator('.cr-thread img.cr-img').first().click();
  await page.waitForSelector('.lightbox', { timeout: 4000 });
  ok(true, '★ 图片灯箱打开');
  ok(await page.locator('.lightbox-nav.next').isVisible(), '★ ←→ 翻页钮');
  await page.locator('.lightbox-nav.next').click();
  await sleep(300);
  await page.locator('.lightbox-all').click();
  await page.waitForSelector('.gallery-panel', { timeout: 4000 });
  const galCount = await page.locator('.gallery-cell').count();
  ok(galCount >= 2, `★ 缩略图墙打开（${galCount} 张）`);
  await page.locator('.gal-btn', { hasText: '关闭' }).last().click();
  await page.locator('.lightbox-close').click();
  await sleep(300);

  // 反馈
  await page.locator('.cr-thread .msg.assistant [title="需改进"]').last().click();
  await page.waitForSelector('.msg-fb-reason', { timeout: 4000 });
  ok(true, '★ 点踩展开原因输入框');
  await page.locator('.msg-fb-input').fill('篇幅太短');
  ok(await page.locator('.msg-fb-learn').isVisible(), '★ 「记住并改进」按钮出现');
  await page.locator('.msg-fb-done').click();
  await sleep(800);
  const fbMsgs = (await (await fetch(BASE + `/api/channels/${ch.id}/messages`, { headers: auth })).json()).messages;
  const fbHit = fbMsgs.find((m) => m.feedback?.rating === 'down');
  ok(!!fbHit && (fbHit.feedback.reason || '').includes('篇幅太短'), '★ 反馈+原因持久化');

  // 发送 → 停止键 → 点停
  await page.locator('.cr-input-box').fill('再发一条测停止键');
  await page.locator('.cr-send:not(.stop)').click();
  await page.waitForSelector('.cr-send.stop', { timeout: 30000 });
  ok(true, '★ 生成中发送位变身停止键');
  await page.locator('.cr-send.stop').click();
  await sleep(2500);
  const stoppedCount = await page.locator('.cr-thread .msg.assistant', { hasText: '已停止生成' }).count();
  ok(stoppedCount >= 1, `★ 点停后「已停止生成」可见（${stoppedCount} 条）`);

  // 深色截图
  const shotDir = process.env.OWL_TEST_ARTIFACTS || path.dirname(fileURLToPath(import.meta.url)); // 截图落隔离目录，不改仓库里的图
  await page.screenshot({ path: path.join(shotDir, '_channel-parity-light.png') });
  await page.evaluate(() => window.localStorage.setItem('owlagent.theme', 'dark'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2500);
  if (!(await page.locator('.cs-channels').count())) {
    if (await page.locator('.stage .composer-input').count()) {
      await page.locator('.stage .composer-input').first().fill('深色截图');
      await page.locator('.stage .composer-input').first().press('Enter');
      await sleep(2000);
    }
    if (await page.locator('.cs-handle').count()) await page.locator('.cs-handle').first().click();
  }
  await page.locator('.cs-channels').first().click({ timeout: 10000 });
  await page.waitForSelector('.cr-input', { timeout: 10000 });
  await page.screenshot({ path: path.join(shotDir, '_channel-parity-dark.png') });

  await browser.close();
  console.log(`\n结果：通过 ${pass} · 失败 ${fail}`);
  if (fails.length) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}

main().catch((e) => { console.error('环境失败：', e); process.exit(2); });
