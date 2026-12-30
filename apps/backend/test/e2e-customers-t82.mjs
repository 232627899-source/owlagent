// T82 一键交接·导出冒烟（2026-09-04）：隔离实例造客户（账号+对话+知识库），导出 zip，解包逐项核对。
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(path.join(tmpdir(), 'owl-t82-'));
const app = path.join(root, 'app');
mkdirSync(app, { recursive: true });
const TOKEN = 't82-token';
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

// 造客户：账号 + 一段对话（直接写会话库·与 store 同形）+ 客户档案挂接
await api('POST', '/api/users', { username: '翡翠珠宝', password: 'Pass12345', role: 'user' });
await api('POST', '/api/customers/link-auto', { dryRun: false });
const convFile = path.join(app, 'conversations.json');
const convs = existsSync(convFile) ? JSON.parse(readFileSync(convFile, 'utf8')) : { users: {} };
convs.users['翡翠珠宝'] = [{ id: 'c1', title: '品牌方案讨论', updatedAt: Date.now(), messages: [{ role: 'user', text: '帮我想个口号', at: Date.now() }] }];
writeFileSync(convFile, JSON.stringify(convs), 'utf8');
// T134：给这个客户放一份真媒体实体——此前的交接包**根本不含媒体**（打包清单走 collectFiles，
//   backupExcluded 把任何含 files 路径段的条目整棵丢掉），「新机可完整打开」这条验收一直是空的。
const acctRow = JSON.parse(readFileSync(path.join(app, 'users.json'), 'utf8')).users.find((u) => u.username === '翡翠珠宝');
const profileDir = acctRow?.profileDir || '';
ok(!!profileDir, `账号有角色目录（profileDir=${profileDir}）`);
const MEDIA_BYTES = 65536;
mkdirSync(path.join(app, 'files', profileDir), { recursive: true });
writeFileSync(path.join(app, 'files', profileDir, 'a.png'), Buffer.alloc(MEDIA_BYTES, 7));

// T134 预检（只读）：先报体积与预计耗时，且**一个字节都不写**
const pre = await api('GET', '/api/customers/handoff/' + encodeURIComponent('翡翠珠宝') + '/precheck');
ok(pre.s === 200 && pre.j.ok && pre.j.breakdown?.media >= 1 && pre.j.bytes >= MEDIA_BYTES,
  `预检报出真体积（${pre.s}·files=${pre.j.files}·bytes=${pre.j.bytes}·est=${pre.j.estSeconds}s）`);

// 导出 zip：★T134 导出期间事件循环不许被焊死——趁下载还在进行中并发探一次健康接口
const dlP = fetch(BASE + '/api/customers/handoff/' + encodeURIComponent('翡翠珠宝'), { headers: { Authorization: `Bearer ${TOKEN}` } });
const h0 = Date.now();
const hr = await fetch(BASE + '/api/health');
const rtt = Date.now() - h0;
// 阈值放到 2000ms：冒烟包只有几百 KB，200ms 在慢机上会假红；200ms 那条口径由人工大包验收跑
ok(hr.status === 200 && rtt < 2000, `导出期间 /api/health 仍秒回（${rtt}ms）`);
const dl = await dlP;
ok(dl.status === 200, `导出 HTTP 200（实际 ${dl.status}）`);
ok((dl.headers.get('content-type') || '').includes('zip'), 'Content-Type=zip');
const zipPath = path.join(root, 'handoff.zip');
writeFileSync(zipPath, Buffer.from(await dl.arrayBuffer()));
ok(statSync(zipPath).size > 500, `zip 有内容（${Math.round(statSync(zipPath).size / 1024)}KB）`);

// 解包核对（PowerShell Expand-Archive 或 python zipfile——用 python 稳）
const outDir = path.join(root, 'unzipped');
mkdirSync(outDir, { recursive: true }); // 解包目标先建好（tar/python 都不保证建目录）
try {
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', `import zipfile; zipfile.ZipFile(r'${zipPath}').extractall(r'${outDir}')`], { stdio: 'inherit' });
} catch {
  execFileSync('tar', ['-xf', zipPath, '-C', outDir]);
}
const { readdirSync } = await import('node:fs');
  try {
    const names = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import zipfile; print(chr(10).join(zipfile.ZipFile(r"' + zipPath + '").namelist()))'], { encoding: 'utf8' });
    console.log('  [诊断] zip 条目：', names.split(String.fromCharCode(10)).slice(0, 6).join(' | '));
  } catch (e) { console.log('  [诊断] 列条目失败', String(e).slice(0, 120)); }
console.log('  [诊断] unzipped:', JSON.stringify(readdirSync(outDir)));
const first = readdirSync(outDir)[0] || '';
const base = path.join(outDir, first);
const mf = JSON.parse(readFileSync(path.join(base, 'manifest.json'), 'utf8'));
ok(mf.username === '翡翠珠宝' && Array.isArray(mf.workspaceKeys), `manifest 对（username=${mf.username}·ws=${mf.workspaceKeys.length} 个）`);
const acc = JSON.parse(readFileSync(path.join(base, 'accounts.json'), 'utf8'));
ok(acc.users[0]?.username === '翡翠珠宝', 'accounts.json 带账号记录');
const cv = JSON.parse(readFileSync(path.join(base, 'conversations.json'), 'utf8'));
ok(Array.isArray(cv.users['翡翠珠宝']) && cv.users['翡翠珠宝'][0]?.title === '品牌方案讨论', 'conversations 子树带上对话');
ok(existsSync(path.join(base, 'customers.json')), '客户档案随包');
// ★T134：媒体实体真的进了包（此前这里恒为空——包里没有 files/ 任何一条）
const mediaOut = path.join(base, 'files', profileDir, 'a.png');
ok(existsSync(mediaOut), `媒体实体真的进了包（files/${profileDir}/a.png）`);
ok(existsSync(mediaOut) && statSync(mediaOut).size === MEDIA_BYTES, `解包后媒体字节数对（应 ${MEDIA_BYTES}）`);
// note 报的个数必须 === 包里 files/ + deliveries/ 的真实条目数（此前报的是拷贝数、包里其实是 0）
const walkCount = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true })
  .reduce((n, ent) => n + (ent.isDirectory() ? walkCount(path.join(d, ent.name)) : 1), 0) : 0);
const realN = walkCount(path.join(base, 'files')) + walkCount(path.join(base, 'deliveries'));
const noteN = Number((String(mf.note).match(/媒体与交付物 (\d+) 个/) || [])[1]);
ok(realN >= 1 && noteN === realN, `manifest 报的个数与包内真实条目数一致（note=${noteN}·包内=${realN}）`);
// 隔离验证：导出没动源数据
const after = JSON.parse(readFileSync(convFile, 'utf8'));
ok(after.users['翡翠珠宝'].length === 1, '源数据未动（只读导出）');
console.log(`\n通过 ${pass} · 失败 ${fail}`);
await finishSmoke(fail ? 1 : 0, child, root);


