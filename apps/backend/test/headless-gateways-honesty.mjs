// OA-20260819-03 网关状态失真修复·无头浏览器亲验（隔离实例：自起后端+临时数据根+空闲端口，绝不碰 8787 / 真实数据）：
// 造「库存被置过 connected、但本进程没有任何收发循环」的通道（telegram 无常驻网关 + wechat 未配置）→
// 网关管理页徽标必须如实「已配置待接入/未配置」（绝不挂绿「已连接」）、不支持的按钮禁用且悬浮说明原因、
// 健康检查注明来源（实时探针/库存状态）+ 时间戳；「重启全部」只汇总可重启的。深浅主题截图留证。
// 跑法：node test/_run-rpa-isolated.mjs headless-gateways-honesty.mjs 。退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const APP_DATA = process.env.OWLAGENT_APP_DATA || '';
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };

  // ① 造通道：telegram（凭据类·无常驻网关）+ wechat（扫码类·未配置）
  const mk = async (body) => {
    const r = await fetch(BASE + '/api/channels', { method: 'POST', headers: auth, body: JSON.stringify(body) });
    const j = await r.json();
    return j.channel || j;
  };
  const tg = await mk({ platform: 'telegram', name: '验收TG网关', credentials: { botToken: 'fake-token' } });
  const wx = await mk({ platform: 'wechat', name: '验收微信' });
  ok(tg?.id && wx?.id, '验收通道已创建（telegram + wechat）');

  // ② 把 telegram 的库存状态改成 connected（模拟黑盒场景：库存存过「已连接」但本进程没有任何循环）
  const chFile = path.join(APP_DATA, 'channels.json');
  const chData = JSON.parse(readFileSync(chFile, 'utf8'));
  let patched = 0;
  for (const u of Object.values(chData.users || {})) {
    for (const c of u.list || []) {
      if (c.id === tg.id) { c.status = 'connected'; patched++; }
    }
  }
  writeFileSync(chFile, JSON.stringify(chData), 'utf8');
  ok(patched === 1, '已把 telegram 库存状态置为 connected（模拟历史遗留的库存谎言）');

  // ③ API 层断言：能力矩阵如实分层
  const gr = await (await fetch(BASE + '/api/gateways', { headers: auth })).json();
  const gTg = (gr.gateways || []).find((g) => g.id === tg.id);
  const gWx = (gr.gateways || []).find((g) => g.id === wx.id);
  ok(gTg?.status === 'connected', '库存 connected 原样透出（可溯源）');
  ok(gTg?.displayStatus === 'configured', '★ telegram 库存 connected 但无运行时 → displayStatus=已配置待接入（不挂绿）');
  ok(gTg?.live === false && gTg?.runtime === false, 'telegram live=false · runtime=false');
  ok(gTg?.supportsHealth === false && gTg?.supportsRestart === false, 'telegram 无双能力（按钮应禁用）');
  ok(typeof gTg?.restartReason === 'string' && gTg.restartReason.includes('引擎'), 'telegram 带不可重启原因（待引擎接入）');
  ok(gTg && gTg.connectedAt === undefined && gTg.lastHeartbeat === undefined, '无真值时间戳就不给');
  ok(gWx?.displayStatus === 'unconfigured' && gWx?.runtime === true, 'wechat 未配置 · 有运行时');
  ok(gWx?.supportsHealth === true && gWx?.supportsRestart === false, 'wechat 有实时探针 · 未连接不可重启');

  // 健康检查 API：来源注明（stored=库存状态 / live=实时探针）+ 时间戳
  const hTg = await (await fetch(BASE + `/api/gateways/${tg.id}/health`, { headers: auth })).json();
  ok(hTg.probe === 'stored' && hTg.healthy === false, '★ telegram 健康检查=库存状态（非实时探针）·不打包票 healthy');
  ok(String(hTg.note || '').includes('库存状态'), 'telegram 健康检查 note 注明「库存状态」');
  ok(typeof hTg.checkedAt === 'number', '健康检查带时间戳');
  const hWx = await (await fetch(BASE + `/api/gateways/${wx.id}/health`, { headers: auth })).json();
  ok(hWx.probe === 'live' && hWx.healthy === false, 'wechat 健康检查=实时探针（循环未跑→不谎报健康）');
  ok(String(hWx.note || '').includes('实时探针'), 'wechat 健康检查 note 注明「实时探针」');

  // 重启 API：telegram 绝不伪造已重启；restart-all 没有可重启的 → 诚实说明
  const rTg = await (await fetch(BASE + `/api/gateways/${tg.id}/restart`, { method: 'POST', headers: auth, body: '{}' })).json();
  ok(rTg.ok === false && String(rTg.reason || '').includes('引擎'), 'telegram 重启 → ok:false + 诚实说明（不伪造已重启）');
  const rAll = await (await fetch(BASE + '/api/gateways/restart-all', { method: 'POST', headers: auth, body: '{}' })).json();
  ok(rAll.ok === false && rAll.restarted === 0, 'restart-all 无可重启 → ok:false（只汇总可重启的）');

  // ④ UI 层断言：徽标/按钮/悬浮原因 三者一致（浅 + 深主题截图留证）
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    window.localStorage.setItem('owlagent.tourDone', '1');
  }, token);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  // Ctrl+K → 网关管理
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('网关管理');
  await page.waitForTimeout(500);
  await page.locator('text=网关管理').first().click();
  await page.waitForSelector('[data-testid="gw-item-telegram"]', { timeout: 30000 });

  const badgeTg = page.locator('[data-testid="gw-badge-telegram"]');
  const badgeTgText = (await badgeTg.innerText()).trim();
  ok(badgeTgText === '已配置待接入', `★ telegram 徽标=「已配置待接入」（现=${badgeTgText}）`);
  const badgeTgCls = (await badgeTg.getAttribute('class')) || '';
  ok(!badgeTgCls.includes('green'), '★ telegram 徽标绝不挂绿');
  const badgeWx = (await page.locator('[data-testid="gw-badge-wechat"]').innerText()).trim();
  ok(badgeWx === '未配置', `wechat 徽标=「未配置」（现=${badgeWx}）`);
  // 页面上绝不出现绿色「已连接」徽标（本场景无任何真在线通道）
  ok(await page.locator('.badge.green').count() === 0, '★ 整页没有一个绿色「已连接」徽标（说明/徽标/操作三者一致）');

  // 按钮能力闸：telegram 双禁用 + 悬浮说明；wechat 健康可查、重启禁用带原因
  const hBtnTg = page.locator('[data-testid="gw-health-telegram"]');
  ok(await hBtnTg.isDisabled(), 'telegram 健康检查按钮禁用');
  ok(String(await hBtnTg.getAttribute('title') || '').includes('实时健康探针'), 'telegram 健康按钮悬浮说明原因');
  const rBtnTg = page.locator('[data-testid="gw-restart-telegram"]');
  ok(await rBtnTg.isDisabled(), 'telegram 重启按钮禁用');
  ok(String(await rBtnTg.getAttribute('title') || '').includes('引擎'), 'telegram 重启按钮悬浮说明原因（待引擎接入）');
  ok(await page.locator('[data-testid="gw-restart-wechat"]').isDisabled(), 'wechat 未连接 → 重启禁用');
  ok(String(await page.locator('[data-testid="gw-restart-wechat"]').getAttribute('title') || '').includes('扫码'), 'wechat 重启悬浮说明（需扫码连接）');
  const allBtn = page.locator('[data-testid="gw-restart-all"]');
  ok(await allBtn.isDisabled(), '★ 重启全部禁用（没有可重启的）');

  // 健康检查点一下（wechat·实时探针）：回执注明来源 + 时间
  await page.locator('[data-testid="gw-health-wechat"]').click();
  await page.waitForTimeout(800);
  const noteText = await page.locator('[data-testid="gw-item-wechat"] .inote').innerText();
  ok(noteText.includes('实时探针'), `健康检查回执注明「实时探针」（现=${noteText.slice(0, 80)}…）`);

  // 深浅主题截图（gitignored 留证）
  // 路径必走 fileURLToPath——URL.pathname 在含中文的仓库路径下是百分号编码的，直接拿去写盘会写出畸形目录（真机踩过）。
  const shotDir = path.dirname(fileURLToPath(import.meta.url));
  await page.screenshot({ path: path.join(shotDir, '_oa03-gateways-light.png') });
  // 主题在 App 启动时从 localStorage 读取——切深色必须改 localStorage 后整页重载再重开面板
  await page.evaluate(() => window.localStorage.setItem('owlagent.theme', 'dark'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('网关管理');
  await page.waitForTimeout(500);
  await page.locator('text=网关管理').first().click();
  await page.waitForSelector('[data-testid="gw-item-telegram"]', { timeout: 30000 });
  const darkOn = await page.evaluate(() => document.documentElement.dataset.theme);
  ok(darkOn === 'dark', `深色主题真生效（data-theme=${darkOn}）`);
  await page.screenshot({ path: path.join(shotDir, '_oa03-gateways-dark.png') });
  // 深色下徽标仍不挂绿
  ok(!(await page.locator('[data-testid="gw-badge-telegram"]').getAttribute('class') || '').includes('green'), '深色主题下 telegram 徽标仍不挂绿');
  ok((await page.locator('[data-testid="gw-badge-telegram"]').innerText()).trim() === '已配置待接入', '深色主题下徽标文案不变');
  console.log('  截图：apps/backend/test/_oa03-gateways-{light,dark}.png');

  await browser.close();

  // ⑤ 清理：删掉验收通道
  for (const id of [tg.id, wx.id]) {
    await fetch(BASE + `/api/channels/${id}`, { method: 'DELETE', headers: auth });
  }
  const after = await (await fetch(BASE + '/api/gateways', { headers: auth })).json();
  ok(!(after.gateways || []).some((g) => g.id === tg.id || g.id === wx.id), '验收通道已清理干净');
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
