// T96 · 备份隔离与归属 · 真进程验收（2026-09-10）。
//
// 为什么要有这一支：测试起的后端（数据根在系统临时目录里）曾按默认口径把包落进本机共用的 ~/OwlAgent备份，
// 再按「只留最新 4 份」**按文件名**轮转——真实例 09-07 / 08 / 09 三份真备份就这样被永久删掉。
// 单测钉住了每一处修法；这一支拿**编译后的真后端、真进程**再走一遍，任何时刻都能跑（不依赖 03:17 到点）：
//   ① 实例 A：临时数据根、不写任何备份设置（测试后端就是这样起的）——状态接口必须报「备份目录＝它自己的临时目录、
//      不打代码快照、用的是默认位置」；**只有这三条都对**才点一次「立即备份」→ 新格式名（带本实例标识）、
//      旧格式正则认不出、包尾目录读得出、假家目录下什么都没有。
//   ② 实例 B：显式指到 A 的那个备份目录、只留 1 份——连打两份（中间改一下数据）：B 只留自己最新的 1 份，
//      A 的那份一个字节都没变，A 的文件列表里两份都看得见。
//
// 安全做法（绝不碰本机真正的备份目录）：
//  · 两个后端的 USERPROFILE / HOME 都指到一个临时假家目录——哪怕修法被拆掉，默认落点也只是这个假家目录；
//  · 「立即备份」只在状态接口报的三条都对时才点（目录在 A 自己的临时目录里、不打代码快照、用的是默认位置）——
//    修法被拆掉时，这一支在任何写入之前就判红（也不会替坏掉的修法去对本仓库跑 git）。
//
// 全程只碰系统临时目录，跑完自己清干净。
// 跑法：cd apps/backend && node test/e2e-backup-isolation.mjs（需先 npm run build，打的是 dist 真产物）。
// 退出码：全过 0，断言失败 1，环境异常（缺 dist / 后端起不来）2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（本支自足→自动放行）
import { freePort } from './_iso-guard.mjs'; // 端口唯一真源：绝不写死端口
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerSmokeCleanup } from './_smoke-teardown.mjs'; // 兜底收尾单源（异常路径只按 pid 发信号、绝不碰句柄）

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 默认跑正式 dist；OWLAGENT_E2E_ENTRY 可指向另一份编译产物（与 e2e-backup-restore.mjs 同一口径），要 import 的模块跟着换到同一份产物里。
const DIST_ENTRY = process.env.OWLAGENT_E2E_ENTRY || path.join(BACKEND_ROOT, 'dist', 'index.js');
const DIST_DIR = path.dirname(DIST_ENTRY);
const SCHED_ENTRY = path.join(DIST_DIR, 'admin', 'backup-scheduler.js');
const ZIP_ENTRY = path.join(DIST_DIR, 'core', 'zip.js');

// 改动前产品里自动包的原样正则（冻在这里）：还在跑旧代码的实例拿它轮转——新落的包绝不能被它认出来。
const LEGACY_AUTO_RE = /^OwlAgent自动备份-\d{8}-\d{4}\.zip$/;
// 新格式：…-HHmm-<12 位标识>[-n].zip，第 1 组就是标识。
const V2_AUTO_RE = /^OwlAgent自动备份-\d{8}-\d{4}-([0-9a-f]{12})(?:-\d{1,2})?\.zip$/;

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const tagIn = (name) => V2_AUTO_RE.exec(String(name || ''))?.[1] || '';
const sameDir = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// —— 临时家当（全在系统临时目录里）——
const fakeHome = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bkiso-home-'));
const rootA = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bkiso-'));
const rootB = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bkiso-b-'));
const appA = path.join(rootA, 'app');
const agentA = path.join(rootA, 'agent');
const appB = path.join(rootB, 'app');
const agentB = path.join(rootB, 'agent');
for (const d of [appA, agentA, appB, agentB]) mkdirSync(d, { recursive: true });
const ROOTS = [rootA, rootB, fakeHome];

const TOKEN = 'e2e-backup-isolation-' + Math.random().toString(16).slice(2);
writeFileSync(path.join(appA, '.token'), TOKEN, 'utf8');
writeFileSync(path.join(appB, '.token'), TOKEN, 'utf8');
// A 不写任何备份设置（测试后端就是这样起的）；它的默认备份目录应当是 rootA\OwlAgent备份。
const aDefault = path.join(rootA, 'OwlAgent备份');
const fakeDefault = path.join(fakeHome, 'OwlAgent备份');
// B 显式指到 A 的那个目录、只留 1 份、不打代码快照、定时关着（只走「立即备份」）。
writeFileSync(
  path.join(appB, 'backup-settings.json'),
  JSON.stringify({ enabled: false, targetDir: aDefault, keep: 1, repoBundle: false }, null, 2),
  'utf8',
);

const alive = new Set();
const trackBackend = registerSmokeCleanup([], ROOTS);

function startBackend(port, appData, agentData) {
  const proc = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      USERPROFILE: fakeHome, // 假家目录：修法就算被拆掉，默认落点也只是它
      HOME: fakeHome,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(port),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_AUTOSTART_MM: '0',
      OWLAGENT_ENGINE_ORPHAN_SWEEP: '0', // 隔离验收不去翻真实机器的进程表
    },
    stdio: 'ignore',
  });
  const state = { proc, base: `http://127.0.0.1:${port}`, exited: false };
  proc.on('exit', () => { state.exited = true; });
  alive.add(state);
  trackBackend(proc);
  return state;
}
async function waitReady(state) {
  const t0 = Date.now();
  for (;;) {
    if (state.exited) return false;
    try { const r = await fetch(state.base + '/api/health'); if (r.status) return true; } catch { /* 还没起来 */ }
    if (Date.now() - t0 > 60_000) return false;
    await sleep(300);
  }
}
/** 停一个后端：发信号后**等它真退出**（最多 10 秒）——包和台账都在临时目录里，进程还占着就删目录会撞 EBUSY。 */
async function stopBackend(state) {
  if (!state || state.exited) return;
  try { state.proc.kill(); } catch { /* 已经没了 */ }
  const t0 = Date.now();
  while (!state.exited && Date.now() - t0 < 10_000) await sleep(50);
}
const api = async (state, method, p) => {
  const r = await fetch(state.base + p, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` } });
  let j = null; try { j = await r.json(); } catch { /* 无体 */ }
  return { status: r.status, j };
};

/** 正常收尾：等每个后端真退出 → 删临时目录（带退避重试）→ 按码退出。 */
async function finish(code) {
  for (const s of alive) await stopBackend(s);
  for (const r of ROOTS) {
    try { rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* 占用中就留着（在系统临时目录里） */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log(fails.map((f) => '  ✗ ' + f).join('\n'));
  process.exit(code);
}

async function main() {
  // 打的是 dist 真产物（rule 7e）：缺产物直接报环境失败，绝不退化成「跑源码假装验过」。
  let AUTO_RE, readZipEocdFromFile;
  try {
    ({ AUTO_RE } = await import(pathToFileURL(SCHED_ENTRY).href));
    ({ readZipEocdFromFile } = await import(pathToFileURL(ZIP_ENTRY).href));
  } catch (e) {
    console.error('IMPORT_DIST_FAILED（先 npm run build）', (e && e.message) || e);
    return finish(2);
  }
  if (!(AUTO_RE instanceof RegExp) || typeof readZipEocdFromFile !== 'function') {
    console.error('NO_DIST_EXPORT（先 npm run build）');
    return finish(2);
  }

  console.log('\n【T96 · 备份隔离与归属】临时实例的备份落在它自己的临时目录；两个实例共用一个目录互不删包');
  ok(!existsSync(fakeDefault), '开跑前：假家目录下没有备份目录');

  // ── ① 实例 A：临时数据根、没有任何备份设置 ──────────────────────────────────────
  const A = startBackend(await freePort(), appA, agentA);
  if (!await waitReady(A)) { console.error('SERVER_NOT_READY(A)'); return finish(2); }

  const st = await api(A, 'GET', '/api/admin/backup/status');
  ok(st.status === 200, `A 的备份状态接口 200（实测 ${st.status}）`);
  ok(sameDir(st.j?.targetDir, aDefault), `A 没写设置时的备份目录＝它自己的临时目录：${st.j?.targetDir}`);
  ok(st.j?.repoBundle === false, '临时数据根默认不打代码快照');
  ok(st.j?.targetDirIsDefault === true, '界面照样明示「用的是默认位置」');
  ok(!sameDir(st.j?.targetDir, path.join(homedir(), 'OwlAgent备份')) && !sameDir(st.j?.targetDir, fakeDefault), '绝不是家目录下那个本机共用的备份目录');
  // 三条都对才点（2026-09-11 补齐后两条）：只看目录的话，「不打代码快照」那条修法被拆掉时仍会点下去——
  //   后端就会对本仓库跑一遍 git bundle / diff / ls-files，往临时目录写约 120MB 才判红。
  const safeToWrite = st.status === 200 && sameDir(st.j?.targetDir, aDefault) && st.j?.repoBundle === false && st.j?.targetDirIsDefault === true;
  if (!safeToWrite) {
    console.log('  └ 状态接口报的三条（目录在 A 自己的临时目录里 / 不打代码快照 / 用的是默认位置）不全对——为安全起见，一次「立即备份」都不点，直接判红');
    return finish(1);
  }

  const r1 = await api(A, 'POST', '/api/admin/backup/run-now');
  ok(r1.status === 200 && r1.j?.ok === true, `A「立即备份」成功：${r1.j?.error || r1.j?.file || r1.status}`);
  const aFile = String(r1.j?.file || '');
  const aName = path.basename(aFile);
  const tagA = tagIn(aName);
  ok(sameDir(path.dirname(aFile), aDefault), `A 的包落在它自己的临时目录里：${aFile}`);
  ok(!!tagA, `新格式名（带 12 位实例标识）：${aName}`);
  ok(!LEGACY_AUTO_RE.test(aName), '旧格式的正则认不出它（旧版本代码轮转不到新包）');
  ok(AUTO_RE.test(aName), '产品自己的自动包口径照样认得它（列表、修复入口不受影响）');
  let eocd = null;
  try { eocd = aFile ? readZipEocdFromFile(aFile) : null; } catch { /* 读不出即判红 */ }
  ok(!!eocd && eocd.count > 0 && eocd.cdSize === eocd.realCdSize, `包尾目录读得出来、外部工具打得开（条目 ${eocd?.count ?? 0} 个）`);
  ok(!!tagA && existsSync(path.join(aDefault, `.OwlAgent备份台账-${tagA}.json`)), 'A 的归属台账就在备份目录里');
  ok(!existsSync(fakeDefault), '假家目录下什么都没有（那就是真机上测试实例闯进去的地方）');
  if (!aFile || !existsSync(aFile)) { console.log('  └ A 没打出包，后面的归属检查无从谈起'); return finish(1); }
  const shaA = sha(aFile);

  // ── ② 实例 B：显式指到 A 的目录、只留 1 份 ────────────────────────────────────────
  const B = startBackend(await freePort(), appB, agentB);
  if (!await waitReady(B)) { console.error('SERVER_NOT_READY(B)'); return finish(2); }
  const stB = await api(B, 'GET', '/api/admin/backup/status');
  ok(sameDir(stB.j?.targetDir, aDefault) && stB.j?.keep === 1 && stB.j?.targetDirIsDefault === false, `B 显式指到同一目录、只留 1 份：${stB.j?.targetDir} · keep=${stB.j?.keep}`);
  ok(stB.j?.repoBundle === false, 'B 设置里明写了不打代码快照，状态接口照实报');
  if (!sameDir(stB.j?.targetDir, aDefault) || stB.j?.repoBundle !== false) { console.log('  └ B 的备份目录或代码快照开关不对，不点「立即备份」'); return finish(1); }

  const b1 = await api(B, 'POST', '/api/admin/backup/run-now');
  ok(b1.status === 200 && b1.j?.ok === true, `B 第一份成功：${b1.j?.error || b1.j?.file || b1.status}`);
  const tagB = tagIn(path.basename(String(b1.j?.file || '')));
  ok(!!tagB && tagB !== tagA, `B 是另一个实例（标识 ${tagB} ≠ ${tagA}）`);
  writeFileSync(path.join(appB, 'e2e-备份隔离-变更.txt'), '两份之间数据变了', 'utf8');
  const b2 = await api(B, 'POST', '/api/admin/backup/run-now');
  ok(b2.status === 200 && b2.j?.ok === true, `B 第二份成功：${b2.j?.error || b2.j?.file || b2.status}`);
  const b2Name = path.basename(String(b2.j?.file || ''));

  const bLeft = readdirSync(aDefault).filter((n) => !!tagB && tagIn(n) === tagB);
  ok(bLeft.length === 1 && bLeft[0] === b2Name, `B 恰好只留自己最新的 1 份：${bLeft.join('、') || '（一份都没有）'}`);
  ok(Array.isArray(b2.j?.rotated) && b2.j.rotated.length === 1 && b2.j.rotated[0] === path.basename(String(b1.j?.file || '')), `B 轮转删掉的只是它自己的上一份：${(b2.j?.rotated || []).join('、')}`);
  ok(existsSync(aFile), '★ A 的包还在（B 只留 1 份，也绝不删到别的实例头上）');
  ok(existsSync(aFile) && sha(aFile) === shaA, '★ A 的包一个字节都没变');

  const files = await api(A, 'GET', '/api/admin/backup/files');
  const names = (files.j?.files || []).map((f) => f.name);
  ok(files.status === 200 && sameDir(files.j?.dir, aDefault), `A 的文件列表看的就是这个目录：${files.j?.dir}`);
  ok(names.includes(aName) && names.includes(b2Name), `A 的列表里两份都看得见：${names.join('、')}`);
  ok(!names.some((n) => n.startsWith('.OwlAgent备份台账')), '归属台账不出现在列表里');
  ok(!existsSync(fakeDefault), '收尾前再看一眼：假家目录下仍然什么都没有');

  return finish(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('环境失败：', e);
  return finish(2);
});
