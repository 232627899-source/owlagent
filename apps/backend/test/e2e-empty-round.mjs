// T115 空回合守卫·无头真跑验收（2026-09-10）：AI 没话说时，绝不给用户留一条空气泡。
//
// 验什么（卡面口径「假 provider 返回空 SSE → 前端出可重试横幅、无空气泡」的三段落地）：
//   ① 引擎跑完但零产出（先调了个工具、再一个字不吐）→ 后端 T115 权威补报 retryable
//      → 前端出**一条**可重试横幅（不是死路按钮）、气泡有字、没有「此回复没有可显示的内容」那块空气泡；
//      横幅上的「↻ 重试」真点得动：点完这轮真重跑、正文真出来、横幅真消失（横幅不是摆设）；
//   ② 模型一个字都没返回（纯空 SSE·连工具都没调）→ 引擎侧空回复兜底 → 前端同样出横幅、同样没有空气泡；
//   ③ 同一条链路的正常回合零回归：有正文、没横幅、没空气泡（防守卫误伤好回合）。
//   另加数据层一刀：空回合**不写**助手消息进服务端会话库（0 正文 0 产物不落库＝刷新后也变不出空气泡）。
//
// 为什么两条空回合路径都要验：真机上「空」有两种来法——模型压根不吐（引擎 agent 侧就判出空回复并如实报错），
//   和「工具动过、正文为零」（引擎因为见过工具事件不算空回合、放行收尾，这一路只有后端 jobs.ts 的守卫接得住）。
//   只验前者会漏掉后者——2026-09-03/04 两个真机样本正是后者。
//
// 选择器说明（读实现所得，别猜）：ChatThread.vue 里错误横幅**没有 data-testid**，
//   真身是 `.err-actions`（内含 `.retry-btn`「↻ 重试」；死路态另挂 `.relogin-btn`）；
//   「空气泡」的真身是 `.empty-note`（文案「此回复没有可显示的内容…」）。本脚本一律按这两个真选择器断言。
//
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 假 provider（本脚本内建 OpenAI 兼容 SSE mock）
//   + 无头 Chrome 真开真点。绝不碰 8787 与 ~/.owlagent 真实数据；截图落临时工件目录，不脏工作树。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/e2e-empty-round.mjs`。
import { freePort, artifactsDir } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

async function waitReady(base, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// —— 假 provider：OpenAI 兼容 /chat/completions（SSE）——
// mode 决定「主对话链」这一发怎么答：
//   'toolThenEmpty' 第一发回一个无害工具调用（remember：纯本地写记忆、不出图不出文件），其后各发一律空；
//   'empty'         每一发都空（连工具都没有）；
//   'normal'        正常吐一段正文。
// 主对话链的判据＝请求体里带着工具清单（含 coding_plan）；技能匹配等旁路 LLM 调用一律回「无」，
//   既不消耗剧本、也不让它们把 mode 的计数带偏（旁路调用次数会随召回结果变，拿它计数必漂）。
let mode = 'normal';
let mainHits = 0;
const setMode = (m) => { mode = m; mainHits = 0; };
const chunk = (delta, finish) =>
  `data: ${JSON.stringify({ id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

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
    const isMain = body.includes('"coding_plan"');
    if (isMain) mainHits++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (!isMain) {
      res.write(chunk({ role: 'assistant', content: '无' }, null));
      res.write(chunk({}, 'stop'));
    } else if (mode === 'slow') {
      setTimeout(() => {
        res.write(chunk({ role: 'assistant', content: '慢应答已完成，等待期布局验收结束。' }, null));
        res.write(chunk({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
      }, 8000);
      return;
    } else if (mode === 'toolThenEmpty' && mainHits === 1) {
      res.write(chunk({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'remember', arguments: JSON.stringify({ kind: 'fact', text: '空回合验收桩记的一笔' }) } }],
      }, null));
      res.write(chunk({}, 'tool_calls'));
    } else if (mode === 'normal') {
      res.write(chunk({ role: 'assistant', content: '整理完成：三份纪要的要点已逐条列在上面，随时可以取用。' }, null));
      res.write(chunk({}, 'stop'));
    } else {
      // 空 SSE：只给一个 stop，正文一个字都不给（卡面说的「假 provider 返回空 SSE」就是这一发）
      res.write(chunk({}, 'stop'));
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

// 全通道信号的一句话：短问句会被快通道判成轻问答、工具清单被摘掉（那样 mock 认不出主链、剧本也就跑空）。
// 与 e2e-plan-closure.mjs 同一处坑、同一种写法。
const ASK = '把三份纪要整理成文档，核对后交付';

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-emptyround-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-emptyround-'));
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
  let serverExited = false;
  server.on('exit', () => { serverExited = true; });
  // 兜底钩子走共用件：只按 pid 发信号，绝不在退出钩子里碰 ChildProcess 句柄。
  //   假模型那个 http 服务不是子进程，单独收（关它不涉及 libuv 拆台那条坑）。
  const teardown = () => { try { mock.close(); } catch { /* 已经关了 */ } };
  registerSmokeCleanup([server], [dataRoot]);

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); teardown(); process.exit(2); }
    const api = (m, p, b) => fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: b ? JSON.stringify(b) : undefined });
    const pr = await (await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头假模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['test-model'] })).json();
    const pid = pr?.provider?.id;
    if (!pid) { console.error('PROVIDER_SETUP_FAILED', JSON.stringify(pr)); teardown(); process.exit(2); }
    await api('POST', '/api/models/default', { providerId: pid, model: 'test-model' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const chatPosts = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url() === BASE + '/api/chat') chatPosts.push(req.url());
    });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const skip = page.locator('button.skip:has-text("跳过")');
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(1000); }

    /** 发一句、等这一轮真跑完（停止键消失＝sending 结束），再留一点收尾时间给最后一帧。 */
    const sendAndWait = async (text) => {
      await page.locator('.composer-input').first().fill(text);
      await page.locator('button.send[aria-label="发送"]').click();
      await page.waitForSelector('button.send.stop', { state: 'detached', timeout: 90000 });
      await page.waitForTimeout(900);
    };
    /** 开一条新对话（每条对话各自的工作区，前一轮的残留不串味）。 */
    const newConv = async () => {
      const handle = page.locator('.cs-handle');
      if (await handle.count() > 0) { await handle.first().click(); await page.waitForTimeout(400); } // 侧栏收起时先展开
      await page.locator('.cs-new').first().click();
      await page.waitForTimeout(800);
    };
    const lastAi = () => page.locator('.msg.assistant').last();

    // ══ 场景零：模型慢应答时的首轮等待布局：一张卡、光晕在卡上、思考提示在卡顶 ══
    console.log('\n【场景零】首次发送等待期：光晕与思考提示同在上方回复卡片');
    setMode('slow');
    await page.locator('.composer-input').first().fill('做一个新人入住宿舍的注意事项PPT');
    await page.locator('button.send[aria-label="发送"]').click();
    await page.waitForTimeout(2200);
    const earlyAssistant = page.locator('.msg.assistant');
    ok(await earlyAssistant.count() === 1, `首轮只能有一个助手占位（实际 ${await earlyAssistant.count()}）`);
    const earlyBubble = earlyAssistant.first().locator('.bubble.ai');
    const earlyClass = (await earlyBubble.getAttribute('class')) || '';
    ok(/\bgenerating\b/.test(earlyClass) && /\bgen-pulse\b/.test(earlyClass), `光晕应落在上方回复卡片（实际 class=${earlyClass}）`);
    ok(await page.locator('.typing').count() === 1, '思考提示不能拆成第二张卡片');
    ok(await earlyBubble.locator('.typing').count() === 1, '思考中必须在同一张回复卡片里');
    ok(await earlyBubble.locator('.img-pending').count() === 0, '首轮等待不重复显示通用状态行');
    // 固定的助手名称和时间属于卡头，思考提示应为它后面的第一项正文。
    ok(await earlyBubble.locator(':scope > .assistant-line:first-child + .typing').isVisible(), '思考提示应紧接助手卡头，位于回复正文顶部');
    const waitingShot = path.join(artifactsDir('e2e-empty-round'), 'waiting-layout-proof.png');
    await page.screenshot({ path: waitingShot, fullPage: false });
    console.log('  等待期现场截图：' + waitingShot);
    await page.waitForSelector('button.send.stop', { state: 'detached', timeout: 20000 });
    await newConv();

    // ══ 场景一：工具动过、正文为零 → 后端权威补报 → 可重试横幅（这一路只有后端守卫接得住）══
    console.log('\n【场景一】引擎跑完但零产出 → 前端出可重试横幅、无空气泡');
    const sceneOnePosts = chatPosts.length;
    setMode('toolThenEmpty');
    await sendAndWait(ASK);
    const banner1 = await lastAi().locator('.err-actions').count();
    ok(banner1 === 1, `末条回复出**一条**可重试横幅（实际 ${banner1} 条）`);
    ok(await lastAi().locator('.err-actions .retry-btn').count() === 1, '横幅上挂着可点的「↻ 重试」');
    // T115 明确要求：可重试的空回合不能被渲染成「请重新登录 / 去配置模型」这种点了也没用的死路按钮
    ok(await lastAi().locator('.err-actions .relogin-btn').count() === 0, '不是死路按钮（没有「请重新登录 / 去配置模型」）');
    ok(await page.locator('.empty-note').count() === 0, '全程没有一条空气泡（「此回复没有可显示的内容」一次都没出现）');
    const bodyText1 = (await lastAi().textContent().catch(() => '')) || '';
    ok(bodyText1.includes('这轮没有产出'), `气泡里如实写清了原因（实际：${bodyText1.replace(/\s+/g, ' ').slice(0, 80)}）`);

    // 数据层同一刀：空回合（0 正文 0 产物）绝不写进服务端会话库——刷新/换机也变不出空气泡
    const convs = await (await api('GET', '/api/chat/conversations')).json().catch(() => ({}));
    const allMsgs = (convs?.conversations || []).flatMap((c) => c.messages || []);
    const ghost = allMsgs.filter((m) => m.role === 'assistant'
      && !String(m.content || '').trim()
      && !(m.images || []).length && !(m.videos || []).length && !(m.docs || []).length);
    ok(ghost.length === 0, `服务端会话库里没有「空正文零产物」的助手消息（实际 ${ghost.length} 条）`);
    ok(allMsgs.filter((m) => m.role === 'user' && m.content === ASK).length === 1, '后台先收尾再与前端合并，服务端也只有一条原命令');

    // 横幅不是摆设：点「↻ 重试」这轮真重跑（这次让模型正常说话）→ 正文出来、横幅消失
    console.log('\n【场景一·续】横幅上的「重试」真点得动');
    setMode('normal');
    await lastAi().locator('.err-actions .retry-btn').first().click();
    await page.waitForSelector('button.send.stop', { state: 'detached', timeout: 90000 });
    await page.waitForTimeout(900);
    const retried = (await lastAi().textContent().catch(() => '')) || '';
    ok(retried.includes('整理完成'), `重试后真拿到正文（实际：${retried.replace(/\s+/g, ' ').slice(0, 80)}）`);
    ok(await lastAi().locator('.err-actions').count() === 0, '重试成功后横幅收掉（不再挂着一条旧错误）');
    ok(await page.locator('.empty-note').count() === 0, '重试全程仍无空气泡');
    ok(await page.locator('.msg.user').count() === 1, '首次空回合 + 手动重试后，页面仍只显示一条原命令');
    ok(chatPosts.length - sceneOnePosts === 2, `首次发送与一次手动重试共两次 POST，没有系统自动重发（实际 ${chatPosts.length - sceneOnePosts}）`);
    ok(!(await page.title()).includes('生成中'), '首轮失败与手动重试收尾后，标签页不再停在生成中');

    // ══ 场景二：纯空 SSE（模型一个字都没返回）→ 同样出横幅、同样无空气泡 ══
    console.log('\n【场景二】假 provider 返回空 SSE → 前端出可重试横幅、无空气泡');
    await newConv();
    setMode('empty');
    await sendAndWait(ASK);
    const banner2 = await lastAi().locator('.err-actions').count();
    ok(banner2 === 1, `末条回复出**一条**可重试横幅（实际 ${banner2} 条）`);
    ok(await lastAi().locator('.err-actions .retry-btn').count() === 1, '横幅上挂着可点的「↻ 重试」');
    ok(await page.locator('.empty-note').count() === 0, '没有空气泡');
    const bodyText2 = (await lastAi().textContent().catch(() => '')) || '';
    ok(/⚠️|没返回|没有产出/.test(bodyText2), `气泡里有一句人话说清这轮怎么了（实际：${bodyText2.replace(/\s+/g, ' ').slice(0, 80)}）`);

    // 刷新后仍不冒出空气泡（本地持久化 + 服务端会话两头都不该留下一条空的）
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(800); }
    ok(await page.locator('.empty-note').count() === 0, '刷新后仍没有空气泡');
    ok(await page.locator('button.send.stop').count() === 0, '空回合刷新后停止键没有复活，不卡在生成中');
    ok(!(await page.title()).includes('生成中'), '空回合刷新后标签页也不显示生成中');

    // ══ 场景三：正常回合零回归（守卫不许误伤好回合）══
    console.log('\n【场景三】正常回合零回归 + 有意重复同一句话仍保留两条');
    await newConv();
    setMode('normal');
    const beforeNormalPosts = chatPosts.length;
    await sendAndWait(ASK);
    const good = (await lastAi().textContent().catch(() => '')) || '';
    ok(good.includes('整理完成'), `正常回合正文照常出（实际：${good.replace(/\s+/g, ' ').slice(0, 80)}）`);
    ok(await lastAi().locator('.err-actions').count() === 0, '正常回合不出错误横幅');
    ok(await page.locator('.empty-note').count() === 0, '正常回合不出空气泡');
    await sendAndWait(ASK);
    ok(chatPosts.length - beforeNormalPosts === 2, '用户有意发送两次同一句话，两次请求都真实发出');
    ok(await page.locator('.msg.user').count() === 2, '相同文本但不同消息 ID 的两条用户命令都保留，绝不按文本误删');
    const finalConvs = await (await api('GET', '/api/chat/conversations')).json().catch(() => ({}));
    const intentional = (finalConvs?.conversations || []).find((c) => (c.messages || []).filter((m) => m.role === 'user' && m.content === ASK).length === 2);
    ok(!!intentional, '服务端同样保留用户有意重复发送的两条命令');

    const shot = path.join(artifactsDir('e2e-empty-round'), 'empty-round-proof.png');
    await page.screenshot({ path: shot, fullPage: false });
    console.log('  现场截图：' + shot);
  } catch (e) {
    console.error('E2E 异常：', e);
    fail++; fails.push('异常中断：' + (e && e.message));
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    teardown();
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：\n - ' + fails.join('\n - '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
