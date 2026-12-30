// 开机自启开关·隔离真跑验收（2026-08-21）：临时启动目录（OWLAGENT_STARTUP_DIR 改道）真写真删——
// 开→文件落盘且带停止旗标校验与监督器路径；状态读回 on=true；关→文件删除；普通用户 403。退出码：全过 0，失败 1，环境 2。
// T91 扩：双写「Startup 启动项 + 看护计划任务」。计划任务侧走 OWLAGENT_AUTOSTART_DRYRUN=1 改道——
//   **绝不在本机真建/真删 Windows 计划任务**（那是机器级副作用），改成把「本该注册的任务参数」原样落盘逐字段核对；
//   末尾另起一段验铁律 0：计划任务装不上时，Startup 启动项照样开得成（绝不因增强失败而弱化既有能力）。
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, waitKill } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'e2e-autostart-' + Math.random().toString(16).slice(2);
const root = mkdtempSync(path.join(tmpdir(), 'owl-e2e-autostart-'));
const appData = path.join(root, 'app'); const agentData = path.join(root, 'agent');
const startupDir = path.join(root, 'startup');
mkdirSync(appData, { recursive: true }); mkdirSync(agentData, { recursive: true });
writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

const server = spawn(process.execPath, [DIST_ENTRY], {
  cwd: BACKEND_ROOT,
  env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
    OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '',
    OWLAGENT_STARTUP_DIR: startupDir,
    OWLAGENT_AUTOSTART_DRYRUN: '1', OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentWatchdogE2E' },
  stdio: 'ignore',
});
// 收尾走共用件（_smoke-teardown.mjs）：exit 兜底只按 pid 发信号、绝不碰 ChildProcess 句柄
// （libuv 拆台时刻碰句柄＝uv 断言 0xC0000409，五支客户冒烟 9/05 栽过）；正常路径 waitKill 等真退出再删目录。
registerSmokeCleanup(server, root);
const teardown = async () => { await waitKill(server); try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } };

const waitReady = async () => {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(BASE + '/api/health'); if (r.status) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > 30000) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
};
const api = async (m, p, b) => {
  const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: b ? JSON.stringify(b) : undefined });
  let j = null; try { j = await r.json(); } catch { /* 无体 */ }
  return { status: r.status, j };
};

try {
  if (!await waitReady()) { console.error('SERVER_NOT_READY'); process.exit(2); }
  const startupFile = path.join(startupDir, 'OwlAgent.cmd');
  const WIN = process.platform === 'win32'; // 启动文件夹和计划任务只有 Windows 才有；macOS / Linux 是系统登录项，这里都只走隔离改道

  const s0 = await api('GET', '/api/chat/system/autostart');
  ok(s0.status === 200 && s0.j?.on === false, '初始状态：未开启（启动文件夹无该项）');

  const put1 = await api('PUT', '/api/chat/system/autostart', { on: true });
  ok(put1.status === 200 && put1.j?.on === true, '开启返回 on=true');
  if (WIN) {
  ok(existsSync(startupFile), '启动项真落盘（临时目录）');
  const content = readFileSync(startupFile); // Buffer（GBK）
  const txt = content.toString('latin1');
  ok(txt.includes('backend.stop'), '启动项带「有意停止」旗标校验（点过停止绝不复活）');
  ok(txt.includes('supervisor.mjs'), '启动项主路径指向 Node 监督器 scripts\\supervisor.mjs（T95：不再默认走 vbs）');
  ok(txt.includes('OWLAGENT_LAUNCHER=script'), '启动项标注拉起来源（supervisor.log 才认得出是登录自启拉的）');
  {
    const iSup = txt.indexOf('supervisor.mjs');
    const iVbs = txt.indexOf('run-backend-hidden.vbs');
    ok(iVbs < 0 || (iSup >= 0 && iSup < iVbs && txt.slice(iSup, iVbs).includes('else')),
      'vbs 只允许出现在 else 兜底分支（主路径必须是监督器）');
  }
  ok(txt.includes('LISTENING'), '启动项先查端口占用（已在跑不重复拉起）');
  ok(txt.includes('\r\n'), '启动项按 CRLF 写盘');
  } else {
    // 2026-12-23 真踩过：改道开关只有 Windows 认，跑一遍验收就在开发机上留下一个真的登录项，每 5 分钟拉起一次
    ok(!existsSync(startupFile), 'macOS / Linux 不写 Windows 的启动文件');
    const seen = process.platform === 'darwin' ? spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout
      : `${spawnSync('systemctl', ['--user', 'list-unit-files'], { encoding: 'utf8' }).stdout || ''}${spawnSync('crontab', ['-l'], { encoding: 'utf8' }).stdout || ''}`;
    ok(!String(seen).includes('OwlAgentWatchdogE2E'), '验收绝不在这台机器上注册真的登录项');
  }

  // —— T91 · 看护计划任务侧（DRYRUN 改道：逐字段核对「本该注册的任务参数」，零机器级副作用）——
  const taskFile = path.join(appData, 'autostart-task.json');
  ok(typeof put1.j?.task === 'boolean', 'PUT 回执带 task 字段（布尔·schtasks 不可用环境如实 false，不假绿）');
  ok(put1.j?.task === true, 'DRYRUN 下计划任务参数已落盘');
  if (existsSync(taskFile)) {
    const t = JSON.parse(readFileSync(taskFile, 'utf8'));
    ok(t.task === 'OwlAgentWatchdogE2E', '任务名走 OWLAGENT_AUTOSTART_TASK_NAME（隔离名，绝不撞真机任务）');
    ok(/scripts[\\/]supervisor\.mjs$/.test(String(t.supervisor)), '任务体指向 scripts/supervisor.mjs');
    ok(t.launcher === 'task', '任务体置拉起来源 task（supervisor.log 才会记「由计划任务拉起」）');
    if (WIN) ok(/register-autostart\.ps1$/.test(String(t.ps1)), '注册走 scripts/register-autostart.ps1（唯一真源）');
  } else {
    ok(false, '计划任务参数落盘（autostart-task.json）');
  }

  const s1 = await api('GET', '/api/chat/system/autostart');
  ok(s1.j?.on === true, '状态读回 on=true');
  ok(s1.j?.task === true, 'GET 返回 task=true（面板文案据此说实话）');

  const put0 = await api('PUT', '/api/chat/system/autostart', { on: false });
  ok(put0.status === 200 && put0.j?.on === false, '关闭返回 on=false');
  ok(!existsSync(startupFile), '关闭后启动项真删除');
  ok(put0.j?.task === false, '关闭回执 task=false');
  ok(!existsSync(taskFile), '关闭＝启动项与计划任务都删');

  // 普通用户 403：建一个普通用户再试
  const cu = await api('POST', '/api/users', { username: '自启验收普通用户', password: 'test123456', role: 'user' });
  if (cu.status === 200 || cu.status === 201) {
    const login = await api('POST', '/api/auth/login', { username: '自启验收普通用户', password: 'test123456' });
    const utok = login.j?.token;
    if (utok) {
      const r = await fetch(BASE + '/api/chat/system/autostart', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${utok}` }, body: JSON.stringify({ on: true }) });
      ok(r.status === 403, '普通用户设置自启被拒（403）');
    } else {
      ok(false, '普通用户登录拿令牌');
    }
    await api('DELETE', '/api/users/自启验收普通用户');
  } else {
    ok(false, '建普通用户（' + cu.status + '）');
  }

  // —— T91 · 铁律 0 断言：计划任务装不上时，Startup 启动项照样开得成 ——
  //    造法：另起一个后端，把程序根（OWLAGENT_HOME）指到一个**没有 scripts/register-autostart.ps1** 的临时目录，
  //    于是 setTask 直接返回「找不到注册脚本」——全程不碰 schtasks、不起 powershell，零机器级副作用。
  if (process.platform === 'win32') {
    const PORT2 = await freePort();
    const BASE2 = `http://127.0.0.1:${PORT2}`;
    const TOKEN2 = 'e2e-autostart2-' + Math.random().toString(16).slice(2);
    const root2 = mkdtempSync(path.join(tmpdir(), 'owl-e2e-autostart2-'));
    const appData2 = path.join(root2, 'app'); const agentData2 = path.join(root2, 'agent');
    const startupDir2 = path.join(root2, 'startup'); const home2 = path.join(root2, 'home');
    mkdirSync(appData2, { recursive: true }); mkdirSync(agentData2, { recursive: true }); mkdirSync(home2, { recursive: true });
    writeFileSync(path.join(appData2, '.token'), TOKEN2, 'utf8');
    const server2 = spawn(process.execPath, [DIST_ENTRY], {
      cwd: BACKEND_ROOT,
      env: { ...process.env, OWLAGENT_APP_DATA: appData2, OWLAGENT_AGENT_DATA: agentData2,
        OWLAGENT_PORT: String(PORT2), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '',
        OWLAGENT_STARTUP_DIR: startupDir2, OWLAGENT_HOME: home2,
        OWLAGENT_AUTOSTART_DRYRUN: '', OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentWatchdogE2E' },
      stdio: 'ignore',
    });
    registerSmokeCleanup(server2, root2);
    try {
      const t0 = Date.now();
      let up = false;
      for (;;) {
        try { const r = await fetch(BASE2 + '/api/health'); if (r.status) { up = true; break; } } catch { /* 未起 */ }
        if (Date.now() - t0 > 30000) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      if (!up) {
        ok(false, '铁律 0 场景：第二个后端起不来（环境问题）');
      } else {
        const r = await fetch(BASE2 + '/api/chat/system/autostart', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN2}` },
          body: JSON.stringify({ on: true }),
        });
        let j = null; try { j = await r.json(); } catch { /* 无体 */ }
        ok(r.status === 200 && j?.on === true, '铁律 0：计划任务装不上，开机自启仍然开成功（200 + on=true）');
        ok(existsSync(path.join(startupDir2, 'OwlAgent.cmd')), '铁律 0：Startup 启动项照样真落盘（既有能力一点不少）');
        ok(j?.task === false && typeof j?.taskError === 'string' && j.taskError.length > 0,
          '铁律 0：计划任务如实报 task=false + taskError（诚实收口，绝不假装装上了）');
      }
    } finally {
      await waitKill(server2); // 先等真退出再删目录（活着就删会留根）
      try { rmSync(root2, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } else {
    console.log('  （非 Windows：跳过铁律 0 的「计划任务装不上」场景——本机不支持计划任务）');
  }

  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
  await teardown();
  process.exit(0);
} catch (e) {
  console.error('环境失败：', e);
  await teardown();
  process.exit(2);
}
