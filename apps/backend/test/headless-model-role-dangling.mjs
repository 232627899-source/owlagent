// 在隔离目录中还原旧版缺失的生图分配，检查提示、重新分配与刷新后的状态。
// 同时验证现行接口会拒绝无效分配，且已配置的视频用途不受影响。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-model-role-dangling.mjs`。
import { freePort } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = process.env.OWLAGENT_TEST_APP
  ? path.resolve(process.env.OWLAGENT_TEST_APP, 'apps/backend')
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

async function waitReady(base, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-dangling-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-dangling-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    windowsHide: true,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' },
    stdio: 'ignore',
  });
  registerSmokeCleanup([server], [dataRoot]);

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); return finishSmoke(2, [server], [dataRoot]); }
    const auth = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
    const api = async (m, p, b) => (await fetch(BASE + p, { method: m, headers: auth, body: b ? JSON.stringify(b) : undefined })).json().catch(() => ({}));
    // 夹具：一家服务商（对话 + 视频模型各一），视频指定到它（有效）；生图指定到一家已不在的服务商（悬空·共享被收回后就是这个样子）
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头桩', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'fake', models: ['chat-x', 'seedance-video-x', 'seedream-image-x'] });
    const pid = pr?.provider?.id;
    if (!pid) throw new Error('夹具失效：服务商没配上');
    await api('POST', '/api/models/default', { providerId: pid, model: 'chat-x' });
    await api('POST', '/api/models/roles', { role: 'video', providerId: pid, model: 'seedance-video-x' });
    const set = await api('POST', '/api/models/roles', { role: 'image', providerId: 'ghost-provider', model: 'gpt-image-2' });
    ok(set.ok === false && !set.roles, '新接口拒绝为不存在的服务商设置用途');
    // 兼容场景来自升级前的文件。只写本测试创建的临时账号库。
    const file = path.join(appData, 'models.json');
    const db = JSON.parse(readFileSync(file, 'utf8'));
    const own = Object.values(db.users).find(x => x.providers.some(p => p.id === pid));
    if (own?.roles?.video?.model !== 'seedance-video-x' || own.roles.image) throw new Error('初始分配不正确');
    own.roles.image = { providerId: 'ghost-provider', model: 'gpt-image-2' };
    writeFileSync(file, JSON.stringify(db), 'utf8');
    const loaded = await api('GET', '/api/models/providers');
    if (loaded.roles?.image?.providerId !== 'ghost-provider') throw new Error('测试用旧配置未被读取');
    const executablePath = process.env.OWLAGENT_TEST_CHROME;
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: 'chrome' }) });
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message.slice(0, 200)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    const openModels = async () => {
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page.locator('.composer-input').waitFor({ timeout: 15000 });
      await page.locator('.composer-input').press('ControlOrMeta+k');
      await page.locator('.cp-input').fill('模型配置');
      await page.locator('.cp-input').press('Enter');
      await page.locator('.purpose-nav .mtab').first().waitFor({ timeout: 15000 });
      await page.locator('.library .model-search input').waitFor();
    };
    await openModels();
    const tab = (label) => page.locator('.purpose-nav .mtab', { hasText: label }).first();
    ok(await tab('生图').locator('.tab-dot.warn').count() === 1, '「生图」大类亮「!」（指定已悬空）');
    ok(await tab('生图').locator('.tab-dot:not(.warn)').count() === 0, '「生图」大类不再亮「已配置」圆点');
    ok(await tab('视频').locator('.tab-dot.warn').count() === 0, '「视频」没有「!」');

    await tab('视频').click();
    const active = (id) => page.locator('.model-line[data-model="' + id + '"] .assigned:not(.empty)');
    ok(await active('seedance-video-x').count() === 1, '有效的视频分配在当前分配列显示');
    ok(await page.locator('[data-testid="model-role-dangling"]').count() === 0, '视频小类没有悬空提示（没悬空的一个字不变）');

    await tab('生图').click();
    const sub = page.locator('.sound-sub', { hasText: '生图' }).first();
    ok(await sub.locator('.tab-dot.warn').count() === 1, '「生图」小类亮「!」');
    const tip = page.locator('[data-testid="model-role-dangling"]');
    ok(await tip.count() === 1, '生图顶上有一句悬空提示');
    const tipText = (await tip.count()) ? await tip.first().innerText() : '';
    ok(/gpt-image-2/.test(tipText) && /已不在/.test(tipText) && /重新选择/.test(tipText), `显示原来的型号，提示重新选择（${tipText.slice(0, 60)}）`);
    if (process.env.OWL_PROOF_PNG) await page.screenshot({ path: process.env.OWL_PROOF_PNG }); // 要看图时给个落点（缺省不留文件）

    await page.locator('.model-line[data-model="seedream-image-x"] .more').click();
    await page.locator('button[data-purpose="image"]').click();
    await tip.waitFor({ state: 'hidden', timeout: 6000 });
    const repaired = await api('GET', '/api/models/providers');
    ok(repaired.roles?.image?.providerId === pid && repaired.roles?.image?.model === 'seedream-image-x', '生图按选择的连接和型号保存');
    ok(repaired.roles?.video?.model === 'seedance-video-x', '原视频分配保持不变');
    await openModels();
    ok(await tab('生图').locator('.tab-dot.warn').count() === 0, '重新打开后不再提示生图分配异常');
    await tab('生图').click();
    ok(await tip.count() === 0 && await active('seedream-image-x').count() === 1, '新的生图分配在刷新后正确显示');
    ok(!errors.length, '没有浏览器运行错误');
  } catch (e) {
    console.error('E2E_ERROR', e);
    fail++;
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) console.log('失败项：', fails.join(' | '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
