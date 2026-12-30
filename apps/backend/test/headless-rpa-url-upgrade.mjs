// 录制转换智能升级·网址类操作 无头亲验（2026-08-20）：
// 塞「地址栏输网址+回车 + 输入法打字 + 普通打字 + 记事本输网址+回车 + 存疑形态+回车」混合事件 → 转换 →
// 断言：browser.navigate 步出现且 URL 规范化（www.baidu.com→https://www.baidu.com）·注记保留 ·
//       ime 打字步原样保留桌面型 · 记事本/存疑形态绝不冤枉 · 编排器步骤行亮「🌐 已识别为打开网页」徽章（深浅两种主题都量字色和对比度）·
//       流程落库 API 断言步骤形态 → 删流程 → 还原录制现场。
// 退出码：全过 0，失败 1，环境 2。隔离实例跑（_run-rpa-isolated.mjs），绝不碰真实数据与 8787。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { copyDirSync } from './_copy-dir.mjs';
import { fixturePng } from './_fixture-png.mjs';
import { seenContrast } from './_contrast.mjs';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app');
const REC = path.join(APP_DATA, 'rpa', 'recording');
const BAK = path.join(APP_DATA, 'rpa', 'recording-bak-urlup');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

const EDGE = '百度一下 - Microsoft Edge';
const NOTEPAD = '无标题 - 记事本';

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
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });

    // 起录制→塞混合事件→停止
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
    // 间隔 1.5s：转换层去噪会把 800ms 内同目标的连续输入合并成一条——间隔拉开，九条事件各自独立
    const evs = [
      { type: 'click', target: { x: 390, y: 306, window: EDGE, label: '', button: 'left' }, window: EDGE, shot: 'shot_1.png', timestamp: now },
      // ① 地址栏输网址+回车 → 应升级 browser.navigate
      { type: 'input', value: 'www.baidu.com', target: { window: EDGE }, window: EDGE, timestamp: now + 1500 },
      { type: 'hotkey', value: 'enter', target: { window: EDGE }, window: EDGE, timestamp: now + 3000 },
      // ② 输入法打字 → 原样保留桌面型 + ime 标
      { type: 'input', value: 'nihao ', target: { window: EDGE }, window: EDGE, ime: true, timestamp: now + 4500 },
      // ③ 普通打字 → 原样保留
      { type: 'input', value: 'hello', target: { window: NOTEPAD }, window: NOTEPAD, timestamp: now + 6000 },
      // ④ 记事本里输网址+回车 → 绝不冤枉（窗口无浏览器特征）
      { type: 'input', value: 'www.keepme.com', target: { window: NOTEPAD }, window: NOTEPAD, timestamp: now + 7500 },
      { type: 'hotkey', value: 'enter', target: { window: NOTEPAD }, window: NOTEPAD, timestamp: now + 9000 },
      // ⑤ 存疑形态（TLD 不在常见表）+回车 → 不升级
      { type: 'input', value: 'foo.bar', target: { window: EDGE }, window: EDGE, timestamp: now + 10500 },
      { type: 'hotkey', value: 'enter', target: { window: EDGE }, window: EDGE, timestamp: now + 12000 },
    ];
    writeFileSync(evFile, evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    mkdirSync(path.join(REC, 'shots'), { recursive: true });
    writeFileSync(path.join(REC, 'shots', 'shot_1.png'), fixturePng);
    await page.waitForTimeout(600);
    await page.locator('button.rec-on').first().click();
    await page.waitForSelector('.runvars-card.wide', { timeout: 45000 });

    // 预览：9 条原始事件都在（升级发生在转换层，预览照实呈现录到的动作）
    ok(await page.locator('.rec-line').count() === 9, '预览呈现 9 条原始录制事件');
    ok(await page.locator('.rec-line:has-text("nihao") .rec-ime').count() === 1, '输入法行亮核对徽章（升级不误伤 ime 标注）');

    // 生成草稿
    const convResp = page.waitForResponse((r) => r.url().includes('/api/rpa/recording/convert-latest'), { timeout: 60000 });
    await page.locator('button:has-text("确认生成流程草稿")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 60000 });
    flowId = (await (await convResp).json())?.flow?.id || '';
    ok(!!flowId, '草稿生成');

    // 编排器步骤行徽章：恰好 1 枚 🌐，文案与悬浮注记正确（步骤卡是模块库到了才反解渲染——先等徽章出现再数）
    await page.waitForSelector('.scard .rec-url', { timeout: 10000 });
    const badge = page.locator('.scard .rec-url');
    const badgeCount = await badge.count();
    ok(badgeCount === 1, '编排器恰好 1 枚「🌐 已识别为打开网页」徽章');
    ok(((await badge.first().textContent()) || '').includes('已识别为打开网页'), '徽章文案「已识别为打开网页」');
    ok(((await badge.first().getAttribute('title')) || '').includes('智能识别'), '徽章悬浮注记保留原文（由录制的打字+回车智能识别）');
    // 徽章是「识别成功」的绿：字色跟主题变量 --ok 走，两种主题各取各的绿，压在自己的底色上都要看得清
    const greens = [];
    for (const [theme, name] of [['dark', '深色'], ['light', '浅色']]) { // 浅色放最后，量完就停在默认主题
      await page.evaluate((t) => { document.documentElement.setAttribute('data-theme', t); }, theme);
      await page.waitForTimeout(120);
      const [color, want] = await badge.first().evaluate((el) => {
        // 临时放一个元素，让浏览器把 --ok 算成和 getComputedStyle 同样的写法
        const probe = document.body.appendChild(document.createElement('i'));
        probe.style.color = 'var(--ok)';
        const pair = [getComputedStyle(el).color, getComputedStyle(probe).color];
        probe.remove();
        return pair;
      });
      ok(color === want, `${name}主题徽章字色是主题里的 --ok（实际 ${color}，应为 ${want}）`);
      const { contrast } = await seenContrast(badge.first());
      ok(contrast >= 4.5, `${name}主题徽章字压在底色上不低于 4.5:1（实际 ${contrast.toFixed(2)}）`);
      greens.push(color);
    }
    ok(greens[0] !== greens[1], `深浅两种主题用的不是同一个绿（${greens.join(' / ')}）`);

    // API 断言落库步骤形态
    const flow = await page.evaluate(async ({ id, base }) => {
      const t = window.localStorage.getItem('owlagent.token') || '';
      const r = await fetch(`${base}/api/rpa/flows/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${t}` } });
      return (await r.json())?.flow;
    }, { id: flowId, base: BASE });
    const steps = (flow && flow.steps) || [];
    // 9 事件 → 8 步（网址打字+回车合成 1 步）
    ok(steps.length === 8, `9 事件合成 8 步（实际 ${steps.length}：${steps.map((s) => s.kind).join(' → ')}）`);
    const navSteps = steps.filter((s) => s.kind === 'browser.navigate');
    ok(navSteps.length === 1, '恰好 1 步 browser.navigate');
    ok(navSteps[0] && navSteps[0].params && navSteps[0].params.url === 'https://www.baidu.com',
      `网址规范化 www.baidu.com→https://www.baidu.com（实际 ${navSteps[0]?.params?.url}）`);
    ok(!!(navSteps[0] && String(navSteps[0].note || '').includes('智能识别')), '升级步注记保留原文');
    ok(steps[1] && steps[1].kind === 'browser.navigate', '升级步紧跟在首个点击步之后（顺序不乱）');
    const typeSteps = steps.filter((s) => s.kind === 'desktop.type');
    ok(typeSteps.length === 4, `4 步打字原样保留桌面型（实际 ${typeSteps.length}）`);
    const imeSteps = typeSteps.filter((s) => s.params && s.params.ime === true);
    ok(imeSteps.length === 1 && imeSteps[0].params.value === 'nihao ', 'ime 打字步原样保留（带标·不升级）');
    ok(typeSteps.some((s) => s.params && s.params.value === 'www.keepme.com' && s.params.window === NOTEPAD),
      '记事本里输网址绝不冤枉（仍 desktop.type）');
    ok(typeSteps.some((s) => s.params && s.params.value === 'foo.bar'), '存疑形态不升级（仍 desktop.type）');
    ok(steps.filter((s) => s.kind === 'desktop.hotkey').length === 2, '未升级的 2 个回车原样保留');
    const meta = (flow && flow.recording_metadata) || {};
    ok(typeof meta.quality_score === 'number' && meta.step_count === 8, '质量分联动：元数据按升级后 8 步计分');

    await browser.close();
  } finally {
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
