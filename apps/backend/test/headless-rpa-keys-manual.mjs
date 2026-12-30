// RPA 编排器键盘快捷键 + 生成操作说明·无头浏览器亲验（用户「我自己验收」规则：写→typecheck→build→无头真跑断言→本地提交）。
// 快捷键链路：搭 3 步→选中→Ctrl+D 变 4→Ctrl+Z 回 3→Ctrl+Y 又 4→Delete 先拒绝（还在 4）再确认（回 3）→输入框聚焦 Ctrl+D 不劫持→⌨ 弹层出现/Esc 收起。
// 操作说明：对 /api/chat/export（引擎 docgen＝对话里 make_document 出 Word 同一通道）打桩→点「生成操作说明」→
//   断言请求体含「第 1 步」与步骤中文名（步骤说明真进了文档）→下载卡出现→流程清理。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-keys-manual.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
import { artifactsDir } from './_iso-guard.mjs'; // T152：隔离守卫 + 截图统一落临时工件目录
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);
  let dialogAction = 'accept';
  page.on('dialog', (d) => void d[dialogAction]()); // Delete 的确认框：先用 dismiss 验证「不带确认删不动」，再 accept 真删
  let exportBody = '';
  await page.route('**/api/chat/export', async (route) => {
    exportBody = route.request().postData() || '';
    await route.fulfill({ status: 200, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'stubbed-docx-bytes' });
  });

  const FLOW = '快捷键验收流程' + String(Date.now()).slice(-6);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  ok((await page.locator('input[type="password"]').count()) === 0, '登录态进主界面');

  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  // 清残留：上轮中断可能留下同名前缀草稿——先删干净再开测（只删自己造的，绝不碰真实流程）
  for (const btn of await page.locator(`[data-testid^="flow-card-快捷键验收流程"] button:has-text("删除")`).all()) {
    await btn.click().catch(() => null);
    await page.waitForTimeout(700);
  }

  // ── 编排器：搭 3 步 ──
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForSelector('.pgroup', { timeout: 60000 }).catch(() => null);
  const dbl = async (txt) => { await page.locator(`.pmod:has-text("${txt}")`).first().dblclick(); await page.waitForTimeout(120); };
  await dbl('打开网页并读正文');
  await dbl('等待 N 秒');
  await dbl('点击页面元素');
  const stepCount = () => page.locator('[data-testid="rpa-builder"] .scard').count();
  ok((await stepCount()) === 3, `搭好 3 步（实际 ${await stepCount()}）`);

  // ── Ctrl+D 复制选中步（先点第 1 步标题行选中）──
  await page.locator('[data-testid="rpa-builder"] .scard').nth(0).locator('.scard-head').click();
  await page.waitForTimeout(120);
  ok(await page.locator('[data-testid="rpa-builder"] .scard.picked').count() === 1, '点标题行选中步骤（picked 高亮）');
  await page.keyboard.press('Control+d');
  await page.waitForTimeout(150);
  ok((await stepCount()) === 4, `Ctrl+D 复制选中步：3→4（实际 ${await stepCount()}）`);

  // ── Ctrl+Z 撤销 / Ctrl+Y 重做（复用既有 undo/redo 链路）──
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(150);
  ok((await stepCount()) === 3, `Ctrl+Z 撤销：4→3（实际 ${await stepCount()}）`);
  await page.keyboard.press('Control+y');
  await page.waitForTimeout(150);
  ok((await stepCount()) === 4, `Ctrl+Y 重做：3→4（实际 ${await stepCount()}）`);
  await page.keyboard.press('Control+Shift+z');
  await page.waitForTimeout(150);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(150);
  ok((await stepCount()) === 3, `Ctrl+Shift+Z 也走重做链路（先 4 再撤回 3，实际 ${await stepCount()}）`);

  // ── Delete 删选中步：先弹确认，拒绝删不动、确认才删 ──
  await page.locator('[data-testid="rpa-builder"] .scard').nth(0).locator('.scard-head').click();
  await page.waitForTimeout(120);
  dialogAction = 'dismiss';
  await page.keyboard.press('Delete');
  await page.waitForTimeout(150);
  ok((await stepCount()) === 3, `Delete 确认框点「取消」不删（仍 3，实际 ${await stepCount()}）`);
  dialogAction = 'accept';
  await page.keyboard.press('Delete');
  await page.waitForTimeout(150);
  ok((await stepCount()) === 2, `Delete 确认后删除：3→2（实际 ${await stepCount()}）`);

  // ── 输入框聚焦时 Ctrl+D 不劫持（打字优先）──
  await page.locator('[data-testid="rpa-builder"] input.in').first().click();
  await page.keyboard.type('abc');
  await page.keyboard.press('Control+d');
  await page.waitForTimeout(150);
  ok((await stepCount()) === 2, `输入框聚焦时 Ctrl+D 不劫持（仍 2，实际 ${await stepCount()}）`);
  ok(await page.locator('[data-testid="rpa-builder"]').count() === 1, '打字期间面板仍在（没被误关）');

  // ── ⌨ 快捷键小提示：点开列出全部 / Esc 收起 ──
  await page.locator('[data-testid="rpa-keys-help"]').click();
  await page.waitForTimeout(150);
  const pop = page.locator('[data-testid="rpa-keys-pop"]');
  ok(await pop.count() === 1, '⌨ 快捷键提示点开');
  const popTxt = (await pop.textContent()) || '';
  const MOD = process.platform === 'darwin' ? '⌘' : 'Ctrl\\+'; // Mac 上提示写的是 ⌘Z
  ok(new RegExp(`${MOD}Z`).test(popTxt) && new RegExp(`${MOD}D`).test(popTxt) && /Delete|⌫/.test(popTxt) && /Esc/.test(popTxt), '提示里快捷键齐全（Ctrl+Z/Ctrl+D/Delete/Esc）');
  // T56（2026-09-04）：删「先点 input.in 移焦点」——快捷键弹层开着时输入框被盖不可见会 click 死等；
  // 紧随的空白点击本身就移焦点+收弹层，行为覆盖不变。
  await page.locator('body').click({ position: { x: 20, y: 400 } }); // 点空白处（rpa-page 根）＝点外收起
  await page.waitForTimeout(150);
  ok(await page.locator('[data-testid="rpa-keys-pop"]').count() === 0, '点空白处收起快捷键提示');
  await page.locator('[data-testid="rpa-keys-help"]').click();
  await page.waitForSelector('[data-testid="rpa-keys-pop"]', { timeout: 3000 }); // T56：等弹层真重开（点没落上时 Esc 会直落面板·把面板关掉→后续全断）
  await page.waitForTimeout(150);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  const popAfter = await page.locator('[data-testid="rpa-keys-pop"]').count();
  const pageAfter = await page.locator('[data-testid="rpa-page"]').count();
  console.log('  [诊断] Esc后 pop=', popAfter, ' page=', pageAfter, ' builder=', await page.locator('[data-testid="rpa-builder"]').count());
  ok(popAfter === 0 && pageAfter === 1, 'Esc 收起快捷键提示（面板本体还在）');

  // ── 生成操作说明（流程卡 ⋯ 菜单）：对 make_document 通道打桩→下载卡出现、文本含步骤说明 ──
  // 先把三张卡展开、必填项都填上（空 url 保存会被校验拦下）
  const cards = page.locator('[data-testid="rpa-builder"] .scard');
  for (let ci = 0; ci < await cards.count(); ci++) {
    const c = cards.nth(ci);
    if (!(await c.locator('.schev.open').count())) { await c.locator('.scard-head').click(); await page.waitForTimeout(100); }
    for (const inp of await c.locator('input.in[type="text"]:visible, textarea.in:visible').all()) {
      await inp.fill('https://example.com').catch(() => null);
    }
    await page.waitForTimeout(80);
  }
  await page.locator('[data-testid="rpa-builder"] input.in').first().fill(FLOW);
  await page.locator('.builder-head button:has-text("保存为草稿")').click();
  // 保存草稿也是两趟服务端往返（POST 回来才收编排器·再拉一次清单才出卡）。原来固定睡 1800ms，
  // 并发压测下不够用（2026-09-05 实测 6 路并发挂在本条的后续前置上）。改成等两件真事。
  try {
    await page.waitForSelector('[data-testid="rpa-builder"]', { state: 'detached', timeout: 30000 });
    await page.waitForSelector(`.flow-card:has-text("${FLOW}")`, { timeout: 30000 });
  } catch { /* 等不到交下面的断言逐条报 */ }
  ok((await page.locator('[data-testid="rpa-builder"]').count()) === 0, '保存成草稿后编排器收起回列表');
  const card = page.locator(`.flow-card:has-text("${FLOW}")`).first();
  if (!(await card.count())) { ok(false, '草稿流程卡出现（生成说明的前置）'); }
  else {
    await card.locator('button[title="更多操作"]').click();
    await page.waitForTimeout(200);
    await page.locator('[data-testid="rpa-flow-manual"]').first().click();
    // 同上：生成说明要走一趟文档通道，固定睡 800ms 在并发下不够用。
    try { await page.waitForSelector('[data-testid="rpa-manual-card"]', { timeout: 30000 }); } catch { /* 交断言报 */ }
    ok((await page.locator('[data-testid="rpa-manual-card"]').count()) === 1, '操作说明下载卡出现');
    const dl = await page.locator('[data-testid="rpa-manual-dl"]').textContent();
    ok(/操作说明\.docx$/.test((dl || '').trim()), `下载卡是 Word 文件（${(dl || '').trim()}）`);
    ok(exportBody.includes('第 1 步') && exportBody.includes('打开网页并读正文'), '请求体含逐步骤说明（第 1 步·模块中文名都进文档）');
    ok(exportBody.includes('给操作的人看') && exportBody.includes('不是给机器执行的流程文件'), '文档开头讲清「给人看的说明、不是给机器跑的流程」');
    ok(exportBody.includes('在哪做') && exportBody.includes('注意什么'), '每步三要素齐（做什么·在哪做·注意什么）');
    // 清理：关下载卡 → 删除草稿流程
    await page.locator('[data-testid="rpa-manual-card"] .sclose').click();
    await card.locator('button:has-text("删除")').first().click();
    // 删除是两趟服务端往返（DELETE 回来再拉一次清单才重排），固定睡 900ms 在并行门禁下不够用
    // （2026-09-05 并行门禁实测就挂在这一条）。改成等卡真从列表消失，等不到交下面的断言报。
    try { await page.waitForSelector(`.flow-card:has-text("${FLOW}")`, { state: 'detached', timeout: 60000 }); } catch { /* 交断言报 */ }
    ok((await page.locator(`.flow-card:has-text("${FLOW}")`).count()) === 0, '验收流程已清理');
  }

  const shot = path.join(artifactsDir('headless-rpa-keys-manual'), '_rpa-keys-manual-proof.png');
  await page.screenshot({ path: shot });
  console.log('  [截图] ' + shot); // 打绝对路径：证据图挪出工作树也一眼找得到
  await browser.close();
  const total = pass + fail;
  console.log(`\n结果：${pass}/${total} 过，${fail} 败`);
  if (fails.length) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
}

main().catch((e) => { console.error('环境失败：', e); process.exit(2); });
