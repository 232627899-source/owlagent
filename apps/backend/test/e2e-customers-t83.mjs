// T83 月度成本报表冒烟（2026-09-04）：隔离实例——两用户造用量（跨月事件验证月切片）→ 一键补挂客户 → 报表逐项核对。
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(path.join(tmpdir(), 'owl-t83-'));
const app = path.join(root, 'app');
mkdirSync(app, { recursive: true });
const TOKEN = 't83-token';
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

await api('POST', '/api/users', { username: '世昌农牧', password: 'Pass12345', role: 'user' });
await api('POST', '/api/users', { username: '减速机厂', password: 'Pass12345', role: 'user' });
await api('POST', '/api/customers/link-auto', { dryRun: false });
// 直写用量台账（与 store 同形）：本月 3 条 + 上月 1 条（月切片必须只算本月）
const nowBj = new Date(Date.now() + 8 * 3600_000);
const y = nowBj.getUTCFullYear();
const m = nowBj.getUTCMonth() + 1;
const prevM = m === 1 ? 12 : m - 1;
const prevY = m === 1 ? y - 1 : y;
const usageFile = path.join(app, 'usage.json');
writeFileSync(usageFile, JSON.stringify({ users: {
  '世昌农牧': [
    { model: 'glm-4.7', at: Date.now() - 3600_000, outChars: 1000, ok: true },
    { model: 'glm-4.7', at: Date.now() - 7200_000, outChars: 500, ok: true },
    { model: 'kimi-k2', at: Date.now() - 10_000, outChars: 200, ok: false },
  ],
  '减速机厂': [
    { model: 'glm-4.7', at: Date.now() - 5000, outChars: 300, ok: true },
    { model: 'old-model', at: Date.UTC(prevY, prevM - 1, 15, 4) , outChars: 9999, ok: true }, // 上月·不该入本月账
  ],
} }), 'utf8');

const rep = await api('GET', `/api/usage/report?y=${y}&m=${m}`);
ok(rep.s === 200 && rep.j.ok, `报表 200（${rep.s}）`);
const rows = Object.fromEntries((rep.j.rows || []).map((r) => [r.user, r]));
ok(rows['世昌农牧']?.calls === 3 && rows['世昌农牧']?.ok === 2, `世昌本月 3 调 2 成（实际 ${rows['世昌农牧']?.calls}/${rows['世昌农牧']?.ok}）`);
ok(rows['世昌农牧']?.outChars === 1700, `世昌出字 1700（实际 ${rows['世昌农牧']?.outChars}）`);
ok(rows['世昌农牧']?.byModel?.[0]?.model === 'glm-4.7' && rows['世昌农牧']?.byModel?.[0]?.count === 2, `按模型聚合对（glm-4.7×2）`);
ok(rows['减速机厂']?.calls === 1 && rows['减速机厂']?.outChars === 300, `减速机本月只 1 条（上月 9999 字不入账·实际 ${rows['减速机厂']?.calls} 次/${rows['减速机厂']?.outChars} 字）`);
ok(rows['世昌农牧']?.customer === '世昌农牧', `行带客户名（${rows['世昌农牧']?.customer}）`);
const bc = Object.fromEntries((rep.j.byCustomer || []).map((r) => [r.customer, r]));
ok(bc['世昌农牧']?.calls === 3 && bc['减速机厂']?.calls === 1, '客户合计行对');
ok(rep.j.totals?.calls === 4 && rep.j.totals?.outChars === 2000, `总合计对（${rep.j.totals?.calls} 次/${rep.j.totals?.outChars} 字）`);
const prev = await api('GET', `/api/usage/report?y=${prevY}&m=${prevM}`);
ok((prev.j.rows || []).length === 1 && prev.j.rows[0]?.byModel?.[0]?.model === 'old-model', '上月报表只含上月事件（月切片独立）');
const deny = await fetch(BASE + `/api/usage/report?y=${y}&m=${m}`, { headers: { Authorization: 'Bearer bad-token' } });
ok(deny.status === 401, '坏令牌 401');
console.log(`\n通过 ${pass} · 失败 ${fail}`);
await finishSmoke(fail ? 1 : 0, child, root);
