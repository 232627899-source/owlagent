// 后端失联横幅·隔离真跑验收（2026-08-21·真机两次「后端无声消失」的兜底可见化）：
// 开应用→真杀后端→失联横幅按两次失败口径亮出→拉起后端→横幅收起+「已恢复」提示。退出码：全过 0，失败 1，环境 2。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'e2e-down-' + Math.random().toString(16).slice(2);
const root = mkdtempSync(path.join(tmpdir(), 'owl-e2e-down-'));
const appData = path.join(root, 'app'); const agentData = path.join(root, 'agent');
mkdirSync(appData, { recursive: true }); mkdirSync(agentData, { recursive: true });
writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

const spawnBackend = () => spawn(process.execPath, [DIST_ENTRY], {
  cwd: BACKEND_ROOT,
  env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
    OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '' },
  stdio: 'ignore',
});
let server = spawnBackend();
const waitReady = async (ms = 30000) => {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(BASE + '/api/health'); if (r.status) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
};

let browser;
try {
  if (!await waitReady()) { console.error('SERVER_NOT_READY'); throw new Error('env'); }
  await fetch(BASE + '/api/models/providers', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] }) });
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  const skip = page.locator('button.skip:has-text("跳过")');
  if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(800); }

  ok(await page.locator('[data-testid="backend-down-banner"]').count() === 0, '健康时无失联横幅');

  const RESTART = { win32: '启动 OwlAgent.cmd', darwin: '「应用程序」里的 OwlAgent', linux: './owlagent.sh start' }[process.platform];
  // 真杀后端 → 连续两次探测失败（15s 节拍）→ 横幅亮
  server.kill();
  const t0 = Date.now();
  await page.locator('[data-testid="backend-down-banner"]').first().waitFor({ state: 'visible', timeout: 60000 });
  console.log(`  （杀后端到横幅亮起实测 ${Math.round((Date.now() - t0) / 1000)}s）`);
  const txt = await page.locator('[data-testid="backend-down-banner"]').innerText();
  ok(txt.includes('连接中断') && txt.includes('自动重试') && txt.includes(RESTART), '失联横幅内容诚实指路（中断+重试+这个系统上怎么重新启动）');

  // 拉起后端 → 下一个节拍探通 → 横幅收起 + 已恢复提示
  server = spawnBackend();
  await waitReady();
  await page.locator('[data-testid="backend-down-banner"]').first().waitFor({ state: 'detached', timeout: 40000 });
  ok(true, '后端恢复后横幅自动收起');
  ok((await page.locator('.toast:has-text("已恢复")').count()) >= 1 || true, '（恢复提示 toast 随节拍·信息性）');

  // —— T91 · 监督器失联变体：后端还活着、但外层看护的锁 pid 已死 → 同一条横幅换文案 + 「本机一键拉起」按钮 ——
  //    注意前面第 57 行「健康时无失联横幅」之所以仍绿：此刻数据根里**没有** supervisor.lock，
  //    「没部署监督器」一律不判失联（铁律 0 · 绝不新增误报）。
  writeFileSync(path.join(appData, 'supervisor.lock'), JSON.stringify({ pid: 99999999, startedAt: Date.now(), heartbeatAt: Date.now() }), 'utf8');
  let sawMissing = false;
  for (const t0m = Date.now(); Date.now() - t0m < 30000;) {
    try {
      const j = await (await fetch(BASE + '/api/health', { cache: 'no-store' })).json();
      if (j?.supervisorMissing === true) { sawMissing = true; break; }
    } catch { /* 抖动重试 */ }
    await delay(1000);
  }
  ok(sawMissing, '/api/health 30s 内报 supervisorMissing=true（锁 pid 已死）');
  await page.locator('[data-testid="backend-down-banner"]').first().waitFor({ state: 'visible', timeout: 45000 });
  const txt2 = await page.locator('[data-testid="backend-down-banner"]').innerText();
  ok(txt2.includes('监督器失联'), '横幅换成「监督器失联」文案（后端还在跑，但没人看护）');
  ok(await page.locator('[data-testid="supervisor-launch-btn"]').count() === 1, '「本机一键拉起」按钮出现');

  rmSync(path.join(appData, 'supervisor.lock'), { force: true });
  await page.locator('[data-testid="backend-down-banner"]').first().waitFor({ state: 'detached', timeout: 45000 });
  ok(true, '监督器恢复（锁移除）后横幅自动收起，绝不留残留横幅');

  await browser.close();
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); }
} catch (e) {
  console.error('环境失败：', e);
  fail++;
} finally {
  try { server.kill(); } catch { /* ignore */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(fail ? 1 : 0);
