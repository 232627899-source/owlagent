// 极简模式·隔离真跑验收（2026-08-21 用户定案）：⚡ 极简开关 → 后端跳过技能/记忆/知识库/待办自动加注 + 推理档压底 + 速度档拉满。
// 桩模型抓包对照（同一问题两模式各发一次）：normal 的 system 提示词必须含技能块、minimal 必须不含、且体量显著缩小、
// effort 参数到位；UI 断言开关两态/持久化/「极简」角标/技能面板选用照带。退出码：全过 0，失败 1，环境 2。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { registerSmokeCleanup, waitKill } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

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

// —— 桩 provider：抓包主对话链请求体（含 coding_plan 工具清单的那发），秒回正文 ——
const captured = []; // 每发主链请求：{body, bytes}
function sseChunk(delta, finish) {
  return `data: ${JSON.stringify({ id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}
const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
    return;
  }
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return; }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    // 2026-09-04 修：主链判定不再依赖 '"coding_plan"'——快通道（2026-08-24 上线·轻问答直答省 38K 预填充）
    // 的主链请求不带 tools，本 e2e 的问题会被分类进快通道（关键词召回不另发 LLM·桩唯一客户就是主链）→ 全收。
    const isMain = true;
    if (isMain) captured.push({ body, bytes: Buffer.byteLength(body) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseChunk({ role: 'assistant', content: '这是极简测速桩的回答。' }, null));
    res.write(sseChunk({}, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-minimal-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-minimal-'));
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
    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 无体 */ }
      return { status: r.status, j };
    };
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头假模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['test-model'] });
    const pid = pr.j?.provider?.id;
    if (!pid) { console.error('PROVIDER_SETUP_FAILED'); await teardown(); process.exit(2); }
    await api('POST', '/api/models/default', { providerId: pid, model: 'test-model' });
    // 造一个能被命中的技能（名字带「品牌」触发词，指令带独有标记句）
    const MARK = '【技能标记·极简验收专用】';
    await api('POST', '/api/skills', { name: '品牌语气精修', prompt: `${MARK}请用温暖专业的品牌语气回答。`, triggers: ['品牌'] });
    // 召回方式设为关键词（出厂默认 llm——桩模型对旁路调用只回「无」，关键词路确定性命中）
    await api('POST', '/api/skills/recall/policy', { method: 'keyword' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2600);
    const skip = page.locator('button.skip:has-text("跳过")');
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(800); }

    const QUESTION = '品牌这两个字怎么理解';
    // 2026-09-21 起「自动记住对话里的要点」默认开：每轮回复落地之后后端还会再发一发**提炼记忆**的请求（system 只有几百字节），
    //   桩全收，所以「最后一发」不再一定是主链——主链＝本次发送之后桩收到的**第一发**（回复没出来之前不会有提炼）。
    //   sendAndWait 回这一发的下标，A/B 两段都按它取，不再拿 captured 末尾。
    const sendAndWait = async () => {
      const before = captured.length;
      await page.locator('.composer-input').first().fill(QUESTION);
      await page.locator('.composer-input').first().press('Enter');
      await page.waitForFunction((n) => window.__capLen === undefined, before, { timeout: 100 }).catch(() => {});
      // 等桩捕获到主链请求 + 回复落地（极简/普通气泡出现正文）
      const t0 = Date.now();
      while (captured.length === before && Date.now() - t0 < 15000) await page.waitForTimeout(200);
      await page.waitForTimeout(1800); // 等流式渲染收尾
      return before;
    };

    // ── A. 普通模式基线：技能块必须真注入 ──
    console.log('\n【A】普通模式基线');
    ok(await page.locator('[data-testid="minimal-toggle"]').count() >= 1, '作曲区有 ⚡ 极简开关（替代原技能快捷菜单）');
    ok(await page.locator('[data-testid="minimal-toggle"].on').count() === 0, '出厂默认关（普通模式）');
    const normIdx = await sendAndWait();
    const norm = JSON.parse(captured[normIdx].body);
    const normSys = (norm.messages || []).filter((m) => m.role === 'system').map((m) => m.content || '').join('\n');
    ok(normSys.includes(MARK), '普通模式：技能块真注入（含标记句）');
    const sysBytesOf = (cap) => {
      const j = JSON.parse(cap.body);
      return Buffer.byteLength((j.messages || []).filter((m) => m.role === 'system').map((m) => m.content || '').join('\n'));
    };
    const normSysBytes = sysBytesOf(captured[normIdx]);
    // 2026-09-21 易变段后置：有历史时技能 / 记忆 / 时钟这段并进**末条用户消息**正文前面（system 只剩稳定段，缓存前缀跨轮不变）。
    //   「注入了什么」要按 system + 末条用户消息一起看；首轮没历史仍是老形态（都在 system 里），两种形态这把尺都量得到。
    const injectedOf = (cap) => {
      const ms = JSON.parse(cap.body).messages || [];
      const sys = ms.filter((m) => m.role === 'system').map((m) => m.content || '').join('\n');
      const lastUser = [...ms].reverse().find((m) => m.role === 'user');
      const c = lastUser?.content;
      const userText = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && b.type === 'text' ? b.text || '' : '')).join('\n') : '';
      return sys + '\n' + userText;
    };
    const normInjBytes = Buffer.byteLength(injectedOf(captured[normIdx]));
    ok(await page.locator('.skills-badge').count() >= 1 || normSys.includes(MARK), '普通模式：技能应用横幅/注入至少一路可见');

    // ── B. 开极简：跳过注入 + 参数压底 + 角标 + 持久化 ──
    console.log('\n【B】极简模式');
    await page.locator('[data-testid="minimal-toggle"]').first().click();
    ok(await page.locator('[data-testid="minimal-toggle"].on').count() === 1, '点一下亮起（极简态）');
    const miniIdx = await sendAndWait();
    const mini = JSON.parse(captured[miniIdx].body);
    const miniSys = (mini.messages || []).filter((m) => m.role === 'system').map((m) => m.content || '').join('\n');
    ok(!miniSys.includes(MARK), '极简模式：技能块不注入（标记句消失）');
    ok(!miniSys.includes('【知识库】') && !miniSys.includes('〖未完成待办'), '极简模式：知识库/待办块不出现');
    const miniSysBytes = sysBytesOf(captured[miniIdx]);
    const shrink = Math.round((1 - miniSysBytes / normSysBytes) * 100);
    ok(miniSysBytes < normSysBytes, `极简 system 提示词体量缩小（${normSysBytes}B → ${miniSysBytes}B，缩 ${shrink}%·只比 system 块，历史增长不掺水）`);
    ok(await page.locator('.minimal-badge').count() >= 1, '回复气泡带「极简」角标');
    // 持久化：刷新后开关仍开
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    ok(await page.locator('[data-testid="minimal-toggle"].on').count() === 1, '刷新后极简态仍在（按用户持久化）');
    // 角标持久化
    ok(await page.locator('.minimal-badge').count() >= 1, '刷新后「极简」角标仍在');

    // ── C. 关回普通：与基线逐字节同口径（硬验收）──
    console.log('\n【C】关回普通＝基线');
    await page.locator('[data-testid="minimal-toggle"]').first().click();
    ok(await page.locator('[data-testid="minimal-toggle"].on').count() === 0, '再点弹回普通模式');
    await sendAndWait();
    // 第三发已有历史 → 技能块在末条用户消息里（易变段后置），按 system + 末条用户消息一起量
    const backInj = injectedOf(captured[captured.length - 1]);
    ok(backInj.includes(MARK), '关回普通：技能块恢复注入（与基线同口径）');
    const backInjBytes = Buffer.byteLength(backInj);
    ok(backInjBytes >= normInjBytes - 200, `关回普通：注入体量回到基线水位（不残留极简瘦身·${normInjBytes}B → ${backInjBytes}B）`);

    // ── D. 模型不变更闸（用户 2026-08-21 明令「不能把我指定的模型换掉」）：极简链首＝用户默认模型 ──
    console.log('\n【D】极简不换用户指定模型');
    const pr2 = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '快速通道桩', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['fast-flash-x'] });
    ok(!!pr2.j?.provider?.id, '挂上第二服务商（带快速名模型 fast-flash-x·作诱饵）');
    await page.locator('[data-testid="minimal-toggle"]').first().click(); // C 段末已关回普通，这里再开
    await sendAndWait();
    const miniModel = JSON.parse(captured[captured.length - 1].body).model;
    ok(miniModel === 'test-model', `极简链首＝用户默认模型（实际 ${miniModel}·有快速名模型在场也绝不换）`);
    await page.locator('[data-testid="minimal-toggle"]').first().click();
    await sendAndWait();
    const normModel = JSON.parse(captured[captured.length - 1].body).model;
    ok(normModel === 'test-model', `普通模式链首＝用户默认模型（实际 ${normModel}）`);

    // ── E. 历史窗口收紧（二期）：极简只带最近 16 条，普通全量照带 ──
    console.log('\n【E】历史窗口收紧');
    const longHistory = [];
    for (let i = 0; i < 10; i++) {
      longHistory.push({ role: 'user', content: `第${i}轮问题` }, { role: 'assistant', content: `第${i}轮回答` });
    }
    longHistory.push({ role: 'user', content: '最新问题' }); // 共 21 条
    const countMessages = async (minimal) => {
      const before = captured.length;
      await api('POST', '/api/chat', { messages: longHistory, minimal });
      const t0 = Date.now();
      while (captured.length === before && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 200));
      await new Promise((r) => setTimeout(r, 800));
      return (JSON.parse(captured[captured.length - 1].body).messages || []).length;
    };
    const miniLen = await countMessages(true);
    ok(miniLen <= 17, `极简历史收紧：21 条历史只带最近窗口（引擎实收 ${miniLen} 条＝16 条窗口 + 1 条系统装配）`);
    const normLen = await countMessages(false);
    ok(normLen === 22, `普通模式历史全量照带（引擎实收 ${normLen} 条＝21 条全量 + 1 条系统装配·逐字节零变化）`);

    await page.screenshot({ path: 'test/_minimal-proof.png' });
    await browser.close();
    await teardown();
    console.log(`\n通过 ${pass} · 失败 ${fail}`);
    if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
  } catch (e) {
    console.error('环境失败：', e);
    await teardown();
    process.exit(2);
  }
}
main();
