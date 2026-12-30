// 各面「只把接得住结果的工具开给 AI」+「部署本地模型四面真登记」·隔离真跑验收（2026-09-18）。
//
// 真引擎 + 桩模型（按请求里的 FACE= 标记记下每一面暴露给模型的工具清单；带 MODEL= 且暴露了 deploy_local_model
// 就真发起一次工具调用）+ 假 ollama（放在 PATH 最前，拉取立即成功）。钉死：
//   ① 网页对话：发出后立刻断开（没人在听），模型仍登记进本人模型列表；在角色里部署→登记进这个角色、不进默认；
//   ② 定时任务 / 对外接口 / 外部通道（网页端发进钉钉通道对话，不带凭据·不真连出去）：部署的模型都真登记；
//   ③ 每一面暴露给模型的工具＝这一面接得住的：网页对话一件不少；定时任务不给写记忆 / 待办 / 中止整理；
//      对外接口不给写记忆 / 待办 / 知识、中止整理、方案卡；外部通道一件不关（用户自己接的通道·用户 9/18）；
//      群聊不给写回与方案卡，出文档 / 部署照给；
//   ④ 群聊真交付（2026-09-18）：成员真调出文档工具 → 回复下挂上 Word 附件、下载回来真是 Word；成员部署的本地模型登记进房主工作区；
//      成员在房间私有工作区里跑（workspace/group-…）；
//   ④c 群聊快通道（2026-09-18）：轻讨论时成员请求不带工具；误进快通道时引擎自动用完整功能重跑，群里只留完整答复；
//   ⑥ 外部通道快通道（2026-09-18）：轻问答不带工具；模型中途说「这条需要完整功能」→ 引擎自动用完整功能重跑，
//      通道最后发出去的只有完整答复、没有那句半截话；
//   ⑥b 对外接口快速回答（2026-09-18）：整段交回的轻问答不带工具；误判后自动换完整功能、只交回完整答复；边写边传的调用一律完整功能；
//   ⑦ 后台纯文字加工（2026-09-18）：技能匹配判定 / 一键补齐 / 知识库批量整理 / 群聊摘要——发给模型的请求一件工具不给、
//      系统提示只剩几百字（对照：网页对话照旧带全套说明），各自的结果照常出来（判中技能、补上触发词、整理跑完、出摘要）。
// 退出码：全过 0，失败 1，环境问题 2。
import { freePort } from './_iso-guard.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const lists = await import(pathToFileURL(path.join(BACKEND_ROOT, 'dist', 'tools', 'face-tools.js')).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); } else { fail++; console.log('  FAIL', label); }
}

// —— 桩模型：按 FACE= 记下这一面每次主链请求暴露的工具名；MODEL= + 暴露了部署工具 → 真发起一次部署调用 ——
const toolsByFace = new Map();
const reqLog = []; // 每次主链请求：{ face, tools: 暴露的工具数, sys: 系统提示字数 }（外部通道快通道那段按先后核「先无工具、再带工具」）
// ⑦ 后台纯文字加工：按提示词开头认出是哪一类内部调用（这几类的提示词都以固定的一句开头），记下带了几件工具、系统提示全文
const plainLog = [];
const PLAIN_KINDS = [
  ['judge', '你是技能匹配器', '技能匹配判定', '[{"i":0,"r":"高"}]'],
  ['autofill', '你在帮我补全一个「技能」', '一键补齐', '{"triggers":"报价,询价,报价单"}'],
  ['kbmap', '你在帮用户把一批本地资料整理进', '知识库批量整理（逐批提炼）', '【要点】交期两个自然日，售后保修三年。'],
  ['kbreduce', '你在把已整理的多段知识', '知识库批量整理（合并成篇）', '【合并】交期两个自然日；售后保修三年、免费上门。'],
  ['gsum', '把下面这段工作组讨论压成简明摘要', '群聊摘要', '摘要：大家先做 A、再做 B。'],
];
function sse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, ...c }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}
const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); return; }
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return; }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch { /* 坏体按空处理 */ }
    const msgs = Array.isArray(j.messages) ? j.messages : [];
    // 只认「最后一条用户消息」里的最后一个标记：外部通道每轮带整段聊天记录、群聊把整段记录拼进一条消息——
    //   前面几轮的标记（例如上一轮的 MODEL=）绝不能被当成这一轮的
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const lastText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '');
    const face = [...lastText.matchAll(/FACE=([a-z]+)/g)].pop()?.[1];
    const model = [...lastText.matchAll(/MODEL=([a-z0-9._:-]+)/gi)].pop()?.[1];
    const names = Array.isArray(j.tools) ? j.tools.map((t) => t?.function?.name).filter(Boolean) : [];
    const sys = msgs.filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).join('\n');
    const reply = (t) => (j.stream
      ? sse(res, [{ delta: { role: 'assistant', content: t }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }])
      : (res.writeHead(200, { 'Content-Type': 'application/json' }), res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }] }))));
    const plain = PLAIN_KINDS.find(([, head]) => lastText.startsWith(head));
    if (plain) { plainLog.push({ kind: plain[0], tools: names.length, sys }); reply(plain[3]); return; } // 群聊摘要的转写里带着前几轮的 FACE= 标记——先认内部调用，不让它混进各面的账
    if (face && names.length) toolsByFace.set(face, new Set(names));
    if (face) reqLog.push({ face, tools: names.length, sys: sys.length });
    const toolDone = msgs.some((m) => m.role === 'tool');
    if (face === 'clite' || face === 'glite' || face === 'alite') { reply(names.length ? '（不该带工具）' : '你好呀，我在。'); return; }
    if (face === 'cfast' || face === 'gfast' || face === 'afast') {
      reply(names.length ? '完整功能的回答：量子计算用量子比特的叠加与纠缠来并行运算。' : '这个问题牵涉的面比较广，从原理到应用都得讲清楚，我先简单铺垫一下背景再展开。这条需要完整功能' /* 要长过引擎快通道扣住的末尾（约 24 字），前半截才会真发出来、才考得到「作废」 */);
      return;
    }
    if (face === 'gdoc' && names.includes('make_document') && !toolDone) {
      const fn = { name: 'make_document', arguments: JSON.stringify({ format: 'docx', title: '讨论纪要', content: '# 讨论纪要\n\n## 结论\n\n- 先做 A：本周内完成\n- 再做 B：下周评审\n' }) };
      if (j.stream) sse(res, [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_d', type: 'function', function: fn }] }, finish_reason: null }, { delta: {}, finish_reason: 'tool_calls' }]);
      else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_d', type: 'function', function: fn }] }, finish_reason: 'tool_calls' }] })); }
      return;
    }
    if (model && names.includes('deploy_local_model') && !toolDone) {
      const fn = { name: 'deploy_local_model', arguments: JSON.stringify({ model }) };
      if (j.stream) sse(res, [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: fn }] }, finish_reason: null }, { delta: {}, finish_reason: 'tool_calls' }]);
      else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: fn }] }, finish_reason: 'tool_calls' }] })); }
      return;
    }
    reply(toolDone ? `已部署好 ${model || ''}` : '好的，收到。');
  });
});

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-face-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-face-tools-'));
  const appData = path.join(dataRoot, 'app');
  const fakebin = path.join(dataRoot, 'fakebin');
  for (const d of [appData, path.join(dataRoot, 'agent'), fakebin]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  // 假 ollama：拉取立即成功（Windows 走 .cmd，其余平台走可执行脚本；引擎用 shutil.which 找它）
  writeFileSync(path.join(fakebin, 'ollama.cmd'), '@echo off\r\necho pulling %2 ... success\r\nexit /b 0\r\n', 'utf8');
  writeFileSync(path.join(fakebin, 'ollama'), '#!/bin/sh\necho "pulling $2 ... success"\nexit 0\n', 'utf8');
  try { chmodSync(path.join(fakebin, 'ollama'), 0o755); } catch { /* Windows 上无所谓 */ }
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^path$/i.test(k)) env[k] = v;
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = fakebin + path.delimiter + (process.env.Path || process.env.PATH || '');
  Object.assign(env, { OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: path.join(dataRoot, 'agent'), OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' });
  const server = spawn(process.execPath, [DIST_ENTRY], { cwd: BACKEND_ROOT, env, stdio: 'ignore' });
  registerSmokeCleanup([server], [dataRoot]);
  const teardown = (code) => { try { mock.close(); } catch { /* ignore */ } return finishSmoke(code, [server], [dataRoot]); };

  const api = async (m, p, b, tok = TOKEN) => {
    const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: b ? JSON.stringify(b) : undefined });
    let j = null;
    try { j = await r.json(); } catch { /* 无体 */ }
    return { status: r.status, j };
  };
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(BASE + '/api/models/state', { headers: { Authorization: `Bearer ${TOKEN}` } }); if (r.status === 200) break; } catch { /* 未起 */ }
    if (Date.now() - t0 > 60000) { console.error('SERVER_NOT_READY'); return teardown(2); }
    await sleep(300);
  }
  const addMockProvider = async () => {
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '桩模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['test-model'] });
    await api('POST', '/api/models/default', { providerId: pr.j?.provider?.id, model: 'test-model' });
    return !!pr.j?.provider?.id;
  };
  if (!await addMockProvider()) { console.error('PROVIDER_SETUP_FAILED'); return teardown(2); }
  const localModels = async () => ((await api('GET', '/api/models/providers')).j?.providers || []).find((p) => p.id === 'ollama-local')?.models || [];
  const waitFor = async (fn, ms) => { const s = Date.now(); while (Date.now() - s < ms) { if (await fn()) return true; await sleep(500); } return false; };
  const sendWebAndHangUp = async (text) => {
    const ac = new AbortController();
    const r = await fetch(BASE + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ convId: 'c-' + Math.random().toString(16).slice(2), messages: [{ role: 'user', content: text }], routingText: text }), signal: ac.signal });
    const jobId = r.headers.get('x-owlagent-job');
    ac.abort();
    return jobId;
  };

  try {
    console.log('\n【①】网页对话：发出后立刻断开，模型照样登记');
    ok(!!await sendWebAndHangUp('请搜索并部署本地模型 FACE=web MODEL=web-m:1b'), '作业已建、页面已断开');
    ok(await waitFor(async () => (await localModels()).includes('web-m:1b'), 90000), '没人在听也登记进本人模型列表');

    console.log('\n【②】定时任务 / 对外接口 / 外部通道：部署的模型都真登记');
    const jr = await api('POST', '/api/jobs', { name: '部署探针', prompt: '请帮我部署本地模型 FACE=job MODEL=job-m:1b', schedule: '', enabled: true, output: '新建对话窗口' });
    await api('POST', `/api/jobs/${jr.j?.job?.id}/run`, {});
    ok(await waitFor(async () => (await localModels()).includes('job-m:1b'), 150000), '定时任务：登记进任务所在工作区');
    await api('POST', '/api/apiservice/enabled', { enabled: true });
    const key = (await api('POST', '/api/apiservice/keys', { label: 'e2e' })).j?.plainKey;
    const v1 = await fetch(BASE + '/api/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'owlagent', messages: [{ role: 'user', content: '请帮我部署本地模型 FACE=api MODEL=api-m:1b' }] }) });
    ok(v1.status === 200, `对外接口回包 ${v1.status}`);
    ok(await waitFor(async () => (await localModels()).includes('api-m:1b'), 30000), '对外接口：登记进密钥绑定账号');
    const cid = (await api('POST', '/api/channels', { platform: 'dingtalk', name: 'e2e 通道' })).j?.channel?.id;
    const rr = await api('POST', `/api/channels/${cid}/reply`, { text: '请帮我部署本地模型 FACE=channel MODEL=channel-m:1b' });
    ok(rr.status === 200, `外部通道网页端发出（${rr.status}）`);
    ok(await waitFor(async () => (await localModels()).includes('channel-m:1b'), 90000), '外部通道：登记进通道所在工作区');

    console.log('\n【⑥】外部通道快通道：轻问答不带工具；中途要完整功能时自动重跑、对面只收到完整答复');
    const chMsgs = async () => (await api('GET', `/api/channels/${cid}/messages`)).j?.messages || [];
    const outHas = async (re) => (await chMsgs()).some((m) => m.direction === 'out' && re.test(m.text || ''));
    await api('POST', `/api/channels/${cid}/reply`, { text: '你好呀 FACE=clite' });
    ok(await waitFor(() => outHas(/你好呀，我在/), 60000), '轻问答的回复发出去了');
    const lite = reqLog.filter((x) => x.face === 'clite');
    ok(lite.length >= 1 && lite.every((x) => x.tools === 0), `轻问答走快通道：发给模型的请求不带任何工具（${lite.map((x) => x.tools).join('、')}）`);
    await api('POST', `/api/channels/${cid}/reply`, { text: '给我讲讲量子计算是什么 FACE=cfast' });
    ok(await waitFor(() => outHas(/完整功能的回答/), 90000), '误进快通道后自动用完整功能重跑，完整答复发出去了');
    const cf = reqLog.filter((x) => x.face === 'cfast');
    ok(cf.length >= 2 && cf[0].tools === 0 && cf.some((x) => x.tools > 0), `先快通道（无工具）、再完整功能（带工具）：${cf.map((x) => x.tools).join(' → ')}`);
    const lastOut = (await chMsgs()).filter((m) => m.direction === 'out').pop();
    ok(!!lastOut && /^完整功能的回答/.test(lastOut.text || '') && !/这条需要完整功能|牵涉的面比较广/.test(lastOut.text || ''), `对面只收到完整答复、没有那句半截话：${String(lastOut?.text || '').slice(0, 40)}`);

    console.log('\n【⑥b】对外接口快速回答：整段交回的轻问答不带工具；误判后自动换完整功能、只交回完整答复；边写边传的一律完整功能');
    const v1call = async (content, stream = false) => {
      const r = await fetch(BASE + '/api/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'owlagent', stream, messages: [{ role: 'user', content }] }) });
      if (!stream) return (await r.json())?.choices?.[0]?.message?.content || '';
      return (await r.text()).split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'))
        .map((l) => { try { return JSON.parse(l.slice(6)).choices?.[0]?.delta?.content || ''; } catch { return ''; } }).join('');
    };
    const aLite = await v1call('你好呀 FACE=alite');
    ok(/你好呀，我在/.test(aLite), `整段交回的轻问答照常答出：${aLite.slice(0, 20)}`);
    const aLiteLog = reqLog.filter((x) => x.face === 'alite');
    ok(aLiteLog.length >= 1 && aLiteLog.every((x) => x.tools === 0), `轻问答走快速回答：发给模型的请求不带任何工具（${aLiteLog.map((x) => x.tools).join('、')}）`);
    const aFast = await v1call('给我讲讲量子计算是什么 FACE=afast');
    const aFastLog = reqLog.filter((x) => x.face === 'afast');
    ok(aFastLog.length >= 2 && aFastLog[0].tools === 0 && aFastLog.some((x) => x.tools > 0), `误进快速回答后自动换完整功能：${aFastLog.map((x) => x.tools).join(' → ')}`);
    ok(/^完整功能的回答/.test(aFast) && !/这条需要完整功能|牵涉的面比较广/.test(aFast), `只交回完整答复、没有那句半截话：${aFast.slice(0, 40)}`);
    const aStream = await v1call('你好呀 FACE=astream', true);
    const aStreamLog = reqLog.filter((x) => x.face === 'astream');
    ok(aStream.length > 0 && aStreamLog.length >= 1 && aStreamLog.every((x) => x.tools > 0), `边写边传的调用一律完整功能（已发出去的半截收不回）：${aStreamLog.map((x) => x.tools).join('、')}`);

    console.log('\n【③】在角色里部署：登记进这个角色，不进默认');
    const pr = await api('POST', '/api/personas', { name: 'e2e 角色', prompt: '你是一个测试角色。' });
    const pid = pr.j?.persona?.id;
    await api('POST', `/api/personas/${pid}/activate`, {});
    ok(await addMockProvider(), '角色里配好桩模型');
    ok(!!await sendWebAndHangUp('请搜索并部署本地模型 FACE=role MODEL=role-m:1b'), '角色里发出并断开');
    ok(await waitFor(async () => (await localModels()).includes('role-m:1b'), 90000), '登记进当前角色的模型列表');
    await api('POST', '/api/personas/deactivate', {});
    ok(!(await localModels()).includes('role-m:1b'), '默认角色的模型列表里没有它（绝不再登进账号默认角色）');

    console.log('\n【④】群聊：AI 成员回复');
    const room = (await api('POST', '/api/groupchat', { name: 'e2e 群' })).j?.room;
    await api('POST', `/api/groupchat/${room?.id}/ai-members`, { profileId: pid, name: '小助手' });
    // 带「方案」＝完整功能：2026-09-18 起群聊的轻讨论走快通道、一件工具不带，拿它量不到这一面暴露的工具清单（④c 专门核快通道）
    await api('POST', `/api/groupchat/${room?.id}/messages`, { text: '大家聊聊这个方案 FACE=group' });
    ok(await waitFor(async () => toolsByFace.has('group'), 90000), '群聊成员回复经引擎发出');

    console.log('\n【④b】群聊真交付：出文档 → 回复下挂上 Word；部署本地模型 → 登记进房主工作区；在房间私有工作区里跑');
    const msgsOf = async () => (await api('GET', `/api/groupchat/${room?.id}/messages`)).j?.messages || [];
    await api('POST', `/api/groupchat/${room?.id}/messages`, { text: '把刚才的讨论整理成纪要 FACE=gdoc' });
    let docMsg = null;
    ok(await waitFor(async () => { docMsg = (await msgsOf()).find((m) => m.sender?.kind === 'ai' && (m.attachments || []).some((a) => a.kind === 'file')); return !!docMsg; }, 150000), '成员回复下挂上了文档附件');
    const att = (docMsg?.attachments || []).find((a) => a.kind === 'file');
    ok(/\.docx$/i.test(att?.name || ''), `附件名带扩展名：${att?.name || '（无）'}`);
    ok(String(att?.url || '').startsWith('/api/media/'), '附件是本服务的媒体地址（落在房主名下）');
    const dl = att ? await fetch(BASE + att.url, { headers: { Authorization: `Bearer ${TOKEN}` } }) : null;
    const bytes = dl && dl.ok ? Buffer.from(await dl.arrayBuffer()) : Buffer.alloc(0);
    ok(dl?.status === 200 && bytes.subarray(0, 2).toString() === 'PK', `下载回来真是 Word 文件（${dl?.status}·${bytes.length} 字节）`);
    await api('POST', `/api/groupchat/${room?.id}/messages`, { text: '把本地模型装上 FACE=gmodel MODEL=group-m:1b' });
    ok(await waitFor(async () => (await localModels()).includes('group-m:1b'), 150000), '群聊里部署的本地模型登记进房主工作区');
    const wsDirs = (() => { try { return readdirSync(path.join(appData, 'workspace')); } catch { return []; } })();
    ok(wsDirs.some((d) => d.startsWith('group-')), `成员在房间私有工作区里跑（workspace 下：${wsDirs.filter((d) => d.startsWith('group-')).join('、') || '没有 group-*'}）`);

    console.log('\n【④c】群聊快通道：轻讨论不带工具；中途要完整功能时自动重跑、群里只留完整答复');
    const aiSays = async (re) => (await msgsOf()).some((m) => m.sender?.kind === 'ai' && re.test(m.text || ''));
    await api('POST', `/api/groupchat/${room?.id}/messages`, { text: '大家好呀 FACE=glite' });
    ok(await waitFor(() => aiSays(/你好呀，我在/), 60000), '轻讨论的成员回复发出来了');
    const gl = reqLog.filter((x) => x.face === 'glite');
    ok(gl.length >= 1 && gl.every((x) => x.tools === 0), `轻讨论走快通道：成员请求不带任何工具（${gl.map((x) => x.tools).join('、')}）`);
    await api('POST', `/api/groupchat/${room?.id}/messages`, { text: '给我们讲讲量子计算是什么 FACE=gfast' });
    ok(await waitFor(() => aiSays(/完整功能的回答/), 90000), '误进快通道后自动用完整功能重跑，完整答复进了群');
    const gf = reqLog.filter((x) => x.face === 'gfast');
    ok(gf.length >= 2 && gf[0].tools === 0 && gf.some((x) => x.tools > 0), `先快通道（无工具）、再完整功能（带工具）：${gf.map((x) => x.tools).join(' → ')}`);
    const gLast = (await msgsOf()).filter((m) => m.sender?.kind === 'ai').pop();
    ok(!!gLast && /^完整功能的回答/.test(gLast.text || '') && !/这条需要完整功能|牵涉的面比较广/.test(gLast.text || ''), `群里只留完整答复、没有那句半截话：${String(gLast?.text || '').slice(0, 40)}`);

    console.log('\n【⑤】每一面暴露给模型的工具＝这一面接得住的');
    const has = (face, t) => toolsByFace.get(face)?.has(t) === true;
    const never = (face, list) => list.filter((t) => has(face, t));
    for (const f of ['web', 'job', 'api', 'channel', 'group']) ok(toolsByFace.has(f), `${f} 面的工具清单已记下`);
    const webMust = ['remember', 'manage_todo', 'add_to_knowledge', 'cancel_knowledge_task', 'propose_plans', 'make_document', 'deploy_local_model'];
    ok(webMust.every((t) => has('web', t)), `网页对话一件不少：${webMust.filter((t) => !has('web', t)).join('、') || '全在'}`);
    ok(never('job', [...lists.JOB_UNCARRIED_TOOLS, 'remember', 'manage_todo']).length === 0, `定时任务不给中止整理 / 写记忆 / 待办：${never('job', [...lists.JOB_UNCARRIED_TOOLS, 'remember', 'manage_todo']).join('、') || '都没给'}`);
    ok(['add_to_knowledge', 'deploy_local_model', 'make_document', 'propose_plans'].every((t) => has('job', t)), '定时任务接得住的照给（存知识库 / 部署 / 出文档 / 编号方案）');
    ok(never('api', lists.API_UNCARRIED_TOOLS).length === 0, `对外接口不给接不住的：${never('api', lists.API_UNCARRIED_TOOLS).join('、') || '都没给'}`);
    ok(['make_document', 'deploy_local_model'].every((t) => has('api', t)), '对外接口接得住的照给（出文件 / 部署）');
    ok(lists.CHANNEL_UNCARRIED_TOOLS.length === 0, '外部通道的减法名单是空的（用户自己接的通道·一件不关）');
    ok(['remember', 'add_to_knowledge', 'propose_plans', 'make_document', 'deploy_local_model', 'cancel_knowledge_task'].every((t) => has('channel', t)), '外部通道照给（含中止整理任务·真去停）');
    ok(never('group', lists.GROUPCHAT_UNCARRIED_TOOLS).length === 0, `群聊不给接不住的：${never('group', lists.GROUPCHAT_UNCARRIED_TOOLS).join('、') || '都没给'}`);
    ok(['web_search', 'make_document', 'deploy_local_model'].every((t) => has('group', t)), '群聊照给：联网查资料 / 出文档 / 部署本地模型（真交付）');

    console.log('\n【⑦】后台纯文字加工：技能判定 / 一键补齐 / 知识库批量整理 / 群聊摘要——一件工具不给、系统提示只剩几百字');
    const sk = await api('POST', '/api/skills', { name: '报价助手', description: '给客户出报价单', triggers: '报价,报价单', prompt: '按公司模板给客户出一份报价单。' });
    ok(!!sk.j?.skill?.id, `建好一条技能（${sk.status}）`);
    const rc = await api('POST', '/api/skills/recall', { text: '帮我给客户做一份报价单，顺便搜一下最新行情' });
    ok(rc.status === 200 && JSON.stringify(rc.j?.matches || []).includes('报价助手'), `技能匹配判定照常判中（${rc.status}）`);
    const af = await api('POST', '/api/skills/autofill', { name: '报价助手', prompt: '按公司模板给客户出一份报价单。' });
    ok(af.status === 200 && !!af.j?.filled?.triggers, `一键补齐照常补上（触发词：${af.j?.filled?.triggers || af.j?.error || '没补上'}）`);
    const kbDir = path.join(dataRoot, 'kb-src');
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(path.join(kbDir, '售后政策.txt'), '售后保修三年，免费上门，节假日顺延。'.repeat(320), 'utf8');
    writeFileSync(path.join(kbDir, '发货说明.txt'), '下单后两个自然日内发出，偏远地区另计。'.repeat(320), 'utf8');
    const kt = await api('POST', '/api/kbtask', { folder: kbDir, kbTitle: 'e2e 知识库', batchChars: 8000 });
    const ktId = kt.j?.task?.id;
    ok(!!ktId, `知识库批量整理已开始（${kt.status}）`);
    let ktLast = null;
    ok(await waitFor(async () => { ktLast = (await api('GET', `/api/kbtask/${ktId}`)).j?.task; return ktLast?.status === 'done'; }, 180000), `知识库批量整理跑完（${ktLast?.status || '无状态'}）`);
    await api('PUT', `/api/groupchat/${room?.id}/compress`, { keepRecent: 2 });
    const cs = await api('POST', `/api/groupchat/${room?.id}/compress/force`, {});
    ok(cs.status === 200 && /摘要：/.test(cs.j?.summary || ''), `群聊摘要照常出来（${String(cs.j?.summary || cs.j?.note || cs.j?.error || '').slice(0, 30)}）`);
    for (const [kind, , label] of PLAIN_KINDS.filter(([k]) => k !== 'kbreduce')) ok(plainLog.some((x) => x.kind === kind), `${label}经模型真跑过`);
    const bad = plainLog.filter((x) => x.tools > 0 || x.sys.length > 1500 || !x.sys.includes('后台文字加工') || x.sys.includes('统一应答协议'));
    const longest = Math.max(0, ...plainLog.map((x) => x.sys.length));
    ok(plainLog.length > 0 && bad.length === 0, `每一次后台调用都不带工具、系统提示只剩几百字（共 ${plainLog.length} 次·最长 ${longest} 字）${bad.length ? '；不合格：' + bad.map((x) => `${x.kind}·工具 ${x.tools}·${x.sys.length} 字`).join('、') : ''}`);
    const webSys = Math.max(0, ...reqLog.filter((x) => x.face === 'web').map((x) => x.sys));
    // 门槛 15000（2026-09-25）：本轮没暴露的工具那几段说明不再发（自检 F-04「只教走得通的路」），这支用例的环境里网页对话量出来约 1.98 万字；
    //   对照要证明的是「网页对话照旧带全套说明、后台加工只剩几百字」——15000 仍是后台调用上限 1500 的十倍。
    ok(webSys > 15000, `对照：网页对话照旧带全套说明（${webSys} 字）——量的是真请求里的系统提示`);
  } catch (e) {
    console.error('E2E_ERROR', e);
    fail++;
  }
  console.log(`\n${fail ? '✖' : '✓'} ${pass}/${pass + fail}`);
  return teardown(fail ? 1 : 0);
}

main();
