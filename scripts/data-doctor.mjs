#!/usr/bin/env node
/**
 * 数据医生（2026-10-20）：把「肉眼发现不了、只会慢慢变脏」的那几类问题一次性体检出来。
 *
 * 查五件事（全部只读，绝不改数据）：
 *   ① 缺用户消息的会话（「人的提问消失」——2026-10-20 真机 bug 的形态）；
 *   ② 空助手气泡（没正文没产物没错误没轨迹，落盘只会在界面上留个空回答）；
 *   ③ 重复的助手消息（同一条回答连着出现两次）；
 *   ④ 媒体死链（图 / 视频 / 下载卡片点开 404）；
 *   ⑤ 孤儿会话日志（对话已删、journal 还在；>7 天的可被启动期清理）。
 *
 * 退出码：0＝全干净；1＝有问题（每类都给修复建议）；2＝环境问题（读不到令牌/服务没起）。
 * 跑法：node scripts/data-doctor.mjs [--json] [--base http://127.0.0.1:8787]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const BASE = argv.includes('--base') ? argv[argv.indexOf('--base') + 1] : (process.env.OWL_BASE || 'http://127.0.0.1:8787');
const APP = path.join(os.homedir(), '.owlagent', 'app');

let TOKEN = '';
try { TOKEN = fs.readFileSync(path.join(APP, '.token'), 'utf8').trim(); } catch {
  console.error('[data-doctor] 读不到令牌 ' + path.join(APP, '.token'));
  process.exit(2);
}
const H = { authorization: 'Bearer ' + TOKEN };
const DAY = 24 * 3600 * 1000;

const health = await fetch(BASE + '/api/health', { headers: H }).then((r) => r.json()).catch(() => null);
if (!health) { console.error('[data-doctor] 服务没起（' + BASE + '）'); process.exit(2); }

const list = await (await fetch(BASE + '/api/chat/conversations?meta=1', { headers: H })).json();
const convs = list.conversations || [];
const issues = { noUser: [], emptyAssistant: [], dupAssistant: [], deadMedia: [], orphanJournals: { count: 0, bytes: 0, prunable: 0 }, recentErrors: [] };
const RECENT_MS = 3 * 24 * 3600 * 1000;
const mediaUrls = new Map();

for (const c of convs) {
  const g = await (await fetch(BASE + '/api/chat/conversations/' + encodeURIComponent(c.id), { headers: H })).json();
  const msgs = (g.conversation || g).messages || [];
  if (msgs.length && !msgs.some((m) => m.role === 'user')) issues.noUser.push(c.id);
  // 失败回合只**提示**、不计入体检失败：多数是上游服务商 4xx/5xx/限流，不是本机的错。
  for (const m of msgs) {
    if (m.error && (m.at || 0) >= Date.now() - RECENT_MS) {
      issues.recentErrors.push({ conv: String(c.title || '').slice(0, 24), at: m.at, detail: String(m.errorDetail || m.content || '').slice(0, 120) });
    }
  }
  const blank = msgs.filter((m) => m.role === 'assistant' && !String(m.content || '').trim()
    && !(m.images || []).length && !(m.videos || []).length && !(m.docs || []).length && !(m.files || []).length
    && !m.error && !(m.tools || []).length && !m.plans && !(m.codingPlan || []).length);
  if (blank.length) issues.emptyAssistant.push(c.id);
  for (let i = 1; i < msgs.length; i++) {
    if (msgs[i].role === 'assistant' && msgs[i - 1].role === 'assistant'
      && String(msgs[i].content || '') === String(msgs[i - 1].content || '') && String(msgs[i].content || '').trim()) {
      issues.dupAssistant.push(c.id);
      break;
    }
  }
  for (const m of msgs) {
    for (const u of [...(m.images || []), ...(m.videos || []), ...(m.docs || []).map((d) => d.url)]) {
      if (typeof u === 'string' && u.startsWith('/api/media/')) mediaUrls.set(u, c.id);
    }
  }
}

for (const [u, conv] of mediaUrls) {
  const r = await fetch(BASE + u, { headers: H, method: 'HEAD' }).catch(() => ({ status: 0 }));
  if (r.status !== 200) issues.deadMedia.push({ url: u.slice(0, 100), conv });
}

const jdir = path.join(APP, 'journals');
// 「哪些对话还活着」必须从**盘上全部会话文件**取：API 只回当前工作区，拿它当全集会把别的工作区的日志误判成孤儿。
const live = new Set(convs.map((c) => c.id));
{
  const convRoot = path.join(APP, 'conversations');
  const walk = (d, depth) => {
    if (depth > 2) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const x of ents) {
      if (x.name === '.repair-backup') continue;
      const full = path.join(d, x.name);
      if (x.isDirectory()) walk(full, depth + 1);
      else if (x.name.endsWith('.json')) live.add(x.name.slice(0, -5));
    }
  };
  walk(convRoot, 0);
}
let jfiles = [];
try { jfiles = fs.readdirSync(jdir).filter((f) => f.endsWith('.ndjson')); } catch { /* 没有日志目录＝不算问题 */ }
const now = Date.now();
for (const f of jfiles) {
  const id = f.slice(0, -'.ndjson'.length);
  if (live.has(id)) continue;
  try {
    const st = fs.statSync(path.join(jdir, f));
    issues.orphanJournals.count += 1;
    issues.orphanJournals.bytes += st.size;
    if (now - st.mtimeMs > 7 * DAY) issues.orphanJournals.prunable += 1;
  } catch { /* 读不到就跳过 */ }
}

// 2026-10-20：PUT 整表替换可能带走服务端独有的助手消息——只在日志里留痕，这里把它数出来（只提示）。
let putOverwrite = 0;
try {
  const logs = fs.readdirSync(path.join(APP, 'logs')).filter((f) => f.endsWith('.log')).sort().slice(-1);
  for (const f of logs) {
    const raw = fs.readFileSync(path.join(APP, 'logs', f), 'utf8');
    putOverwrite += (raw.match(/本次 PUT 会带走/g) || []).length;
  }
} catch { /* 读不到日志不算问题 */ }

// 2026-10-20：会话工作区占用（只读、限时）——「几个 GB 到底谁占的」不用再临时写脚本。
let workspaceTop = [];
let workspaceTotalMB = 0;
try {
  const ws = path.join(APP, 'workspace');
  const started = Date.now();
  const dirs = fs.readdirSync(ws, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const d of dirs) {
    if (Date.now() - started > 4000) break; // 限时：医生不能自己变成负担
    let bytes = 0;
    const walk = (dir, depth) => {
      if (depth > 6) return;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const x of ents) {
        const full = path.join(dir, x.name);
        if (x.isDirectory()) walk(full, depth + 1);
        else { try { bytes += fs.statSync(full).size; } catch { /* 跳过 */ } }
      }
    };
    walk(path.join(ws, d.name), 0);
    workspaceTotalMB += bytes / 1048576;
    workspaceTop.push({ name: d.name.replace(/^conv-/, '').slice(0, 8), mb: Math.round(bytes / 1048576) });
  }
  workspaceTop.sort((a, b) => b.mb - a.mb);
  workspaceTop = workspaceTop.slice(0, 3);
} catch { workspaceTop = []; }

const rows = [
  ['缺用户消息的会话', issues.noUser.length, issues.noUser.length ? 'node scripts/repair-missing-user-msg.mjs --write' : ''],
  ['空助手气泡', issues.emptyAssistant.length, issues.emptyAssistant.length ? 'node scripts/repair-empty-assistant.mjs --write' : ''],
  ['重复助手消息', issues.dupAssistant.length, issues.dupAssistant.length ? '需人工看（可能是同一轮被写两次）' : ''],
  ['媒体死链', issues.deadMedia.length, issues.deadMedia.length ? '需人工看（图/文件已不在盘上）' : ''],
  ['孤儿会话日志', issues.orphanJournals.count, issues.orphanJournals.prunable ? '启动时自动清 >7 天的（本次可清 ' + issues.orphanJournals.prunable + ' 份）' : '（都在 7 天宽限期内）'],
  ['PUT 覆盖带走的服务端消息（今日日志·仅提示）', putOverwrite, putOverwrite ? '说明有标签页拿旧列表覆盖；需单独设计「按作业补回」' : ''],
  ['会话工作区占用（仅提示）', Math.round(workspaceTotalMB), workspaceTop.length ? '最大的三份：' + workspaceTop.map((w) => w.name + ' ' + w.mb + 'MB').join('、') : ''],
  ['最近 3 天失败回合（仅提示）', issues.recentErrors.length, issues.recentErrors.length ? '多为上游服务商报错/限流；异常多时看 doctor --json 的明细' : ''],
];
const bad = rows.filter(([name, n]) => n > 0 && !name.includes('仅提示')).length;

if (JSON_OUT) {
  console.log(JSON.stringify({ at: new Date().toISOString(), conversations: convs.length, mediaUrls: mediaUrls.size, issues, bad }, null, 1));
} else {
  console.log('数据体检 · ' + convs.length + ' 条会话 · ' + mediaUrls.size + ' 个媒体引用 · ' + jfiles.length + ' 份日志');
  for (const [name, n, hint] of rows) {
    // 只提示的项 >0 也不算失败：用「·」而不是「✖」（否则一次正常的磁盘占用也会看着像红灯）
    const info = name.includes('仅提示');
    const mark = info ? (n ? '·' : '✓') : (n ? '✖' : '✓');
    console.log('  ' + mark + ' ' + name + '：' + n + (hint ? '  → ' + hint : ''));
  }
  console.log(bad ? '\n有 ' + bad + ' 类问题。' : '\n全部干净。');
}
process.exit(bad ? 1 : 0);