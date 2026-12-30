// 套话清理的自查说明在外部通道只进网页端记录（2026-09-26 云端微信截图：回复末尾那句
// 「（自查：已就地清掉「根据资料显示」等 1 种套话（正文实义内容一字未删）。）」发给了微信那头——那头可能是客户）·端到端真跑。
//
// 真链：通道公共核心带开关 → 真引擎清掉套话、把那半句单独发成一条事件 → 通道只把它挂到网页端这条记录的运行过程里。
// 验什么（隔离实例 + 桩模型 + 真引擎，经网页端代发走一遍外部通道）：
//   ① 发给对方的正文里没有「自查」那句，也没有被清掉的套话；
//   ② 网页端这条记录的运行过程里挂着「自查：已就地清掉「根据资料显示」…」，主人照样看得见。
// 跑法：先 `npm run build`，再 `node test/headless-channel-selfcheck-aside.mjs`。退出码：全过 0，有失败 1，环境起不来 2。
import { freePort } from './_iso-guard.mjs'; // 隔离守卫必须是第一条 import
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

const ANSWER = '根据资料显示，' + '示例县的水产养殖以池塘养殖为主，近三年产量稳步上升，龙头企业带动周边农户共同发展。'.repeat(6);
let mainCalls = 0;
const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url || '').endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }));
    return;
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(raw); } catch { j = {}; }
    const fastLane = (j.messages || []).some((m) => m?.role === 'system' && String(m.content || '').includes('【本轮轻量直答】'));
    const isMain = fastLane || (Array.isArray(j.tools) && j.tools.length > 0);
    const text = isMain ? ANSWER : '无';
    if (isMain) mainCalls++;
    if (j.stream === true) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(chunk({ role: 'assistant', content: text }, null));
      res.write(chunk({}, 'stop'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
  });
});

async function waitReady(base, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-selfcheck-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-selfcheck-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData, OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0', OWLAGENT_FILES_ROOT: '' },
    stdio: 'ignore',
  });
  registerSmokeCleanup([server], [dataRoot]);
  const auth = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
  const api = async (m, p, b) => (await fetch(BASE + p, { method: m, headers: auth, body: b === undefined ? undefined : JSON.stringify(b) })).json();
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); return finishSmoke(2, [server], [dataRoot]); }
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头桩模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'stub', models: ['stub-model'] });
    if (!pr?.provider?.id) { console.error('PROVIDER_SETUP_FAILED'); return finishSmoke(2, [server], [dataRoot]); }
    await api('POST', '/api/models/default', { providerId: pr.provider.id, model: 'stub-model' });
    const cr = await api('POST', '/api/channels', { platform: 'dingtalk', name: '验收通道·自查说明', credentials: { client_id: 'x', client_secret: 'y' } });
    const ch = cr.channel || cr;
    if (!ch?.id) { console.error('CHANNEL_CREATE_FAILED'); return finishSmoke(2, [server], [dataRoot]); }
    const r = await api('POST', `/api/channels/${ch.id}/reply`, { text: '介绍一下示例水产' });
    if (r?.ok !== true) throw new Error('reply 未受理：' + JSON.stringify(r).slice(0, 200));
    let reply;
    const t0 = Date.now();
    while (!reply && Date.now() - t0 < 150000) {
      const ms = (await (await fetch(BASE + `/api/channels/${ch.id}/messages`, { headers: auth })).json()).messages || [];
      reply = ms.find((m) => m.direction === 'out' && (m.text || '').includes('示例县的水产养殖'));
      if (!reply) await sleep(500);
    }
    ok(!!reply && mainCalls > 0, `外部通道这一轮真跑完（桩模型主链被调 ${mainCalls} 次）`);
    if (reply) {
      ok(!(reply.text || '').includes('自查'), '发给对方的正文里没有「自查」那句');
      ok(!(reply.text || '').includes('根据资料显示'), '套话照样就地清掉');
      const st = reply.envelope?.statuses || [];
      ok(st.some((s) => s.includes('自查：已就地清掉 「根据资料显示」')), `网页端这条记录的运行过程里挂着自查说明（${JSON.stringify(st).slice(0, 160)}）`);
    }
  } catch (e) {
    console.error('E2E_ERROR', e);
    fail++;
  } finally {
    try { mock.close(); } catch { /* 已关 */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) console.log('失败项：', fails.join(' | '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
