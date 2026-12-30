// T96 · 「备份到底能不能救回来」端到端验收（2026-09-10）。
//
// 为什么要有这一支：每日自动备份、轮转、超期提醒都已经在跑，但**备出来的包能不能真装回去**从来没人自动验过。
// 备份的全部意义在恢复——只验「包打出来了」等于只验了一半，盘真坏那天才发现装不回去就晚了。
// 所以这支脚本按 T96 卡面的验收口径，把整条救命链路真跑一遍（不 mock、不读源码断字符串）：
//   ① 起后端（源数据根）→ 真写一条对话（后端自己落盘的真数据，不是测试手搓的文件）；
//   ② **等每日自动备份的定时器自己到点**（不是调 API 手动催）→ 目标目录里真出现一份自动包；
//   ③ 停掉后端（模拟「机器没了」）→ applyZipToDirectory 把这份包装进一个**空数据根**；
//   ④ 用这个恢复出来的数据根起一个新后端 → GET 会话，那条对话必须原样读得出来。
//
// 几处刻意为之：
//  · **触发走定时器、不走 /backup/run-now**：run-now 是 force:true 的手动路径，验它验不到「每天夜里自己备」
//    这条真正救命的链路。代价是要等一次 60s 的轮询窗口（后端每 60s 判一次「到时且今日未跑」），值。
//    hour/minute 写死 0:00 而不是「当前时刻减两分钟」——后者在 00:00~00:01 之间跑会绕到前一天 23:5x，
//    dueNow 的「当日分钟数 ≥ 设定分钟数」当场不成立，测试会在半夜假红。0:00 任何时刻都算到点，恒定。
//  · **恢复目标是真空目录**：恢复前先断言它一个条目都没有——不然「读到了对话」可能只是它本来就在。
//    同理，令牌 .token **不预先写进恢复根**：恢复后还能用原来那把令牌登录，才证明连本机凭据都救回来了。
//  · **目标目录与恢复根都用「含中文 + 空格」的路径**：真机上用户的备份盘就是这种路径，
//    这类路径正是历史上反复翻车的地方，顺手在这里钉住。
//  · repoBundle 关掉：git bundle --all 打的是本仓代码快照，与「数据包能不能装回去」无关，
//    却能把这道门禁从秒级拖成分钟级；仓库快照另有自己的验收项。
//
// 全程只碰系统临时目录，绝不碰 ~/.owlagent 真实数据根，跑完自己清干净。
// 跑法：cd apps/backend && node test/e2e-backup-restore.mjs（需先 npm run build，打的是 dist 真产物）。
// 退出码：全过 0，断言失败 1，环境异常（缺 dist / 后端起不来）2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（本支自足→自动放行）
import { freePort } from './_iso-guard.mjs'; // 端口唯一真源：绝不写死端口（残留实例占住就假红/假绿）
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 默认跑正式 dist；OWLAGENT_E2E_ENTRY 可指向另一份编译产物（并行验收时各用各的 outDir，互不抢 dist）。
// 顺带把要 import 的两个模块也跟着换到**同一份**产物里，绝不出现「入口用新的、库用旧的」这种半新半旧。
const DIST_ENTRY = process.env.OWLAGENT_E2E_ENTRY || path.join(BACKEND_ROOT, 'dist', 'index.js');
const DIST_DIR = path.dirname(DIST_ENTRY);
const ZIP_ENTRY = path.join(DIST_DIR, 'core', 'zip.js');
const SCHED_ENTRY = path.join(DIST_DIR, 'admin', 'backup-scheduler.js');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// —— 临时家当（全在系统临时目录里；备份目标与恢复根刻意带中文和空格）——
const root = mkdtempSync(path.join(tmpdir(), 'owl-e2e-backup-restore-'));
const srcApp = path.join(root, 'src-app');
const srcAgent = path.join(root, 'src-agent');
const backupDir = path.join(root, '备份 目标目录');
const restoredApp = path.join(root, '恢复 数据根', 'app');
const restoredAgent = path.join(root, '恢复 数据根', 'agent');
for (const d of [srcApp, srcAgent, restoredApp, restoredAgent]) mkdirSync(d, { recursive: true });

const TOKEN = 'e2e-backup-restore-' + Math.random().toString(16).slice(2);
writeFileSync(path.join(srcApp, '.token'), TOKEN, 'utf8');
// 自动备份设置：开、每天 0:00（恒定到点）、目标目录＝上面那个中文带空格的目录、不打仓库快照。
writeFileSync(
  path.join(srcApp, 'backup-settings.json'),
  JSON.stringify({ enabled: true, hour: 0, minute: 0, targetDir: backupDir, keep: 4, overdueDays: 7, forceEveryDays: 7, repoBundle: false }, null, 2),
  'utf8',
);

const alive = new Set(); // 起过的后端，收尾时一律收干净（绝不留孤儿进程占着临时目录）
const trackBackend = registerSmokeCleanup([], [root]);
function startBackend(port, appData, agentData) {
  const proc = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(port),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_ENGINE_ORPHAN_SWEEP: '0', // 隔离验收不去翻真实机器的进程表
    },
    stdio: 'ignore',
  });
  const state = { proc, port, base: `http://127.0.0.1:${port}`, exited: false, code: null };
  proc.on('exit', (c) => { state.exited = true; state.code = c; });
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
async function stopBackend(state) {
  if (!state || state.exited) return;
  try { state.proc.kill(); } catch { /* ignore */ }
  const t0 = Date.now();
  while (!state.exited && Date.now() - t0 < 10_000) await sleep(50);
}
const api = async (state, method, p) => {
  const r = await fetch(state.base + p, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` } });
  let j = null; try { j = await r.json(); } catch { /* 无体 */ }
  return { status: r.status, j };
};
const apiPut = async (state, p, body) => {
  const r = await fetch(state.base + p, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  let j = null; try { j = await r.json(); } catch { /* 无体 */ }
  return { status: r.status, j };
};

// 兜底钩子走共用件：只按 pid 发信号，绝不在退出钩子里碰 ChildProcess 句柄
//   （碰了会撞 uv 断言，Windows 上表现为「断言全过、进程却 0xC0000409 崩掉」）。
//   alive 是活着的实例表，收尾时现取其中的子进程句柄交给 finishSmoke 去等。
const children = () => [...alive].filter((s) => !s.exited).map((s) => s.proc);

async function main() {
  // 打的是 dist 真产物（rule 7e）：缺产物直接报环境失败，绝不退化成「跑源码假装验过」。
  let AUTO_RE, stateFile, applyZipToDirectory;
  try {
    ({ AUTO_RE, stateFile } = await import(pathToFileURL(SCHED_ENTRY).href));
    ({ applyZipToDirectory } = await import(pathToFileURL(ZIP_ENTRY).href));
  } catch (e) {
    console.error('IMPORT_DIST_FAILED（先 npm run build）', (e && e.message) || e);
    process.exit(2);
  }
  if (!(AUTO_RE instanceof RegExp) || typeof stateFile !== 'function' || typeof applyZipToDirectory !== 'function') {
    console.error('NO_DIST_EXPORT（先 npm run build）');
    process.exit(2);
  }

  console.log('\n【T96 · 备份真能救回来】自动备份 → 恢复到空数据根 → 起后端 → 读回那条对话');

  // ── ① 源数据根：起后端，写一条真对话 ────────────────────────────────────────────
  const src = startBackend(await freePort(), srcApp, srcAgent);
  if (!await waitReady(src)) { console.error('SERVER_NOT_READY(源数据根)'); process.exit(2); }

  const convId = 'e2e-backup-restore-conv';
  const marker = '盘坏了也得读得回来-' + Math.random().toString(16).slice(2);
  const longLine = '第二句：中文、标点，以及空格 和 换行\n都必须一个字不差地回来。';
  const put = await apiPut(src, `/api/chat/conversations/${convId}`, {
    id: convId,
    title: '备份恢复验收',
    updatedAt: Date.now(),
    messages: [
      { role: 'user', content: marker },
      { role: 'assistant', content: longLine },
    ],
  });
  ok(put.status === 200, '源后端 PUT 会话成功（这条对话是后端自己落的盘，不是测试手搓的文件）');

  const settings = await api(src, 'GET', '/api/admin/backup/status');
  ok(settings.status === 200 && settings.j?.enabled === true, '源后端读到了「自动备份：开」');
  ok(settings.j?.targetDir === backupDir, `备份目标目录就是那个含中文与空格的目录：${settings.j?.targetDir}`);
  ok(settings.j?.daysAgo === null && settings.j?.overdue === true, '开跑前如实报「从来没备份过·超期」（绝不拿默认值把徽章洗白）');

  // ── ② 等每日自动备份的定时器自己到点（后端每 60s 判一次） ──────────────────────
  const listAuto = () => {
    try { return readdirSync(backupDir).filter((n) => AUTO_RE.test(n)).sort(); }
    catch { return []; } // 目录还没被 validateTargetDir 建出来
  };
  console.log('  … 等每日自动备份定时器到点（后端每 60s 判一次，最多等 200s，不催不催）');
  const waitT0 = Date.now();
  let autos = [];
  while (Date.now() - waitT0 < 200_000) {
    autos = listAuto();
    // 定时器先发布 ZIP，完成归属登记和轮转后才写台账。两者共用原来的等待时限。
    if (autos.length && existsSync(stateFile(srcApp))) break;
    if (src.exited) break;
    await sleep(1000);
  }
  ok(autos.length === 1, `定时器自己到点、真落了一份自动包：${autos.join('、') || '（一份都没有）'}（等了 ${Math.round((Date.now() - waitT0) / 1000)}s）`);
  if (!autos.length) {
    // 没出包时把后端记的台账原样打出来——排障要看的是它记了什么，而不是靠猜
    let st = '(读不到 backup-state.json)';
    try { st = readFileSync(stateFile(srcApp), 'utf8'); } catch { /* ignore */ }
    console.log('  └ 源数据根的备份台账：' + st.replace(/\s+/g, ' ').slice(0, 400));
  }
  const zipPath = autos.length ? path.join(backupDir, autos[0]) : '';

  const st = autos.length ? JSON.parse(readFileSync(stateFile(srcApp), 'utf8')) : {};
  ok(st.lastPackedAt > 0 && st.lastFile === zipPath, '台账记的「上次真落包」就是这份包（lastPackedAt/lastFile 对得上）');
  ok(!st.lastError, `这一轮没有错误：${st.lastError || '（空）'}`);
  ok(Number(st.lastFileCount) > 0, `包里真有 ${st.lastFileCount} 个文件`);

  const after = await api(src, 'GET', '/api/admin/backup/status');
  ok(after.status === 200 && after.j?.daysAgo === 0 && after.j?.overdue === false, '备完之后状态接口如实翻成「0 天前·不超期」');

  // ── ③ 机器没了：停后端，把包装进一个真空目录 ──────────────────────────────────
  await stopBackend(src);
  ok(src.exited, '源后端已停（模拟「原来那台机器没了」）');

  ok(readdirSync(restoredApp).length === 0, '恢复目标是**真空数据根**（一个条目都没有——不然「读到对话」可能只是它本来就在）');

  let applied = null;
  if (zipPath) {
    try {
      // 传磁盘路径而不是 Buffer：走的是流式那条路（几百 MB 的包也不整包驻内存），与真机一键恢复同一条。
      applied = await applyZipToDirectory(zipPath, restoredApp);
    } catch (e) {
      console.log('  └ 恢复抛错：' + ((e && e.message) || e));
    }
  }
  ok(!!applied && applied.applied > 0, `applyZipToDirectory 真把包装进了空数据根（落位 ${applied?.applied ?? 0} 个文件）`);
  const names = applied?.names || [];
  // X-04（2026-09-16）起对话库按会话分片：备份里是 conversations/ 目录；迁移没成的老数据根仍是单文件——两种都算对话库真落位
  ok(names.includes('conversations.json') || names.some((n) => n.startsWith('conversations/')), '对话库已落位（分片目录或老单文件）');
  ok(names.includes('.token'), '本机令牌 .token 也跟着回来了（凭据不用重配）');
  ok(names.includes('users.json'), '账号库 users.json 也跟着回来了');
  ok(existsSync(path.join(restoredApp, 'conversations', '_format.json')) || existsSync(path.join(restoredApp, 'conversations.json')), '盘上真有对话库（分片格式标记或老单文件·不是只在回执里说有）');
  ok(!readdirSync(restoredApp).some((n) => n.startsWith('_restore-staging')), '两段式落位的暂存目录已清干净（没留一地临时件）');

  // ── ④ 用恢复出来的数据根起后端，把那条对话读回来 ──────────────────────────────
  const revived = startBackend(await freePort(), restoredApp, restoredAgent);
  if (!await waitReady(revived)) { console.error('SERVER_NOT_READY(恢复后的数据根)'); process.exit(2); }
  ok(true, '恢复出来的数据根能起得来后端（备份包不是个打不开的壳子）');

  const list = await api(revived, 'GET', '/api/chat/conversations?meta=1');
  ok(list.status === 200, `恢复后 GET 会话列表 200（实测 ${list.status}）——用的还是备份里带回来的那把令牌`);
  const convs = list.j?.conversations || [];
  ok(convs.length === 1 && convs[0]?.id === convId, `★ 恢复后读出了那 1 条对话：${convs.map((c) => c.id).join('、') || '（一条都没有）'}`);
  ok(convs[0]?.title === '备份恢复验收', `会话标题原样回来：${convs[0]?.title}`);

  const one = await api(revived, 'GET', `/api/chat/conversations/${convId}`);
  ok(one.status === 200, '恢复后 GET 单条会话 200');
  const msgs = one.j?.conversation?.messages || one.j?.messages || [];
  const flat = JSON.stringify(one.j || {});
  ok(msgs.length === 2, `两条消息一条不少（实测 ${msgs.length} 条）`);
  ok(flat.includes(marker), `★ 备份前写的那句原样读回：${marker}`);
  ok(flat.includes('都必须一个字不差地回来'), '第二句里的中文、标点、空格与换行也一个字没丢');

  await stopBackend(revived);

  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) console.log(fails.map((f) => '  ✗ ' + f).join('\n'));
  return finishSmoke(fail ? 1 : 0, children(), [root]);
}

main().catch((e) => {
  console.error('环境失败：', e);
  return finishSmoke(2, children(), [root]);
});
