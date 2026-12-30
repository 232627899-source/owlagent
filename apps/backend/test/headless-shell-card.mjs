// 终端卡一条命令一行·失败排前带人话（2026-09-26 用户：云端「终端 · 13 条命令挤在一起看不清了」；本机那次两条失败只有英文报错）·无头真跑验收
//
// 背景：终端卡原先整块压在 240px 的小滚动框里，每条命令再各带一个能滚动的输出框——13 条塞进去就是「框里套框」挤成一团；
//   失败的命令只摆英文原始报错（fatal: not a git repository…），用户看不懂为什么失败。
// 验什么：隔离实例里一条回复带 13 条命令（2 条失败、各带一句人话说明；1 条是很长的多行脚本）——
//   ① 标题写明几条没成功；② 失败的排最前、默认展开、带人话说明；③ 成功的默认收起（不摆输出）、命令最多两行；
//   ④ 各行互不重叠、整块不再卡在 240px；⑤ 点成功那一行能展开看输出、再点收起；⑥ 老记录（没有说明字段）照样显示。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-shell-card.mjs`。
import { freePort } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

const WS = 'C:\\ws\\conv-shell';
const LONG_SCRIPT = 'python -c "\n' + Array.from({ length: 20 }, (_, i) => `print(${i})`).join('\n') + '\n"';
const RUNS = [
  { cmd: 'echo 你好', code: 0, cwd: WS, out: '你好，终端卡', err: '', saved: '' },
  { cmd: 'git status', code: 128, cwd: WS, out: '', err: 'fatal: not a git repository (or any of the parent directories): .git', saved: '', hint: '这个文件夹不是代码仓库，git 命令在这里用不了' },
  { cmd: LONG_SCRIPT, code: 0, cwd: WS, out: Array.from({ length: 20 }, (_, i) => String(i)).join('\n'), err: '', saved: '' },
  ...Array.from({ length: 9 }, (_, i) => ({ cmd: `dir 资料夹${i + 1}`, code: 0, cwd: WS, out: `文件${i + 1}.docx\n文件${i + 1}.xlsx`, err: '', saved: '' })),
  { cmd: 'python 自检临时/usage_stats.py', code: 2, cwd: WS + '\\自检临时', out: '', err: "python: can't open file '自检临时\\\\自检临时\\\\usage_stats.py': [Errno 2] No such file or directory", saved: '', hint: '这条命令是在上一条命令所在的文件夹里跑的，路径可能多了一层' },
];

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
  const TOKEN = 'e2e-shellcard-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-shellcard-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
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
    const CONV = 'conv-shellcard-1';
    const t0 = Date.now() - 60_000;
    await api('PUT', `/api/chat/conversations/${CONV}`, { id: CONV, title: '终端卡验收', updatedAt: Date.now(),
      messages: [{ role: 'user', content: '帮我跑几条命令看看', at: t0 }, { role: 'assistant', content: '跑完了。', at: t0 + 5000, shellRuns: RUNS }] });
    const got = await api('GET', `/api/chat/conversations/${CONV}`);
    const srv = (got?.conversation?.messages || got?.messages || [])[1]?.shellRuns || [];
    ok(srv.length === 13 && srv[1]?.hint === RUNS[1].hint, '服务端存下的会话里 13 条命令都在、失败说明还在（存会话那一环）');

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 950 } })).newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const sk = page.locator('button.skip:has-text("稍后设置")');
    if (await sk.count() > 0) { await sk.first().click(); await sleep(600); }
    const item = page.locator(`.cs-item[data-id="${CONV}"]`);
    if (await item.count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
    await item.first().waitFor({ timeout: 15000 });
    await item.first().click();
    await page.locator('.shell-list').first().waitFor({ timeout: 15000 });

    const head = (await page.locator('.command-log > summary').first().innerText()).replace(/\s+/g, ' ');
    ok(/13 条命令/.test(head) && /2 条失败/.test(head), `标题写明几条没成功（实际「${head}」）`);
    const cards = page.locator('.shell-list .shell-card');
    ok((await cards.count()) === 13, '13 条命令一条一张');
    const firstTwo = [await cards.nth(0).getAttribute('class'), await cards.nth(1).getAttribute('class')];
    ok(firstTwo.every((c) => /failed/.test(c) && /open/.test(c)), '失败的两条排最前、默认展开');
    const listText = await page.locator('.shell-list').first().innerText();
    ok(listText.includes('这个文件夹不是代码仓库') && listText.includes('路径可能多了一层'), '失败的命令下面有一句人话说明');
    ok((await page.locator('.shell-list .shell-card:not(.failed) .shell-out').count()) === 0, '成功的默认收起、不摆输出');
    const longRow = page.locator('.shell-list .shell-card:not(.failed) .shell-cmd').filter({ hasText: 'print(0)' }).first();
    const lh = (await longRow.boundingBox())?.height || 999;
    ok(lh < 60, `很长的多行脚本收起时最多两行（这一行高 ${Math.round(lh)}px）`);
    const boxes = [];
    for (let i = 0; i < 13; i++) boxes.push(await cards.nth(i).boundingBox());
    let overlap = 0;
    for (let i = 1; i < boxes.length; i++) if (boxes[i] && boxes[i - 1] && boxes[i].y < boxes[i - 1].y + boxes[i - 1].height - 1) overlap++;
    ok(overlap === 0, `各条互不重叠（重叠 ${overlap} 处）`);
    const listH = (await page.locator('.shell-list').first().boundingBox())?.height || 0;
    ok(listH > 400, `整块不再卡在 240px 的小框里（现在 ${Math.round(listH)}px）`);
    if (process.env.OWL_PROOF_PNG) await page.locator('.command-log').first().screenshot({ path: process.env.OWL_PROOF_PNG });

    const okRow = page.locator('.shell-list .shell-card:not(.failed)').filter({ hasText: 'echo 你好' }).first();
    await okRow.locator('.shell-cmd').click();
    await sleep(200);
    ok(/open/.test(await okRow.getAttribute('class')) && (await okRow.locator('.shell-out').innerText()).includes('你好，终端卡'), '点成功那一行能展开看输出');
    await okRow.locator('.shell-cmd').click();
    await sleep(200);
    ok(!/open/.test(await okRow.getAttribute('class')), '再点一下收起');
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
