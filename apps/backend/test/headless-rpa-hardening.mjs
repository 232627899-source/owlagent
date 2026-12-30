// RPA 面板·加固轮无头亲验（2026-08-18）：深色/浅色双主题对比度断言 + 长列表压力实测。
// 压力数据：200 个流程卡 + 单流程 150 步 + 运行历史（面板口径每流程最多 20 条账·取满）。
// 数据全部走 API/直接写运行账文件（绝不碰 rpa/recording 真实录制数据），测完当场清理。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-hardening.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
import { artifactsDir } from './_iso-guard.mjs'; // T152：隔离守卫 + 截图统一落临时工件目录
import { readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const TOKEN = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
const RUNS_DIR = path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), 'rpa', 'runs');
let pass = 0, fail = 0; const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const AUTH = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
const mkStep = (i) => ({ id: `s${i}`, kind: 'wait.timeout', params: { seconds: 1 }, risk: 'low', success_check: { not_empty: true } });

async function main() {
  // ── 造压力数据（前缀 perf-harden-·全 ASCII·好认好清）──
  console.log('造压力数据：200 流程 + 150 步大流程 + 运行历史…');
  const created = [];
  async function mkFlow(name, steps) {
    const r = await fetch(`${BASE}/api/rpa/flows`, { method: 'POST', headers: AUTH, body: JSON.stringify({ name, steps }) });
    const j = await r.json().catch(() => null);
    if (j?.ok && j.flow?.id) created.push({ id: j.flow.id, name });
    return j;
  }
  // 199 个小流程（3 步）+ 1 个 150 步大流程（含探针已造共 200）
  const smalls = Array.from({ length: 199 }, (_, i) => `perf-harden-s${String(i).padStart(3, '0')}`);
  for (let i = 0; i < smalls.length; i += 20) {
    await Promise.all(smalls.slice(i, i + 20).map((n) => mkFlow(n, [1, 2, 3].map((k) => mkStep(k)))));
  }
  const big = await mkFlow('perf-harden-big', Array.from({ length: 150 }, (_, i) => mkStep(i + 1)));
  const bigId = big?.flow?.id || '';
  ok(created.length >= 199 && !!bigId, `压力流程创建（小 ${created.length} + 大流程 ${bigId ? 'ok' : 'MISS'}）`);
  // 运行历史：面板每流程最多保 20 条——给大流程写满 20 条（每条 150 步·状态各异）
  if (bigId) {
    const runs = Array.from({ length: 20 }, (_, r) => ({
      flow_id: bigId, flow_name: 'perf-harden-big', status: r % 4 === 0 ? 'failed' : r % 4 === 1 ? 'waiting' : 'succeeded',
      started_at: Date.now() - r * 3600_000, finished_at: Date.now() - r * 3600_000 + 60_000,
      duration_ms: 30_000 + r * 100, step_count: 150, vision_calls: r % 5,
      error: r % 4 === 0 ? '第 3 步超时' : '',
      steps: Array.from({ length: 150 }, (_, s) => ({
        id: `s${s + 1}`, kind: 'wait.timeout', status: s === 2 && r % 4 === 0 ? 'failed' : s % 17 === 0 ? 'pending_check' : 'succeeded',
        detail: `step ${s + 1} detail`, duration_ms: 100 + s,
      })),
    }));
    mkdirSync(RUNS_DIR, { recursive: true }); // T56：隔离根 runs 目录不存在（真实根才常在）
    writeFileSync(path.join(RUNS_DIR, `${bigId}.json`), JSON.stringify(runs), 'utf8');
  }

  // ── 一次性冷读单独立账（2026-09-05 归因重做）──
  // 本机分段实测（200 流程·刚落盘）：第一次 list 里 Path.read_text 就吃掉 2959ms，第二次同样这批文件只要 31ms；
  //   同一批文件 Node 冷读 51ms，引擎自身导入 61ms、glob 3ms、JSON 解析 1ms、迁移+校验 1ms——
  //   钱全花在「Windows 实时防护对刚落盘的文件逐个首扫」上（≈15ms/文件·一次性、不复发），不是引擎也不是后端的账。
  //   所以不再拿一个数字硬套一个越调越松的阈值，改成两条各有依据的断言：
  //   ① 冷读按「每文件毫秒」立基线——与流程条数解耦，真变慢（比如 list 退化成 O(n²)）照样当场红；
  //   ② 稳态首屏才是产品该保的指标，阈值收回 2s（见下·实测 ~0.85s）。
  const tCold = Date.now();
  await fetch(`${BASE}/api/rpa/flows`, { headers: AUTH });
  const coldMs = Date.now() - tCold;
  const coldPerFile = Math.round((coldMs / Math.max(1, created.length)) * 10) / 10;
  ok(true, `[perf] 首次 list（含一次性冷读）${coldMs}ms ÷ ${created.length} 个流程文件 ≈ ${coldPerFile}ms/文件`);
  ok(coldPerFile < 40, `一次性冷读 < 40ms/文件（实测基线 ≈15ms/文件·系统实时防护首扫；实际 ${coldPerFile}）`);

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('dialog', (d) => void d.accept());
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, TOKEN);

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.keyboard.press('ControlOrMeta+k'); await page.waitForTimeout(600);
  await page.keyboard.type('RPA'); await page.waitForTimeout(400);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });

  // ═══ 一、性能实测（用默认深色主题测·与主题无关）═══
  console.log('性能实测…');
  // 1) 流程列表首屏：200 卡渲染耗时 + DOM 节点数
  const t0 = performance.now();
  await page.waitForSelector('.flow-card[data-testid^="flow-card-perf-harden"]', { timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll('.flow-card').length >= 200, null, { timeout: 30000 });
  const listMs = Math.round(performance.now() - t0);
  // 首屏量完再单量一次 API：每条 list 都是一个独立引擎子进程，探针 fetch 若与面板自己的 load 抢跑，
  //   量到的就是被测量行为拖慢的首屏（2026-09-05：抢跑时 1071ms、不抢跑 ~850ms）。
  const apiMs = await page.evaluate(async () => { const a = performance.now(); await fetch('/api/rpa/flows', { headers: { Authorization: 'Bearer ' + localStorage.getItem('owlagent.token') } }); return Math.round(performance.now() - a); });
  console.log('  [perf] flows API 耗时', apiMs, 'ms（200 流程·稳态口径·一次性冷读已在上面单独立账）');
  const domNodes = await page.evaluate(() => document.querySelectorAll('*').length);
  ok(true, `[perf] 200 卡列表渲染 ${listMs}ms（阈 2000）`);
  // 稳态首屏（一次性冷读已在上面单独立账·此处不再混在一起）：
  //   实测 ~850ms＝引擎单次 list ~300-500ms（python 起 80ms + 引擎导入 ~170ms + 读+解析+校验 ~30ms）+ 200 张卡渲染。
  //   阈值收回 2s（2026-09-05·把 2026-09-04 放宽到 3s 的那次收回去），留 ~2.3 倍余量；UI 渲染与滚动全健康。
  //   「常驻引擎进程消掉每次 spawn 的 ~250ms 常数」若将来值得做，另立专项。
  ok(listMs < 2000, `列表首屏 < 2s（稳态·实测 ~0.85s；实际 ${listMs}ms）`);
  ok(true, `[perf] 全页 DOM 节点 ${domNodes}`);
  // 2) 滚动流畅度：滚 5 屏，每屏 scroll→下一帧 paint 耗时
  const scrollTimes = await page.evaluate(async () => {
    const content = document.querySelector('.content');
    const times = [];
    for (let i = 0; i < 5; i++) {
      const p = new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      const s = performance.now();
      content.scrollBy({ top: content.clientHeight });
      await p;
      times.push(Math.round(performance.now() - s));
      await new Promise((r) => setTimeout(r, 80));
    }
    return times;
  });
  const maxScroll = Math.max(...scrollTimes);
  ok(true, `[perf] 列表滚动 5 屏耗时 ${scrollTimes.join('/')}ms（阈 300/屏）`);
  ok(maxScroll < 300, `列表滚动每屏 < 300ms（最大 ${maxScroll}）`);
  // 3) 150 步编排器打开耗时 + 滚动
  // ★阈值换成「同机同刻的小流程尺」（2026-09-13·verify-2128 档实证）：空机校准的绝对 2s 在门禁自己的并发负载下
  //   天天假红（真回归没抓到、负载水位天天咬）。先量一台 3 步小流程的打开耗时当尺子，大流程阈值＝
  //   max(2000, 小尺×4)——真把 150 步渲染改慢（比如引了平方复杂度）在哪台机器上都照样红；负载只抬高水位、
  //   抬不高「大流程对小流程的倍数」。
  async function measureBuilderOpen(flowName, expectCards) {
    // 先回列表（若正在编排器里就收起），再点「编辑」并计到步骤卡渲染齐
    const collapse = page.locator('.builder-head button:has-text("收起")');
    if (await collapse.count() > 0) { await collapse.first().click().catch(() => {}); await page.waitForTimeout(400); }
    const t = performance.now();
    await page.locator(`.flow-card:has-text("${flowName}")`).first().locator('.mini:has-text("编辑")').click();
    await page.waitForFunction((n) => document.querySelectorAll('.scard').length >= n, expectCards, { timeout: 30000 });
    return Math.round(performance.now() - t);
  }
  const smallMs = await measureBuilderOpen('perf-harden-s000', 3);
  const builderMs = await measureBuilderOpen('perf-harden-big', 150);
  const mm = await page.locator('[data-testid="rpa-minimap"]').count();
  const perfCap = Math.max(2000, smallMs * 4);
  ok(true, `[perf] 150 步编排器渲染 ${builderMs}ms（同机小流程尺 ${smallMs}ms·阈 ${perfCap}） · 小地图${mm ? '出现' : '未出现'}`);
  ok(builderMs < perfCap, `编排器 150 步渲染 < ${perfCap}ms（同机小流程尺 ${smallMs}ms×4 与 2s 取大——负载抬高水位、抬不高倍数）`);
  const mmBlocks = await page.locator('.mm-block').count();
  ok(mmBlocks === 150, `小地图 150 块（实际 ${mmBlocks}）`);
  const builderScroll = await page.evaluate(async () => {
    const el = document.querySelector('.steps');
    const times = [];
    for (let i = 0; i < 5; i++) {
      const p = new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      const s = performance.now(); el.scrollBy({ top: el.clientHeight }); await p;
      times.push(Math.round(performance.now() - s));
      await new Promise((r) => setTimeout(r, 80));
    }
    return times;
  });
  ok(Math.max(...builderScroll) < 300, `编排器滚动每屏 < 300ms（${builderScroll.join('/')}）`);
  await page.locator('.builder-head button:has-text("收起")').click();
  await page.waitForTimeout(400);
  // 4) 运行历史（20 条账·每条 150 步·面板显示 10 条）
  const histT = performance.now();
  await page.locator('.flow-card:has-text("perf-harden-big")').first().locator('.mini:has-text("历史")').click();
  await page.waitForSelector('.run-line', { timeout: 60000 });
  const histMs = Math.round(performance.now() - histT);
  const runLines = await page.locator('.run-line').count();
  ok(true, `[perf] 历史区（${runLines} 条）打开 ${histMs}ms`);
  // 5) 概览页签：200 流程 × 20 条账聚合耗时（诚实量出来）
  const ovT = performance.now();
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForSelector('[data-testid="rpa-overview"] .ov-card, [data-testid="rpa-overview"] .err', { timeout: 120000 });
  await page.waitForFunction(() => { const el = document.querySelector('[data-testid="rpa-ov-count"]'); return !!el; }, null, { timeout: 120000 }).catch(() => null);
  const ovMs = Math.round(performance.now() - ovT);
  ok(true, `[perf] 概览聚合（200 流程）${ovMs}ms`);

  // ═══ 二、双主题对比度复查 ═══
  // 对比度算法：元素 color vs 一路往外找到的底色，半透明的从最外层往里叠着算，WCAG ≥ 4.5。
  // 颜色交给画布去认：新样式的浅色底多半是 color-mix，浏览器吐出来是 color(srgb …)，按 rgb() 写法去抠会整层漏掉。
  const CONTRAST_JS = `(() => {
    const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const known = new Map();
    const parse = (s) => {
      if (!known.has(s)) {
        paint.clearRect(0, 0, 1, 1); paint.fillStyle = s; paint.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
        known.set(s, [r, g, b, a / 255]);
      }
      return known.get(s);
    };
    const comp = (over, under) => over.map((c, i) => i < 3 ? c * over[3] + under[i] * (1 - over[3]) : 1);
    const lum = (c) => { const f = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
    const ratio = (a, b) => { const l1 = Math.max(lum(a), lum(b)), l2 = Math.min(lum(a), lum(b)); return (l1 + 0.05) / (l2 + 0.05); };
    const out = [];
    for (const sel of window.__SELS__) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.textContent.trim() || !el.offsetParent && el.tagName !== 'HTML') continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        const layers = [];
        for (let node = el; node; node = node.parentElement) {
          const layer = parse(getComputedStyle(node).backgroundColor);
          layers.push(layer);
          if (layer[3] >= 1) break;
        }
        const bg = layers.reverse().reduce((under, layer) => comp(layer, under), [255, 255, 255, 1]);
        out.push({ sel, text: el.textContent.trim().slice(0, 18), r: Math.round(ratio(comp(parse(cs.color), bg), bg) * 100) / 100 });
      }
    }
    return out;
  })()`;
  const contrastOf = (sels) => page.evaluate(`(${CONTRAST_JS})`.replace(/window\.__SELS__/, JSON.stringify(sels)));
  const TEXT_SELS = [
    '.rpa-page .dim', '.rpa-page .badge', '.rpa-page .step-st', '.rpa-page .step-tag', '.rpa-page .quality',
    '.rpa-page .pmod-desc', '.rpa-page .ov-label', '.rpa-page .ov-num', '.rpa-page .ov-bar-day',
    '.rpa-page .ov-top-count', '.rpa-page .cal-wd', '.rpa-page .warn-text', '.rpa-page .dry-mark',
    '.rpa-page .fd-b', '.rpa-page .verdiff-badge', '.rpa-page .keys-row kbd', '.rpa-page .brand-text .dim',
    '.rpa-page .err', '.rpa-page .ok', '.rpa-page .rec-type', '.rpa-page .cost-chip',
  ];
  const openRpaList = async () => {
    await page.keyboard.press('ControlOrMeta+k'); await page.waitForTimeout(600);
    await page.keyboard.type('RPA'); await page.waitForTimeout(400);
    await page.locator('text=RPA 流程自动化').first().click();
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });
  };
  for (const theme of ['dark', 'light']) {
    console.log(`主题复查：${theme}`);
    await page.evaluate((t) => { localStorage.setItem('owlagent.theme', t); }, theme);
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500);
    await openRpaList();
    await page.waitForSelector('.flow-card', { timeout: 30000 });
    const shots = [];
    // 列表态（含历史开着的大流程卡）
    await page.locator('.flow-card:has-text("perf-harden-big")').first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    const listRes = await contrastOf(TEXT_SELS);
    const bad = listRes.filter((x) => x.r < 4.5);
    ok(listRes.length > 0 && bad.length === 0, `${theme} 列表态对比度 ≥4.5（样本 ${listRes.length}·最低 ${listRes.length ? Math.min(...listRes.map((x) => x.r)) : '-'}）` + (bad.length ? '，不过：' + bad.slice(0, 5).map((b) => `${b.sel}[${b.text}]=${b.r}`).join(' ') : ''));
    shots.push(['list', await page.screenshot()]);

    // 体检报告弹层（含 warn-text 琥珀字）
    await page.locator('[data-testid="rpa-health-btn"]').click();
    await page.waitForSelector('[data-testid="rpa-health-report"]', { timeout: 30000 });
    await page.waitForTimeout(300);
    const healthRes = await contrastOf(['.health-line .dim', '.warn-text', '.health-total', '.badge.fragile', '.badge.error']);
    const hBad = healthRes.filter((x) => x.r < 4.5);
    ok(healthRes.length > 0 && hBad.length === 0, `${theme} 体检报告弹层对比度（样本 ${healthRes.length}·最低 ${healthRes.length ? Math.min(...healthRes.map((x) => x.r)) : '-'}）` + (hBad.length ? '，不过：' + hBad.slice(0, 4).map((b) => `${b.sel}=${b.r}`).join(' ') : ''));
    shots.push(['health', await page.screenshot()]);
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);

    // 编排器 + 小地图 + 快捷键弹层
    await page.locator('button:has-text("可视化搭建")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 10000 });
    await page.waitForTimeout(600);
    await page.locator('[data-testid="rpa-keys-help"]').click();
    await page.waitForTimeout(300);
    shots.push(['builder-keys', await page.screenshot()]);
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
    const bldRes = await contrastOf(['.skind', '.schev', '.gcount', '.badge-high', '.excluded-item']);
    const bBad = bldRes.filter((x) => x.r < 4.5);
    ok(bldRes.length > 0 && bBad.length === 0, `${theme} 编排器/模块库对比度（样本 ${bldRes.length}·最低 ${bldRes.length ? Math.min(...bldRes.map((x) => x.r)) : '-'}）` + (bBad.length ? '，不过：' + bBad.slice(0, 4).map((b) => `${b.sel}=${b.r}`).join(' ') : ''));
    await page.locator('.builder-head button:has-text("收起")').click(); await page.waitForTimeout(400);

    // 日历 + 概览
    await page.locator('.view-tabs .chip:has-text("日历")').click(); await page.waitForTimeout(800);
    shots.push(['calendar', await page.screenshot()]);
    await page.locator('.view-tabs .chip:has-text("概览")').click();
    await page.waitForSelector('[data-testid="rpa-ov-count"]', { timeout: 120000 });
    await page.waitForTimeout(400);
    shots.push(['overview', await page.screenshot()]);
    const ovRes = await contrastOf(['.ov-label', '.ov-num', '.ov-bar-day', '.ov-section-title', '.ov-top-count']);
    const oBad = ovRes.filter((x) => x.r < 4.5);
    ok(ovRes.length > 0 && oBad.length === 0, `${theme} 概览仪表盘对比度（样本 ${ovRes.length}·最低 ${ovRes.length ? Math.min(...ovRes.map((x) => x.r)) : '-'}）` + (oBad.length ? '，不过：' + oBad.slice(0, 4).map((b) => `${b.sel}=${b.r}`).join(' ') : ''));
    // 存证据截图
    const { writeFileSync: wf } = await import('node:fs');
    const outDir = artifactsDir('headless-rpa-hardening');
    for (const [name, buf] of shots) wf(path.join(outDir, `_rpa-hardening-${theme}-${name}.png`), buf);
    console.log(`  [截图] ${shots.length} 张 → ${outDir}`); // 打绝对路径：证据图挪出工作树也一眼找得到
  }

  // ═══ 清理：直接删压测流程文件 + 运行账（store 是纯文件存储·按名字精确认；走 API 删 200 个要逐个起引擎、慢且易静默丢）═══
  console.log('清理压测数据…');
  const { readdirSync: rds } = await import('node:fs');
  const FLOWS_DIR = path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), 'rpa', 'flows');
  let removedFlows = 0, removedRuns = 0;
  for (const fn of rds(FLOWS_DIR)) {
    if (!fn.endsWith('.json')) continue;
    const p = path.join(FLOWS_DIR, fn);
    try {
      const d = JSON.parse(readFileSync(p, 'utf8'));
      if (String(d.name || '').startsWith('perf-harden') || String(d.name || '').startsWith('perf-probe')) { rmSync(p); removedFlows++; }
    } catch { /* 非 JSON 跳过 */ }
  }
  for (const fn of rds(RUNS_DIR)) {
    if (!fn.endsWith('.json')) continue;
    const p = path.join(RUNS_DIR, fn);
    try {
      const runs = JSON.parse(readFileSync(p, 'utf8'));
      if (Array.isArray(runs) && runs.some((r) => String(r.flow_name || '').startsWith('perf-harden'))) { rmSync(p); removedRuns++; }
    } catch { /* 非 JSON 跳过 */ }
  }
  const left = await (await fetch(`${BASE}/api/rpa/flows`, { headers: AUTH })).json();
  const remain = (left.flows || []).filter((f) => /perf-harden|perf-probe/.test(f.name)).length;
  ok(remain === 0, `压测数据清理干净（流程 ${removedFlows}·运行账 ${removedRuns}·残留 ${remain}）`);
  await page.evaluate(() => { localStorage.removeItem('owlagent.theme'); }); // 还原成没选过主题
  await browser.close();

  console.log(`\n结果：${pass} 过 / ${fail} 挂`);
  if (fail) { console.log('挂的项：', fails.join('；')); process.exit(1); }
}
main().catch((e) => { console.error('环境失败：', e); process.exit(2); });
