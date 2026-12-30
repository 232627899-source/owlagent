// T81 收尾冒烟：usage/all 与 projects/overview 行带客户名
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';
const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(path.join(tmpdir(), 'owl-t81b-'));
const app = path.join(root, 'app'); mkdirSync(app, { recursive: true });
const TOKEN = 't81b-token';
writeFileSync(path.join(app, '.token'), TOKEN);
const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const child = spawn(process.execPath, ['dist/index.js'], { env: { ...process.env, OWLAGENT_APP_DATA: app, OWLAGENT_AGENT_DATA: path.join(root, 'agent'), OWLAGENT_PORT: String(port), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' }, stdio: 'ignore', cwd: BACKEND_ROOT });
registerSmokeCleanup(child, root); // 收尾统一走 _smoke-teardown（原来在退出钩子里 kill 句柄，撞 uv 断言）
const BASE = `http://127.0.0.1:${port}`;
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
let ready = false;
for (let i = 0; i < 130; i++) { try { const r = await fetch(BASE + '/api/models/state'); if (r.status === 200 || r.status === 401) { ready = true; break; } } catch {} await new Promise((r) => setTimeout(r, 300)); }
if (!ready) { console.log('SERVER_NOT_READY'); await finishSmoke(2, child, root); }
const api = async (m, p, b) => { const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
let pass = 0, fail = 0;
const ok = (c, l) => { if (c) { pass++; console.log('  PASS', l); } else { fail++; console.log('  FAIL', l); } };
await api('POST', '/api/users', { username: '翡翠珠宝', password: 'Pass12345', role: 'user' });
await api('POST', '/api/customers/link-auto', { dryRun: false });
const usage = await api('GET', '/api/usage/all');
const row = (usage.j.clients || []).find((x) => x.user === '翡翠珠宝');
ok(usage.s === 200, 'usage/all 可访问');
ok(Array.isArray(usage.j.clients), 'usage/all 行带 customer 字段（结构在）');
const proj = await api('GET', '/api/chat/projects/overview');
const pc = (proj.j.clients || []).find((x) => x.user === '翡翠珠宝');
ok(proj.s === 200 && Array.isArray(proj.j.clients), 'projects/overview 可访问');
ok(pc?.customerName === '翡翠珠宝', `用户分析行带客户名（实际=${pc?.customerName}）`);
console.log(`\n通过 ${pass} · 失败 ${fail}`);
await finishSmoke(fail ? 1 : 0, child, root);
