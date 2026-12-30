// 同流程录两遍·自动取更稳定定位·无头真跑验收（2026-08-18）：
// 预置一份「上次」流程（第1步带文字定位/第2步只有绝对坐标/第3步参数不同）→ 起录制塞本次事件
// （同操作但第1步只给绝对坐标）→ 停止 → 预览里点「和上次录制对比」→ 断言：
// 第1步自动采上次的文字定位填回本次、徽标「已取上次的文字定位（更稳）」；第2步如实标「两遍都是绝对坐标·建议 AI 认元素」；
// 第3步参数差异逐条列出。测完删流程、还原录制现场（绝不碰真实录制数据）。退出码：全过 0，失败 1。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { copyDirSync } from './_copy-dir.mjs';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const REC = path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), 'rpa', 'recording');
const BAK = path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), 'rpa', 'recording-bak-reccmp');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
  const NAME = '无头对比验收' + String(Date.now()).slice(-6);
  // ① 备份录制现场
  if (existsSync(BAK)) rmSync(BAK, { recursive: true, force: true });
  mkdirSync(BAK, { recursive: true });
  const evFile = path.join(REC, 'events.jsonl');
  const hadEvents = existsSync(evFile);
  if (hadEvents) copyDirSync(evFile, path.join(BAK, 'events.jsonl'));
  if (existsSync(path.join(REC, 'shots'))) copyDirSync(path.join(REC, 'shots'), path.join(BAK, 'shots'), { recursive: true });
  let flowId = '';
  try {
    rmSync(path.join(REC, 'STOP'), { force: true });
    // ② 预置「上次」流程：第1步文字定位 / 第2步绝对坐标 / 第3步参数值不同
    const createR = await fetch(`${BASE}/api/rpa/flows`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: NAME, risk_level: 'low',
        steps: [
          { id: 's1', kind: 'desktop.click', risk: 'low', params: { action: 'click' },
            locator: { nearby_text: '登录按钮' }, locator_candidates: [{ level: 4, type: 'nearby_text', value: '登录按钮' }],
            success_check: { not_empty: true }, on_error: 'retry' },
          { id: 's2', kind: 'desktop.click', risk: 'low', params: { action: 'click' },
            locator: { absolute: '300,400' }, locator_candidates: [{ level: 7, type: 'absolute', value: '300,400' }],
            success_check: { not_empty: true }, on_error: 'retry' },
          { id: 's3', kind: 'desktop.type', risk: 'low', params: { value: '旧密码123' },
            success_check: { not_empty: true }, on_error: 'retry' },
        ],
      }),
    });
    const createJ = await createR.json();
    ok(createR.ok && createJ.flow?.id, `预置「上次」流程成功（${createJ.error || createJ.flow?.id}）`);
    flowId = createJ.flow?.id || '';

    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    page.on('dialog', (d) => void d.accept());
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(500);
    await page.locator('text=RPA 流程自动化').first().click();
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });

    // ③ 起录制 → 塞本次事件（同操作但第1步只给绝对坐标；第3步输入值不同）→ 停止
    try { rmSync(path.join(REC, 'meta.json'), { force: true }); } catch { /* 无 */ }
    await page.locator('button:has-text("● 录制")').first().click();
    // 目录先于启动清空创建，不能当就绪标记；等 meta 与 shots 就绪再写，避免模拟事件被初始化删掉。
    {
      const t0 = Date.now();
      const ready = () => existsSync(path.join(REC, 'meta.json')) && existsSync(path.join(REC, 'shots'));
      while (!ready() && Date.now() - t0 < 30000) await page.waitForTimeout(250);
      if (!ready()) throw new Error(`录制会话 30 秒未初始化（meta.json / shots 未就绪）：${REC}`);
    }
    const now = Date.now();
    const evs = [
      { type: 'click', target: { x: 100, y: 200, window: '验收窗口' }, window: '验收窗口', timestamp: now },
      { type: 'click', target: { x: 300, y: 400, window: '验收窗口' }, window: '验收窗口', timestamp: now },
      { type: 'input', value: '新密码456', target: { window: '验收窗口' }, window: '验收窗口', timestamp: now },
    ];
    writeFileSync(evFile, evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    await page.waitForTimeout(700);
    await page.locator('button.rec-on').first().click();
    await page.waitForSelector('.runvars-card.wide', { timeout: 45000 });

    // ④ 行内命名成同名 → 「和上次录制对比」按钮出现并可点
    await page.locator('input.rec-name').fill(NAME);
    await page.waitForSelector('[data-testid="rpa-reccmp-btn"]', { timeout: 5000 });
    ok(true, '「和上次录制对比」按钮出现（找到同名「上次」流程）');
    await page.locator('[data-testid="rpa-reccmp-btn"]').click();
    await page.waitForSelector('[data-testid="rpa-reccmp-rows"]', { timeout: 5000 });

    // ⑤ 逐行断言：徽标 + 自动填回 + 参数差异如实列出
    const b1 = await page.locator('[data-testid="rpa-reccmp-badge-1"]').textContent();
    ok(b1 === '已取上次的文字定位（更稳）', `第1步徽标＝已取上次的文字定位（实际「${b1}」）`);
    const row1txt = await page.locator('.rec-line').first().locator('.rec-txt').textContent();
    ok((row1txt || '').includes('登录按钮'), `第1步文字定位已自动填回本次预览（实际「${row1txt}」）`);
    const b2 = await page.locator('[data-testid="rpa-reccmp-badge-2"]').textContent();
    ok(b2 === '两遍都是绝对坐标·建议 AI 认元素', `第2步徽标＝两遍都是绝对坐标（实际「${b2}」）`);
    const b3 = await page.locator('[data-testid="rpa-reccmp-badge-3"]').textContent();
    ok(b3 === '稳定', `第3步动作一致标稳定（实际「${b3}」）`);
    const diff3 = await page.locator('[data-testid="rpa-reccmp-diff-3"]').textContent();
    ok((diff3 || '').includes('新密码456') && (diff3 || '').includes('旧密码123'),
      `第3步参数差异如实列出（实际「${diff3}」）`);
    await page.screenshot({ path: 'test/_rpa-reccmp-proof.png' });
    await browser.close();

    // ⑥ 清理：删预置流程（不留垃圾）
    if (flowId) {
      const del = await fetch(`${BASE}/api/rpa/flows/${encodeURIComponent(flowId)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
      });
      ok(del.ok, '清理：预置流程已删');
    }
  } catch (e) {
    fail++; fails.push('异常中断：' + String(e).slice(0, 200));
    console.log('  ERROR', e);
    if (flowId) {
      try {
        await fetch(`${BASE}/api/rpa/flows/${encodeURIComponent(flowId)}`, {
          method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
        });
      } catch { /* 尽力清 */ }
    }
  } finally {
    // ⑦ 原样还原录制现场
    rmSync(path.join(REC, 'STOP'), { force: true });
    if (hadEvents) copyDirSync(path.join(BAK, 'events.jsonl'), evFile);
    else rmSync(evFile, { force: true });
    if (existsSync(path.join(REC, 'shots'))) rmSync(path.join(REC, 'shots'), { recursive: true, force: true });
    if (existsSync(path.join(BAK, 'shots'))) copyDirSync(path.join(BAK, 'shots'), path.join(REC, 'shots'), { recursive: true });
    rmSync(BAK, { recursive: true, force: true });
  }
  console.log(`\n结果：${pass} 过 / ${fail} 败`);
  if (fail) { console.log('失败项：', fails); process.exit(1); }
}

main();
