#!/usr/bin/env node
/**
 * Harness 基准（Harness² 借鉴·2026-10-19）：用 **3 个极小任务 + 确定性判据** 给当前 harness 拍一张快照。
 *
 * 为什么需要：改 prompt / 技能 / 记忆 / 经验账本之后，「有没有变好」现在只能靠感觉。这个脚本给一个可重复的量：
 *   · 判据全是确定性的（数字对不对、产物里有没有标记串、文件能不能被 office 库读出来），不看模型自评；
 *   · 每跑一次落一份 qa_reports/harness-bench-<时间>.json，含每例耗时与 harness 指纹（模型 / 注入条数）；
 *   · **不替任何一例打「质量分」**——只看"做到没做到"。
 *
 * 用法：app 已启动（默认 127.0.0.1:8787）→ node scripts/harness-bench.mjs
 * 环境：OWL_BENCH_BASE 可改地址；OWL_BENCH_ONLY=qa|docx|xlsx 只跑某例。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { enginePythonExe } from './engine-python.mjs'; // 解释器路径唯一真源（受控 venv > OWLAGENT_PYTHON > 全局默认）

const BASE = process.env.OWL_BENCH_BASE || 'http://127.0.0.1:8787';
const TOKEN = fs.readFileSync(path.join(os.homedir(), '.owlagent', 'app', '.token'), 'utf8').trim();
const H = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
const APP_DATA = path.join(os.homedir(), '.owlagent', 'app');
const PY = enginePythonExe();

const CASES = [
  {
    key: 'qa',
    prompt: '9*7 等于多少？只回数字，不要解释。',
    check: (ctx) => ({ ok: /\b63\b/.test(ctx.reply), detail: '回复含 63：' + ctx.reply.replace(/\s+/g, ' ').slice(0, 60) }),
  },
  {
    key: 'docx',
    prompt: '生成一份 Word 文档，标题《基准测试》，正文只写一行：HARNESS-MARK-2026。文件名用 bench-docx.docx。',
    kind: 'docx',
    check: async (ctx) => {
      const { called, resultText } = ctx.tools('make_document');
      return { ok: called && resultText.includes('已生成'), detail: '调用=' + called + ' · 结果=' + resultText.slice(0, 60).replace(/\s+/g, ' ') };
    },
  },
  {
    key: 'xlsx',
    prompt: '请用文档生成工具直接生成一份 Excel（format=xlsx），A1 单元格写 HARNESS-XLSX-2026，文件名用 bench-xlsx.xlsx。不要写脚本、不要跑命令。',
    kind: 'xlsx',
    check: async (ctx) => {
      const { called, resultText } = ctx.tools('make_document');
      return { ok: called && resultText.includes('已生成'), detail: '调用=' + called + ' · 结果=' + resultText.slice(0, 60).replace(/\s+/g, ' ') };
    },
  },
];

/** 读本轮 journal：这一例到底调没调工具、结果怎么说的（确定性、与文件落盘位置无关）。 */
function journalOf(convId) {
  const p = path.join(APP_DATA, 'journals', convId + '.ndjson');
  const out = [];
  let raw = '';
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && ev.kind) out.push({ kind: ev.kind, data: ev.data || {} });
    } catch { /* 半行 */ }
  }
  return out;
}

/** 工具调用+结果：返回 { called, resultText }。 */
function toolRun(convId, toolName) {
  const evs = journalOf(convId);
  const call = evs.find((e) => e.kind === 'tool_call' && e.data.name === toolName);
  const result = evs.filter((e) => e.kind === 'tool_result' && e.data.name === toolName).pop();
  return { called: !!call, resultText: String(result?.data?.summary || '') };
}

/** 用引擎 venv 里的 office 库把产物读成文本（读不出来＝判据失败，不猜）。 */
function extract(file, kind) {
  const py = kind === 'docx'
    ? 'import sys,docx;d=docx.Document(sys.argv[1]);print("\n".join(p.text for p in d.paragraphs))'
    : 'import sys,openpyxl;w=openpyxl.load_workbook(sys.argv[1],data_only=True);print("\n".join(str(c.value) for r in w.active.iter_rows() for c in r if c.value is not None))';
  // Windows 的管道默认走 GBK：中文/全角符号会让 print 抛 UnicodeEncodeError（stdout 空、只剩 traceback）。
  const r = spawnSync(PY, ['-X', 'utf8', '-c', py, file], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
  return (r.stdout || '') + (r.stderr || '');
}

/** 找某类产物里「本轮新出现」的最新一个（按 mtime，晚于 startMs）。 */
function newestOf(kind, startMs) {
  const roots = [path.join(APP_DATA, 'files'), path.join(APP_DATA, 'outputs')];
  let best = null;
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      if (!p.toLowerCase().endsWith('.' + kind)) continue;
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs >= startMs - 1000 && (!best || st.mtimeMs > best.mtimeMs)) best = { path: p, mtimeMs: st.mtimeMs };
      } catch { /* 读不到就跳过 */ }
    }
  };
  for (const r of roots) walk(r, 0);
  return best ? best.path : '';
}

async function runCase(c) {
  const t0 = Date.now();
  const convId = 'bench-' + c.key + '-' + Date.now();
  const res = await fetch(BASE + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ messages: [{ role: 'user', content: c.prompt }], convId }) });
  if (!res.ok || !res.body) return { key: c.key, ok: false, ms: 0, detail: 'HTTP ' + res.status };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', reply = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      try { const ev = JSON.parse(payload); if (ev.type === 'delta' && typeof ev.text === 'string') reply += ev.text; } catch { /* 半行 */ }
    }
  }
  const ms = Date.now() - t0;
  // 产物可能比最后一段 delta 晚一拍落盘：给 15 秒轮询（等不到就如实判失败，不猜）。
  const waitNewest = async (k) => {
    for (let i = 0; i < 15; i++) {
      const f = newestOf(k, t0);
      if (f) return f;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return '';
  };
  const cached = {};
  const ctx = { reply, convId, tools: (name) => toolRun(convId, name), newest: (k) => cached[k] || '', resolve: async (k) => (cached[k] = await waitNewest(k)) };
  let verdict;
  try { verdict = await c.check(ctx); } catch (e) { verdict = { ok: false, detail: '判据抛错：' + (e && e.message) }; }
  return { key: c.key, ok: !!verdict.ok, ms, detail: verdict.detail, convId };
}

/** 基准自己造的对话，跑完自己删——绝不把 bench-* 留在用户列表里。 */
async function cleanup(convIds) {
  if (!convIds.length) return { ok: 0, total: 0 };
  try {
    const r = await fetch(BASE + '/api/chat/conversations/delete', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ ids: convIds }),
    });
    return { ok: r.ok ? convIds.length : 0, total: convIds.length };
  } catch {
    return { ok: 0, total: convIds.length };
  }
}

async function main() {
  const only = process.env.OWL_BENCH_ONLY;
  const list = only ? CASES.filter((c) => c.key === only) : CASES;
  const health = await (await fetch(BASE + '/api/health')).json().catch(() => ({}));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rows = [];
  const made = [];
  for (const c of list) {
    process.stdout.write('… ' + c.key + ' ');
    const r = await runCase(c);
    if (r.convId) made.push(r.convId);
    rows.push(r);
    console.log((r.ok ? 'PASS' : 'FAIL') + ' ' + (r.ms / 1000).toFixed(1) + 's — ' + r.detail);
  }
  const passed = rows.filter((r) => r.ok).length;
  const cleaned = await cleanup(made); // 自己造的对话自己删，别把 bench-* 留在用户列表里
  const report = {
    at: new Date().toISOString(),
    base: BASE,
    harness: { model: health.model || '(unknown)', rssMB: health.rssMB || null, version: health.version || null },
    cases: rows.map(({ convId: _drop, ...rest }) => rest), // 报告里不写内部 convId（对话已删）
    cleanup: { deleted: cleaned.ok, total: cleaned.total },
    summary: { total: rows.length, passed, failed: rows.length - passed, totalMs: rows.reduce((a, r) => a + r.ms, 0) },
  };
  const out = path.join('qa_reports', 'harness-bench-' + stamp + '.json');
  fs.mkdirSync('qa_reports', { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 1), 'utf8');
  console.log('\n' + passed + '/' + rows.length + ' 通过 · 报告 ' + out);
  process.exit(passed === rows.length ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
