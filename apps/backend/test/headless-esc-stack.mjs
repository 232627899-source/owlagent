// BUG-11（黑盒报告·Esc 弹层栈）无头真跑验收（2026-08-20 复证加固）：
// ①全局链基线：设置面板 Esc 关闭（一层）；②捕获段消费：工作组房间里 Esc 只退房间、面板原地不动
//   （修复前＝一键关两层：房间+整个面板同灭），再按一次才关面板（层层可退）；③通道面板 Esc 正常关
//   （扫码弹层没开时，新捕获段监听绝不误吞 Esc）；④RPA 编排器脏态守卫（2026-09-05 T161）：有没保存的改动时
//   Esc 先弹确认——取消＝停在编排器（面板也不关），确认＝照旧收面板；没改动时一字不变（不弹框·一键收）。
// 经 _run-rpa-isolated.mjs 隔离实例跑（临时数据根+空闲端口+假 provider），绝不碰 8787 与真实数据根。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  // 备一间工作组房（API 直造，测完删）
  const roomName = '无头Esc验收' + String(Date.now()).slice(-6);
  const cr = await (await fetch(`${BASE}/api/groupchat`, { method: 'POST', headers: H, body: JSON.stringify({ name: roomName }) })).json();
  if (!cr.ok || !cr.room?.id) { console.log('环境问题：建房间失败', cr.error || ''); process.exit(2); }
  const roomId = cr.room.id;

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    // T161：编排器脏态 Esc 要分「确认」「取消」两态验，dialog 处理必须可切换（默认仍是确认，既有断言零回归）
    let dialogMode = 'accept';
    let dialogSeen = 0;
    page.on('dialog', (d) => { dialogSeen++; void (dialogMode === 'dismiss' ? d.dismiss() : d.accept()); });
    await page.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);

    // ① 全局链基线：Ctrl+K 命令面板 Esc 自闭（不连带别的）→ 打开「设置」→ Esc 关掉设置
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    ok(await page.locator('.settings-dialog').count() === 1, '命令面板已开（Ctrl+K）');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    ok(await page.locator('.settings-dialog').count() === 0, '命令面板 Esc 自闭（全局链让路·不连带关别的）');

    // ② 工作组：面板 → 进房间 → Esc 只退房间（面板仍在）→ 再 Esc 关面板
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(500);
    await page.keyboard.type('工作组');
    await page.waitForTimeout(400);
    await page.locator('[data-command=groupchat]').click();
    await page.waitForTimeout(1200);
    // 面板开着（.overlay 里含「工作组」标题）
    const panelOpen = async () => (await page.locator('.overlay strong:has-text("工作组")').count()) >= 1;
    ok(await panelOpen(), '工作组面板已开');
    await page.locator(`button:has-text("进入群聊")`).first().click();
    await page.waitForSelector('.gr-screen', { timeout: 30000 });
    ok(true, '已进入房间（gr-screen 全屏视图在）');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    ok(await page.locator('.gr-screen').count() === 0, '房间里 Esc＝退出房间');
    ok(await panelOpen(), '退房间后工作组面板仍在（一键绝不关两层·BUG-11 核心断言）');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    ok(!(await panelOpen()), '再按 Esc 才关面板（层层可退）');

    // ③ 外部通道：面板 Esc 正常关（扫码弹层未开时捕获段监听不误吞）
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(500);
    await page.keyboard.type('外部通道');
    await page.waitForTimeout(400);
    await page.locator('.cp-input').fill('外部通道');
    await page.locator('[data-command=channels]').click();
    await page.waitForTimeout(1200);
    const chOpen = async () => (await page.locator('.overlay strong:has-text("外部通道")').count()) >= 1;
    ok(await chOpen(), '外部通道面板已开');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    ok(!(await chOpen()), '外部通道面板 Esc 正常关闭（捕获段未误吞）');

    // ④ RPA 编排器脏态守卫（T161）：有没保存的改动时 Esc 先弹确认——取消＝停在编排器，确认＝照旧收面板；
    //    没改动时一字不变（照旧一键收面板、不弹任何框）。
    const openRpaBuilder = async () => {
      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForTimeout(500);
      await page.keyboard.type('RPA');
      await page.waitForTimeout(400);
      await page.locator('[data-command=rpa]').click();
      await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });
      await page.locator('button:has-text("可视化搭建")').first().click();
      await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
      await page.waitForSelector('.pmod', { timeout: 60000 });
    };

    // ④-1 非脏态：一个字没改，Esc 照旧一键收面板，且不弹任何确认
    await openRpaBuilder();
    const seen0 = dialogSeen;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(700);
    ok(await page.locator('[data-testid="rpa-page"]').count() === 0, '非脏态编排器 Esc 照旧一键收面板（行为一字未变）');
    ok(dialogSeen === seen0, '非脏态 Esc 不弹确认（没改动就别打扰）');

    // ④-2 脏态 + 取消：确认框真的出现，点取消后面板与编排器都还在
    await openRpaBuilder();
    await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick(); // 加一张步骤卡＝真改动（snapshotSteps 置脏）
    await page.waitForTimeout(500);
    const seen1 = dialogSeen;
    dialogMode = 'dismiss';
    await page.keyboard.press('Escape');
    await page.waitForTimeout(800);
    ok(dialogSeen === seen1 + 1, '脏态 Esc 弹出「还有没保存的改动」确认（不再一枚 Esc 吞掉改动）');
    ok(await page.locator('[data-testid="rpa-page"]').count() === 1
       && await page.locator('[data-testid="rpa-builder"]').count() === 1,
      '取消后停在编排器（rpa-page 与 rpa-builder 都还在·T161 核心断言）');

    // ④-3 脏态 + 确认：照旧收整个面板
    dialogMode = 'accept';
    await page.keyboard.press('Escape');
    await page.waitForTimeout(800);
    ok(await page.locator('[data-testid="rpa-page"]').count() === 0, '确认后面板关闭（确认即照旧收面板）');
  } finally {
    await browser.close().catch(() => {});
    await fetch(`${BASE}/api/groupchat/${encodeURIComponent(roomId)}`, { method: 'DELETE', headers: H }).catch(() => {});
  }

  console.log(`\n结果：${pass} 过 / ${fail} 败`);
  if (fail) { console.log('失败项：'); for (const f of fails) console.log('  -', f); }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('环境异常：', e); process.exit(2); });
