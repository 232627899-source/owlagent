// T53 StudioEditor 拆分·无头对照验收（2026-09-03）：隔离实例驱动 命令面板→录屏创作→「打开视频文件」喂 4 秒测试视频
//   进入剪辑器，采集 默认态/时间线选中/多选/智能剪辑抽屉/快捷处理抽屉/字幕抽屉/片段右键菜单/我的工程面板 的
//   DOM 骨架几何+关键样式 JSON 与截图。拆分前后各跑一次（OWL_PARITY_OUT 指不同目录）背靠背对比 = 交互零差异的证据。
//   ⚠对比必须背靠背同场次采（跨场次采集侧机器态漂移会造假差——headless-skills-parity 已实证，规约见其头注）。
//   经 _run-rpa-isolated.mjs 跑（临时数据根+空闲端口+假 provider），绝不碰 8787 与真实数据根。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const TOKEN = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || '.', '.token'), 'utf8').trim();
const OUT = process.env.OWL_PARITY_OUT || path.join(tmpdir(), 'owl-studio-parity');
mkdirSync(OUT, { recursive: true });
const CLIP = readFileSync(path.join('test', 'fixtures', 'studio-parity-clip.mp4'));
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

const PROBES = [
  '.studio-editor', '.se-toolbar', '.se-body', '.se-rail', '.se-left', '.se-drawer-body', '.se-materials', '.se-texttool',
  '.se-preview', '.se-stage', '.se-transport', '.se-props', '.se-field', '.se-timeline', '.se-tl-tools', '.se-ruler', '.se-track', '.se-clip',
  '.se-substyle', '.se-tts', '.se-speed', '.se-box', '.se-openpanel', '.se-openpanel-item', '.se-clipmenu', '.se-caps', '.se-aicut-review',
  '.se-export-bar', '.se-save-bar', '.se-marquee', '.se-playhead', '.se-op', '.se-ops-catbtns',
];
const STYLE_KEYS = ['display', 'position', 'visibility', 'width', 'height', 'top', 'left', 'right', 'bottom',
  'margin-top', 'padding', 'font-size', 'font-weight', 'line-height', 'color', 'background-color',
  'border-radius', 'border-top-width', 'box-shadow', 'z-index', 'overflow', 'opacity', 'flex-direction', 'gap'];

async function domOutline(page) {
  return page.evaluate(({ probes, styleKeys }) => {
    const out = {};
    const getStyle = (el) => {
      const cs = getComputedStyle(el); const s = {};
      for (const k of styleKeys) s[k] = cs.getPropertyValue(k);
      return s;
    };
    for (const sel of probes) {
      const el = document.querySelector(sel);
      if (!el) { out[sel] = null; continue; }
      const r = el.getBoundingClientRect();
      out[sel] = { rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, styles: getStyle(el) };
    }
    return out;
  }, { probes: PROBES, styleKeys: STYLE_KEYS });
}

async function snap(page, name) {
  const outline = await domOutline(page);
  writeFileSync(path.join(OUT, `outline-${name}.json`), JSON.stringify(outline, null, 1), 'utf8');
  await page.screenshot({ path: path.join(OUT, `shot-${name}.png`) });
  console.log(`  [snap] ${name}`);
  return outline;
}

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 160)));
await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, TOKEN);

// —— ① 首页 → 命令面板 → 录屏创作 ——
await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.composer-input', { timeout: 60000 });
await page.keyboard.press('ControlOrMeta+k');
await page.waitForSelector('.cp-input', { timeout: 30000 });
await page.fill('.cp-input', '录屏');
await page.locator('[data-command=studio]').click();
await page.waitForSelector('.recrow', { timeout: 10000 }); // StudioPanel 已开
ok(true, '命令面板打开录屏创作面板');

// —— ② 喂测试视频进剪辑器 ——
await page.setInputFiles('input[accept="video/*"]', {
  name: 'studio-parity-clip.mp4', mimeType: 'video/mp4', buffer: CLIP,
});
await page.waitForSelector('.studio-editor', { timeout: 45000 });
await page.waitForSelector('.se-timeline', { timeout: 45000 });
await page.waitForTimeout(1500); // 视频元数据/首帧/时间线装配
const clipN = await page.locator('.se-clip').count();
ok(clipN >= 1, `时间线有片段（${clipN} 个）`);

// —— T1 默认态（素材抽屉 + 无选中 → 属性面板草稿/空态分支） ——
await snap(page, 't1-default');

// —— T2 单选片段 → 属性面板单选分支 ——
await page.locator('.se-clip').first().click();
await page.waitForTimeout(500);
await snap(page, 't2-selected');

// —— T3 智能剪辑抽屉 ——
await page.locator('.se-rail-btn', { hasText: '智能剪辑' }).first().click();
await page.waitForTimeout(400);
await snap(page, 't3-aicut');
ok(await page.locator('.se-drawer-body').count() >= 1, 'T3 抽屉主体在列');

// —— T4 快捷处理抽屉（转换取图） ——
await page.locator('.se-rail-btn', { hasText: '转换取图' }).first().click();
await page.waitForTimeout(400);
await snap(page, 't4-op');

// —— T5 字幕抽屉 ——
await page.locator('.se-rail-btn', { hasText: '字幕' }).first().click();
await page.waitForTimeout(400);
await snap(page, 't5-text');

// —— T6 素材抽屉 + 多选（Ctrl 点第二个片段；只有一个片段则跳过——两侧同口径） ——
await page.locator('.se-rail-btn', { hasText: '素材' }).first().click();
await page.waitForTimeout(300);
if ((await page.locator('.se-clip').count()) >= 2) {
  await page.locator('.se-clip').nth(1).click({ modifiers: ['ControlOrMeta'] });
  await page.waitForTimeout(400);
  await snap(page, 't6-multi');
} else {
  console.log('  [skip] 仅 1 个片段，跳过多选态');
}

// —— T7 片段右键菜单 ——
await page.locator('.se-clip').first().click({ button: 'right' });
await page.waitForTimeout(500);
await snap(page, 't7-clipmenu');
await page.keyboard.press('Escape');
await page.waitForTimeout(250);

// —— T8 我的工程面板（顶栏「打开工程」——se-proj-btn 有两个，必须按文案点） ——
const projBtn = page.locator('.se-proj-btn', { hasText: '打开工程' });
if (await projBtn.count()) {
  await projBtn.first().click();
  await page.waitForTimeout(600);
  await snap(page, 't8-projects');
} else {
  console.log('  [skip] 工程按钮不可见');
}

await browser.close();
console.log(`\n小结：PASS ${pass} / FAIL ${fail}；工件目录 ${OUT}`);
if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
process.exit(0);
