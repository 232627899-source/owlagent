// T82 导入端冒烟：机 A 建客户+对话→导出 zip→机 B（第二隔离实例）导入→逐项核对+幂等复导
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function startInstance(tag) {
  const root = mkdtempSync(path.join(tmpdir(), `owl-t82-${tag}-`));
  const app = path.join(root, 'app'); mkdirSync(app, { recursive: true });
  const TOKEN = `t82-${tag}-token`;
  writeFileSync(path.join(app, '.token'), TOKEN);
  const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const child = spawn(process.execPath, ['dist/index.js'], { env: { ...process.env, OWLAGENT_APP_DATA: app, OWLAGENT_AGENT_DATA: path.join(root, 'agent'), OWLAGENT_PORT: String(port), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' }, stdio: 'ignore', cwd: BACKEND_ROOT });
  const BASE = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 130; i++) { try { const r = await fetch(BASE + '/api/models/state'); if (r.status === 200 || r.status === 401) break; } catch {} await new Promise((r) => setTimeout(r, 300)); }
  return { root, app, TOKEN, BASE, child };
}
let pass = 0, fail = 0;
const ok = (c, l) => { if (c) { pass++; console.log('  PASS', l); } else { fail++; console.log('  FAIL', l); } };

const A = await startInstance('A');
const B = await startInstance('B');
registerSmokeCleanup([A.child, B.child], [A.root, B.root]); // 收尾统一走 _smoke-teardown（原来在退出钩子里 kill 句柄，撞 uv 断言）
const apiA = async (m, p, b) => (await fetch(A.BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${A.TOKEN}` }, body: b ? JSON.stringify(b) : undefined }));
// 机 A：建客户+对话
await apiA('POST', '/api/users', { username: '翡翠珠宝', password: 'Pass12345', role: 'user' });
await apiA('POST', '/api/customers/link-auto', { dryRun: false });
const convFile = path.join(A.app, 'conversations.json');
const convs = existsSync(convFile) ? JSON.parse(readFileSync(convFile, 'utf8')) : { users: {} };
convs.users['翡翠珠宝'] = [{ id: 'c1', title: '品牌方案讨论', updatedAt: Date.now(), messages: [] }];
writeFileSync(convFile, JSON.stringify(convs), 'utf8');
// T110 物料：给这个客户备 8 条知识——导入后要能「不重启就当场用上、一条不丢」
const kbFileA = path.join(A.app, 'knowledge.json');
const kbA = existsSync(kbFileA) ? JSON.parse(readFileSync(kbFileA, 'utf8')) : { users: {} };
kbA.users['翡翠珠宝'] = { list: Array.from({ length: 8 }, (_, i) => ({ id: `k${i}`, title: `资料第 ${i} 条`, content: `正文 ${i}`, tags: [], enabled: true, createdAt: Date.now(), updatedAt: Date.now() })) };
writeFileSync(kbFileA, JSON.stringify(kbA), 'utf8');
// ★T134 物料：给机 A 这个客户放一份真媒体实体——「导出包在新机可完整打开」这条验收此前是空的
//   （交接包根本不含媒体：打包清单走 collectFiles，backupExcluded 把含 files 段的条目整棵丢掉）。
const MEDIA_BYTES = 65536;
const aProfile = JSON.parse(readFileSync(path.join(A.app, 'users.json'), 'utf8')).users.find((u) => u.username === '翡翠珠宝')?.profileDir || '';
ok(!!aProfile, `机A 账号有角色目录（profileDir=${aProfile}）`);
mkdirSync(path.join(A.app, 'files', aProfile), { recursive: true });
writeFileSync(path.join(A.app, 'files', aProfile, 'a.png'), Buffer.alloc(MEDIA_BYTES, 7));
// 导出
const dl = await fetch(A.BASE + '/api/customers/handoff/' + encodeURIComponent('翡翠珠宝'), { headers: { Authorization: `Bearer ${A.TOKEN}` } });
ok(dl.status === 200, '机A 导出 200');
const zipBuf = Buffer.from(await dl.arrayBuffer());
ok(zipBuf.length > 500, `zip ${Math.round(zipBuf.length / 1024)}KB`);
// 机 B：导入
const imp = await fetch(B.BASE + '/api/customers/handoff-import', { method: 'POST', headers: { Authorization: `Bearer ${B.TOKEN}`, 'Content-Type': 'application/zip' }, body: zipBuf });
const rep = await imp.json().catch(() => ({}));
ok(imp.status === 200 && rep.ok, `机B 导入 ok（${imp.status}·${JSON.stringify(rep).slice(0, 120)}）`);
ok(rep.accountCreated === true && typeof rep.initialPassword === 'string', '机B 自动建号+回随机初始密码');
// ★T110 热导入不丢：回执必须如实报「已热加载·无需重启」
ok(rep.hotLoaded === true, `机B 热加载完成（hotLoaded=${rep.hotLoaded}·note=${rep.note}）`);
ok(typeof rep.note === 'string' && rep.note.includes('无需重启'), `机B 回执文案含「无需重启」（实际：${rep.note}）`);
ok(Array.isArray(rep.workspaceKeys) && rep.workspaceKeys.includes('翡翠珠宝'), `机B 回执带落地工作区键（${JSON.stringify(rep.workspaceKeys)}）`);
ok(rep.merged?.['conversations.json'] >= 1, `对话子树并入（merged=${JSON.stringify(rep.merged)}`);
// X-04（2026-09-16）起对话库按会话分片：用产品自己的「按数据根读」（两种格式都认）读回机 B 的对话，不再手解析单文件
const { readConversationUsersFromDataRoot } = await import(new URL('../dist/chat/conversations.js', import.meta.url).href);
const bConvUsers = readConversationUsersFromDataRoot(B.app);
ok(bConvUsers['翡翠珠宝']?.[0]?.title === '品牌方案讨论', '机B 会话可读（标题对）');
const bPers = JSON.parse(readFileSync(path.join(B.app, 'personas.json'), 'utf8'));
ok(Array.isArray(bPers.users['翡翠珠宝']?.list), '机B 角色清单并入');
ok(existsSync(path.join(B.app, 'customers.json')), '机B 客户档案并入');
// ★T134：媒体实体随包过来并在机 B 落位（这一条才真正验收了「导出包在新机可完整打开」）
ok(rep.mediaFiles >= 1, `机B 媒体实体落位（mediaFiles=${rep.mediaFiles}）`);
const bProfile = JSON.parse(readFileSync(path.join(B.app, 'users.json'), 'utf8')).users.find((u) => u.username === '翡翠珠宝')?.profileDir || '';
const bMedia = path.join(B.app, 'files', bProfile, 'a.png');
ok(existsSync(bMedia) && statSync(bMedia).size === MEDIA_BYTES, `机B 媒体字节数与机A 一致（应 ${MEDIA_BYTES}·profileDir=${bProfile}）`);
// 幂等复导：目标键已存在→跳过不覆盖
const imp2 = await fetch(B.BASE + '/api/customers/handoff-import', { method: 'POST', headers: { Authorization: `Bearer ${B.TOKEN}` }, body: zipBuf });
const rep2 = await imp2.json().catch(() => ({}));
ok(imp2.status === 200 && (rep2.skippedExisting?.['conversations.json'] ?? 0) >= 1, `复导跳过已有键（skipped=${JSON.stringify(rep2.skippedExisting)}`);
ok(rep2.accountCreated === false, '复导不再建号');
ok((rep2.skippedExisting?.['files'] ?? 0) >= 1, `复导的媒体条目全跳过绝不覆盖（skipped.files=${rep2.skippedExisting?.['files']}）`);
// ★T110 端到端：导入后**不重启**，用新建账号（初始密码就在回执里）登录，直接经 HTTP 往同一工作区再加 1 条知识。
//   改造前这里必然只剩 1 条——运行中的进程读的是启动时缓存下来的空库，一写就把导进来的 8 条整份盖掉。
const login = await fetch(B.BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: '翡翠珠宝', password: rep.initialPassword }) });
const loginRep = await login.json().catch(() => ({}));
ok(login.status === 200 && typeof loginRep.token === 'string', `机B 自动建号回的初始密码真能登进去（${login.status}）`);
//   （按 id 核对而不是数条数：首登出厂播种也在往库里写，数字会浮动，id 才是「一条没丢」的硬证据）
// X-04 后半（2026-09-16）起知识库按工作区分片：同对话库一样改用产品自己的「按数据根读」读回机 B 的知识（两种格式都认）
const { readKnowledgeUsersFromDataRoot } = await import(new URL('../dist/knowledge/store.js', import.meta.url).href);
const kbList = () => readKnowledgeUsersFromDataRoot(B.app)['翡翠珠宝']?.list ?? [];
const importedIds = Array.from({ length: 8 }, (_, i) => `k${i}`);
ok(importedIds.every((id) => kbList().some((e) => e.id === id)), `机B 导入的 8 条知识已落盘（实际 ${kbList().length} 条）`);
const addRes = await fetch(B.BASE + '/api/knowledge', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loginRep.token}` }, body: JSON.stringify({ title: '热导入后新增', content: '这条是导入之后加的' }) });
ok(addRes.status === 200, `机B 导入后不重启即可写知识（${addRes.status}）`);
const kbNow = kbList();
ok(importedIds.every((id) => kbNow.some((e) => e.id === id)), `★导入条目一条没丢（新增后仍有全部 8 条·当前 ${kbNow.length} 条）`);
ok(kbNow.some((e) => e.title === '热导入后新增'), '新增那条也真的进库了');
console.log(`\n通过 ${pass} · 失败 ${fail}`);
await finishSmoke(fail ? 1 : 0, [A.child, B.child], [A.root, B.root]);
