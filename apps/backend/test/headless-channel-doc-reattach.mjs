// T144「通道内回挂自家产物文本」端到端亲验（隔离实例 + 桩模型 + 真引擎 + 真产物·进 e2e 并行门禁）。
//
// 为什么单独有这一支：unit/gateway-doc-reattach.test.ts 是**离线直调** reattachOwnDocProducts（逻辑对不对），
//   engine/tests/test_doctools_text_preview.py 是**引擎侧**出不出 text_preview——两头各绿，中间那条真链
//   （引擎 file 事件 → engine-chat 收 textPreview → gateway-products 落 extractedText → 下一轮 gateway-reply
//   回挂进引擎载荷 → 模型据它真做出第二份文件）没有任何一支在真跑。本脚本就跑这一条，且**只看真产物**：
//   把 .pptx 从媒体库真下载回来解包读字，数关键句命中——不看源码、不看中间变量。
//
// 桩模型是「只会转述」的：它做 PPT 的正文**只能**来自请求体里那段回挂正文（认真实实现写下的回挂记号）。
//   回挂真发生 → 它转述得出关键句；回挂断了 → 它手上一个字都没有，只能如实说读不到、也就出不来 PPT。
//   所以「关键句 ≥8/10」这条断言量的是**回挂这条链**，不是桩模型的作文能力。
//
// 五档（卡面口径 + 四条兜底真值）：
//   ① 通道里出一份 Word → 产物真落库、记录真带成品正文、真件里真有那 10 句关键句；
//   ② 追问「把刚才那份文档做成 PPT」→ 桩模型真收到回挂正文 → PPT 真产出 → **关键句命中 ≥8/10**（卡面验收）；
//   ③ 非意图闲聊 → 一个字的文档正文都不白灌（不浪费上下文）；
//   ④ 记录里没有成品正文（老记录）→ 读盘兜底：原件真随本轮进引擎，模型照样看得见全文；
//   ⑤ 记录没正文 + 原件也被清了 → **一个字都不编**，且提示词里那条【读不到那份文件】规矩真到了模型手上。
//
// 跑法：先 `npm run build`（要真 dist），再 `node test/headless-channel-doc-reattach.mjs`。
//   退出码：全过 0，有失败 1，环境起不来 2。绝不碰 8787、绝不碰 ~/.owlagent 真实数据。
// T152 隔离守卫必须是第一条 import（被 import 即生效——没给隔离环境就零写盘拦下并指路；本脚本自足·自动放行）；
// 顺带取它的两件公共件：freePort（端口唯一真源·别再抄一份）与 artifactsDir（工件落临时目录·绝不脏工作树）。
import { freePort, artifactsDir } from './_iso-guard.mjs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { readZipEntries, extractZipEntry } from '../dist/core/zip.js'; // 真件解包：Office 文件就是 zip，自家读端直接用

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 关键句：每跑一次都换一批（带本次随机口令）──────────────────────────────────────
// 为什么要随机：写死的句子有可能被别处「碰巧」拼出来，那这条断言就量不准了。带本次口令的句子只可能
// 从这一次的 Word 正文里传下来——PPT 里出现它，就只能是回挂真把正文送到了模型手上。
const NONCE = 'K' + Math.random().toString(36).slice(2, 7).toUpperCase();
const FACTS = [
  '华东区回款 3120 万元，同比多了 18 个点',
  '华南区新签客户 47 家，其中制造业 29 家',
  '整机出货 12.6 万台，售后返修率降到千分之九',
  '原材料成本同比降了 6.2 个点，毛利率回到 32.4%',
  '海外仓周转天数从 41 天压到 27 天',
  '线上渠道占比首次过半，达到 53.8%',
  '研发投入 8600 万元，占营收 9.1%',
  '一线服务人员流失率降到 7.3%',
  '大客户续约率 91%，比年初目标高 6 个点',
  '下季度重点是把华中区经销商补到 30 家',
];
const KEYS = FACTS.map((f, i) => `${NONCE}-${String(i + 1).padStart(2, '0')} ${f}`);
const DOC_TITLE = `季度经营纪要 ${NONCE}`;
const PPT_TITLE = `季度经营纪要演示版 ${NONCE}`;
const SECTIONS = ['一、经营概况', '二、区域表现', '三、成本与效率', '四、渠道与研发', '五、下季度打法'];
const DOC_MD = [`# ${DOC_TITLE}`, '']
  .concat(...SECTIONS.map((sec, i) => [`## ${sec}`, '', `- ${KEYS[i * 2]}`, `- ${KEYS[i * 2 + 1]}`, '']))
  .join('\n');

/** 归一化：数命中前把空白全抹掉——Office 生成器换行/软断行不该算「丢字」。 */
const norm = (s) => String(s || '').replace(/\s+/g, '');
/** 这堆文字里命中了几句关键句。 */
const hits = (hay) => { const h = norm(hay); return KEYS.filter((k) => h.includes(norm(k))).length; };

// ── 桩模型：OpenAI 兼容 /chat/completions（流式与非流式都伺候）────────────────────
// 只伺候「主链」＝这一发请求的 tools 里真有 make_document 的那些，或者走了快通道的那些（2026-09-18 起外部通道的轻问答
// 走快通道：一件工具都不带，系统提示里换成【本轮轻量直答】那一段）；技能匹配 / 记忆提炼这类旁路判定一律回「无」
// （不消耗剧本、不干扰断言）。主链请求体逐发留证，断言只看留证，不看源码。
let mainBodies = [];
let respond = () => ({ type: 'text', text: '好的。' });

const chunk = (delta, finish) =>
  `data: ${JSON.stringify({ id: 'cmpl-stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url || '').endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }));
    return;
  }
  if (req.method !== 'POST' || !(req.url || '').endsWith('/chat/completions')) { res.writeHead(404); res.end(); return; }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(raw); } catch { j = {}; }
    const fastLane = (j.messages || []).some((m) => m?.role === 'system' && String(m.content || '').includes('【本轮轻量直答】'));
    const isMain = fastLane || (Array.isArray(j.tools) && j.tools.some((t) => t?.function?.name === 'make_document'));
    let act;
    if (isMain) { mainBodies.push(j); act = respond(j); } else { act = { type: 'text', text: '无' }; }
    if (j.stream === true) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (act.type === 'tool') {
        res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_stub', type: 'function', function: { name: act.name, arguments: JSON.stringify(act.args) } }] }, null));
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(chunk({ role: 'assistant', content: act.text }, null));
        res.write(chunk({}, 'stop'));
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    // 非流式（精炼 / 视觉判定等旁路会走这条）：给标准 chat.completion 形状，别让旁路调用报错干扰主链。
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'cmpl-stub', object: 'chat.completion',
      choices: [act.type === 'tool'
        ? { index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_stub', type: 'function', function: { name: act.name, arguments: JSON.stringify(act.args) } }] }, finish_reason: 'tool_calls' }
        : { index: 0, message: { role: 'assistant', content: act.text }, finish_reason: 'stop' }],
    }));
  });
});

/** 这一发请求里，某条消息带没带工具执行结果——带了＝文件已经做完，这一发该收尾说人话。 */
const afterTool = (j) => (j.messages || []).some((m) => m?.role === 'tool');
/** 把一条消息的正文摊平成字符串（多模态时 content 是块数组）。 */
const flat = (m) => (typeof m?.content === 'string' ? m.content
  : Array.isArray(m?.content) ? m.content.filter((p) => p?.type === 'text').map((p) => p.text || '').join('\n') : '');
/** 整发请求体里的全部文字（系统提示 + 历史 + 当轮），断言「看见了什么 / 没看见什么」用。 */
const allText = (j) => (j.messages || []).map(flat).join('\n');
/**
 * 一发主链请求的现场快照：all＝全部文字（含系统提示），doc＝真回挂进来的那段正文。
 * 「有没有回挂」**只认 doc**，绝不去 all 里搜「【这份文件《」——提示词 FILE_HONESTY_RULE 自己就照抄了这个记号
 * 举例（"历史里的【这份文件《X》的正文】文本块"），拿前缀当判据会**每轮恒真**、把这条断言变成废话（首跑实证）。
 */
const snap = (j) => ({ all: allText(j), doc: reattachedText(j) });
/**
 * 从请求体里取回挂正文——**认真实实现写下的那个记号**（gateway-reply.reattachOwnDocProducts）：
 *   `【这份文件《<名>》的正文（系统回挂·供你据它继续加工）】\n<正文>`
 * 取不到就返回空串（桩模型据此如实说读不到，绝不凭文件名编内容）。
 */
const MARK_TAIL = '的正文（系统回挂·供你据它继续加工）】\n';
function reattachedText(j) {
  for (const m of [...(j.messages || [])].reverse()) {
    const c = flat(m);
    const at = c.indexOf('【这份文件《');
    if (at < 0) continue;
    const tail = c.indexOf(MARK_TAIL, at);
    if (tail > 0) return c.slice(tail + MARK_TAIL.length);
  }
  return '';
}
/** 回挂来的正文 → PPT 大纲：**逐行原样转述**，一句都不改写、也一句都不新编（转述器，不是作者）。 */
function toSlides(docText) {
  const lines = docText.split('\n').map((s) => s.trim()).filter(Boolean);
  const out = [`# ${PPT_TITLE}`, ''];
  for (let i = 0; i < lines.length; i += 2) {
    out.push(`## 第 ${i / 2 + 1} 页`, '');
    for (const ln of lines.slice(i, i + 2)) out.push(`- ${ln}`);
    out.push('');
  }
  return out.join('\n');
}

// ── Office 真件读字（下载回来解包，看纸面上到底印了什么）───────────────────────────
function officeText(buf, entryRe, paraEnd) {
  let out = '';
  for (const e of readZipEntries(buf)) {
    if (!entryRe.test(e.name)) continue;
    const xml = extractZipEntry(buf, e).toString('utf8');
    // 先按段落切，再抹标签：同一段里的若干 run 要拼回一句话（Office 常把一句话切成好几个 run）。
    out += xml.split(paraEnd).map((seg) => seg.replace(/<[^>]*>/g, '')).join('\n') + '\n';
  }
  return out.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}
const docxText = (buf) => officeText(buf, /^word\/document\.xml$/, '</w:p>');
const pptxText = (buf) => officeText(buf, /^ppt\/slides\/slide\d+\.xml$/, '</a:p>');

async function waitReady(base, ms = 40000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-docreattach-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-docreattach-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0',
      // 媒体根显式清空：本机若配过它，隔离实例会把产物写进真实共享目录（既脏了真数据，⑤ 清原件那步也会误删别人的）。
      OWLAGENT_FILES_ROOT: '',
    },
    stdio: 'ignore',
  });
  let serverExited = false;
  server.on('exit', () => { serverExited = true; });
  // 兜底钩子走共用件：只按 pid 发信号，绝不在退出钩子里碰 ChildProcess 句柄
  //   （碰了会撞 uv 断言，Windows 上表现为「断言全过、进程却 0xC0000409 崩掉」）。
  //   假模型那个 http 服务不是子进程，单独收——关它不涉及 libuv 拆台那条坑。
  const teardown = () => { try { mock.close(); } catch { /* 已经关了 */ } };
  registerSmokeCleanup([server], [dataRoot]);

  const auth = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
  const api = (m, p, b) => fetch(BASE + p, { method: m, headers: auth, body: b === undefined ? undefined : JSON.stringify(b) });
  const msgFile = path.join(appData, 'channel-messages.json');

  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); teardown(); process.exit(2); }

    // 桩模型接上（绕首启向导 + 设为默认）
    const pr = await (await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头桩模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'stub', models: ['stub-model'] })).json();
    const pid = pr?.provider?.id;
    if (!pid) { console.error('PROVIDER_SETUP_FAILED', JSON.stringify(pr).slice(0, 300)); teardown(); process.exit(2); }
    await api('POST', '/api/models/default', { providerId: pid, model: 'stub-model' });

    // 建通道（钉钉·与既有通道类无头验收同款：凭据是假的，网页端代发这条路不需要真连上平台）
    const cr = await (await api('POST', '/api/channels', { platform: 'dingtalk', name: '验收通道·文档回挂', credentials: { client_id: 'x', client_secret: 'y' } })).json();
    const ch = cr.channel || cr;
    if (!ch?.id) { console.error('CHANNEL_CREATE_FAILED', JSON.stringify(cr).slice(0, 300)); teardown(); process.exit(2); }
    ok(true, `隔离实例 + 桩模型 + 验收通道就绪（${BASE}）`);

    const listMsgs = async () => ((await (await fetch(BASE + `/api/channels/${ch.id}/messages`, { headers: auth })).json()).messages || []);
    /**
     * 发一轮并等它跑完；done(本轮新增的记录) 说了算，返回**全量**记录供后续取产物。
     * 判据只喂「本轮新增」而不是全量：不同轮的桩回复可能是同一句话（如两处都如实说「读不到那份文件」），
     * 拿全量判就会被上一轮的旧记录当场满足、一发请求还没打出去就"跑完"了——负向对照跑里真踩到过（假绿）。
     * 跑挂/超时都把现场倒出来，绝不静默。
     */
    async function turn(text, done, budgetMs = 150000) {
      mainBodies = [];
      const before = new Set((await listMsgs()).map((m) => m.id));
      const r = await (await api('POST', `/api/channels/${ch.id}/reply`, { text })).json();
      if (r?.ok !== true) throw new Error('reply 未受理：' + JSON.stringify(r).slice(0, 200));
      const t0 = Date.now();
      for (;;) {
        const ms = await listMsgs();
        const fresh = ms.filter((m) => !before.has(m.id));
        const bad = fresh.find((m) => m.direction === 'out' && /^抱歉，处理出错了/.test(m.text || ''));
        if (bad) throw new Error('引擎报错：' + bad.text.slice(0, 300));
        if (done(fresh)) {
          // 防假绿：③⑤ 那两档量的是「模型**没**看见什么」——万一这一轮根本没打到桩模型（引擎早退/走了别的分支），
          // 现场快照会是空串，那两条断言就会「因为什么都没有」而假绿。这里先钉死「主链真被调过」。
          if (!mainBodies.length) throw new Error(`本轮一次主链模型调用都没发生（现场无从判定）：${text}`);
          return ms;
        }
        if (Date.now() - t0 > budgetMs) {
          const tailTxt = ms.slice(-4).map((m) => `${m.direction}/${m.kind || 'text'}:${(m.text || '').slice(0, 60)}`).join(' | ');
          throw new Error(`等超时（${budgetMs}ms）·末尾记录：${tailTxt}`);
        }
        await sleep(600);
      }
    }
    const fileRecs = (ms, ext) => ms.filter((m) => m.direction === 'out' && m.kind === 'file' && String(m.fileName || '').toLowerCase().endsWith(ext));

    // ══ ① 通道里出一份 Word ═══════════════════════════════════════════════════════
    console.log('\n【①】通道里出一份 Word');
    respond = (j) => afterTool(j)
      ? { type: 'text', text: '文件已生成，可以下载了。' }
      : { type: 'tool', name: 'make_document', args: { title: DOC_TITLE, format: 'docx', content: DOC_MD } };
    let ms = await turn('把这份季度经营情况整理成一份 Word 文档', (m) => fileRecs(m, '.docx').length >= 1);
    const docRec = fileRecs(ms, '.docx')[0];
    ok(!!docRec?.url, `① Word 产物真落库（${docRec?.fileName}）`);
    const docHitsRec = hits(docRec?.extractedText || '');
    ok(docHitsRec >= 8, `① 记录带成品正文 extractedText（引擎 text_preview 一路到库）·关键句 ${docHitsRec}/10`);
    const docBuf = Buffer.from(await (await fetch(BASE + docRec.url)).arrayBuffer());
    const docHitsFile = hits(docxText(docBuf));
    ok(docHitsFile >= 8, `① 真下载 .docx 解包：纸面上真有关键句 ${docHitsFile}/10`);

    // ══ ② 追问「把刚才那份文档做成 PPT」（卡面验收）═══════════════════════════════
    console.log('\n【②】追问「把刚才那份文档做成 PPT」→ 关键句命中 ≥8/10');
    let sawReattach = '';
    respond = (j) => {
      if (afterTool(j)) return { type: 'text', text: '演示版做好了。' };
      const doc = reattachedText(j);
      sawReattach = doc;
      // 拿不到正文＝一个字都不编（与提示词【读不到那份文件】同口径）；PPT 出不来，断言当场红。
      if (!doc) return { type: 'text', text: '读不到那份文件，请把要点再发我一次。' };
      return { type: 'tool', name: 'make_document', args: { title: PPT_TITLE, format: 'pptx', content: toSlides(doc) } };
    };
    ms = await turn('把刚才那份文档做成 PPT',
      // 收工判据两态：出了 PPT＝这条链通了；桩模型说「读不到」＝回挂断了（也算跑完，下面断言会当场红——绝不干等到超时）
      (m) => fileRecs(m, '.pptx').length >= 1 || m.some((x) => x.direction === 'out' && (x.text || '').includes('读不到那份文件')));
    ok(hits(sawReattach) >= 8, `② 桩模型真收到回挂的 Word 正文（回挂记号命中·关键句 ${hits(sawReattach)}/10）`);
    const pptRec = fileRecs(ms, '.pptx')[0];
    ok(!!pptRec?.url, `② PPT 产物真落库（${pptRec?.fileName || '没出来'}）`);
    const pptBuf = pptRec?.url ? Buffer.from(await (await fetch(BASE + pptRec.url)).arrayBuffer()) : Buffer.alloc(0);
    const pptSlides = pptRec?.url ? pptxText(pptBuf) : '';
    const pptHits = hits(pptSlides);
    ok(pptHits >= 8, `★② 真下载 .pptx 解包：关键句命中 ${pptHits}/10（卡面口径 ≥8）`);

    // ══ ③ 非意图闲聊：一个字的文档正文都不白灌 ══════════════════════════════════════
    console.log('\n【③】非意图闲聊 → 不白灌上下文');
    let idle = { all: '', doc: '' };
    let idleTools = -1;
    respond = (j) => { idle = snap(j); idleTools = Array.isArray(j.tools) ? j.tools.length : 0; return { type: 'text', text: '挺好的，最近还行。' }; };
    await turn('再随便聊两句，最近天气不错', (m) => m.some((x) => x.direction === 'out' && (x.text || '').includes('挺好的')));
    ok(idleTools === 0, `③ 闲聊走快通道：这一发一件工具都不带（${idleTools}）`);
    ok(idle.doc === '', '③ 非意图句零回挂（回挂记号一次没出现）');
    ok(hits(idle.all) === 0, `③ 非意图句一个字的文档正文都没白灌（关键句 ${hits(idle.all)}/10）`);

    // ══ ④ 老记录没有成品正文 → 读盘兜底，原件真随本轮进引擎 ══════════════════════════
    console.log('\n【④】记录里没有成品正文（老记录）→ 读盘兜底抽全文');
    // 造「老记录」：把两条产物记录的 extractedText 抹掉（T144 之前落的库就是这样），原件仍在媒体库。
    const stripPreview = () => {
      const md = JSON.parse(readFileSync(msgFile, 'utf8'));
      for (const u of Object.values(md.users || {})) {
        for (const rec of u.channels?.[ch.id] || []) { delete rec.extractedText; delete rec.extractedTruncated; }
      }
      writeFileSync(msgFile, JSON.stringify(md), 'utf8');
    };
    stripPreview();
    let fallback = { all: '', doc: '' };
    respond = (j) => { fallback = snap(j); return { type: 'text', text: '收到，我看到那份文件的正文了。' }; };
    await turn('再看看刚才那份文档，把里面的数字念一遍', (m) => m.some((x) => x.direction === 'out' && (x.text || '').includes('收到，我')));
    ok(fallback.doc === '', '④ 记录没正文时确实不走内联文本块（改走另一条路）');
    ok(hits(fallback.all) >= 8, `④ 读盘兜底：原件真随本轮进引擎、模型看得见全文（关键句 ${hits(fallback.all)}/10）`);

    // ══ ⑤ 两条路都断：一个字都不编 + 提示词那条「读不到」规矩真到了模型手上 ═══════════
    console.log('\n【⑤】记录没正文 + 原件也没了 → 一个字都不编');
    stripPreview(); // 上一轮不落新产物，但保险起见再抹一次
    for (const rec of [docRec, pptRec]) {
      if (!rec?.url) continue;
      // 媒体库落盘布局＝ <appData>/files/<用户段>/<类目>/<磁盘名>（MediaStore 构造口径），url 就是它的同源相对路径。
      const p = path.join(appData, 'files', ...rec.url.replace(/^\/api\/media\//, '').split('/'));
      try { if (existsSync(p)) unlinkSync(p); } catch { /* 清不掉就下面断言自然会露出来 */ }
    }
    let blind = { all: '', doc: '' };
    respond = (j) => { blind = snap(j); return { type: 'text', text: '读不到那份文件，请把要点再发我一次。' }; };
    await turn('把刚才那份文档再做一版 PPT', (m) => m.some((x) => x.direction === 'out' && (x.text || '').includes('请把要点再发我一次')));
    ok(blind.doc === '', '⑤ 两条路都断时不注入文本块');
    ok(hits(blind.all) === 0, `⑤ 两条路都断时一个字都不编（关键句 ${hits(blind.all)}/10）`);
    ok(blind.all.includes('【文件正文拿不到时·如实说】') && blind.all.includes('正在读取'),
      '⑤ 提示词【文件正文拿不到时·如实说】真下发到模型（要它明说「读不到」、禁「正在读取…」过程话术）');

    // 留证：把这一轮的关键句与真件读出来的字落进工件目录（红了好查是哪一句没过去）
    const dir = artifactsDir('headless-channel-doc-reattach');
    writeFileSync(path.join(dir, 'keys.txt'), KEYS.join('\n'), 'utf8');
    writeFileSync(path.join(dir, 'pptx-slides.txt'), pptSlides, 'utf8');
    console.log(`  留证：${dir}`);
  } catch (e) {
    console.error('E2E 异常：', e);
    fail++; fails.push('异常中断：' + (e && e.message));
  } finally {
    teardown();
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：\n - ' + fails.join('\n - '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
