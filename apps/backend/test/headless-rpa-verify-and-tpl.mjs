// 2026-08-18 RPA 双新功能·无头浏览器亲验（用户「我自己验收」规则）：
// 1) 运行账「待核对」批量处置：跑一个会产生待核对步骤的流程 → 历史区出现「✓ 全部确认（N）」→
//    点确认 → 回执「已确认 N 条」+ 步骤变「已核对」+ 出现「↩ 全部退回重核」→ 点退回 → 回到「待核对」。
// 2) 销售模板扩容：模板列表出现「竞品价格采集」（出 Excel 版）与「客户资料归档」→ 点开预览步骤齐全 →
//    一键实例化成草稿成功 → 删除清理。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-verify-and-tpl.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
// 一定读得到的文件：本仓库的 README。按本文件的位置算，换机器、换系统都在
const README = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'README.md').replaceAll('\\', '/');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function openRpaPanel(page) {
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('[data-command=rpa]').click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
}

async function main() {
  const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('dialog', (d) => void d.accept());
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);
  const auth = (body) => ({ method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

  // ══ 功能 1：运行账「待核对」批量处置 ══
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const VNAME = '待核对验收' + String(Date.now()).slice(-6);
  // 造一个会出「待核对」的流程：读一个一定读得到的文件，但成功条件故意对不上 → pending_check（诚实标记）
  const created = await page.evaluate(async ([name, readme]) => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({
      name, status: 'draft', risk_level: 'low', version: 1, variables: {}, steps: [
        { id: 's1', kind: 'file.read', risk: 'low', params: { path: readme }, success_check: { contains: 'ZZZ绝不出现的字串' }, on_error: 'skip' },
        { id: 's2', kind: 'file.read', risk: 'low', params: { path: readme }, success_check: { contains: 'ZZZ绝不出现的字串2' }, on_error: 'skip' },
      ],
    }) });
    const j = await r.json();
    const run = await fetch('/api/rpa/flows/' + j.flow.id + '/run', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: '{}' });
    return { id: j.flow.id, run: await run.json() };
  }, [VNAME, README]);
  ok(created.id, '验收流程已创建');
  ok(created.run?.ok && created.run.run?.unverified === 2, `真跑一次产生 2 条待核对（unverified=${created.run?.run?.unverified}）`);

  await openRpaPanel(page);
  const card = page.locator(`.flow-card:has-text("${VNAME}")`).first();
  await card.waitFor({ timeout: 30000 });
  await card.locator('button:has-text("历史")').first().click();
  await page.waitForSelector('.runs-box .run-line', { timeout: 30000 });
  const btnConfirm = page.locator('.runs-box button.verify-all');
  ok(await btnConfirm.count() === 1 && (await btnConfirm.innerText()).includes('2'), `待核对时出现「全部确认（2）」按钮（现=${await btnConfirm.innerText().catch(() => '无')}）`);
  // 点开逐步账 → 两行「待核对」
  await page.locator('.runs-box .run-line').first().click();
  await page.waitForTimeout(300);
  ok(await page.locator('.runs-box .step-st.pending_check').count() === 2, '逐步账里 2 步标「待核对」');
  // 全部确认 → 回执 + 状态翻转 + 退回按钮出现
  await btnConfirm.click();
  await page.waitForSelector('.toast-pill.ok', { timeout: 30000 });
  const toast1 = (await page.locator('.toast-pill.ok').innerText()).trim();
  ok(/已确认\s*2\s*条/.test(toast1), `点完出一条中文汇总回执（现=${toast1}）`);
  // 确认后状态翻转等后端真落账（轮询替代固定睡——本轮起把这里偶发的红钉死）
  const pollCount = async (sel, want, ms = 8000) => {
    const t0 = Date.now();
    while ((await page.locator(sel).count()) !== want) {
      if (Date.now() - t0 > ms) return false;
      await page.waitForTimeout(250);
    }
    return true;
  };
  ok(await pollCount('.runs-box .step-st.verified', 2), '两步变「已核对」');
  ok(await pollCount('.runs-box .step-st.pending_check', 0), '不再有待核对行');
  const btnReset = page.locator('.runs-box button.verify-reset');
  ok(await pollCount('.runs-box button.verify-reset', 1) && (await btnReset.innerText()).includes('2'), '出现「全部退回重核（2）」按钮');
  const badge = (await page.locator('.runs-box .run-line .badge').first().innerText()).trim();
  ok(badge.includes('已核对'), `运行账徽章露出已核对（现=${badge}）`);
  // 全部退回重核 → 回到逐条核对
  await btnReset.click();
  await page.waitForSelector('.runs-box .step-st.pending_check', { timeout: 30000 });
  ok(await page.locator('.runs-box .step-st.pending_check').count() === 2, '退回后回到 2 步「待核对」');
  ok(await page.locator('.runs-box button.verify-all').count() === 1, '「全部确认」按钮重新出现');
  // 确认掉之后没有待核对项 → 按钮隐藏（按钮只在存在待核对项时出现）
  await page.locator('.runs-box button.verify-all').click();
  await page.waitForSelector('.runs-box .step-st.verified', { timeout: 30000 });
  await page.waitForTimeout(300);
  ok(await page.locator('.runs-box button.verify-all').count() === 0, '全核对完「全部确认」按钮隐藏');
  // 清理：清历史 + 删流程
  const cleaned = await page.evaluate(async (id) => {
    const t = localStorage.getItem('owlagent.token');
    await fetch('/api/rpa/flows/' + id + '/runs', { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
    const r = await fetch('/api/rpa/flows/' + id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
    return r.ok;
  }, created.id);
  ok(cleaned, '验收流程与运行历史已清理');

  // ══ 续跑被拦下：断点还在，流程卡上还是「继续执行」，并写明这次为什么没跑起来 ══
  const RNAME = '续跑被拦验收' + String(Date.now()).slice(-6);
  const refused = await page.evaluate(async (name) => {
    const t = localStorage.getItem('owlagent.token');
    const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    const step = (id, kind, params) => ({ id, kind, risk: 'low', params, success_check: { not_empty: true }, on_error: 'abort' });
    const make = (n, steps) => post('/api/rpa/flows', { name: n, status: 'draft', risk_level: 'low', version: 1, variables: {}, steps });
    const sub = await make(name + '的子流程', [step('s1', 'approval.request', {}), step('s2', 'wait.timeout', { seconds: 0.1 })]);
    const made = await make(name, [step('s1', 'subprocess.call', { flow: name + '的子流程' })]);
    const url = '/api/rpa/flows/' + made.flow.id + '/run';
    const first = (await post(url, {})).run?.status;
    await post('/api/rpa/flows/' + sub.flow.id + '/archive', {});
    return { id: made.flow.id, sub: sub.flow.id, first, error: (await post(url, { resume: true })).error || '' };
  }, RNAME);
  ok(refused.first === 'waiting' && refused.error.includes('归档'), `前提：停在子流程的审批，子流程归档后续跑被拦下（${refused.first}·${refused.error.slice(0, 30)}）`);

  // ══ 功能 2：销售场景模板扩容 ══
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await openRpaPanel(page);
  const refusedCard = page.locator(`[data-testid="flow-card-${RNAME}"]`);
  await refusedCard.waitFor({ timeout: 30000 });
  ok(await refusedCard.locator('button:has-text("继续执行")').count() === 1, '流程卡上还是「继续执行」，没有变成从头「执行」');
  ok((await refusedCard.locator(`[data-testid="rpa-refused-${RNAME}"]`).innerText().catch(() => '')).includes('归档'), '流程卡上写明上次继续没跑起来的原因');
  await page.evaluate(async (ids) => {
    const h = { Authorization: 'Bearer ' + localStorage.getItem('owlagent.token') };
    for (const id of ids) {
      await fetch('/api/rpa/flows/' + id + '/runs', { method: 'DELETE', headers: h });
      await fetch('/api/rpa/flows/' + id, { method: 'DELETE', headers: h });
    }
  }, [refused.id, refused.sub]);
  await page.locator('button:has-text("从模板创建")').first().click();
  await page.waitForSelector('.tpl-card', { timeout: 30000 });
  ok(await page.locator('.tpl-card:has-text("竞品价格采集")').count() === 1, '模板列表出现「竞品价格采集」');
  ok(await page.locator('.tpl-card:has-text("客户资料归档")').count() === 1, '模板列表出现「客户资料归档」');
  // 点开竞品价格采集 → 步骤预览齐全（4 步·OA-20260819-05：显示中文名，内部 kind 收进「高级信息」折叠）
  await page.locator('.tpl-card:has-text("竞品价格采集")').first().click();
  // 步骤预览是点卡后异步拉模板详情再渲染的——等选择器出现再数，不用定长 sleep 赌机器快慢
  await page.waitForSelector('[data-testid="tpl-step-0"]', { timeout: 30000 });
  const stepLines = page.locator('.tpl-step-line');
  const n1 = await stepLines.count();
  const labels1 = (await stepLines.allInnerTexts()).join(' ');
  ok(n1 === 4 && labels1.includes('循环（逐项）') && labels1.includes('打开网页并读正文')
    && labels1.includes('AI 生成内容') && labels1.includes('生成文档'), `竞品采集步骤预览中文名齐全（${n1} 步：${labels1.slice(0, 120)}…）`);
  ok(!labels1.includes('loop.forEach'), '★ 默认视图不再裸奔内部 kind（loop.forEach 不出现）');
  // 内部 kind 收进可展开的「高级信息」：点开第 1 步 → kind 可查
  await page.locator('[data-testid="tpl-step-adv-0"]').click();
  await page.waitForSelector('[data-testid="tpl-step-kind-0"]', { timeout: 4000 });
  ok((await page.locator('[data-testid="tpl-step-kind-0"]').innerText()).includes('loop.forEach'), '「高级信息」展开后内部 kind 可查');
  // 风险摘要一行：将访问站点（默认清单去重域名）· 会生成 Excel · 调用 AI 模型
  const risk = await page.locator('[data-testid="tpl-risk-summary"]').innerText();
  ok(risk.includes('www.jd.com') && risk.includes('www.tmall.com') && risk.includes('Excel') && risk.includes('AI 模型'), `风险摘要聚合正确（现=${risk}）`);
  // 默认值预填（list 变量是多行文本框·完整值可见 + 项数统计）
  const listTa = page.locator('[data-testid="tpl-var-competitor_urls"]');
  ok(await listTa.count() === 1 && (await listTa.evaluate((el) => el.tagName)) === 'TEXTAREA', 'list 变量渲染为多行文本框');
  const defVal = await listTa.inputValue();
  ok(defVal.includes('jd.com') && defVal.includes('tmall.com'), `list 变量默认值完整预填（现=${defVal}）`);
  ok((await page.locator('[data-testid="tpl-var-meta-competitor_urls"]').innerText()).includes('2 项'), '项数统计如实（共 2 项）');
  // 逐项网址校验：语法/协议/重复/疑似内网——错误点名第 N 项
  await listTa.fill(['https://www.jd.com', 'ftp://x.com/a', 'not-a-url', 'https://www.jd.com', 'http://192.168.1.1/x'].join('\n'));
  await page.waitForSelector('[data-testid^="tpl-var-issue-competitor_urls-"]', { timeout: 4000 });
  const issues = (await page.locator('[data-testid^="tpl-var-issue-competitor_urls-"]').allInnerTexts()).join(' | ');
  ok(issues.includes('第 2 项') && issues.includes('http/https'), `协议错误点名第 2 项（现=${issues}）`);
  ok(issues.includes('第 3 项') && issues.includes('不是合法网址'), '语法错误点名第 3 项');
  ok(issues.includes('第 4 项') && issues.includes('重复'), '重复项点名第 4 项');
  ok(issues.includes('第 5 项') && issues.includes('内网'), '疑似内网点名第 5 项');
  // 深浅主题截图留证（gitignored·OA-20260819-05 验收证据：中文步骤名 + 高级信息折叠 + 风险摘要 + 多行网址清单 + 逐项校验）
  // 路径必走 fileURLToPath——URL.pathname 在含中文的仓库路径下是百分号编码的，直接拿去写盘会写出畸形目录（真机踩过）。
  const shotDir = process.env.OWL_TEST_ARTIFACTS || path.dirname(fileURLToPath(import.meta.url));
  await page.screenshot({ path: path.join(shotDir, '_oa05-tpl-preview-light.png') });
  // 主题在 App 启动时从 localStorage 读取——切深色必须改 localStorage 后整页重载再重开预览
  await page.evaluate(() => window.localStorage.setItem('owlagent.theme', 'dark'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await openRpaPanel(page);
  await page.locator('button:has-text("从模板创建")').first().click();
  await page.waitForSelector('.tpl-card', { timeout: 30000 });
  await page.locator('.tpl-card:has-text("竞品价格采集")').first().click();
  await page.waitForSelector('[data-testid="tpl-step-0"]', { timeout: 30000 });
  ok(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark', '深色主题真生效（data-theme=dark）');
  await page.screenshot({ path: path.join(shotDir, '_oa05-tpl-preview-dark.png') });
  ok((await page.locator('[data-testid="tpl-step-0"] .tpl-step-label').innerText()).includes('循环'), '深色主题下中文步骤名仍在');
  // 回到浅色继续后面的实例化验收
  await page.evaluate(() => window.localStorage.setItem('owlagent.theme', 'light'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await openRpaPanel(page);
  await page.locator('button:has-text("从模板创建")').first().click();
  await page.waitForSelector('.tpl-card', { timeout: 30000 });
  await page.locator('.tpl-card:has-text("竞品价格采集")').first().click();
  await page.waitForSelector('[data-testid="tpl-step-0"]', { timeout: 30000 });
  console.log(`  截图：${path.join(shotDir, '_oa05-tpl-preview-{light,dark}.png')}`);
  // 填回正常值再实例化
  await listTa.fill('https://www.jd.com, https://www.tmall.com');
  // 一键实例化成草稿
  await page.locator('button:has-text("用这个模板创建")').first().click();
  await page.waitForSelector('.toast-pill.ok', { timeout: 30000 });
  ok((await page.locator('.toast-pill.ok').innerText()).includes('草稿'), '竞品采集一键实例化成草稿');
  // 客户资料归档同样过一遍（预览 3 步·中文名 + 实例化）
  await page.locator('button:has-text("从模板创建")').first().click();
  await page.waitForSelector('.tpl-card', { timeout: 30000 });
  await page.locator('.tpl-card:has-text("客户资料归档")').first().click();
  await page.waitForSelector('[data-testid="tpl-step-0"]', { timeout: 30000 });
  const n2 = await page.locator('.tpl-step-line').count();
  const labels2 = (await page.locator('.tpl-step-line').allInnerTexts()).join(' ');
  ok(n2 === 3 && labels2.includes('深读文件夹') && labels2.includes('AI 生成内容') && labels2.includes('生成文档'), `客户归档步骤预览中文名齐全（${n2} 步）`);
  const risk2 = await page.locator('[data-testid="tpl-risk-summary"]').innerText();
  ok(risk2.includes('Word') && risk2.includes('不访问外部站点'), `客户归档风险摘要（本地文件夹不冒充网址·现=${risk2}）`);
  await page.locator('button:has-text("用这个模板创建")').first().click();
  await page.waitForTimeout(1500);
  // 清理：删掉两个实例化出来的草稿
  const nClean = await page.evaluate(async () => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows', { headers: { Authorization: 'Bearer ' + t } });
    const flows = (await r.json()).flows || [];
    let n = 0;
    for (const f of flows.filter((x) => x.name === '竞品价格采集' || x.name === '客户资料归档')) {
      await fetch('/api/rpa/flows/' + f.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
      n++;
    }
    return n;
  });
  ok(nClean >= 1, `实例化出的草稿已清理（${nClean} 个）`);

  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
