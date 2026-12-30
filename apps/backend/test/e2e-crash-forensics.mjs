// T11 · 崩溃取证补全·隔离真跑验收（2026-09-05）。
// 验的是「监督器这一层」：致命(70) / 一键重启(71) / 配置错(78) 三码互不相同且各自归档、
// 致命错误报告 report.*.json 被收进同一份现场、last-exit 双写（json + 启动页读的经典脚本）、
// 一键重启留证但**不发告警**、配置错只拉一次、每一条 exit≠0 都能对上一个取证目录。
//
// 自足：临时目录里现搭一套 scripts/ + 桩后端（不碰 dist、不碰 8787、不碰真实数据根），
// 且 OWLAGENT_WER_DUMPS=0 —— 门禁绝不往真机注册表写一个字。
// 退出码：全过 0，失败 1，环境 2。
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, waitKill } from './_smoke-teardown.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

const root = mkdtempSync(path.join(tmpdir(), 'owl-e2e-forensics-'));
const dataRoot = path.join(root, 'data');
const logsDir = path.join(dataRoot, 'logs');
const diagDir = path.join(dataRoot, 'diagnostics');
let child = null;
const trackChild = registerSmokeCleanup([], root);

async function teardown() {
  await waitKill(child);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 占用中就留着 */ }
}

try {
  // ① 搭一套隔离的「安装目录」：scripts/（真监督器三件套）+ apps/backend/dist/index.js（桩后端）
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  mkdirSync(path.join(root, 'apps', 'backend', 'dist'), { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  for (const f of ['supervisor.mjs', 'supervisor-policy.mjs', 'supervisor-forensics.mjs', 'instance-lock.mjs']) {
    copyFileSync(path.join(REPO, 'scripts', f), path.join(root, 'scripts', f));
  }
  // 桩后端：按序退 70 → 71 → 78。70 那轮先在 logs 里落一份致命错误报告（模拟 --report-on-fatalerror 的产出）。
  const stub = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const seqFile = process.env.OWL_SEQ_FILE;",
    "const codes = [70, 71, 78];",
    "let n = 0;",
    "try { n = Number(fs.readFileSync(seqFile, 'utf8')) || 0; } catch { n = 0; }",
    "const code = codes[Math.min(n, codes.length - 1)];",
    "try { fs.writeFileSync(seqFile, String(n + 1)); } catch { }",
    "if (code === 70) {",
    "  const logs = path.join(process.env.OWLAGENT_APP_DATA, 'logs');",
    "  try { fs.mkdirSync(logs, { recursive: true }); } catch { }",
    "  fs.writeFileSync(path.join(logs, 'report.20260905.010203.4242.0.json'), JSON.stringify({ header: { event: 'FatalError' } }));",
    "}",
    "process.exit(code);",
  ].join('\n');
  writeFileSync(path.join(root, 'apps', 'backend', 'dist', 'index.js'), stub, 'utf8');

  // ② 起监督器（不自分离，测试才等得到它退出）
  const t0 = Date.now();
  child = spawn(process.execPath, [path.join(root, 'scripts', 'supervisor.mjs')], {
    cwd: root,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: dataRoot,
      OWLAGENT_SUP_DETACHED: '1',
      OWLAGENT_LAUNCHER: 'shell',
      OWLAGENT_PORT: '0',
      OWLAGENT_WER_DUMPS: '0', // ★绝不往真机注册表写
      OWL_SEQ_FILE: path.join(root, 'seq.txt'),
    },
  });
  trackChild(child);
  const exited = await new Promise((res) => {
    const to = setTimeout(() => res('timeout'), 120000);
    child.on('exit', () => { clearTimeout(to); res('exit'); });
  });
  ok(exited === 'exit', `监督器必须在 78 之后自己停手（实测 ${exited}，耗时 ${Math.round((Date.now() - t0) / 1000)}s）`);
  if (exited !== 'exit') throw new Error('SUPERVISOR_DID_NOT_EXIT');
  child = null;

  // ③ 三码各自归档，名字一眼分得清
  const dirs = existsSync(diagDir) ? readdirSync(diagDir).filter((d) => d.startsWith('exit-')) : [];
  ok(dirs.length === 3, `三次异常退出＝三份取证目录（实测 ${dirs.length}：${dirs.join(' | ')}）`);
  const find = (p) => dirs.find((d) => d.startsWith(p));
  const d70 = find('exit-70-fatal-'), d71 = find('exit-71-restart-'), d78 = find('exit-78-fatal-config-');
  ok(!!d70, '致命异常归档到 exit-70-fatal-*');
  ok(!!d71, '一键重启也留现场：exit-71-restart-*（旧判据把 71 整档漏掉）');
  ok(!!d78, '配置错归档到 exit-78-fatal-config-*');

  // ④ 现场.md 首行按码标注人话，配置错那份要说清「重启也治不好」
  const scene = (d) => (d ? readFileSync(path.join(diagDir, d, '现场.md'), 'utf8') : '');
  ok(scene(d70).split('\n')[0].includes('致命异常'), '现场首行标注「致命异常」');
  ok(scene(d71).split('\n')[0].includes('一键重启'), '现场首行标注「一键重启」');
  ok(scene(d78).split('\n')[0].includes('配置错误'), '现场首行标注「配置错误」');
  ok(scene(d78).includes('重启治不好'), '配置错那份必须说清重启也治不好，别让人反复重启');
  ok(scene(d70).includes('.dmp'), '现场必须提示 .dmp 可能含运行期内存（转交前心里有数）');

  // ⑤ 致命错误报告被收进同一份现场，源目录不再有
  const REPORT = 'report.20260905.010203.4242.0.json';
  ok(!!d70 && existsSync(path.join(diagDir, d70, REPORT)), '致命错误报告必须收进 exit-70 现场（一次崩溃的证据别东拼西凑）');
  ok(!existsSync(path.join(logsDir, REPORT)), '报告搬走后 logs 里不留副本');

  // ⑥ last-exit 双写：机读 json（供 /api/health）+ 启动页读的经典脚本（file:// 下 fetch 读不到 json）
  const le = JSON.parse(readFileSync(path.join(diagDir, 'last-exit.json'), 'utf8'));
  ok(le.code === 78 && le.kind === 'fatal-config', `last-exit.json 记的是最后一次（实测 code=${le.code}·kind=${le.kind}）`);
  ok(typeof le.label === 'string' && le.label.includes('配置'), 'last-exit.json 必须带人话档位');
  ok(String(le.dir || '').includes('exit-78-fatal-config-'), 'last-exit.json 的 dir 指向那份取证目录');
  ok(le.seenAt === undefined, '刚写下时绝不许自带 seenAt——那样用户永远看不到这条提示');
  if (process.platform === 'win32') {
    const js = readFileSync(path.join(root, 'last-exit.js'), 'utf8');
    ok(js.startsWith('window.__owlLastExit='), '启动页静态记录必须是经典脚本形态');
    ok(js.includes('"code":78'), '启动页静态记录带得上退出码');
  } else {
    ok(!existsSync(path.join(root, 'last-exit.js')), 'macOS / Linux 不用启动页，绝不往安装目录（可能是签过名的应用程序包）里写东西');
  }

  // ⑦ 一键重启：取证留、告警不发（按一次重启收一条「异常退出」＝告警可信度崩塌）
  const q = readFileSync(path.join(logsDir, 'alerts-queue.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  ok(q.length === 2, `告警队列只该有 70/78 两条（实测 ${q.length} 条）`);
  ok(q.every((r) => String(r.fp) !== '71'), '一键重启绝不许排进告警队列——那是用户自己按的');
  ok(q.map((r) => String(r.fp)).join(',') === '70,78', `告警顺序与退出码对得上（实测 ${q.map((r) => r.fp).join(',')}）`);
  // 告警后半句按「这次到底拉没拉起」如实写——配置错已经停手却报「已自动重启」，用户会一直等一个不会来的后端
  ok(String(q[0].text).includes('已自动重启'), '致命异常那条：确实拉起来了，就说已自动重启');
  ok(String(q[1].text).includes('已停止自动重拉'), '配置错那条：明明已停手，绝不许照旧报「已自动重启」');
  ok(String(q[1].text).includes('配置错误'), '告警里带上人话档位，用户不用去查码表');

  // ⑧ 配置错只拉一次；且每一条 exit≠0 都对得上一个取证目录（验收「14 天内一一对应」的机器化表达）
  const supLog = readFileSync(path.join(logsDir, 'supervisor.log'), 'utf8');
  const spawns = (supLog.match(/spawn: node/g) || []).length;
  ok(spawns === 3, `78 之后绝不再拉起（实测 spawn ${spawns} 次）`);
  ok(supLog.lastIndexOf('spawn: node') < supLog.indexOf('exit=78'), '最后一次拉起必须在 exit=78 之前');
  const ends = (supLog.match(/backend run ended after \d+s \(exit=(\d+)\)/g) || []).filter((l) => !/\(exit=0\)/.test(l));
  const archived = (supLog.match(/已归档崩溃现场：/g) || []).length;
  ok(ends.length === archived && archived === 3, `每一次 exit≠0 都有一份取证目录（退出 ${ends.length} 次 · 归档 ${archived} 份）`);
  if (process.platform === 'win32') {
    ok(supLog.includes('未能注册小转储（已按环境变量关闭）'), '注册小转储被关掉时只记一行、绝不阻断启动');
  } else {
    // 小转储只有 Windows 有。别的系统上日志不提它，启动照走（上面三次拉起已核对）
    ok(!supLog.includes('小转储') && supLog.includes('supervisor 父进程='), 'macOS / Linux 没有小转储，日志绝不报「未能注册」，启动照常往下走');
  }
  ok(supLog.includes('已收入 1 份致命错误报告'), '报告搬移要如实报数');
  ok(existsSync(path.join(diagDir, 'dumps')), '转储目录照建（与注册成功与否无关）');

  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); await teardown(); process.exit(1); }
  await teardown();
  process.exit(0);
} catch (e) {
  console.error('环境失败：', e);
  await teardown();
  process.exit(2);
}
