// 录制保真度补全·无头亲验（2026-08-19）：输入法录入打标 + 窗口归位。
// 真跑 8787：起录制→塞回受控假事件（一条带 ime:true 的输入·一条普通输入·带窗口的点击/热键）→停止→
// 预览弹层断言「⌨ 经输入法·请核对」徽章只标在 ime 行→确认生成→API 取流程断言步骤带 window/ime→删流程→还原录制现场。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { copyDirSync } from './_copy-dir.mjs';
import { fixturePng } from './_fixture-png.mjs';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
// 数据根可被 OWLAGENT_APP_DATA 改道（隔离实例验收·绝不碰真实数据）；缺省 = 真机 8787 口径（原样保留）。
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app');
const REC = path.join(APP_DATA, 'rpa', 'recording');
const BAK = path.join(APP_DATA, 'rpa', 'recording-bak-ime');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  if (existsSync(BAK)) rmSync(BAK, { recursive: true, force: true });
  mkdirSync(BAK, { recursive: true });
  const evFile = path.join(REC, 'events.jsonl');
  const hadEvents = existsSync(evFile);
  if (hadEvents) copyDirSync(evFile, path.join(BAK, 'events.jsonl'));
  if (existsSync(path.join(REC, 'shots'))) copyDirSync(path.join(REC, 'shots'), path.join(BAK, 'shots'), { recursive: true });
  let flowId = '';
  try {
    rmSync(path.join(REC, 'STOP'), { force: true });
    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('dialog', (d) => void d.accept());
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, token);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(500);
    await page.locator('text=RPA 流程自动化').first().click();
    // ★等待预算按并行门禁负载放宽（2026-09-13）：原 8/15/20s 是空机口径，连续两趟 verify 各有一支
    //   （recsave/ime-window）在并发档被拖炸 TimeoutError——等的是「界面出现」不是「性能达标」，
    //   放宽只让它在重负载下不冤死，断言本身一字没动。
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });

    // 起录制→塞假事件（点搜索框→输入法打字→回车+一段纯英文输入）→停止
    try { rmSync(path.join(REC, 'meta.json'), { force: true }); } catch { /* 无 */ } // 删陈旧就绪标记（防秒过等待）
    await page.locator('button:has-text("● 录制")').first().click();
    // 等录制器真就绪再注入（同 recsave 的竞态根治：等它写 meta.json＝清空完成之后，最长 10s）
    {
      const t0 = Date.now();
      while (!existsSync(path.join(REC, 'meta.json')) && Date.now() - t0 < 10000) {
        await page.waitForTimeout(200);
      }
      await page.waitForTimeout(250);
    }
    const now = Date.now();
    const evs = [
      { type: 'click', target: { x: 390, y: 306, window: '百度一下 - Edge', label: '', button: 'left' }, window: '百度一下 - Edge', shot: 'shot_1.png', timestamp: now },
      { type: 'input', value: 'nihao ', target: { window: '百度一下 - Edge' }, window: '百度一下 - Edge', ime: true, timestamp: now },
      { type: 'input', value: 'hello', target: { window: '记事本 - 无标题' }, window: '记事本 - 无标题', timestamp: now + 1 },
      { type: 'hotkey', value: 'enter', target: { window: '百度一下 - Edge' }, window: '百度一下 - Edge', timestamp: now + 2 },
    ];
    writeFileSync(evFile, evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    mkdirSync(path.join(REC, 'shots'), { recursive: true });
    writeFileSync(path.join(REC, 'shots', 'shot_1.png'), fixturePng);
    await page.waitForTimeout(600);
    await page.locator('button.rec-on').first().click();
    await page.waitForSelector('.runvars-card.wide', { timeout: 45000 });

    // 预览断言：ime 行有核对徽章，普通输入行没有
    ok(await page.locator('.rec-line:has-text("nihao") .rec-ime').count() === 1, '输入法录入行亮「⌨ 经输入法·请核对」徽章');
    ok(await page.locator('.rec-line:has-text("hello") .rec-ime').count() === 0, '普通英文输入行不冤枉（无徽章）');
    const badgeTitle = await page.locator('.rec-ime').first().getAttribute('title');
    ok((badgeTitle || '').includes('核对'), '徽章悬浮提示带「核对」指引');

    // 生成草稿→API 断言步骤带 window/ime
    const convResp = page.waitForResponse((r) => r.url().includes('/api/rpa/recording/convert-latest'), { timeout: 60000 });
    await page.locator('button:has-text("确认生成流程草稿")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 60000 });
    flowId = (await (await convResp).json())?.flow?.id || '';
    ok(!!flowId, '草稿生成');
    const flow = await page.evaluate(async ({ id, base }) => {
      const t = window.localStorage.getItem('owlagent.token') || '';
      const r = await fetch(`${base}/api/rpa/flows/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${t}` } });
      return (await r.json())?.flow;
    }, { id: flowId, base: BASE });
    // 只认**我注入的那两个窗口**下的步：录制器此刻还开着，它会把真实发生的事（比如停止那一下点击）
    //   也录进同一份事件文件。机器一忙、注入到点停止之间的窗口拉长，真事件就更容易挤进来——
    //   并行门禁下实测多出过一步（8 过 1 败「4 步全转（实际 5）」，而单跑恒为 4）。
    //   题目本来就是「我这 4 条各自都转成了步、一条不丢一条不重」，不是「这份流程总共只能有 4 步」，
    //   所以按来源认，别按总数认（2026-09-06）。
    const MY_WINDOWS = new Set(['百度一下 - Edge', '记事本 - 无标题']);
    const all = (flow && flow.steps) || [];
    const steps = all.filter((s) => s && s.params && MY_WINDOWS.has(s.params.window));
    const typeSteps = steps.filter((s) => s.kind === 'desktop.type');
    ok(steps.length === 4,
      `4 步全转（我注入那两个窗口下实得 ${steps.length}；本次流程共 ${all.length} 步，多出来的是录制器自己录到的真事件）`);
    ok(steps.filter((s) => s.params && s.params.window === '百度一下 - Edge').length === 3, '前三步带当时窗口（回放先切窗）');
    const imeSteps = typeSteps.filter((s) => s.params && s.params.ime === true);
    ok(imeSteps.length === 1 && imeSteps[0].params.value === 'nihao ', '仅输入法那条打字带 ime 标');
    ok(typeSteps.some((s) => s.params && s.params.value === 'hello' && !s.params.ime
      && s.params.window === '记事本 - 无标题'), '普通英文打字不带标·带自己窗口');

    await browser.close();
  } finally {
    // 清验收流程 + 还原他的录制现场
    if (flowId) {
      try {
        await fetch(`${BASE}/api/rpa/flows/${encodeURIComponent(flowId)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
        ok(true, '验收流程已清理');
      } catch { ok(false, '验收流程清理'); }
    }
    try { rmSync(path.join(REC, 'STOP'), { force: true }); } catch { /* 无 */ }
    try {
      if (hadEvents) copyDirSync(path.join(BAK, 'events.jsonl'), evFile, { force: true });
      else if (existsSync(evFile)) rmSync(evFile, { force: true });
      if (existsSync(path.join(BAK, 'shots'))) copyDirSync(path.join(BAK, 'shots'), path.join(REC, 'shots'), { recursive: true, force: true });
      else if (existsSync(path.join(REC, 'shots'))) rmSync(path.join(REC, 'shots'), { recursive: true, force: true });
      rmSync(BAK, { recursive: true, force: true });
    } catch (e) { console.log('  [还原失败]', String(e).slice(0, 120)); }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
}
main().catch((e) => { console.error('环境失败：', e); process.exit(2); });
