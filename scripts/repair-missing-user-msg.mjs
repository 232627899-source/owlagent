#!/usr/bin/env node
/**
 * 修「对话里人的提问不见了」（2026-10-20 真机）：服务端权威落库早于前端 PUT 时，原来会现建一条**只有助手**的会话。
 * 本脚本只做一件事：对**一条用户消息都没有**的会话，从本机 journal 的 user_input 里把那一轮用户原话补回去。
 *
 * 安全边界：
 *   · 只在「整条会话没有任何 user 消息」时动手（有 user 的会话一个字都不改）；
 *   · 只用 journal 里**真实记录过的**用户原话；取不到就跳过并如实列出（绝不拿标题编一句话）；
 *   · 默认**只报告不写盘**，加 --write 才真改（并写前把原会话备份成 .bak-时间戳）。
 *
 * 跑法：node scripts/repair-missing-user-msg.mjs [--write] [--base http://127.0.0.1:8787]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.argv.includes('--base') ? process.argv[process.argv.indexOf('--base') + 1] : 'http://127.0.0.1:8787';
const WRITE = process.argv.includes('--write');
const APP = path.join(os.homedir(), '.owlagent', 'app');
const TOKEN = fs.readFileSync(path.join(APP, '.token'), 'utf8').trim();
const H = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
const jav = async (m, p, b) => (await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined })).json();

function journalUserInputs(convId) {
  const f = path.join(APP, 'journals', convId + '.ndjson');
  const out = [];
  let raw = '';
  try { raw = fs.readFileSync(f, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const ev = JSON.parse(line); if (ev.kind === 'user_input' && ev.data?.text) out.push(String(ev.data.text)); } catch { /* 半行 */ }
  }
  return out;
}

const list = await jav('GET', '/api/chat/conversations?meta=1');
const convs = list.conversations || [];
let fixed = 0, skipped = 0, ok = 0;
for (const c of convs) {
  const g = await jav('GET', '/api/chat/conversations/' + encodeURIComponent(c.id));
  const conv = g.conversation || g;
  const msgs = conv.messages || [];
  if (!msgs.length) { skipped++; continue; }
  if (msgs.some((m) => m.role === 'user')) { ok++; continue; }
  const inputs = journalUserInputs(c.id);
  if (!inputs.length) { console.log('SKIP  ' + c.id.slice(0, 12) + '  ' + (c.title || '') + '  （journal 里没有用户原话）'); skipped++; continue; }
  const text = inputs[inputs.length - 1];
  const repaired = [{ role: 'user', content: text, at: (conv.updatedAt || Date.now()) - 1000 }, ...msgs];
  console.log((WRITE ? 'FIX   ' : 'DRY   ') + c.id.slice(0, 12) + '  ' + (c.title || '') + '  ← 补回：' + text.slice(0, 40));
  if (WRITE) {
    const backup = path.join(APP, 'conversations', '.repair-backup', c.id + '.bak-' + Date.now() + '.json');
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, JSON.stringify(conv), 'utf8');
    const r = await jav('PUT', '/api/chat/conversations/' + encodeURIComponent(c.id), { ...conv, messages: repaired });
    if (r?.ok) fixed++; else console.log('  PUT failed:', JSON.stringify(r).slice(0, 120));
  } else fixed++;
}
console.log('\n共 ' + convs.length + ' 条会话：有用户消息 ' + ok + ' · 待补 ' + fixed + ' · 跳过 ' + skipped + (WRITE ? '（已写入）' : '（演练，加 --write 才写）'));
