// 黑盒报告 OA-20260819-01（计划卡收口）·无头真跑验收（rule 7e：build→dist→隔离启动→真打）。
//
// 验什么：带计划的运行走到收尾（成功 / 被停止两态），计划末步绝不无限旋转——
//   ① 成功但模型忘给末步打卡 → 末步落定「未完成·需核对」（⚠️）、计时冻结（共用时）、刷新后终态不回退；
//   ② 进行中点「停止」→ 同样终态一致（前端兜底收口：停止时流被掐断、后端收口事件收不到，就地落定）。
//
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 假 provider（本脚本内建 OpenAI 兼容 SSE mock，
//   按剧本返回 coding_plan 工具调用/正文/挂起）+ 无头 Chrome 真开真点。绝不碰 8787 与 ~/.owlagent 真实数据。
// 跑法：先 `npm run build`（后端）且前端 dist 已构建，再 `node test/e2e-plan-closure.mjs`。
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { registerSmokeCleanup, waitKill } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitReady(base, ms = 40000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// —— 假 provider：OpenAI 兼容 /chat/completions（SSE），按剧本出「工具调用/正文/挂起」——
let script = []; // 当前剧本（每来一发请求出一幕；出尽后默认回正文收尾）
function sseChunk(delta, finish) {
  return `data: ${JSON.stringify({ id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}
const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
    return;
  }
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
    res.writeHead(404); res.end(); return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    // 只伺候「主对话链」：它带工具清单（含 coding_plan）。技能匹配等旁路 LLM 调用一律回「无」（不消耗剧本、不命中技能）。
    const isMain = body.includes('"coding_plan"');
    const act = isMain ? (script.length ? script.shift() : { type: 'text', text: '（mock 剧本外兜底正文）' }) : { type: 'text', text: '无' };
    if (act.type === 'hang') {
      // 挂起：发头+一小段正文后**永不收尾**（模拟「任务还在跑」），直到引擎被杀、socket 断开。
      //   注意：绝不能挂 req.on('close') 去 end——请求体收完就会触发它（那就变成正常收尾了）。
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      res.write(sseChunk({ role: 'assistant', content: '还在处理中' }, null));
      res.on('close', () => { /* 引擎被杀 socket 断开——无需动作，绝不 end */ });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (act.type === 'tool') {
      res.write(sseChunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: act.name, arguments: JSON.stringify(act.args) } }] }, null));
      res.write(sseChunk({}, 'tool_calls'));
    } else {
      res.write(sseChunk({ role: 'assistant', content: act.text }, null));
      res.write(sseChunk({}, 'stop'));
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-planclosure-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-planclosure-'));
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
  // 收尾走共用件（_smoke-teardown.mjs）：exit 兜底只按 pid 发信号、绝不碰 ChildProcess 句柄
  // （libuv 拆台时刻碰句柄＝uv 断言 0xC0000409，五支客户冒烟 9/05 栽过）；正常路径 waitKill 等真退出再删目录。
  registerSmokeCleanup(server, dataRoot);
  const teardown = async () => {
    await waitKill(server);
    try { mock.close(); } catch { /* ignore */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); await teardown(); process.exit(2); }
    // 配假 provider（绕首启向导）+ 设为默认模型
    const api = (m, p, b) => fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: b ? JSON.stringify(b) : undefined });
    const pr = await (await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头假模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['test-model'] })).json();
    const pid = pr?.provider?.id;
    if (!pid) { console.error('PROVIDER_SETUP_FAILED', JSON.stringify(pr)); await teardown(); process.exit(2); }
    await api('POST', '/api/models/default', { providerId: pid, model: 'test-model' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const skip = page.locator('button.skip:has-text("跳过")');
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(1000); }

    // 任务结束后工作台默认收起。先展开再检查步骤，避免对空列表断言。
    async function openFinishedPlan() {
      const head = page.locator('button.workbench-head').last();
      await head.waitFor({ state: 'visible', timeout: 15000 });
      if (await head.getAttribute('aria-expanded') === 'false') await head.click();
      await page.locator('.plan-badge .plan-step').last().waitFor({ state: 'visible', timeout: 10000 });
    }

    // ══ 场景一：正文完成但末步忘打卡 → 收口「未完成·需核对」+ 计时冻结 + 刷新终态不回退 ══
    console.log('\n【场景一】成功收尾但末步没收口 → 落定终态、计时冻结');
    script = [
      { type: 'tool', name: 'coding_plan', args: { action: 'set', kind: 'office', steps: ['整理素材', '生成三份纪要', '读回成品核对后交付'] } },
      { type: 'tool', name: 'coding_plan', args: { action: 'done', index: 1 } },
      { type: 'tool', name: 'coding_plan', args: { action: 'done', index: 2 } },
      { type: 'text', text: '三份纪要已生成，读回成品逐份核对通过，全部交付完成。' }, // 末步（读回核对）故意不打卡——复现黑盒现场
    ];
    await page.locator('.composer-input').first().fill('把三份纪要整理成文档，核对后交付')  // T56：原句会被快通道分类为轻问答→tools 被摘→coding_plan 卡不现（2026-09-04 实证）·改带「整理成文档」全通道信号;
    await page.locator('button.send[aria-label="发送"]').click();
    // 等运行真结束（停止按钮消失＝sending 结束）
    await page.waitForSelector('.plan-badge', { timeout: 30000 });
    await page.waitForSelector('button.send.stop', { state: 'detached', timeout: 60000 });
    await page.waitForTimeout(800);
    await openFinishedPlan();
    ok(await page.locator('.plan-step.doing').count() === 0, '收尾后没有步骤还在 doing 转圈');
    ok(await page.locator('.plan-step.unchecked').count() === 1, '没收口的末步落定「未完成·需核对」（unchecked）');
    const uncheckedNote = await page.locator('.plan-step.unchecked .plan-note').first().textContent().catch(() => '');
    ok((uncheckedNote || '').includes('未完成·需核对'), `unchecked 步骤带「未完成·需核对」注记（实际：${uncheckedNote}）`);
    const frozen = await page.locator('.plan-ended').first().textContent().catch(() => '');
    ok(/^起止间隔\s+\d/.test(frozen || ''), `计划卡头冻结总耗时（实际：${frozen}）`);
    ok(await page.locator('.plan-elapsed').count() === 0, '「已 N 分钟」计时已停走（不再跳动）');
    // 刷新 → 终态不回退（读持久化，不重启计时）
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(800); }
    await openFinishedPlan();
    ok(await page.locator('.plan-step.doing').count() === 0, '刷新后仍无 doing 转圈（终态持久化不回退）');
    ok(await page.locator('.plan-step.unchecked').count() === 1, '刷新后 unchecked 终态仍在');
    ok(!!frozen && (await page.locator('.plan-ended').first().textContent()) === frozen, '刷新后冻结总耗时仍在');

    // ══ 场景二：进行中点「停止」→ 终态一致（前端兜底收口）══
    console.log('\n【场景二】跑到一半点「停止」→ 同样终态一致');
    // 新开一条对话（每条对话独立工作区；否则引擎会把上一条的未完计划读回续做——那是「跨作业续做」设计，不是本场景要验的）
    const handle = page.locator('.cs-handle');
    if (await handle.count() > 0) { await handle.first().click(); await page.waitForTimeout(500); } // 侧栏收起时先展开
    await page.locator('.cs-new').first().click();
    await page.waitForTimeout(800);
    script = [
      { type: 'tool', name: 'coding_plan', args: { action: 'set', kind: 'office', steps: ['翻旧记录', '汇总成表'] } },
      { type: 'tool', name: 'coding_plan', args: { action: 'done', index: 1 } },
      { type: 'hang' }, // 第 2 步永远在做——用户等不及点停止
    ];
    await page.locator('.composer-input').first().fill('把旧记录翻出来汇总成表格文件')  // T56：同上·补全通道信号;
    await page.locator('button.send[aria-label="发送"]').click();
    try {
      await page.waitForSelector('.plan-step.doing', { timeout: 30000 });
    } catch (e) {
      // 诊断：把现场倒出来（几条计划卡、最后一条消息正文、停止键在不在）
      const badges = await page.locator('.plan-badge').count();
      const stopBtn = await page.locator('button.send.stop').count();
      const lastText = (await page.locator('.msg').last().textContent().catch(() => '')) || '';
      console.log(`  [诊断] plan-badge=${badges} stop键=${stopBtn} 末条消息=${lastText.slice(0, 200)}`);
      throw e;
    }
    await page.waitForTimeout(500);
    const badgesBeforeStop = await page.locator('.plan-badge').count();
    const doingTexts = await page.locator('.plan-step.doing .plan-text').allTextContents();
    console.log(`  [诊断] 停止前 plan-badge=${badgesBeforeStop} doing步骤=${JSON.stringify(doingTexts)}`);
    await page.locator('button.send.stop[aria-label="停止生成"]').click();
    await page.waitForSelector('button.send.stop', { state: 'detached', timeout: 20000 });
    await page.waitForTimeout(1200);
    // 停止后：最新消息的计划卡绝不留 doing（后端收口或前端兜底，两头同一口径）
    await openFinishedPlan();
    const doing2 = await page.locator('.plan-badge').last().locator('.plan-step.doing').count();
    ok(doing2 === 0, '「被停止」后计划卡没有步骤还在转圈');
    const unchecked2 = await page.locator('.plan-badge').last().locator('.plan-step.unchecked').count();
    const badgeText = (await page.locator('.plan-badge').last().textContent().catch(() => '')) || '';
    const badgeAll = await page.locator('.plan-badge').allTextContents();
    console.log('  [诊断] 场景二停止后 plan-badge 数=' + badgeAll.length + '，各卡：' + badgeAll.map((t) => t.replace(/\s+/g, ' ').slice(0, 60)).join(' | '));
    console.log('  [诊断] 场景二末卡：' + badgeText.replace(/\s+/g, ' ').slice(0, 200));
    ok(unchecked2 >= 1, `「被停止」后未做步骤落定「未完成·需核对」（实际 unchecked ${unchecked2} 个）`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await openFinishedPlan();
    const doingAfterReload = await page.locator('.plan-step.doing').count();
    ok(await page.locator('.plan-step.unchecked').count() === unchecked2, '「被停止」刷新后未完成步骤仍在');
    ok(doingAfterReload === 0, '「被停止」刷新后仍无 doing（终态持久化）');
  } catch (e) {
    console.error('E2E 异常：', e);
    fail++; fails.push('异常中断：' + (e && e.message));
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    await teardown();
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：\n - ' + fails.join('\n - '));
  process.exit(fail ? 1 : 0);
}

main();
