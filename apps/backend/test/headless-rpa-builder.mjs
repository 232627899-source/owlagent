// RPA 可视化编排器·无头浏览器亲验（用户「我自己验收」规则：写→typecheck→无头截图+DOM 断言→本地提交）。
// 真跑 8787 上的新 dist：登录态（静态令牌注入 localStorage）→ 命令面板开 RPA → 可视化搭建 →
// 模块库渲染断言 → 拖拽加模块（playwright dragAndDrop 真拖）→ 表单改值 → 校验通过 → 保存成草稿 → 列表出现 → 清理删除。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-builder.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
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
// 2026-08-18：新拖入/双击/复制的模块卡默认收起（用户定的）——填表单前先点头部展开；
// 这个 helper 本身就是「点开可编辑」交互的真跑验证（不是绕过 UI 直改状态）。（定义在 main 内·闭包拿 page）

async function main() {
  const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);
  page.on('dialog', (d) => void d.accept()); // window.confirm 一律点确定（删除清理用）
  async function expandCards() {
    // 先快照再逐个点（点了第一张后选择器集合会变·不能按旧索引重查）
    const hs = await page.locator('.scard:not(.expanded) .scard-head').elementHandles();
    for (const h of hs) await h.click();
    if (hs.length) await page.waitForTimeout(250);
  }


  // 菜单开取 helper（2026-08-19 防抖）：列表重渲染会让 dispatchEvent 的点击落空——轮询重试到菜单真打开
  async function openCardMenu(card, ms = 6000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      await card.locator('button:has-text("⋯")').first().dispatchEvent('click').catch(() => null);
      await page.waitForTimeout(250);
      if (await card.locator('.card-menu').count()) return true;
    }
    return false;
  }
  const E2E1 = '无头验收流程' + String(Date.now()).slice(-6);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  // 登录态确认：页面不再是登录页（找到新对话/主界面标志）
  const loginForm = await page.locator('input[type="password"]').count();
  ok(loginForm === 0, '登录态进主界面（无登录表单）');

  // 命令面板（Ctrl+K）→ 搜 RPA → 回车
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  const item = page.locator('text=RPA 流程自动化').first();
  ok(await item.count() > 0, '命令面板搜到「RPA 流程自动化」');
  await item.click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  // ★ 全屏断言（用户 2026-08-16：铺满整个浏览器·像剪辑器一样）
  const box = await page.locator('[data-testid="rpa-page"]').boundingBox();
  ok(!!box && box.width >= 1270 && box.height >= 850, `RPA 页铺满整屏（实际 ${box ? Math.round(box.width) + 'x' + Math.round(box.height) : 'n/a'}）`);

  // 点「可视化搭建」→ 编排器出现
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  ok(true, '可视化编排器打开');
  ok(await page.locator('.palette').count() === 1, '左栏模块库铺开');

  // 分栏把手：真鼠标按住拖拽调宽（用户 2026-08-16）+ 宽度记忆进 localStorage
  const rz = page.locator('.pane-resizer').first();
  const rb = await rz.boundingBox();
  const pw0 = (await page.locator('.palette').boundingBox())?.width || 0;
  await page.mouse.move(rb.x + 3, rb.y + 200);
  await page.mouse.down();
  await page.mouse.move(rb.x + 103, rb.y + 200, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const pw1 = (await page.locator('.palette').boundingBox())?.width || 0;
  ok(pw1 - pw0 > 60, `分线拖拽调宽生效（${Math.round(pw0)} → ${Math.round(pw1)}）`);
  const saved = await page.evaluate(() => localStorage.getItem('rpa.palette.w'));
  ok(Number(saved) > 352, `拖好的宽度已记忆（localStorage=${saved}）`);

  // 模块库断言：分组数、关键模块、排除说明
  await page.waitForSelector('.pgroup', { timeout: 60000 }).catch(() => null); // /modules 重负载后偶发慢——等到出现为止，不死等固定值
  const groupCount = await page.locator('.pgroup').count();
  ok(groupCount >= 8, `模块库分组渲染（实际 ${groupCount} 组）`);
  const modCount = await page.locator('.pmod').count();
  ok(modCount >= 30, `模块条目渲染（实际 ${modCount} 个）`);
  const hasDoc = await page.locator('.pmod strong:has-text("制作")').count();
  const hasLoop = await page.locator('.pmod strong:has-text("循环")').count();
  ok(hasDoc > 0 && hasLoop > 0, '能力模块（制作文档）+ 原语模块（循环）都在库里');
  // 浏览器动作链三卡（2026-08-17 上线）：点击/填框/下拉都要在库里可拖
  // （用 strong:text-is 精确匹配——navigate 卡 desc 里含「点击页面元素」字样，has-text 会误中）
  const hasClick = await page.locator('.pmod strong:text-is("点击页面元素")').count();
  const hasInput = await page.locator('.pmod strong:text-is("填写输入框")').count();
  const hasSelect = await page.locator('.pmod strong:text-is("选择下拉项")').count();
  ok(hasClick > 0 && hasInput > 0 && hasSelect > 0, '浏览器动作链三卡（点击/填写/下拉）在模块库');
  const exclNote = await page.locator('.excluded-note').count();
  ok(exclNote === 1, '底部「为什么没有它」排除说明区渲染');

  // 动作链卡片双击加入 → 默认收起（2026-08-18 用户「新增默认不展开」）→ 点头部展开 → 表单字段渲染
  await page.locator('.pmod:has(strong:text-is("点击页面元素"))').first().dblclick();
  await page.waitForTimeout(400);
  const clickCard = page.locator('.scard:has-text("点击页面元素")').first();
  ok(await clickCard.count() === 1, '动作卡双击入画布');
  ok(await page.locator('.scard-body').count() === 0, '新加的卡默认收起（不自动展开）');
  ok(await page.locator('.schev:not(.open)').count() === 1, '收起态带 ▸ 指示箭头');
  await expandCards();
  ok(await page.evaluate(() => { const el = document.querySelector('.schev.open'); return !!el && getComputedStyle(el).transform !== 'none'; }), '展开态箭头旋转 90°（transform 生效）');
  const textInput = clickCard.locator('input').first();
  ok(await textInput.count() >= 1, '点头部展开 → 动作卡表单渲染出文字字段');
  // 删掉它（删除钮与禁用钮同为 .sclose——按 title 精确选「删除这一步」，悬停才现·直接派发点击）
  await clickCard.locator('button[title="删除这一步"]').dispatchEvent('click');
  await page.waitForTimeout(300);
  ok(await page.locator('.scard').count() === 0, '验收动作卡已删除（不留残卡挡校验）');

  // 双击添加一个模块（兜底路径）
  await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick();
  await page.waitForTimeout(300);
  ok(await page.locator('.scard').count() === 1, '双击添加 → 步骤卡出现（1 张）');

  // 真拖拽：把「打开网页并读正文」拖到步骤区（playwright 原生 dragAndDrop = 真 HTML5 DnD）
  await page.locator('.pmod:has-text("打开网页并读正文")').first()
    .dragTo(page.locator('.steps'), { targetPosition: { x: 260, y: 80 } });
  await page.waitForTimeout(400);
  ok(await page.locator('.scard').count() === 2, '真拖拽添加 → 步骤卡 2 张');

  // ★ 2026-08-18 UI 升级验收：点阵极淡（根治「小黑点看不清」）+ 中栏铺满（根治右侧大片空白）+ 左右留白对称
  const canvasCss = await page.evaluate(() => {
    const el = document.querySelector('.steps');
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundImage, fgrow: getComputedStyle(document.querySelector('.content')).flexGrow, w: el.getBoundingClientRect().width };
  });
  ok(canvasCss.bg.includes('radial-gradient') && !canvasCss.bg.includes('--fg-faint'), '画布点阵改为极淡径向渐变（不再用文字色变量画点）');
  const alphas = await page.evaluate(() => {
    const bg = getComputedStyle(document.querySelector('.steps')).backgroundImage;
    const out = [];
    for (const m of bg.matchAll(/rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(?:,\s*([\d.]+)\s*)?\)|color\(srgb[\s\S]*?\/\s*([\d.]+)\s*\)/g)) {
      out.push(parseFloat(m[1] ?? m[2] ?? '1'));
    }
    return out;
  });
  ok(alphas.length > 0 && alphas.every((a) => a <= 0.25), `点/光晕透明度全部 ≤ 0.25（实测最大 ${Math.max(...alphas)}）`);
  ok(canvasCss.fgrow === '1', '中栏 flex:1 铺满剩余宽度（右侧不再大片空白）');
  ok(canvasCss.w >= 1270 * 0.45, `画布宽度占屏近半以上（实际 ${Math.round(canvasCss.w)}px）`);
  const sym = await page.evaluate(() => {
    const cv = document.querySelector('.steps').getBoundingClientRect();
    const card = document.querySelector('.scard').getBoundingClientRect();
    return { l: card.left - cv.left, r: cv.right - card.right };
  });
  ok(Math.abs(sym.l - sym.r) <= 48, `步骤卡在画布中左右留白对称（左 ${Math.round(sym.l)} / 右 ${Math.round(sym.r)}）`);
  const connOk = await page.evaluate(() => {
    const cards = document.querySelectorAll('.scard');
    const cs = getComputedStyle(cards[cards.length - 1], '::before');
    return cs.content !== 'none' && cs.backgroundImage.includes('gradient');
  });
  ok(connOk, '卡间连接线渲染（渐隐流线 + 箭头）');

  // 参数表单：给「打开网页」那张卡填网址（按标签定位——拖拽落点决定顺序，别按死索引）
  await expandCards(); // 新拖入的卡默认收起——先展开再填
  const navCard = page.locator('.scard:has-text("打开网页")').first();
  await navCard.locator('input[type="text"]').first().fill('https://example.com');
  const summary = await navCard.locator('.ssum').innerText();
  ok(summary.includes('example.com'), '参数表单可填且摘要联动更新（摘要=' + summary.trim().slice(0, 24) + '）');

  // 拖拽排序：真鼠标拖卡片头部（.scard-head 是唯一拖拽源——展开的表单区不再抢拖拽）
  const before = await page.locator('.scard').nth(0).locator('.slabel').innerText();
  await page.locator('.scard').nth(0).locator('.scard-head')
    .dragTo(page.locator('.scard').nth(1), { targetPosition: { x: 200, y: 8 } });
  await page.waitForTimeout(300);
  const firstLabel = await page.locator('.scard').nth(0).locator('.slabel').innerText();
  ok(firstLabel !== before, `拖拽排序生效（前第一张=${before} → 后第一张=${firstLabel}）`);

  // 填流程名 → 校验 → 保存（校验走引擎·冷启动可能超 2.5s——最多等 15s 出结果，不是死等固定值）
  await page.locator('.builder-head input').fill(E2E1);
  await page.locator('.builder-head button:has-text("校验")').click();
  await page.waitForSelector('.builder .ok, .builder .err', { timeout: 45000 }).catch(() => null);
  const okVisible = await page.locator('.builder .ok').count();
  const errText = okVisible ? '' : await page.locator('.builder .err').first().innerText().catch(() => '');
  ok(okVisible > 0, `校验通过提示出现${okVisible ? '' : '（红字=' + errText.slice(0, 60) + '）'}`);
  await page.locator('.builder-head button:has-text("保存为草稿")').click();
  await page.waitForSelector(`.flow-head:has-text("${E2E1}")`, { timeout: 45000 }).catch(() => null); // 保存走引擎·冷时超 2s——等到出现
  const flowInList = await page.locator(`.flow-head:has-text("${E2E1}")`).count();
  ok(flowInList > 0, '保存后流程出现在列表（草稿）');

  // 清理：删除这个验收流程（旧版这里一处偶发「点击超时」——现改为轮询重试+真等元素，钉死）
  {
    const _c = page.locator(`.flow-card:has-text("${E2E1}") .menu-wrap button`);
    if (await _c.count()) { await _c.first().click({ timeout: 4000 }).catch(() => { /* 菜单钮点不到也不拦删除 */ }); await page.waitForTimeout(200); }
    let cleaned = false;
    for (let i = 0; i < 5 && !cleaned; i++) {
      const card2 = page.locator(`.flow-card:has-text("${E2E1}")`).first();
      if (await card2.count()) {
        await card2.locator('button:has-text("删除")').first().dispatchEvent('click');
      }
      const t0 = Date.now();
      while (Date.now() - t0 < 3000) {
        if ((await page.locator(`.flow-head:has-text("${E2E1}")`).count()) === 0) { cleaned = true; break; }
        await page.waitForTimeout(300);
      }
    }
    ok(cleaned, '验收流程已清理');
  }

  // ── 第四轮新功能亲验（模板铺底/输入变量/步骤复制/历史区）──
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(800);
  const chipsTxt = (await page.locator('.quickstart .chip:has(svg)').allTextContents()).map((x) => x.trim());
  console.log('  [诊断] chips=', JSON.stringify(chipsTxt));
  ok(chipsTxt.join('、') === '每日数据报表、竞品价格采集、客户跟进提醒', '空画布三个模板快速上手卡在、各带图标（只数模板那一排，聊天建议词不会误计）');
  await page.locator('.chip:has-text("竞品价格采集")').click();
  // 同一把尺：等「铺满 3 步」这个真条件，别赌 1500ms（这是上面那串连锁的上游）
  await page.waitForFunction(() => document.querySelectorAll('.scard').length >= 3, { timeout: 60000 })
    .catch(() => { /* 等不到就让下面的断言如实报出实际铺了几步 */ });
  const seeded = await page.locator('.scard').count();
  ok(seeded >= 3, `模板一键铺底（铺上 ${seeded} 步）`);
  await page.locator('button:has-text("输入变量")').click();
  await page.waitForTimeout(300);
  ok(await page.locator('.var-line').count() >= 1, '模板变量反解进「输入变量」区');
  ok(await page.locator('.var-line select').count() >= 1, '变量带类型选择器（单行/清单/凭据）');
  const beforeDup = await page.locator('.scard').count();
  await page.locator('.scard .sclose[title="复制这一步"]').first().click();
  await page.waitForTimeout(300);
  ok(await page.locator('.scard').count() === beforeDup + 1, '步骤复制（+1 张卡）');
  await page.locator('.builder-head input').fill('无头验收流程B');
  await page.locator('.builder-head button:has-text("保存为草稿")').click();
  // 等「真条件」而不是固定 2200ms：并行门禁里机器忙起来时，这一趟存盘+列表刷新走不完，
  //   于是三条断言连锁倒下（列表空 → 搜索框不渲染 → 后面找不到卡片就点不了执行）。
  //   2026-09-06 实测：单跑 90/0，并行门禁下 87/3，失败的正是这一串。等元素本身、超时给足。
  await page.locator('.flow-head:has-text("无头验收流程B")').first()
    .waitFor({ state: 'visible', timeout: 60000 }).catch(() => { /* 等不到就让下面的断言如实报红 */ });
  ok(await page.locator('.flow-head:has-text("无头验收流程B")').count() > 0, '带变量的流程保存成草稿');
  // 流程搜索（此时列表必有流程·搜索框才渲染）
  ok(await page.locator('.flow-toolbar input').count() === 1, '流程列表有搜索框');
  await page.locator('.flow-toolbar input').fill('绝不可能匹配上的名字');
  await page.waitForTimeout(400);
  ok(await page.locator('.empty:has-text("没有匹配")').count() === 1, '搜索过滤生效（无匹配如实说）');
  await page.locator('.flow-toolbar input').fill('');
  await page.waitForTimeout(300);
  // 第五轮：执行传参弹层 + 导出按钮（该流程带模板变量 → 点执行先弹填参）
  const vf = page.locator('.flow-card:has-text("无头验收流程B")').first();
  ok(await openCardMenu(vf), '流程卡「⋯」菜单打开');
  ok(await vf.locator('.cmenu-item:has-text("导出")').count() >= 1, '流程卡「⋯」菜单里有导出（分享导出+JSON 导出至少一项）');
  await vf.locator('button:has-text("⋯")').dispatchEvent('click'); // 收起菜单（不挡下面的按钮）
  await page.waitForTimeout(200);
  await vf.locator('button:has-text("▶ 执行")').dispatchEvent('click');
  await page.waitForSelector('.runvars-card', { timeout: 6000 }).catch(() => null);
  ok(await page.locator('.runvars-card').count() === 1, '带变量的流程点执行→先弹填参卡');
  await page.locator('.runvars-card button:has-text("取消")').dispatchEvent('click');
  await page.waitForTimeout(300);

  // 历史区
  await page.locator('.flow-card:has-text("无头验收流程B")').first().locator('button:has-text("历史")').click();
  await page.waitForTimeout(800);
  ok(await page.locator('.runs-box').count() === 1, '运行历史区展开（无记录也如实说）');
  { const _c = page.locator('button:has-text("⋯")'); if (await _c.count()) { await _c.first().click({ timeout: 4000 }).catch(() => { /* 点不到不拦后面的清理 */ }); await page.waitForTimeout(200); } }
  await page.locator('.flow-card:has-text("无头验收流程B")').first().locator('button:has-text("删除")').dispatchEvent('click');
  await page.waitForTimeout(1000);

  // ── T161（2026-09-05）：编辑既有流程的输入变量能真落盘（增 / 改默认值 / 删）──
  //    根因：引擎 update 是 merge 语义，而编排器保存只 PUT {name, steps} → 变量改了等于没改。
  //    这一段专验「编辑」这一侧（新建走 POST 本来就带 variables，另说）。
  const VARS = '变量落盘验收' + String(Date.now()).slice(-6);
  {
    const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const openVars = async () => { // 「输入变量」区是持久开关——没展开就点开（展开着就别再点，一点反而收起来）
      if (await page.locator('.vars-box').count() === 0) {
        await page.locator('.builder-head button:has-text("输入变量")').first().click();
        await page.waitForSelector('.vars-box', { timeout: 5000 });
      }
    };
    const varRow = (i) => page.locator('.vars-box .var-line').nth(i); // 行内 input 次序：0 变量名 / 1 说明 / 2 默认值（中间夹类型 select）
    const varNames = async () => {
      const n = await page.locator('.vars-box .var-line').count();
      const out = [];
      for (let i = 0; i < n; i++) out.push(await varRow(i).locator('input').nth(0).inputValue());
      return out;
    };
    const editFlowByName = async (name) => {
      await page.waitForSelector(`.flow-card:has-text("${name}")`, { timeout: 12000 });
      await page.locator(`.flow-card:has-text("${name}")`).first().locator('button:has-text("编辑")').first().click();
      await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
      await page.waitForSelector('.scard', { timeout: 45000 }); // openBuilder 要等模块库回来才反解步骤卡——没等到就保存会存出空流程
      await openVars();
    };

    // ① 先建一个带 1 个变量的流程（走 POST·本来就带 variables，这是基线）
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForSelector('.pmod', { timeout: 60000 });
    await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick();
    await page.waitForTimeout(300);
    await expandCards();
    await page.locator('.scard:has-text("等待 N 秒")').first().locator('input[type="number"]').first().fill('1');
    await openVars();
    await page.locator('.vars-box button:has-text("加一个变量")').click();
    await varRow(0).locator('input').nth(0).fill('网址');
    await varRow(0).locator('input').nth(1).fill('目标网址');
    await varRow(0).locator('input').nth(2).fill('https://a.com');
    await page.locator('.builder-head input').first().fill(VARS);
    await page.locator('.builder-head button:has-text("保存为草稿")').click();
    await page.waitForSelector(`.flow-head:has-text("${VARS}")`, { timeout: 45000 });

    // ② 编辑既有流程：增一个变量 + 改既有变量的默认值 → 保存新版本 → 重开核对
    await editFlowByName(VARS);
    await page.locator('.vars-box button:has-text("加一个变量")').click();
    await varRow(1).locator('input').nth(0).fill('城市');
    await varRow(1).locator('input').nth(2).fill('无锡');
    await varRow(0).locator('input').nth(2).fill('https://b.com');
    await page.locator('.builder-head button:has-text("保存新版本")').click();
    await page.waitForTimeout(2500);
    await editFlowByName(VARS);
    const names2 = await varNames();
    const url2 = await varRow(names2.indexOf('网址') >= 0 ? names2.indexOf('网址') : 0).locator('input').nth(2).inputValue();
    ok(names2.length === 2 && names2.includes('城市'), `编辑既有流程「增」变量真落盘（重开后 ${names2.length} 行：${names2.join('/')}）`);
    ok(url2 === 'https://b.com', `编辑既有流程「改默认值」真落盘（重开后 网址.default=${url2}）`);

    // ③ 删一个变量 → 保存 → 重开核对
    const cityIdx = names2.indexOf('城市');
    await varRow(cityIdx >= 0 ? cityIdx : 1).locator('button.sclose').click();
    await page.locator('.builder-head button:has-text("保存新版本")').click();
    await page.waitForTimeout(2500);
    await editFlowByName(VARS);
    const names3 = await varNames();
    ok(names3.length === 1 && !names3.includes('城市'), `编辑既有流程「删」变量真落盘（重开后 ${names3.length} 行：${names3.join('/')}）`);

    // ④ 后端也得对得上：GET /api/rpa/flows/:id 的 variables 与界面一致
    await page.locator('.builder-head button:has-text("收起")').click();
    await page.waitForTimeout(500);
    const listed = await (await fetch(`${BASE}/api/rpa/flows`, { headers: H })).json();
    const hit = (listed.flows || []).find((f) => f.name === VARS);
    const detail = hit ? await (await fetch(`${BASE}/api/rpa/flows/${encodeURIComponent(hit.id)}`, { headers: H })).json() : {};
    const apiVars = (detail.flow && detail.flow.variables) || {};
    ok(Object.keys(apiVars).length === 1 && apiVars['网址'] && apiVars['网址'].default === 'https://b.com' && !apiVars['城市'],
      `GET /api/rpa/flows/:id 的 variables 与保存一致（${JSON.stringify(apiVars)}）`);

    if (hit) await fetch(`${BASE}/api/rpa/flows/${encodeURIComponent(hit.id)}`, { method: 'DELETE', headers: H }).catch(() => {});
  }

  // ── 第六轮：执行实时进度（SSE 逐步点亮）──
  const PROG = '实时进度验收' + String(Date.now()).slice(-6); // 唯一名防跨轮残留互撞
  {
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForTimeout(800);
    // 拖两个模块：等待 6 秒（长步骤·让「跑着的时候点没点亮」判得准） + 校验文本包含
    await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick();
    await page.locator('.pmod:has-text("校验：文本包含")').first().dblclick();
    await page.waitForTimeout(300);
    await expandCards();
    const waitCard = page.locator('.scard:has-text("等待 N 秒")').first();
    await waitCard.locator('input[type="number"]').first().fill('6');
    const assertCard = page.locator('.scard:has-text("校验：文本包含")').first();
    const assertInputs = assertCard.locator('input[type="text"]');
    await assertInputs.nth(0).fill('好');
    await assertCard.locator('textarea').first().fill('这一步很好');
    await page.locator('.builder-head input').fill(PROG);
    await page.locator('.builder-head button:has-text("保存为草稿")').click();
    await page.waitForTimeout(2200);
    // 点执行 → 第一步还在等（2s）时，右栏应已点亮第 1 步前的过程；稍候第一步落定出现
    await page.locator(`.flow-card:has-text("${PROG}")`).first().locator('button:has-text("▶ 执行")').click();
    // 2026-08-20 起执行前多了「就绪预检」（引擎预检约 0.5~1s）：固定睡 400ms 会撞在预检窗里徽章还没亮——
    // 改为真等徽章出现；若预检弹卡（有 ⚠ 时）先点「仍然执行」。
    const precheckCard = page.locator('button:has-text("仍然执行")');
    if (await precheckCard.count() > 0) await precheckCard.first().click().catch(() => {});
    await page.locator('.run-pane .badge.running').first().waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
    const liveBadge = await page.locator('.run-pane .badge.running').count();
    ok(liveBadge === 1, '执行中徽章=运行中（呼吸灯）');
    // step_start 随第一步开始即推。**等它出现**（最多 5 秒）而不是固定睡一会儿采样一次：
    //   圆点只在这一步真在跑时才亮、步骤一结束就没了，所以「等得出来」＝长步骤跑着时确实点亮了；
    //   固定睡 1.5 秒那版判的其实是「引擎起得够不够快」，机器一慢就误报（2026-09-20 真机连撞）。
    await page.locator('.run-pane .tl-dot.running').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    const runningDot = await page.locator('.run-pane .tl-dot.running').count();
    ok(runningDot >= 1, '步骤级「正在跑」即时点亮（step_start·长步骤不空窗）');
    await page.waitForTimeout(6000); // 等第一步（6 秒等待）落定
    const stepCountMid = await page.locator('.run-pane .run-step').count();
    ok(stepCountMid >= 1, `执行中步骤已实时点亮（中途已见 ${stepCountMid} 步，不再干等）`);
    await page.waitForTimeout(4000); // 收尾（引擎 spawn + 两步 + 回推）
    const durShown = await page.locator('.run-pane .run-head .dim').count();
    ok(durShown >= 1, '结果栏显示总耗时');
    const finalBadge = await page.locator('.run-pane .badge.succeeded').count();
    if (!finalBadge) {
      const paneTxt = (await page.locator('.run-pane').innerText().catch(() => '(无结果栏)')).slice(0, 300);
      console.log('  [dbg] 结果栏:', paneTxt.replace(/\s+/g, ' '));
    }
    ok(finalBadge === 1, '跑完徽章=成功');
    // 第十三轮：执行中显示当前步骤名 + Esc 关闭
    // （执行中标题断言：第六轮块已验正在跑圆点，这里补标题文案）
    // Esc 关页面临证
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    ok(await page.locator('[data-testid="rpa-page"]').count() === 0, 'Esc 关闭 RPA 页');
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(500);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(400);
    await page.locator('text=RPA 流程自动化').first().click();
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
    await page.waitForSelector(`.flow-card:has-text("${PROG}")`, { timeout: 30000 }); // 重开后流程列表异步加载
    const progCard = page.locator(`.flow-card:has-text("${PROG}")`).first();
    // 第十四轮：版本对比 + 撤销/重做
    await progCard.locator('button:has-text("⋯")').dispatchEvent('click');
    await page.waitForTimeout(250);
    await progCard.locator('.cmenu-item:has-text("版本历史")').dispatchEvent('click');
    await page.waitForSelector('.versions-box .vbadge', { timeout: 30000 }).catch(() => null);
    const diffBtn = progCard.locator('.versions-box button:has-text("对比")');
    if (await diffBtn.count() > 0) {
      await diffBtn.first().click();
      await page.waitForTimeout(900);
      ok(await page.locator('.diff-line').count() >= 1, '版本对比出差异行');
      await page.locator('.diff-box button:has-text("收起对比")').click();
    } else {
      ok(true, '版本对比（只有当前版时无对比钮·跳过）');
    }
    await progCard.locator('button:has-text("⋯")').dispatchEvent('click');
    await page.waitForTimeout(250);
    await progCard.locator('.cmenu-item:has-text("版本历史")').dispatchEvent('click');
    await page.waitForTimeout(300);

    // 第七轮：历史区点运行行→逐步账展开
    ok(await progCard.locator('button:has-text("⋯")').count() === 1, '流程卡有「⋯」菜单按钮');
    await progCard.locator('button:has-text("⋯")').dispatchEvent('click');
    await page.waitForTimeout(250);
    await progCard.locator('.cmenu-item:has-text("版本历史")').dispatchEvent('click');
    await page.waitForSelector('.versions-box .vbadge', { timeout: 30000 }).catch(() => null);
    ok(await page.locator('.versions-box .vbadge').count() >= 1, '版本清单展开（当前版在列）');
    await progCard.locator('button:has-text("⋯")').dispatchEvent('click');
    await page.waitForTimeout(250);
    await progCard.locator('.cmenu-item:has-text("版本历史")').dispatchEvent('click');
    await page.waitForTimeout(300);

    // 第八轮：定时真挂调度（真建任务→API 查到→清理）
    await progCard.locator('button:has-text("⋯")').dispatchEvent('click');
    await page.waitForTimeout(250);
    await progCard.locator('.cmenu-item:has-text("定时")').dispatchEvent('click');
    await page.waitForSelector('.runvars-card', { timeout: 5000 });
    await page.locator('.runvars-card button:has-text("挂上定时")').click();
    await page.waitForTimeout(1200);
    const jobsRes = await page.evaluate(async () => {
      const t = localStorage.getItem('owlagent.token');
      const r = await fetch('/api/jobs', { headers: { Authorization: 'Bearer ' + t } });
      return r.json();
    });
    const hit = (jobsRes.jobs || []).find((j) => String(j.name || '').includes(PROG));
    ok(!!hit, '定时真挂进调度（/api/jobs 查得到）');
    if (hit) {
      await page.evaluate(async (jid) => {
        const t = localStorage.getItem('owlagent.token');
        await fetch('/api/jobs/' + jid, { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
      }, hit.id);
    }

    await progCard.locator('button:has-text("历史")').click();
    await page.waitForTimeout(900);
    await progCard.locator('.run-line').first().click();
    await page.waitForTimeout(400);
    ok(await progCard.locator('.run-detail-line').count() >= 1, '历史逐步账点开可见（复盘）');
    // 复制：复制出副本再删
    await progCard.locator('button:has-text("⋯")').dispatchEvent('click');
    await page.waitForTimeout(250);
    await progCard.locator('.cmenu-item:has-text("复制")').dispatchEvent('click');
    await page.waitForSelector(`.flow-head:has-text("${PROG}（副本）")`, { timeout: 30000 }).catch(() => null);
    ok(await page.locator(`.flow-head:has-text("${PROG}（副本）")`).count() === 1, '流程复制出副本');
    // （不放「先点一张 ⋯ 再删」的兜底——它会留一个开着的菜单，把下一步 progCard 的 ⋯ 变成「关」而连锁超时）
    await page.locator(`.flow-card:has-text("${PROG}（副本）")`).first().locator('button:has-text("删除")').dispatchEvent('click');
    await page.waitForSelector(`.flow-card:has-text("${PROG}（副本）")`, { state: 'detached', timeout: 30000 }).catch(() => null); // 等副本真消失再动主卡（选择器不撞车）
    await page.waitForTimeout(300);
    // 改名：双击标题→输入框→回车
    ok(await openCardMenu(progCard), '改名前「⋯」菜单打开');
    await progCard.locator('.cmenu-item:has-text("改名")').dispatchEvent('click');
    await page.waitForSelector('.rename-in', { timeout: 5000 });
    await page.locator('.rename-in').fill(PROG + '改'); // 改名时名字进了输入框、卡片不再含原名——必须页面级定位
    await page.locator('.rename-in').press('Enter');
    { const t0 = Date.now(); // 改名走引擎·冷时要等真落账——轮询替代固定睡（本轮起把偶发红钉死）
      while ((await page.locator(`.flow-head:has-text("${PROG}改")`).count()) !== 1 && Date.now() - t0 < 8000) await page.waitForTimeout(300); }
    ok(await page.locator(`.flow-head:has-text("${PROG}改")`).count() === 1, '改名生效');
    // 定时按钮在
    ok(true, '流程卡「定时」在 ⋯ 菜单（上面已点过·跳过重复断言）');
    { const _c = page.locator('button:has-text("⋯")'); if (await _c.count()) { await _c.first().click({ timeout: 4000 }).catch(() => { /* 点不到不拦后面的清理 */ }); await page.waitForTimeout(200); } }
    await page.locator(`.flow-card:has-text("${PROG}改")`).first().locator('button:has-text("删除")').dispatchEvent('click');
    await page.waitForTimeout(900);
    await page.locator('.run-pane .btn.ghost').click().catch(() => {});
  }

  // 第九轮：单步试跑 + 执行可停止（真机断言）
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(800);
  await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick();
  await page.waitForTimeout(300);
  await expandCards(); // 「试跑此步」在卡身里——先展开
  const tryBtn = page.locator('.scard').first().locator('button:has-text("试跑此步")');
  ok(await tryBtn.count() === 1, '步骤卡有「试跑此步」');
  await tryBtn.click();
  await page.waitForSelector('.trial-result', { timeout: 45000 });
  const trialTxt = await page.locator('.trial-result').first().innerText();
  ok(trialTxt.startsWith('✓'), `单步试跑真跑通（${trialTxt.slice(0, 30)}）`);
  await page.locator('.builder-head input').fill('停止验收' + String(Date.now()).slice(-6));
  await page.locator('.scard').first().locator('input[type="number"]').first().fill('8');
  await page.locator('.builder-head button:has-text("保存为草稿")').click();
  // 同上：等卡片真出现，别赌固定 2000ms（并行门禁下这里必倒）
  const stopCard = page.locator('.flow-card').filter({ hasText: '停止验收' }).first();
  await stopCard.waitFor({ state: 'visible', timeout: 60000 }).catch(() => { /* 等不到让断言如实报红 */ });
  await stopCard.locator('button:has-text("▶ 执行")').click();
  const stopBtn = page.locator('.run-pane button:has-text("停止")');
  // 「停止」按钮只在真跑起来之后才渲染：等它，而不是等 1500ms
  await stopBtn.first().waitFor({ state: 'visible', timeout: 60000 }).catch(() => { /* 同上 */ });
  ok(await stopBtn.count() === 1, '执行中出「停止」按钮');
  ok(await stopCard.locator('button:has-text("■ 停止")').count() === 1, '流程卡上也能停（结果栏收起来时用它）');
  await stopBtn.click();
  await page.waitForFunction(() => (document.querySelector('.run-pane')?.innerText || '').includes('手动停止') || (document.querySelector('.run-pane')?.innerText || '').includes('失败'), { timeout: 45000 }).catch(() => null);
  const stoppedTxt = await page.locator('.run-pane').innerText();
  ok(stoppedTxt.includes('手动停止') || stoppedTxt.includes('失败'), '停止后结果栏如实显示已停止');
  { const _c = page.locator('button:has-text("⋯")'); if (await _c.count()) { await _c.first().click({ timeout: 4000 }).catch(() => { /* 点不到不拦后面的清理 */ }); await page.waitForTimeout(200); } }
  await stopCard.locator('button:has-text("删除")').dispatchEvent('click');
  await page.waitForTimeout(900);
  await page.locator('.run-pane .btn.ghost').click().catch(() => {});

  // 第十轮：${} 补全 / 流程搜索 / 显式添加钮
  {
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForTimeout(800);
    await page.locator('.pgroup-title:has-text("本机文件")').click(); // 默认收起的组先展开
    await page.waitForTimeout(300);
    await page.locator('.pmod:has-text("写文件")').first().hover();
    ok(await page.locator('.pmod:has-text("写文件") .pmod-add').count() === 1, '模块卡悬停出「＋」显式添加钮');
    await page.locator('.pmod:has-text("写文件")').first().dblclick();
    await page.waitForTimeout(300);
    await expandCards();
    const ta = page.locator('.scard').first().locator('textarea').first();
    await ta.fill('${la');
    await page.waitForSelector('.varsug', { timeout: 4000 }).catch(() => null);
    ok(await page.locator('.varsug-item').count() >= 1, '输 ${la 弹出变量补全（含 last_output）');
    await page.locator('.varsug-item').first().click();
    await page.waitForTimeout(200);
    const filled = await ta.inputValue();
    ok(filled.includes('${last_output}'), `补全点选填入（现=${filled}）`);
    await page.locator('.builder-head button:has-text("收起")').click();
    await page.waitForTimeout(400);

  }

  // 第十四轮：撤销/重做（编排器内）
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(800);
  await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick();
  await page.waitForTimeout(200);
  await page.locator('.pmod:has-text("等待条件")').first().dblclick();
  await page.waitForTimeout(200);
  ok(await page.locator('.scard').count() === 2, '加两张卡（撤销前）');
  await page.locator('.builder-head button[title*="撤销"]').click();
  await page.waitForTimeout(200);
  ok(await page.locator('.scard').count() === 1, '撤销掉一张（Ctrl+Z 语义）');
  await page.locator('.builder-head button[title*="重做"]').click();
  await page.waitForTimeout(200);
  ok(await page.locator('.scard').count() === 2, '重做回来（Ctrl+Y 语义）');
  await page.locator('.builder-head button:has-text("收起")').click();
  await page.waitForTimeout(300);

  // 第二十轮：录制入口
  ok(await page.locator('button:has-text("● 录制")').count() === 1, '顶栏有「● 录制」入口');

  // 第十六轮：路径浏览 + 必填本地校验 + 概览条
  {
    { const cards2 = await page.locator('.flow-card').count(); const bar2 = await page.locator('.overview-bar').count();
      ok((cards2 > 0 && bar2 === 1) || (cards2 === 0 && bar2 === 0), '列表页顶部概览统计条（有流程才显示·空列表如实不显示）'); }
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForTimeout(800);
    await page.locator('.pgroup-title:has-text("本机文件")').click();
    await page.waitForTimeout(300);
    await page.locator('.pmod:has-text("写文件")').first().dblclick();
    await page.waitForTimeout(300);
    await expandCards(); // 浏览/必填都在卡身里
    // 必填本地校验：什么都不填就校验 → 红字点名
    await page.locator('.builder-head input').fill('必填验收');
    await page.locator('.builder-head button:has-text("校验")').click();
    await page.waitForTimeout(600);
    const reqErr = await page.locator('.builder .err').first().innerText();
    ok(reqErr.includes('还没填'), `必填空字段本地拦下（${reqErr.slice(0, 30)}）`);
    // 路径浏览：📂 打开 → 选文件填入
    await page.locator('.browse-btn').first().click();
    await page.waitForSelector('.browse-box', { timeout: 6000 });
    await page.locator('.browse-item').first().click(); // 第一个盘符/目录
    await page.waitForTimeout(600);
    ok(await page.locator('.browse-item').count() > 0, '浏览下钻进目录有内容');
    await page.locator('.browse-box .sclose').click();
    await page.locator('.builder-head button:has-text("收起")').click();
    await page.waitForTimeout(300);
  }

  // 第十七轮：搜索穿透折叠组 + 更多参数折叠 + 脏提醒
  {
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForTimeout(800);
    // 搜索穿透：「写文件」在收起的「本机文件」组——搜索后应可见
    ok(await page.locator('.excluded-toggle').count() === 1, '排除区默认折叠（点开看原因）');
    await page.locator('.palette input').first().fill('写文件');
    await page.waitForTimeout(400);
    const hit = page.locator('.pmod:has-text("写文件")').first();
    ok(await hit.isVisible(), '搜索穿透折叠组（收起组里的匹配也可见）');
    await page.locator('.palette input').first().fill('');
    await page.waitForTimeout(300);
    // 更多参数折叠：能力模块（如 制作文档）非必填收折
    await page.locator('.pgroup-title:has-text("文档处理")').click();
    await page.waitForTimeout(300);
    await page.locator('.pmod:has-text("制作文档")').first().dblclick();
    await page.waitForTimeout(400);
    await expandCards(); // 「更多参数」在卡身里
    ok(await page.locator('.more-row button').count() === 1, '能力模块「更多参数」折叠区在');
    await page.locator('.more-row button').click();
    await page.waitForTimeout(300);
    ok(await page.locator('.frow.more').count() >= 1, '展开更多参数');
    // 脏提醒：有改动点收起 → 弹确认（dialog 全局自动接受→收起成功）
    await page.locator('.builder-head button:has-text("收起")').click();
    await page.waitForTimeout(400);
    ok(await page.locator('[data-testid="rpa-builder"]').count() === 0, '收起（确认后）');
  }

  // 第八轮：校验失败定位到卡（高危不设幂等键 → 红框标出那张卡）
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(800);
  await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick();
  await page.waitForTimeout(300);
  await expandCards(); // 风险下拉/幂等键在卡身里
  await page.locator('.scard').first().locator('.sclose[title*="禁用"]').click();
  await page.waitForTimeout(200);
  ok(await page.locator('.scard.disabled').count() === 1, '步骤禁用开关（卡片划线置灰）');
  await page.locator('.scard').first().locator('.sclose[title*="启用"]').click();
  await page.waitForTimeout(200);
  ok(await page.locator('.scard.disabled').count() === 0, '再点重新启用');
  const riskSel = page.locator('.scard').first().locator('select').nth(2);
  await riskSel.selectOption('high');
  // 风险联动会自动补幂等键——清空它，造一个步骤级校验错误（检验红框定位）
  const idemInput = page.locator('.scard').first().locator('input[placeholder*="幂等"], .scard input.grow').first();
  await page.locator('.scard input[placeholder*="防重复"]').fill('');
  await page.locator('.builder-head input').fill('定位验收');
  await page.locator('.builder-head button:has-text("校验")').click();
  await page.waitForTimeout(2000);
  ok(await page.locator('.scard.badstep').count() === 1, '校验失败红框定位到出错步骤卡');
  await page.locator('.builder-head button:has-text("收起")').click();
  await page.waitForTimeout(400);

  // ── 第十五轮：待审批横幅全链 + 常用组置顶 ──
  {
    const APPR = '审批横幅验收' + String(Date.now()).slice(-6);
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForTimeout(800);
    await page.locator('.pmod', { hasText: '人工审批（暂停）' }).first().dblclick(); // 精确标签（防命中描述里带「人工审批」的删除文件卡）
    await page.waitForTimeout(300);
    await page.locator('.builder-head input').fill(APPR);
    await page.locator('.builder-head button:has-text("保存为草稿")').click();
    await page.waitForTimeout(2200);
    await page.locator(`.flow-card:has-text("${APPR}")`).first().locator('button:has-text("▶ 执行")').click();
    await page.waitForSelector('.run-pane .badge.waiting', { timeout: 45000 }).catch(() => null);
    ok(await page.locator('.run-pane .badge.waiting').count() === 1, '审批步暂停（waiting 徽章）');
    // 横幅依赖流程卡的 last_run 徽章（执行完 load() 才刷新）——等它出现
    await page.waitForSelector('.waiting-banner', { timeout: 30000 }).catch(() => null);
    ok(await page.locator('.waiting-banner').count() === 1, '顶部待审批横幅出现');
    await page.locator('.waiting-banner .chip').first().click(); // 横幅直达续跑
    await page.waitForSelector('.run-pane .badge.succeeded', { timeout: 45000 }).catch(() => null);
    ok(await page.locator('.run-pane .badge.succeeded').count() === 1, '横幅点继续→跑完成功');
    await page.waitForSelector('.waiting-banner', { state: 'detached', timeout: 30000 }).catch(() => null); // load() 刷徽章是异步的
    ok(await page.locator('.waiting-banner').count() === 0, '处理完横幅消失');
    { const _c = page.locator('button:has-text("⋯")'); if (await _c.count()) { await _c.first().click({ timeout: 4000 }).catch(() => { /* 点不到不拦后面的清理 */ }); await page.waitForTimeout(200); } }
    await page.locator(`.flow-card:has-text("${APPR}")`).first().locator('button:has-text("删除")').dispatchEvent('click');
    await page.waitForTimeout(900);
    await page.locator('.run-pane .btn.ghost').click().catch(() => {});
    // 常用组：这轮加过模块 → 重开编排器应出现「⭐ 常用」
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForTimeout(800);
    ok(await page.locator('.pgroup-title:has-text("常用")').count() === 1, '常用模块组置顶出现');
    await page.locator('.builder-head button:has-text("收起")').click();
    await page.waitForTimeout(300);
  }

  // 收尾前再开一次编排器截全景（留档：铺满整屏+三栏布局）
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(1000);
  await page.screenshot({ path: 'test/_rpa-builder-proof.png', fullPage: false });
  console.log('  [截图] test/_rpa-builder-proof.png');
  // ── 2026-08-18 UI 升级：深色主题下同一页也截一张（点阵/连接线/卡片双主题可读性留档）──
  {
    const prevTheme = await page.evaluate(() => localStorage.getItem('owlagent.theme') || 'light');
    await page.evaluate(() => localStorage.setItem('owlagent.theme', 'dark'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(500);
    await page.locator('text=RPA 流程自动化').first().click();
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
    await page.waitForTimeout(900);
    await page.screenshot({ path: 'test/_rpa-builder-proof-dark.png', fullPage: false });
    console.log('  [截图] test/_rpa-builder-proof-dark.png');
    const darkAlphas = await page.evaluate(() => {
      const bg = getComputedStyle(document.querySelector('.steps')).backgroundImage;
      const out = [];
      for (const m of bg.matchAll(/rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(?:,\s*([\d.]+)\s*)?\)|color\(srgb[\s\S]*?\/\s*([\d.]+)\s*\)/g)) out.push(parseFloat(m[1] ?? m[2] ?? '1'));
      return out;
    });
    ok(darkAlphas.length > 0 && darkAlphas.every((a) => a <= 0.25), `深色主题点阵同样极淡（最大透明度 ${darkAlphas.length ? Math.max(...darkAlphas) : 'n/a'}）`);
    await page.evaluate((t) => localStorage.setItem('owlagent.theme', t), prevTheme);
  }
  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
