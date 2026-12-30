// 隔离实例启动器（2026-08-19）：把「默认认 8787 + 真实数据根」的录制类无头验收脚本套进隔离环境——
// 自起后端（临时数据根 + 空闲端口 + 静态令牌 + 假 provider 绕过首启向导），以 OWL_UI_BASE / OWLAGENT_APP_DATA
// 环境变量喂给被测脚本，跑完杀服务、清临时目录。绝不碰 8787、绝不碰 ~/.owlagent 真实数据。
// 用法：node test/_run-rpa-isolated.mjs <脚本文件名> [透传给脚本的参数…]
//   例：node test/_run-rpa-isolated.mjs headless-rpa-recsave.mjs
// 本文件是工具件不是测试（清单里 level=tool）。
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, openSync, closeSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDirSync } from './_copy-dir.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// OWL_ISO_BACKEND_ENTRY：只给单测换成一个假后端（test/unit/iso-wrapper-evidence.test.ts），平时一律起真 dist。
const DIST_ENTRY = process.env.OWL_ISO_BACKEND_ENTRY ? path.resolve(process.env.OWL_ISO_BACKEND_ENTRY) : path.join(BACKEND_ROOT, 'dist', 'index.js');
const target = process.argv[2];
if (!target) { console.error('用法：node test/_run-rpa-isolated.mjs <脚本文件名.mjs>'); process.exit(2); }

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitReady(base, ms = 40000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/rpa/flows'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (serverExited) return false; // 后端已经退出了：再等也等不来，立刻按没起来处置（现场见 backend-boot.out）
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'e2e-rpa-iso-' + Math.random().toString(16).slice(2);
const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-iso-'));
const appData = path.join(dataRoot, 'app');
const agentData = path.join(dataRoot, 'agent');
mkdirSync(appData, { recursive: true });
mkdirSync(agentData, { recursive: true });
writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

// 隔离后端的输出落进数据根（2026-09-11·known-gaps 第 7 条）：原先 stdio 'ignore'——面板冒烟那次后端半路倒了，
//   现场只剩测试自己的 report.json，后端为什么没了一个字都查不到。现在输出落盘、退出码记下来，跑挂了连同后端日志一起留进工件。
const bootOut = path.join(dataRoot, 'backend-boot.out');
const bootFd = openSync(bootOut, 'w');
// 只给隔离的测试后端挂载模拟事件来源。不会传给验收脚本或用户正常启动的程序。
const preload = new URL('./_rpa-record-fixture.mjs', import.meta.url);
preload.searchParams.set('root', dataRoot);
const server = spawn(process.execPath, ['--import', preload.href, DIST_ENTRY], {
  cwd: BACKEND_ROOT,
  env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
    OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '' },
  stdio: ['ignore', bootFd, bootFd],
});
closeSync(bootFd); // 子进程已继承了自己那份句柄；父进程这份不关，收尾删数据根时 Windows 会报占用
// exit 只用于记录后端状态。正常收尾等 close，再处理 Windows 上短暂占用的输出文件。
const serverClosed = new Promise((resolve) => server.once('close', resolve));
let serverExited = false;
let serverExit = null; // { code, signal, at }
const serverGone = new Promise((resolve) => {
  server.on('exit', (code, signal) => { serverExited = true; serverExit = { code, signal, at: new Date().toISOString() }; resolve(); });
});

/**
 * 跑挂了：把隔离后端的现场（它的输出、它的日志目录、它什么时候以什么退出码退出）留一份到 dest。
 * 后端在测试收尾前就没了，这多半就是失败原因——当场打一行说清。留存失败不影响结论。
 * ★known-gaps #7（2026-09-13）：被测脚本先发现「后端没了」时，本进程的 'exit' 事件可能还没投递到
 *   （V8 插桩把全机拖慢时尤甚）——取证前先给这个事件 1.5 秒宽限，让「何时以何码退出」记的是真值，
 *   而不是赛跑结果（ISO-EV-1 曾因少了那行退出码而假红：后端真死了、记录却写 serverExited=false）。
 */
async function keepBackendEvidence(dest, testCode) {
  try {
    if (!serverExited) await Promise.race([serverGone, new Promise((r) => setTimeout(r, 1500))]);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    if (existsSync(bootOut)) copyDirSync(bootOut, path.join(dest, 'backend-boot.out'));
    const logs = path.join(appData, 'logs');
    if (existsSync(logs)) copyDirSync(logs, path.join(dest, 'logs'), { recursive: true });
    writeFileSync(path.join(dest, 'backend-exit.json'), JSON.stringify({
      backendExitedBeforeTestEnded: serverExited,
      backendExit: serverExit,
      testExitCode: testCode,
      testEndedAt: new Date().toISOString(),
    }, null, 2), 'utf8');
    if (serverExited) {
      console.log(`[iso] ⚠ 隔离后端在测试收尾前就退出了（退出码 ${serverExit.code}${serverExit.signal ? `·信号 ${serverExit.signal}` : ''}·${serverExit.at}）——多半就是这次失败的原因`);
    }
    console.log(`[iso] 隔离后端的输出、日志与退出记录已留一份：${dest}`);
  } catch (e) { console.log('[iso] 后端现场留存失败（不影响结论）：' + e); }
}
// 收尾：先让后端真退出（它持有数据根里 backend-boot.out 与日志的句柄，发完结束信号立刻删，Windows 上会删不干净、
//   在临时目录里越攒越多），至多等 5 秒，再带重试删数据根，然后以 code 退出。
const teardownAndExit = async (code) => {
  try { if (!serverExited) server.kill(); } catch { /* ignore */ }
  await Promise.race([serverClosed, new Promise((r) => setTimeout(r, 5000))]);
  try {
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (existsSync(dataRoot)) throw new Error('临时目录仍存在');
    cleaned = true;
  } catch (e) {
    console.error('[iso] 隔离数据清理失败，退出时将再试一次', e);
  }
  process.exit(code);
};
// 兜底（被信号打断等没走到上面那条的情形）：同步尽力而为——**只按 pid 发信号、绝不碰 ChildProcess 句柄**
//   （exit 钩里碰句柄＝uv 断言 0xC0000409，共用件 _smoke-teardown.mjs 头注那条纪律；本文件 9/13 也踩在同一片雷区边上）
let cleaned = false;
process.on('exit', () => {
  if (cleaned) return;
  try { if (!serverExited && server.pid) process.kill(server.pid); } catch { /* ignore */ }
  try { rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch (e) { console.error('[iso] 未能移除隔离目录', e); if (!process.exitCode) process.exitCode = 1; }
});

// T152：本次隔离跑的截图/工件落隔离根，绝不脏工作树；显式设了 OWL_TEST_ARTIFACTS 就听你的（要留证时用）
const artifacts = process.env.OWL_TEST_ARTIFACTS || path.join(dataRoot, 'artifacts');
/** 跑挂了往哪儿留现场：显式设了 OWL_TEST_ARTIFACTS 就是它；否则 <tmp>/owl-test-artifacts/<脚本名>-fail（隔离根收尾会整个删掉）。 */
const failKeepRoot = () => process.env.OWL_TEST_ARTIFACTS
  ? artifacts
  : path.join(tmpdir(), 'owl-test-artifacts', target.replace(/\.mjs$/, '') + '-fail');
/** 还没轮到被测脚本就失败了（后端没起来 / 首启配置不成）：后端现场正是唯一的线索，同样留下。 */
const failBeforeTarget = async (why) => {
  console.error(why);
  if (!process.env.OWL_TEST_ARTIFACTS) {
    try { rmSync(failKeepRoot(), { recursive: true, force: true }); } catch { /* 清不掉就在旧现场上覆盖后端那一份 */ }
  }
  await keepBackendEvidence(path.join(failKeepRoot(), '_iso-backend'), null);
  await teardownAndExit(2);
};

try {
  if (!await waitReady(BASE)) {
    await failBeforeTarget(serverExited
      ? `SERVER_NOT_READY（后端在就绪前就退出了：退出码 ${serverExit.code}${serverExit.signal ? `·信号 ${serverExit.signal}` : ''}）`
      : 'SERVER_NOT_READY');
  }
  // 配一个假 provider：全新实例首启有「配置大模型」五步向导拦路（与各隔离验收同做法）
  const pr = await fetch(BASE + '/api/models/providers', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] }),
  });
  if (!pr.ok) await failBeforeTarget(`PROVIDER_SETUP_FAILED ${pr.status}`);
  console.log(`[iso] 隔离实例已起：${BASE}（数据根 ${dataRoot}）→ 跑 ${target}`);
  const passthru = process.argv.slice(3); // 透传附加参数给被测脚本（脚本自定义开关照旧可用·能力只增不减）
  const child = spawn(process.execPath, [path.join('test', target), ...passthru], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWL_UI_BASE: BASE, OWLAGENT_APP_DATA: appData, OWL_TEST_ARTIFACTS: artifacts },
    stdio: 'inherit',
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  // 跑挂了就把工件先抢救出隔离根再清场——失败现场的截图恰恰最要紧，绝不能跟着临时目录一起没（能力只增不减）
  if (code !== 0) {
    const keepRoot = failKeepRoot(); // 显式设了 OWL_TEST_ARTIFACTS：工件本来就在你指定的地方，后端现场也放那儿
    if (!process.env.OWL_TEST_ARTIFACTS) {
      try {
        rmSync(keepRoot, { recursive: true, force: true }); // 先清掉上一次失败留的，免得两次现场混在一起
        if (existsSync(artifacts)) {
          copyDirSync(artifacts, keepRoot, { recursive: true });
          console.log(`[iso] 本次跑挂了，工件已留一份：${keepRoot}`);
        }
      } catch (e) { console.log('[iso] 工件留存失败（不影响结论）：' + e); }
    }
    await keepBackendEvidence(path.join(keepRoot, '_iso-backend'), code);
  }
  await teardownAndExit(code ?? 1);
} catch (e) {
  await failBeforeTarget(`环境失败：${e && e.stack ? e.stack : e}`);
}
