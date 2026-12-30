#!/usr/bin/env node
/** 清理历史遗留的空助手气泡（2026-10-20）：只删「无正文、无图/文件/文档、无错误、无工具轨迹、无计划卡」的助手消息。
 *  默认演练；--write 才写，且写前把原会话备份到 conversations/.repair-backup/。 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const BASE = process.env.OWL_BASE || 'http://127.0.0.1:8787';
const WRITE = process.argv.includes('--write');
const APP = path.join(os.homedir(), '.owlagent', 'app');
const TOKEN = fs.readFileSync(path.join(APP, '.token'), 'utf8').trim();
const H = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
const jav = async (m, p, b) => (await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined })).json();
const blank = (m) => m?.role === 'assistant' && !String(m.content ?? '').trim()
  && !(m.images || []).length && !(m.videos || []).length && !(m.docs || []).length && !(m.files || []).length
  && !m.error && !(m.tools || []).length && !m.plans && !(m.codingPlan || []).length;
const list = await jav('GET', '/api/chat/conversations?meta=1');
let touched = 0;
for (const c of list.conversations || []) {
  const g = await jav('GET', '/api/chat/conversations/' + encodeURIComponent(c.id));
  const conv = g.conversation || g;
  const msgs = conv.messages || [];
  const kept = msgs.filter((m) => !blank(m));
  if (kept.length === msgs.length) continue;
  console.log((WRITE ? 'FIX  ' : 'DRY  ') + String(c.id).slice(0, 12) + '  ' + String(c.title || '').slice(0, 24) + '  删 ' + (msgs.length - kept.length) + ' 条空气泡');
  if (WRITE) {
    const dir = path.join(APP, 'conversations', '.repair-backup');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, c.id + '.bak-' + Date.now() + '.json'), JSON.stringify(conv), 'utf8');
    await jav('PUT', '/api/chat/conversations/' + encodeURIComponent(c.id), { ...conv, messages: kept });
  }
  touched++;
}
console.log('\n共 ' + (list.conversations || []).length + ' 条会话，' + touched + ' 条含空气泡' + (WRITE ? '（已清理）' : '（演练，加 --write 才写）'));
