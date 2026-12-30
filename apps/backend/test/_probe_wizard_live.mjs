// 方案向导卡·活体检（用户 2026-08-17 截图定稿·多步形态）：真发一条 QA 消息，
// 断言 ①卡片出现且带 1/N 导航+编号选项 ②点选项自动推进 ③上一步能回去 ④跳过生效 ⑤✕按推荐补齐直接执行并发出「我的选择」。
// 跑法：后端在 8787 跑着（新 dist）时 `node test/_probe_wizard_live.mjs`。退出码：全过 0，失败 1，环境 2。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const token = readFileSync(path.join(homedir(), '.owlagent', 'app', '.token'), 'utf8').trim();
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
page.on('dialog', (d) => void d.accept());
await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, token);
await page.goto('http://127.0.0.1:8787', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);

// 新对话 → 发 QA 消息（明令走 steps 多步形态）
const newBtn = page.locator('button:has-text("新对话")').first();
if (await newBtn.count()) { await newBtn.click(); await page.waitForTimeout(800); }
const input = page.locator('textarea, input[type="text"]').last();
await input.fill('【QA向导卡活体检测】请调用 propose_plans 工具，用 steps 参数给我【恰好 2 步】（steps 数组里必须放 2 个元素）、每步 2~3 个极短测试选项；不要直接执行任何操作。');
await page.keyboard.press('Enter');
console.log('sent, waiting for wizard card...');

// 等卡出现（GLM 思考较慢·最多 150 秒）
const card = page.locator('.plans-card');
let appeared = false;
for (let i = 0; i < 75; i++) {
  await page.waitForTimeout(2000);
  if (await card.count() > 0) { appeared = true; break; }
}
ok(appeared, '方案向导卡出现（.plans-card）');
// 位置断言（用户 2026-08-17「选项卡放到输出框最下面」）：卡必须在回复正文（.md）之下
if (appeared) {
  const cardBox = await page.locator('.plans-card').first().boundingBox();
  const mdBox = await page.locator('.bubble.ai .md').last().boundingBox();
  ok(!!cardBox && !!mdBox && cardBox.y > mdBox.y, `方案卡在回复正文之下（卡 y=${Math.round(cardBox?.y || 0)} > 正文 y=${Math.round(mdBox?.y || 0)}）`);
}
// 主题断言（2026-08-17「系统默认主题从深色改为浅色」）：无记忆的全新浏览器默认浅色
const themeAttr = await page.evaluate(() => document.documentElement.dataset.theme || '(dark-缺省)');
// 注：本探针浏览器全新无 localStorage 主题记忆 → 默认应给浅色
ok(themeAttr === 'light', `全新浏览器默认浅色主题（实际：${themeAttr}）`);
if (!appeared) {
  await page.screenshot({ path: 'test/_wizard-probe.png' });
  await browser.close();
  console.log(`结果：通过 ${pass} · 失败 ${fail}`);
  process.exit(2);
}

// ①结构断言：导航 + 编号 + 自定义 + 跳过 + ✕
const navText = (await page.locator('.wiz-of').first().textContent()) || '';
ok(/\d+\s*\/\s*\d+/.test(navText), `头部有「n / N」步数导航（实际：${navText.trim()}）`);
const total = Number((navText.match(/\/\s*(\d+)/) || [0, 1])[1]);
ok(await page.locator('.wiz-num').count() >= 2, '选项带编号圆片（1/2/3…）');
ok(await page.locator('.plans-custom input').count() === 1, '自定义输入框在');
ok(await page.locator('.wiz-skip').count() === 1, '「跳过」按钮在');
ok(await page.locator('.wiz-x').count() === 1, '「✕」按推荐执行按钮在');
ok(await page.locator('.wiz-timer').count() === 1, '倒计时进度条在（真走秒）');
const hint0 = (await page.locator('.wiz-hint').first().textContent()) || '';
ok(/还剩 \d+ 秒/.test(hint0), `倒计时文案真走秒（${hint0.trim()}）`);
await page.waitForTimeout(2100);
const hint1 = (await page.locator('.wiz-hint').first().textContent()) || '';
ok(hint1 !== hint0 && /还剩 \d+ 秒/.test(hint1), `秒数真的在变（${hint0.trim().slice(0, 12)} → ${hint1.trim().slice(0, 12)}）`);
if (total <= 1) ok(await page.locator('.wiz-nav').count() === 0, '单步不显示翻步导航');
console.log(' steps total =', total);

// ①b 自定义输入（按卡独立草稿·2026-08-17 改 :value/@input 后的活体验证）：打字→按我的来→当前步登记自定义答案
await page.locator('.plans-custom input').first().fill('自定义验收一句');
await page.locator('.plans-custom button:not(.wiz-skip)').first().click();
await page.waitForTimeout(500);
if (total >= 2) {
  // 多步：答完第 1 步应推进到第 2 步，且 chip 带自定义答案
  const navC = (await page.locator('.wiz-of').first().textContent()) || '';
  ok(/2\s*\//.test(navC), `自定义提交后推进到第 2 步（实际：${navC.trim()}）`);
  const chipTxt = (await page.locator('.wiz-chip').first().textContent()) || '';
  ok(chipTxt.includes('自定义'), `chip 带自定义答案（${chipTxt.trim().slice(0, 30)}）`);
  ok(await page.locator('.plans-custom input').first().inputValue() === '', '提交后输入框已清空');
  // 回第 1 步准备后续「点选项」流程
  await page.locator('.wiz-chip').first().click();
  await page.waitForTimeout(400);
  // 清掉自定义答案，改回点选项路径：直接点第一个选项覆盖
} else {
  ok(await page.locator('.plans-done').count() === 1, '单步自定义提交后直接汇总执行');
}

// ②点第一个选项 → 自动推进（多步）或直接完成（单步若已被自定义收尾则跳过点选）
const cardStill = await page.locator('.plans-card').count() > 0;
if (cardStill) await page.locator('.plans-item').first().click();
await page.waitForTimeout(600);
if (total >= 2) {
  const nav2 = (await page.locator('.wiz-of').first().textContent()) || '';
  ok(/2\s*\//.test(nav2), `点选后自动推进到第 2 步（实际：${nav2.trim()}）`);
  // 已答步骤回执 chip：第 2 步能看到第 1 步选了啥、点 chip 跳回
  ok(await page.locator('.wiz-chip').count() >= 1, '推进后已答步骤成 chip 可见');
  await page.locator('.wiz-chip').first().click();
  await page.waitForTimeout(400);
  const navChip = (await page.locator('.wiz-of').first().textContent()) || '';
  ok(/1\s*\//.test(navChip), `点 chip 跳回第 1 步（实际：${navChip.trim()}）`);
  ok(await page.locator('.wiz-check').count() >= 1, '跳回后第 1 步已选答案仍带 ✓');
  // ③上一步箭头也好使（第 2 步 → 第 1 步）：先 › 回第 2 步再用 ‹ 回来
  await page.locator('.wiz-nav button').last().click();
  await page.waitForTimeout(300);
  await page.locator('.wiz-nav button').first().click();
  await page.waitForTimeout(300);
  const navBack = (await page.locator('.wiz-of').first().textContent()) || '';
  ok(/1\s*\//.test(navBack), `‹ 上一步回到第 1 步（实际：${navBack.trim()}）`);
  // ④跳过：回第 2 步并跳过它 → 全部答完 → 自动执行
  await page.locator('.wiz-nav button').last().click();
  await page.waitForTimeout(300);
  await page.locator('.wiz-skip').click();
  await page.waitForTimeout(800);
  ok(await page.locator('.plans-done').count() === 1, '答完全部步骤 → 自动汇总执行（出现已选完态）');
} else {
  ok(await page.locator('.plans-done').count() === 1, '单步点选后直接汇总执行（出现已选完态）');
}
const doneText = (await page.locator('.plans-done').first().textContent()) || '';
ok(doneText.includes('✓'), `已选完态展示选择汇总（${doneText.trim().slice(0, 60)}…）`);
// ⑤「我的选择」消息真发出去了
await page.waitForTimeout(1200);
const sent = await page.locator('text=我的选择：').count();
ok(sent >= 1, '「我的选择：…请直接按这些执行」消息已发出');

// ⑥落库回归（2026-08-17 真机崩根因：老代码存盘按老字段 .items map，向导形态一存就崩、steps 被掐）：
//   直接读浏览器 IndexedDB（owlagent/kv·前端权威本地库），断言方案卡带全 steps+done；再刷新确认零 pageerror。
//   落盘是异步的（saveConversations 写 idb 有先后）——轮询等几秒再判，别抢跑误报。
const readIdb = () => page.evaluate(() => new Promise((resolve) => {
  const req = indexedDB.open('owlagent');
  req.onsuccess = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains('kv')) { resolve(null); return; }
    const q = db.transaction('kv', 'readonly').objectStore('kv').getAll();
    q.onsuccess = () => {
      let hit = null;
      for (const v of q.result) {
        if (!Array.isArray(v)) continue;
        for (const c of v) {
          for (const m of (c && c.messages) || []) {
            const p = m && m.plans;
            if (p && Array.isArray(p.steps) && p.steps.length >= 2 && p.done) {
              hit = { steps: p.steps.length, done: String(p.done).slice(0, 40) };
            }
          }
        }
      }
      resolve(hit);
    };
    q.onerror = () => resolve(null);
  };
  req.onerror = () => resolve(null);
}));
let idbHit = null;
for (let i = 0; i < 10 && !idbHit; i++) {
  idbHit = await readIdb();
  if (!idbHit) await page.waitForTimeout(1000);
}
ok(!!idbHit, `落库的方案卡带全 steps+done（序列化没崩没掐字段）${idbHit ? `：${idbHit.steps} 步·${idbHit.done}…` : ''}`);
let pageErrors = 0;
page.on('pageerror', () => { pageErrors++; });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
ok(pageErrors === 0, `刷新后零 pageerror（实际 ${pageErrors} 个）`);

await page.screenshot({ path: 'test/_wizard-probe.png' });
await browser.close();
console.log(`结果：通过 ${pass} · 失败 ${fail}`);
if (fails.length) console.log('失败项：', fails.join(' / '));
process.exit(fail ? 1 : 0);
