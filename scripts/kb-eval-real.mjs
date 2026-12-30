// 真实知识库检索评测（2026-09-21·优化清单第 2 条的「尺子」）：用用户本机真实知识库里出的题，对着**生产同一条检索管线**
//   （dist 里的 pickKnowledgeForChat：向量 + 关键词按名次融合、结构感知切块、同条目限流、大窗放开）量「答案有没有被召回」。
//   仓库里既有的固定评测集（knowledge/evalset.ts·12 道题）只钉关键词那条路、语料是合成的；这把尺子补上语义路与真实语料。
//   规矩（evalset.ts §17.2 同一句）：没有固定评测集不凭主观调召回——改重排 / 改写 / 换嵌入 / 换切块，改前改后各跑一遍，数字说话。
//
// 题库在本机数据根 <appData>/kb-eval/questions.json（含客户资料里的事实，**不入库**；OWL_KB_EVAL_QUESTIONS 可换路径）。
// 判据：把生产注入块按条拆开，某条正文里出现题目 expect 任一组的全部关键词＝答对（模型真看到的里面有没有答案）；
//       title 子串命中＝文档级命中；negative 题＝库里没答案，返回里不该出现那些词。
// 跑法：node scripts/kb-eval-real.mjs [--modes keyword,fused] [--write] [--ids ry-01,sc-02] [--ctx 1000000]
//   只读：把要用的分片与向量拷到临时目录再跑，绝不碰数据根；--write 才把**纯数字**台账写到 scripts/kb-eval-real.json。
//   退出码：跑完 0；题库/数据根缺失 2（如实说明，不当失败）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'apps', 'backend', 'dist', 'knowledge');
const LEDGER = path.join(ROOT, 'scripts', 'kb-eval-real.json');
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const MODES = argOf('--modes', 'keyword,fused').split(',').map((s) => s.trim()).filter(Boolean);
const ONLY = new Set(argOf('--ids', '').split(',').map((s) => s.trim()).filter(Boolean));
const CTX = Number(argOf('--ctx', '1000000'));
const WRITE = argv.includes('--write');
const appData = process.env.OWLAGENT_APP_DATA || path.join(os.homedir(), '.owlagent', 'app');
const qfile = process.env.OWL_KB_EVAL_QUESTIONS || path.join(appData, 'kb-eval', 'questions.json');

function die(msg) { console.error('[kb-eval-real] ' + msg); process.exit(2); }
if (!fs.existsSync(path.join(DIST, 'assemble.js'))) die('缺 apps/backend/dist——先 npm run build 再量（环境问题，不当失败）');
if (!fs.existsSync(qfile)) die(`题库不在：${qfile}（环境问题，不当失败）`);
const bank = JSON.parse(fs.readFileSync(qfile, 'utf8'));
const questions = (bank.questions || []).filter((q) => !ONLY.size || ONLY.has(q.id));
if (!questions.length) die('题库为空');
const workspaces = [...new Set(questions.map((q) => q.workspace))];

// ── 只读拷贝：分片 + 向量 → 临时数据根 ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-eval-'));
const srcKb = path.join(appData, 'knowledge');
const dstKb = path.join(tmp, 'knowledge');
fs.mkdirSync(dstKb, { recursive: true });
fs.mkdirSync(path.join(tmp, 'knowledge-vectors'), { recursive: true });
for (const f of ['_format.json', '_meta.json']) if (fs.existsSync(path.join(srcKb, f))) fs.copyFileSync(path.join(srcKb, f), path.join(dstKb, f));
const found = new Map();
for (const f of fs.readdirSync(srcKb)) {
  if (!f.endsWith('.json') || f.startsWith('_')) continue;
  let doc;
  try { doc = JSON.parse(fs.readFileSync(path.join(srcKb, f), 'utf8')); } catch { continue; }
  if (workspaces.includes(doc.user)) { fs.copyFileSync(path.join(srcKb, f), path.join(dstKb, f)); found.set(doc.user, doc); }
}
for (const ws of workspaces) if (!found.has(ws)) die(`数据根里没有工作区「${ws}」的知识分片`);
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const vecSig = new Map();
for (const ws of workspaces) {
  const vf = path.join(appData, 'knowledge-vectors', b64url(ws) + '.json');
  if (fs.existsSync(vf)) {
    fs.copyFileSync(vf, path.join(tmp, 'knowledge-vectors', b64url(ws) + '.json'));
    try { vecSig.set(ws, JSON.parse(fs.readFileSync(vf, 'utf8')).sig || ''); } catch { vecSig.set(ws, ''); }
  }
}

const { KnowledgeStore } = await import(pathToFileURL(path.join(DIST, 'store.js')).href);
const { KnowledgeVectorIndex } = await import(pathToFileURL(path.join(DIST, 'vector-store.js')).href);
const { pickKnowledgeForChat, traceKnowledgeGather } = await import(pathToFileURL(path.join(DIST, 'assemble.js')).href);
const { LOCAL_EMBED_SIG } = await import(pathToFileURL(path.join(DIST, 'embedder.js')).href);
const { indexTextOf } = await import(pathToFileURL(path.join(DIST, 'chunk-core.js')).href); // 标题前缀（与生产同一处·2026-09-21）
let expandFollowUpQuery = null;
let tocLikeness = null;
let TOC_LINE_SHARE = 0.6;
try { ({ expandFollowUpQuery } = await import(pathToFileURL(path.join(DIST, 'fusion.js')).href)); } catch { /* 旧 dist 没有这一件：追问题按原句跑 */ }
try { const f = await import(pathToFileURL(path.join(DIST, 'fusion.js')).href); if (f.tocLikeness) { tocLikeness = f.tocLikeness; TOC_LINE_SHARE = f.TOC_LINE_SHARE ?? TOC_LINE_SHARE; } } catch { /* 旧 dist 没有目录页判定：正文口径同原口径 */ }
const kb = new KnowledgeStore(tmp);
const vec = new KnowledgeVectorIndex(tmp);

// 向量是别的源（云端向量模型）算的 → 本地重算一份（只在临时目录），否则语义路等于没有
// 嵌入实验口（优化清单第 3 条·2026-09-21）：
//   --title-prefix：建向量时把条目标题 【标题】 前缀进每块正文（上下文化切块实验；只影响临时目录里的向量，不碰数据根）；
//   OWL_EMBED_MODEL_ID / OWL_EMBED_MODELS_DIR（环境变量·embedder.ts 认）：换一个本地模型来量。
//   两者任一开着 → 四个工作区一律在临时目录重算（缓存名带变体标记，不与缺省口径混）。
const TITLE_PREFIX = argv.includes('--title-prefix');
const VARIANT = `${LOCAL_EMBED_SIG.replace(/[^A-Za-z0-9._-]/g, '_')}${TITLE_PREFIX ? '-title' : ''}`;
const FORCE_LOCAL = TITLE_PREFIX || !!process.env.OWL_EMBED_MODEL_ID;
if (FORCE_LOCAL) console.log(`[kb-eval-real] 嵌入实验口：模型 ${LOCAL_EMBED_SIG}${TITLE_PREFIX ? ' + 标题前缀' : ''}——四个工作区全部按此在临时目录重算`);
for (const ws of workspaces) {
  const sig = vecSig.get(ws);
  if (FORCE_LOCAL || (sig && sig !== LOCAL_EMBED_SIG)) {
    // 本地重算一次要两分钟：结果按「分片文件大小+改动时间（+ 实验变体）」缓存在题库旁边（只是向量，不是资料原文），下次直接用
    const shardFile = [...fs.readdirSync(srcKb)].map((f) => path.join(srcKb, f)).find((f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).user === ws; } catch { return false; } });
    const st = shardFile ? fs.statSync(shardFile) : null;
    const cacheDir = path.join(path.dirname(qfile), 'cache');
    const cacheFile = path.join(cacheDir, `${b64url(ws)}-${st ? `${st.size}-${Math.round(st.mtimeMs)}` : 'x'}${FORCE_LOCAL ? '-' + VARIANT : ''}.json`);
    const target = path.join(tmp, 'knowledge-vectors', b64url(ws) + '.json');
    if (fs.existsSync(cacheFile)) {
      await vec.shutdownWorker().catch(() => {});
      fs.copyFileSync(cacheFile, target);
      await vec.invalidateAll().catch(() => {});
      console.log(`[kb-eval-real] 「${ws}」的向量是 ${sig} 算的，本地重算结果取自缓存 ${path.basename(cacheFile)}`);
    } else {
      const t0 = Date.now();
      await vec.clear(ws);
      const entries = kb.list(ws).entries.filter((e) => e.enabled !== false);
      for (const e of entries) await vec.indexEntry(ws, e.id, TITLE_PREFIX ? indexTextOf(e.title, e.content || '') : (e.content || '')); // 与生产同一处前缀（chunk-core.indexTextOf）
      console.log(`[kb-eval-real] 「${ws}」的向量是 ${sig} 算的，已在临时目录按 ${LOCAL_EMBED_SIG}${TITLE_PREFIX ? '（标题前缀）' : ''} 重算 ${entries.length} 条（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      try { fs.mkdirSync(cacheDir, { recursive: true }); fs.copyFileSync(target, cacheFile); } catch { /* 缓存写不了就下次再算 */ }
    }
  }
}

// ── 判据 ──
const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
const hasAll = (text, words) => words.every((w) => norm(text).includes(norm(w)));
function splitBlock(block) {
  // 注入块：首行 KB_HEAD 说明，之后每条 `N. 标题（标签）［来源：…］：正文`；条内可能含换行（切块保留了段落）
  const body = String(block || '');
  const parts = body.split(/\n(?=\d{1,2}\. )/).filter((p) => /^\d{1,2}\. /.test(p));
  return parts;
}
// 正文口径（2026-09-23）：目录页里「11.5 挖单：成交后 30 天内的三个动作 34」这种行含关键词却没有答案——
//   原口径把它算「答到」，会让「把目录页往后排」看起来像退步。两个口径并列报：原口径照旧（与历史台账可比），正文口径不认目录页。
const isToc = (t) => !!tocLikeness && tocLikeness(t) > TOC_LINE_SHARE;
// 2026-09-27 按段判：一条注入里常拼着好几段（最密的一段 + 长资料的次密段，段与段之间是「…换行…」）——整条一起算目录行占比，
//   正文段排在前、末尾挂一段目录的（答案其实在正文段里、模型一眼就看到）会被整条判成目录页；反过来目录段在前、后面是长段落的又判不出来。
//   改成逐段看：有一段不是目录、且这一段里就有答案，才算正文答到。
const piecesOf = (t) => String(t || '').split(/…\r?\n(?=…)/);
const bodyHas = (t, set) => piecesOf(t).some((pc) => !isToc(pc) && hasAll(pc, set));
function judge(q, items) {
  const expectSets = q.expect || [];
  const ansRank = items.findIndex((t) => expectSets.some((set) => hasAll(t, set)));
  const bodyRank = items.findIndex((t) => expectSets.some((set) => bodyHas(t, set)));
  const docRank = q.title ? items.findIndex((t) => norm(t).includes(norm(q.title))) : -1;
  if (q.negative) return { ansRank, bodyRank, docRank, clean: ansRank < 0 };
  return { ansRank, bodyRank, docRank };
}

// ── 逐题跑 ──
const results = {};
for (const mode of MODES) {
  const rows = [];
  const t0 = Date.now();
  for (const q of questions) {
    const t1 = Date.now();
    // 短句追问：与网页对话同一把尺（dist 里的 expandFollowUpQuery）——没有 prev 的题原样
    const qText = q.prev && expandFollowUpQuery ? expandFollowUpQuery(q.query, q.prev) : q.query;
    const r = await pickKnowledgeForChat(kb, mode === 'fused' ? vec : undefined, q.workspace, qText, [], undefined, undefined, CTX);
    const items = splitBlock(r.block);
    const j = judge(q, items);
    let lane = mode === 'fused' ? '?' : 'keyword';
    if (mode === 'fused') {
      try { const tr = await traceKnowledgeGather(kb, vec, q.workspace, qText, 16); lane = tr.trace?.path || '?'; } catch { lane = '?'; }
    }
    if (argv.includes('--show')) { console.log(`
--- [${mode}] ${q.id} 「${qText}」 答案位 ${j.ansRank} ---`); items.forEach((t, k) => console.log(`  #${k} ${t.replace(/\s+/g, ' ').slice(0, 260)}`)); }
    rows.push({ id: q.id, ws: q.workspace, negative: !!q.negative, n: items.length, ...j, lane, ms: Date.now() - t1 });
  }
  results[mode] = { rows, ms: Date.now() - t0 };
}

// ── 汇总 ──
function summarize(rows) {
  const pos = rows.filter((r) => !r.negative);
  const neg = rows.filter((r) => r.negative);
  const hit = (k) => pos.filter((r) => r.ansRank >= 0 && r.ansRank < k).length;
  const doc = (k) => pos.filter((r) => r.docRank >= 0 && r.docRank < k).length;
  const mrr = pos.reduce((a, r) => a + (r.ansRank >= 0 ? 1 / (r.ansRank + 1) : 0), 0) / (pos.length || 1);
  const bhit = (k) => pos.filter((r) => r.bodyRank >= 0 && r.bodyRank < k).length;
  const bmrr = pos.reduce((a, r) => a + (r.bodyRank >= 0 ? 1 / (r.bodyRank + 1) : 0), 0) / (pos.length || 1);
  return {
    questions: pos.length, negatives: neg.length,
    answerHit1: hit(1), answerHit3: hit(3), answerHitAll: hit(99), docHit3: doc(3), docHitAll: doc(99),
    mrr: Math.round(mrr * 1000) / 1000,
    bodyHit1: bhit(1), bodyHit3: bhit(3), bodyHitAll: bhit(99), bodyMrr: Math.round(bmrr * 1000) / 1000,
    negativeClean: neg.filter((r) => r.clean).length,
    missed: pos.filter((r) => r.ansRank < 0).map((r) => r.id),
  };
}
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
console.log(`\n[kb-eval-real] 题库 ${bank.version || '?'} · ${questions.length} 题（负样本 ${questions.filter((q) => q.negative).length}）· 工作区 ${workspaces.join(' / ')} · 窗口 ${CTX}`);
const ledger = { generatedAt: new Date().toISOString(), questionsVersion: bank.version || '', ctxWindow: CTX, workspaces: workspaces.length, byMode: {} };
for (const mode of MODES) {
  const s = summarize(results[mode].rows);
  ledger.byMode[mode] = { ...s, ms: results[mode].ms };
  console.log(`\n== ${mode} · 耗时 ${(results[mode].ms / 1000).toFixed(1)}s`);
  console.log(`   答案命中 @1 ${s.answerHit1}/${s.questions}（${pct(s.answerHit1, s.questions)}%）· @3 ${s.answerHit3}（${pct(s.answerHit3, s.questions)}%）· 全部注入内 ${s.answerHitAll}（${pct(s.answerHitAll, s.questions)}%）· MRR ${s.mrr}`);
  if (tocLikeness) console.log(`   正文口径（目录页不算答案）@1 ${s.bodyHit1} · @3 ${s.bodyHit3} · 全部注入内 ${s.bodyHitAll} · MRR ${s.bodyMrr}`);
  console.log(`   文档命中 @3 ${s.docHit3}（${pct(s.docHit3, s.questions)}%）· 全部注入内 ${s.docHitAll}（${pct(s.docHitAll, s.questions)}%）· 负样本干净 ${s.negativeClean}/${s.negatives}`);
  const byWs = {};
  for (const r of results[mode].rows) { (byWs[r.ws] ||= []).push(r); }
  for (const [ws, rows] of Object.entries(byWs)) {
    const ss = summarize(rows);
    console.log(`   · ${ws}：@1 ${ss.answerHit1}/${ss.questions} · @3 ${ss.answerHit3} · 全部 ${ss.answerHitAll} · MRR ${ss.mrr}${ss.negatives ? ` · 负样本干净 ${ss.negativeClean}/${ss.negatives}` : ''}`);
  }
  if (s.missed.length) console.log(`   没答到：${s.missed.join(' ')}`);
  if (mode === 'fused') {
    const lanes = {};
    for (const r of results[mode].rows) lanes[r.lane] = (lanes[r.lane] || 0) + 1;
    console.log(`   装配路径：${Object.entries(lanes).map(([k, v]) => `${k}×${v}`).join(' · ')}`);
  }
}
if (argv.includes('--verbose')) {
  for (const mode of MODES) for (const r of results[mode].rows) console.log(`   [${mode}] ${r.id} 答案位 ${r.ansRank} 正文位 ${r.bodyRank} 文档位 ${r.docRank} 条数 ${r.n} 路 ${r.lane} ${r.ms}ms`);
}
if (WRITE) {
  fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n');
  console.log(`\n[kb-eval-real] 台账已写：${path.relative(ROOT, LEDGER)}（只有数字与题号，没有任何资料原文）`);
}
try { await vec.shutdownWorker(); } catch { /* 收线失败不影响结果 */ }
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结果 */ }
process.exit(0);
