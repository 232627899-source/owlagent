// T81 一键补挂·隔离实例端到端冒烟（2026-09-04）：建两个用户→预建同名客户→dryRun 预览→落盘→挂接总览→幂等复跑。
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(path.join(tmpdir(), 'owl-t81-smoke-'));
const app = path.join(root, 'app');
mkdirSync(app, { recursive: true });
const TOKEN = 't81-smoke-token';
writeFileSync(path.join(app, '.token'), TOKEN);
const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const child = spawn(process.execPath, ['dist/index.js'], {
  env: { ...process.env, OWLAGENT_APP_DATA: app, OWLAGENT_AGENT_DATA: path.join(root, 'agent'), OWLAGENT_PORT: String(port), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' },
  stdio: 'ignore',
});
registerSmokeCleanup(child, root); // 收尾统一走 _smoke-teardown（原来在退出钩子里 kill 句柄，撞 uv 断言）
const BASE = `http://127.0.0.1:${port}`;
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
let ready = false;
for (let i = 0; i < 130; i++) {
  try { const r = await fetch(BASE + '/api/models/state'); if (r.status === 200 || r.status === 401) { ready = true; break; } } catch { /* 未起 */ }
  await new Promise((r) => setTimeout(r, 300));
}
if (!ready) { console.log('SERVER_NOT_READY'); await finishSmoke(2, child, root); }
const api = async (m, p, b) => { const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => ({})) }; };

let pass = 0, fail = 0;
const ok = (c, label) => { if (c) { pass++; console.log('  PASS', label); } else { fail++; console.log('  FAIL', label); } };

const u1 = await api('POST', '/api/users', { username: '世昌农牧', password: 'Pass12345', role: 'user' });
const u2 = await api('POST', '/api/users', { username: '减速机厂', password: 'Pass12345', role: 'user' });
ok(u1.s === 200 || u1.j?.user, '建用户 世昌农牧');
ok(u2.s === 200 || u2.j?.user, '建用户 减速机厂');
const c1 = await api('POST', '/api/customers', { name: '减速机厂', industry: '机械' });
ok(!!c1.j.customer?.id, '预建同名客户「减速机厂」');
const dry = await api('POST', '/api/customers/link-auto', { dryRun: true });
const plan = (dry.j.plan || []).filter((p) => p.username !== 'admin');
ok(dry.j.dryRun === true, 'dryRun 预览不落盘');
ok(plan.find((p) => p.username === '减速机厂')?.action === 'exact', '减速机厂=exact（同名精确）');
ok(plan.find((p) => p.username === '世昌农牧')?.action === 'none', '世昌农牧=none（无匹配→将建同名档案）');
const app2 = await api('POST', '/api/customers/link-auto', { dryRun: false });
ok(app2.j.applied === 2 && app2.j.created === 1, `落盘（applied=${app2.j.applied}·新建=${app2.j.created}·admin 不计）`);
const links = await api('GET', '/api/customers/accounts');
const m = Object.fromEntries((links.j.accounts || []).map((a) => [a.username, a.customerName]));
ok(m['世昌农牧'] === '世昌农牧' && m['减速机厂'] === '减速机厂', `挂接总览对（世昌→${m['世昌农牧']}·减速机→${m['减速机厂']}）`);
const again = await api('POST', '/api/customers/link-auto', { dryRun: false });
ok(again.j.applied === 0 && again.j.created === 0, `幂等复跑零动作（applied=${again.j.applied}）`);
console.log(`\n通过 ${pass} · 失败 ${fail}`);
await finishSmoke(fail ? 1 : 0, child, root);
