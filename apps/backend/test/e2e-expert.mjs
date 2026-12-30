// 专家模式（多模型会诊 + 循环深度思考）·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 用户 2026-07-04：控制面板新增「专家模式」页——① 多模型会诊（多个大模型分别作答、互相研讨，再由「汇总模型」合成）
//   ② 循环深度思考（单模型答前多轮自我推敲），可各自独立开、也可叠加；按 用户/角色 各自隔离，在对话窗口/外部通道/定时任务一并生效；
//   还带「汇总模型」下拉（默认自动＝主模型）。
//
// 用户 2026-07-04 二次修订（本支重点验的就是这一条）：参与会诊要**精确到子模型**——一个服务商（如中转站）名下
//   挂着几十个模型，绝不能"勾了这家就 52 个全上"。故候选按「服务商+每个模型」逐条列，勾选/汇总都精确到 {providerId, model}。
//
// 为什么要这一支真服务测：新加的两个端点（GET/POST /api/models/expert）**只有真 spawn dist 才验得到**
//   「路由真注册进 dist（破『加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404』陷阱）、401 守卫、
//    候选默认在前 + 一家多模型逐条列出、开关/子模型子集/汇总模型真往返落盘、非法 {服务商,模型} 剔除、全默认即删记录（GET 又回默认）」。
//   存储层的校验/隔离/删服务商清悬空 + 空选择＝每家一个代表模型（绝非全上）已由 regression.test.ts 单测钉死；
//   本脚本专攻**真 HTTP 契约 + 端到端往返 + 子模型粒度**。
//
// 跑法：先 `npm run build`，再 `node test/e2e-expert.mjs`（已封装成 `npm run e2e:expert`，内部会先 build）。
// 退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根（全程隔离在系统临时目录）。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitReady(base, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(base + '/api/chat/conversations');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-exp-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-exp-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8'); // 静态令牌（本地模式鉴权链认它）

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_AUTOSTART_MM: '0',
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  const teardown = () => new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve();
    };
    if (childExited) { done(); return; }
    child.once('exit', done);
    setTimeout(done, 3000);
    try { child.kill(); } catch { done(); }
  });

  try {
    const ready = await waitReady(BASE);
    if (!ready) { console.error('SERVER_NOT_READY'); await teardown(); process.exit(2); }

    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      const ct = r.headers.get('content-type') || '';
      let j = null; if (ct.includes('application/json')) { try { j = await r.json(); } catch { /* 非 JSON */ } }
      return { status: r.status, j, ct };
    };
    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const ref = (providerId, model) => ({ providerId, model }); // 「服务商+具体模型」引用

    console.log('\n【读取专家模式设置】GET /api/models/expert');
    {
      const noTok = await fetch(BASE + '/api/models/expert', { method: 'GET' });
      ok(noTok.status === 401, `① 无令牌 → 401（路由已注册进 dist 且守卫·非 404·破"旧 dist 没路由"陷阱·实际 ${noTok.status}）`);

      const g = await api('GET', '/api/models/expert');
      ok(g.status === 200, `② 有令牌 → 200（实际 ${g.status}）`);
      ok(g.j && g.j.moaOn === false && g.j.deepOn === false && eq(g.j.moaModels, []) && g.j.synthModel === null,
        `③ 没设过 → 全默认 {moaOn:false,deepOn:false,moaModels:[],synthModel:null}（实际 ${JSON.stringify({ moaOn: g.j?.moaOn, deepOn: g.j?.deepOn, moaModels: g.j?.moaModels, synthModel: g.j?.synthModel })}）`);
      ok(g.j && eq(g.j.candidates, []), `④ 还没配模型 → candidates:[]（实际 ${JSON.stringify(g.j?.candidates)}）`);
    }

    console.log('\n【配模型：默认在前 + 一家多模型逐条列出（还原用户"中转站 52 个模型"场景）】');
    let dsId = '', relayId = '';
    {
      const a = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
      dsId = a.j?.provider?.id || '';
      ok(a.status === 200 && dsId, `⑤ 建 DeepSeek（首个→自动成默认主模型）成功（实际 ${a.status}）`);

      // 中转站：一家挂三个模型 —— 这正是用户说的"选中这家难道 52 个全上吗"的缩影
      const b = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '中转站', baseURL: 'https://relay.example/v1', models: ['gpt-4o', 'claude-3-5-sonnet', 'qwen-max'], apiKey: 'KEY-RELAY' });
      relayId = b.j?.provider?.id || '';
      ok(b.status === 200 && relayId, `⑥ 建 中转站（挂 3 个模型）成功（实际 ${b.status}）`);

      const g = await api('GET', '/api/models/expert');
      const c = g.j?.candidates || [];
      ok(c.length === 4, `⑦ ★候选 4 条＝DeepSeek 1 + 中转站 3（一家多模型逐条列·不是一家一条·实际 ${c.length}）`);
      ok(c[0]?.providerId === dsId && c[0]?.model === 'deepseek-chat' && c[0]?.isDefault === true,
        `⑧ ★默认主模型排第一且标代表（DeepSeek·deepseek-chat·isDefault·实际 ${c[0]?.model}/${c[0]?.isDefault}）`);
      const relayC = c.filter((x) => x.providerId === relayId);
      const relayModels = relayC.map((x) => x.model).sort();
      ok(relayC.length === 3 && eq(relayModels, ['claude-3-5-sonnet', 'gpt-4o', 'qwen-max']),
        `⑨ 中转站三个模型全逐条列出（实际 ${JSON.stringify(relayModels)}）`);
      // 代表模型按「默认新版优先」选（README R24 / R25：版本、规格、快照排序），不再是清单里的第一个。
      //   三家各一个型号、版本没法互比，只有 claude-3-5-sonnet 名字里标了专业规格，所以排最前。
      const relayReps = relayC.filter((x) => x.isDefault);
      ok(relayReps.length === 1 && relayReps[0].model === 'claude-3-5-sonnet',
        `⑩ 中转站里恰一个代表模型（按新版优先选中 claude-3-5-sonnet·空选择时只它上场·实际 ${JSON.stringify(relayReps.map((x) => x.model))}）`);
      ok(eq(relayC.map((x) => x.model), ['claude-3-5-sonnet', 'gpt-4o', 'qwen-max']),
        `⑩b 代表模型排在这家最前，其余按原顺序跟着（实际 ${JSON.stringify(relayC.map((x) => x.model))}）`);
    }

    console.log('\n【保存·精确到子模型：真往返落盘】POST /api/models/expert');
    {
      const noTok = await fetch(BASE + '/api/models/expert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ moaOn: true }) });
      ok(noTok.status === 401, `⑪ 无令牌 → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTok.status}）`);

      // 会诊+深度都开；★中转站 3 个模型里只挑 2 个具体子模型参会（claude-3-5-sonnet + qwen-max），gpt-4o 不选；汇总模型指定 DeepSeek·deepseek-chat
      const picked = [ref(relayId, 'claude-3-5-sonnet'), ref(relayId, 'qwen-max')];
      const synth = ref(dsId, 'deepseek-chat');
      const s = await api('POST', '/api/models/expert', { moaOn: true, deepOn: true, moaModels: picked, synthModel: synth });
      ok(s.status === 200 && s.j && s.j.ok === true, `⑫ 保存 → 200 {ok:true}（实际 ${s.status}）`);
      ok(s.j && s.j.moaOn === true && s.j.deepOn === true && eq(s.j.moaModels, picked) && eq(s.j.synthModel, synth),
        `⑬ ★回执精确到子模型（中转站只 claude-3-5-sonnet+qwen-max 参会、gpt-4o 不上；汇总=DeepSeek·deepseek-chat·实际 ${JSON.stringify({ moaModels: s.j?.moaModels, synthModel: s.j?.synthModel })}）`);

      const g = await api('GET', '/api/models/expert');
      ok(g.j && g.j.moaOn === true && g.j.deepOn === true && eq(g.j.moaModels, picked) && eq(g.j.synthModel, synth),
        `⑭ ★端到端往返：GET 带回刚存的子模型子集（真落盘·跨请求可读·实际 ${JSON.stringify({ moaModels: g.j?.moaModels, synthModel: g.j?.synthModel })}）`);
    }

    console.log('\n【非法 {服务商,模型} 一律剔除·精确到子模型粒度】');
    {
      // 参与里混入"真服务商但假模型名"ghost-model（校验精确到子模型故被剔）+ 一个合法 gpt-4o；汇总指向不存在的服务商 → 回落自动(null)
      const s = await api('POST', '/api/models/expert', {
        moaOn: true, deepOn: false,
        moaModels: [ref(relayId, 'ghost-model'), ref(relayId, 'gpt-4o')],
        synthModel: ref('no-such', 'whatever'),
      });
      ok(s.status === 200 && s.j && eq(s.j.moaModels, [ref(relayId, 'gpt-4o')]) && s.j.synthModel === null,
        `⑮ ★真服务商下的假模型名被剔（校验到子模型粒度）、汇总指向不存在→回落自动(null)（实际 ${JSON.stringify({ moaModels: s.j?.moaModels, synthModel: s.j?.synthModel })}）`);
    }

    console.log('\n【全默认即删记录：GET 又回默认（文件精简·对没用专家模式的用户零影响）】');
    {
      const s = await api('POST', '/api/models/expert', { moaOn: false, deepOn: false, moaModels: [], synthModel: null });
      ok(s.status === 200, `⑯ 清成全默认 → 200（实际 ${s.status}）`);
      const g = await api('GET', '/api/models/expert');
      ok(g.j && g.j.moaOn === false && g.j.deepOn === false && eq(g.j.moaModels, []) && g.j.synthModel === null,
        `⑰ ★全默认后 GET 回默认（expert 记录已删·实际 ${JSON.stringify({ moaOn: g.j?.moaOn, deepOn: g.j?.deepOn, moaModels: g.j?.moaModels, synthModel: g.j?.synthModel })}）`);
      ok(g.j && (g.j.candidates || []).length === 4, `⑱ 候选仍在（删的是专家设置、不动模型·实际 ${(g.j?.candidates || []).length} 条）`);
    }

    console.log(`\n==== 专家模式·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    await teardown();
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error('HARNESS_ERROR', e);
    await teardown();
    process.exitCode = 2;
  }
}

main();
