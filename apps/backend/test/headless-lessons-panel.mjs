// 经验账本面板·无头真跑验收（2026-10-19·Harness² 借鉴的「可干预」那一半）
//
// 验什么（全部打真界面，不读源码断言）：
//   ① 种进账本的两条经验在面板里列出来，且**证据可见**（不是只给一句结论）；
//   ② 单条删除：删完那一条消失、接口同步少一条；
//   ③ 总开关：关掉后接口 enabled=false，再打开恢复 true；
//   ④ 全部删除（两段确认）：第一次点只是改文案，第二次才真清空，接口 lessons 变空。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-lessons-panel.mjs`。
import { freePort } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
  const TOKEN = 'e2e-lessons-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-lessons-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  // 账本在启动时读盘：先种两条（一条带来源对话，验「打开来源对话」按钮）
  mkdirSync(path.join(appData, 'harness'), { recursive: true });
  writeFileSync(path.join(appData, 'harness', 'lessons.json'), JSON.stringify({
    lessons: {
      admin: [
        { id: 'lsn-e2e-a', text: '用户中途停止时，先把最小可交付做完再扩展', evidence: 'stopped=true openPlanSteps=2', tags: ['停止'], createdAt: Date.now(), uses: 0, convId: 'conv-lessons-src' },
        { id: 'lsn-e2e-b', text: '同一需求重试 3 次：动手前先复述需求', evidence: 'retries=3', tags: ['重试'], createdAt: Date.now() - 1000, uses: 2 },
      ],
    },
    disabled: [],
  }), 'utf8');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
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
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头桩', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'fake', models: ['chat-x'] });
    if (!pr?.provider?.id) throw new Error('夹具失效：服务商没配上');
    await api('POST', '/api/models/default', { providerId: pr.provider.id, model: 'chat-x' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 950 } })).newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const sk = page.locator('button.skip:has-text("跳过")');
    if (await sk.count() > 0) { await sk.first().click(); await sleep(600); }

    // 打开面板（命令面板搜「经验账本」）
    await page.keyboard.press('ControlOrMeta+k');
    await page.locator('input.cp-input').waitFor({ timeout: 10000 });
    await page.locator('input.cp-input').fill('经验账本');
    await sleep(400);
    await page.keyboard.press('Enter');
    await page.locator('.lessons-panel').waitFor({ timeout: 10000 });

    // ① 列出 + 证据可见
    const body0 = await page.locator('.lessons-panel').innerText();
    ok(body0.includes('最小可交付'), '① 账本条目列出来了');
    ok(body0.includes('openPlanSteps=2'), '① 每条都带着证据（不是只给结论）');
    ok((await page.locator('.ls-item').count()) === 2, '① 两条都在');
    ok((await page.locator('.ls-link').count()) === 1, '① 带来源对话的那条有「打开来源对话」');

    // ② 单条删除 → 接口少一条
    await page.locator('.ls-item .ls-del').first().click();
    await sleep(800);
    const apiAfterDel = await api('GET', '/api/harness/lessons');
    ok((apiAfterDel.lessons || []).length === 1, '② 删一条后接口只剩一条');

    // ③ 总开关
    const cb = page.locator('.lessons-panel input[type=checkbox]');
    await cb.click(); await sleep(600);
    ok((await api('GET', '/api/harness/lessons')).enabled === false, '③ 关掉后接口 enabled=false');
    await cb.click(); await sleep(600);
    ok((await api('GET', '/api/harness/lessons')).enabled === true, '③ 再打开恢复 enabled=true');

    // ④ 全部删除：第一次只改文案，第二次才真清
    const bulk = page.locator('.bulk-del');
    await bulk.click(); await sleep(300);
    ok((await bulk.innerText()).includes('再点一次'), '④ 第一次点只改文案（两段确认）');
    await bulk.click(); await sleep(900);
    const apiAfterAll = await api('GET', '/api/harness/lessons');
    ok((apiAfterAll.lessons || []).length === 0, '④ 清空后接口 lessons 为空');
    ok((await page.locator('.lessons-panel').innerText()).includes('还没有经验'), '④ 面板转空态');
  } catch (e) {
    console.error('E2E_ERROR', e);
    fail++;
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main().catch((e) => { console.error(e); process.exit(2); });
