/**
 * T92 · 验证结果的机器留档：计数 reporter 真跑一趟看数字，verify 报告真跑一趟看 schema。
 * 全部行为断言——没有一条是「源码里含某串字」。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copyDirSync } from '../../src/core/copy-dir.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const tmpDirs: string[] = [];

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 清不掉临时目录不影响判定 */ }
  }
});

/**
 * 给子进程的环境：**必须**摘掉 NODE_TEST_CONTEXT。
 * 本文件自己就跑在 node 的测试运行器里，这个变量会被子进程继承，于是子进程里的 `--test`
 * 认为「已经在测试上下文里」，打一行 “run() is being called recursively” 就**一条用例都不跑**，
 * 计数自然是空的。这不是被测代码的问题，是测试自己要先把上下文摘干净。
 */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function replaceVerifySpawn(source: string): string {
  const injection = "import { spawnSync } from 'node:child_process';";
  if (!source.includes(injection)) throw new Error('隔离副本必须注入到真正的子进程调用点');
  return source.replace(injection, 'const spawnSync = globalThis.__verifySpawnSync;');
}

test('T92 留档 1：计数 reporter 真跑一趟——数字对得上，且 spec 的实时输出一个字没少', () => {
  const dir = tmp('owl counts-');
  const fixture = path.join(dir, 'sample.test.ts');
  // 两过一跳过：跳过的那条算进 total 不算进 pass，这正是「1941/1942」的由来，钉住它。
  fs.writeFileSync(fixture, [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('a', () => { assert.equal(1, 1); });",
    "test('b', () => { assert.equal(2, 2); });",
    "test('c', { skip: true }, () => { assert.equal(3, 4); });",
    '',
  ].join('\n'), 'utf8');
  const out = path.join(dir, 'counts.json');
  const reporter = pathToFileURL(path.join(root, 'scripts', 'test-count-reporter.mjs')).href;
  const r = spawnSync(process.execPath, [
    '--import', 'tsx', '--test',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    `--test-reporter=${reporter}`, '--test-reporter-destination=stdout',
    fixture,
  ], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true, env: childEnv({ OWL_COUNTS_OUT: out }), timeout: 300_000 });

  assert.equal(r.status, 0, `样例套件本身必须绿：\n${r.stdout}${r.stderr}`);
  assert.ok(fs.existsSync(out), `计数 json 必须落盘（目录里现有：${fs.readdirSync(dir).join('、')}）\n${r.stdout}${r.stderr}`);
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(j.total, 3, 'total＝这一趟发现的条数');
  assert.equal(j.pass, 2, 'pass＝真跑过且通过的条数（跳过的不算通过）');
  assert.equal(j.skipped, 1);
  assert.equal(j.failed, 0);
  assert.equal(j.partial, undefined, '拿到总 summary 时不许标 partial');
  // 「不砍实时输出」不是口号：spec 的逐条输出必须仍然出现在 stdout 上。
  assert.match(r.stdout, /tests 3/, 'spec reporter 的汇总必须照旧进 stdout');
  assert.match(r.stdout, /\bpass 2\b/);
});

test('T92 留档 2：verify 报告里必须有 counts 三段，且开跑前真把上一趟的计数文件清了', () => {
  // 拿真 verify.mjs 在一个隔离的空壳根上跑一档：它的子命令会失败，但报告照样落盘
  //（失败也写＝T61 的既有纪律），我们要的就是那份报告的形状。
  const vroot = tmp('owl-verify-root-');
  // 整个 scripts/ 一起拷，不是只拷 verify.mjs：它会 import 同目录的兄弟模块，
  // 而「有哪几个兄弟」是随时会变的（本条就曾因为别处给 verify.mjs 新加了一个 import 而红）。
  // 列清单＝把今天的依赖抄一遍，明天再加一个又得回来补；整目录拷是**不用维护**的那种写法。
  copyDirSync(path.join(root, 'scripts'), path.join(vroot, 'scripts'));

  // ── 分母修正（2026-09-07 复核点名）──
  // 旧版这条断言跑在一个**压根没有陈旧计数文件**的空壳根上，于是「绝不拿上一次的数字顶上」
  // 量不到它要量的东西（把 verify.mjs 里 clearCountsFiles() 整条删掉，它照样绿）。
  // 现在真预置一份 2020 年的计数：这一档只量**清理**这道防线（跑完那份文件必须已经不在了）；
  // 「清不掉时靠 generatedAt 判新鲜」是另一道防线，由留档 3／留档 4 拿真数据直接量。
  const qa = path.join(vroot, 'qa_reports');
  fs.mkdirSync(qa, { recursive: true });
  const staleFile = path.join(qa, '_counts-backend.json');
  fs.writeFileSync(staleFile, JSON.stringify({
    generatedAt: '2020-01-01T00:00:00.000Z', pass: 1234, total: 1234, passCountsSkipped: false,
  }), 'utf8');

  const r = spawnSync(process.execPath, ['scripts/verify.mjs', '--suite', 'types'], { cwd: vroot, encoding: 'utf8', shell: false, windowsHide: true, timeout: 300_000 });
  assert.notEqual(r.status, 0, '空壳根上类型检查必然失败——这正是「失败也要落盘」那条路');
  assert.ok(!fs.existsSync(staleFile), '开跑前必须把上一趟的计数文件清掉（这一条量的就是那道清理）');

  const files = fs.existsSync(qa) ? fs.readdirSync(qa).filter((f) => /^verify-.*\.json$/.test(f)) : [];
  assert.equal(files.length, 1, `失败跑也必须留下一份结果 json：\n${r.stdout}${r.stderr}`);
  const j = JSON.parse(fs.readFileSync(path.join(qa, files[0]), 'utf8'));
  assert.equal(j.status, 'failed');
  assert.ok(Object.prototype.hasOwnProperty.call(j, 'counts'), '报告 schema 必须带 counts 键（后续重构别顺手删了）');
  for (const face of ['backend', 'engine', 'frontend']) {
    assert.ok(Object.prototype.hasOwnProperty.call(j.counts, face), `counts 必须有 ${face} 这一格`);
    assert.equal(j.counts[face], null, '这一档没跑到的面必须如实留 null，绝不拿上一次的数字顶上');
  }
});
// ── 三、机器计数的新鲜度/完整度判据（判据是纯函数，所以能直接喂输入，不必绕一大圈）──
const vcUrl = new URL('../../../../scripts/verify-counts.mjs', import.meta.url).href;
const vc: any = await import(vcUrl);

test('T92 留档 3：judgeCounts 逐档——上一趟留下的数字一律留白，绝不当本次结果', () => {
  const started = Date.parse('2026-09-07T10:00:00.000Z');
  const ok = { generatedAt: '2026-09-07T10:00:01.000Z', pass: 1942, total: 1942 };
  assert.equal(vc.judgeCounts(ok, started).value, ok, '本次开跑之后生成的才算数');
  assert.equal(vc.judgeCounts(ok, started).why, 'fresh');

  // 这一条就是复核点名「分母选错」的那件事：陈旧计数必须被判出来。
  const stale = { generatedAt: '2020-01-01T00:00:00.000Z', pass: 1234, total: 1234 };
  assert.equal(vc.judgeCounts(stale, started).value, null, '2020 年那份绝不许顶上');
  assert.equal(vc.judgeCounts(stale, started).why, 'stale');

  // 边界：正好等于开跑时刻算新鲜（clearCountsFiles 之后紧接着落盘的那一份不许被误杀）
  assert.equal(vc.judgeCounts({ ...ok, generatedAt: '2026-09-07T10:00:00.000Z' }, started).why, 'fresh');

  // 没时间戳 / 时间戳读不出来 → 同样留白（宁可留白也不报一个可能是假的数）
  assert.equal(vc.judgeCounts({ pass: 1, total: 1 }, started).why, 'no-timestamp');
  assert.equal(vc.judgeCounts({ generatedAt: '前天', pass: 1, total: 1 }, started).why, 'no-timestamp');
  // 没数 / 读不出来
  assert.equal(vc.judgeCounts({ generatedAt: ok.generatedAt, pass: '1942' }, started).why, 'no-numbers');
  assert.equal(vc.judgeCounts(null, started).why, 'unreadable');
  // partial 的数字**照收**（数据只增不减），但要带着标记走，由下游决定怎么用
  const part = { ...ok, partial: true };
  assert.equal(vc.judgeCounts(part, started).value, part);
  assert.equal(vc.judgeCounts(part, started).why, 'partial');
});

test('T92 留档 4：陈旧计数文件真躺在盘上时——readCountsFiles 必须留白，并说清为什么', () => {
  // 这一条的分母是**真文件**：真写一份 2020 年的计数到盘上，真用 node:fs 读回来。
  // 复核点名的旧毛病正是「分母里根本没有陈旧文件」，所以换个环境就量不到。
  const dir = tmp('owl-counts-stale-');
  const started = Date.parse('2026-09-07T10:00:00.000Z');
  const fileOf = (face: string) => path.join(dir, `_counts-${face}.json`);
  fs.writeFileSync(fileOf('backend'), JSON.stringify({ generatedAt: '2020-01-01T00:00:00.000Z', pass: 1234, total: 1234 }), 'utf8');
  fs.writeFileSync(fileOf('engine'), JSON.stringify({ generatedAt: '2026-09-07T10:05:00.000Z', pass: 5959, total: 5959 }), 'utf8');
  fs.writeFileSync(fileOf('frontend'), JSON.stringify({ generatedAt: '2026-09-07T10:06:00.000Z', pass: 100, total: 100, partial: true }), 'utf8');

  const { counts, notes } = vc.readCountsFiles(fileOf, ['backend', 'engine', 'frontend'], started, fs);
  assert.equal(counts.backend, null, '2020 年那份陈旧计数绝不许顶上');
  assert.equal(counts.engine.total, 5959, '本次真跑出来的那一面照收');
  assert.equal(counts.frontend.partial, true, '残缺的照收（数据只增不减），但标记要原样带着走');
  assert.equal(counts.frontend.pass, 100);
  assert.equal(notes.length, 2, '陈旧与残缺各要说一句；「压根没跑这个面」才是不值得刷屏的那一档');
  assert.match(notes.join('\n'), /backend[^\n]*上一趟/);
  assert.match(notes.join('\n'), /frontend[^\n]*没跑完/);

  // 反面：这一面压根没有计数文件时，如实留 null 且**不刷**那一行（最常见的一档不该刷屏）
  const empty = vc.readCountsFiles(() => path.join(dir, '_counts-nope.json'), ['backend'], started, fs);
  assert.equal(empty.counts.backend, null);
  assert.equal(empty.notes.length, 0);
});

test('P1-25-B verify 状态聚合：skipped 只能记未验，failed 优先于 unverified', () => {
  assert.equal(vc.verificationStatus([]), 'passed');
  assert.equal(vc.verificationStatus([{ status: 'passed' }]), 'passed');
  assert.equal(vc.verificationStatus([{ status: 'passed' }, { status: 'skipped' }]), 'unverified');
  assert.equal(vc.verificationStatus([{ status: 'skipped' }, { status: 'failed' }]), 'failed');
});

test('P1-25-B verify 编排：启动链原有 SKIP 行进入报告后，整体验收不得声称全部通过', () => {
  const vroot = tmp('owl-verify-skip-');
  copyDirSync(path.join(root, 'scripts'), path.join(vroot, 'scripts'));
  const verifyFile = path.join(vroot, 'scripts', 'verify.mjs');
  fs.writeFileSync(verifyFile, replaceVerifySpawn(fs.readFileSync(verifyFile, 'utf8')), 'utf8');
  const hook = path.join(vroot, 'fake-child.mjs');
  fs.writeFileSync(hook, [
    'globalThis.__verifySpawnSync = (_cmd, args) => {',
    "  const skip = (args || []).some((x) => String(x).includes('startup-check.mjs'));",
    "  const text = skip ? '[startup-check] SKIP：隔离环境未安装态\\n' : '';",
    '  return { status: 0, signal: null, stdout: text, stderr: text, pid: 12345 };',
    '};',
    '',
  ].join('\n'), 'utf8');
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, 'scripts/verify.mjs', '--suite', 'required'], {
    cwd: vroot,
    encoding: 'utf8',
    timeout: 120_000,
    env: childEnv({
      HOME: vroot,
      USERPROFILE: vroot,
      OWLAGENT_APP_DATA: path.join(vroot, 'data'),
    }),
  });
  assert.equal(r.status, 0, `隔离的未验场景不应被误报为检查失败：\n${r.stdout}\n${r.stderr}`);
  const files = fs.readdirSync(path.join(vroot, 'qa_reports')).filter((name) => /^verify-.*\.json$/.test(name));
  assert.equal(files.length, 1);
  const report = JSON.parse(fs.readFileSync(path.join(vroot, 'qa_reports', files[0]), 'utf8'));
  assert.equal(report.status, 'unverified');
  const startup = report.suites.find((row: { label: string }) => row.label === '启动链断言');
  assert.equal(startup?.status, 'skipped');
  assert.ok(report.suites.length > 5, '必须真走完编排，不能拿空套件冒充验证');
  assert.ok(!String(r.stdout).includes('全部通过'), String(r.stdout).slice(-2500));
});

test('P1-25-B SKIP 标记同时认 startup 原契约和通用 verify-skip', () => {
  assert.ok(vc.SKIP_MARKER_RE.test('[startup-check] SKIP：未安装态\n'));
  assert.ok(vc.SKIP_MARKER_RE.test('[engine-lint] [verify-skip] SKIP（本环境跑不了 ruff）\n'));
  assert.ok(vc.SKIP_MARKER_RE.test('前一行\n[verify-skip] 任意工具未验\n'));
  assert.ok(!vc.SKIP_MARKER_RE.test('[engine-lint] 引擎静态检查通过（致命档）\n'));
});

test('P1-25-B verify 编排：engine-lint 缺 ruff 的通用 SKIP 必须聚合 unverified', () => {
  const vroot = tmp('owl-verify-engine-skip-');
  copyDirSync(path.join(root, 'scripts'), path.join(vroot, 'scripts'));
  const verifyFile = path.join(vroot, 'scripts', 'verify.mjs');
  fs.writeFileSync(verifyFile, replaceVerifySpawn(fs.readFileSync(verifyFile, 'utf8')), 'utf8');
  const hook = path.join(vroot, 'fake-child.mjs');
  fs.writeFileSync(hook, [
    'globalThis.__verifySpawnSync = (_cmd, args) => {',
    "  const skip = (args || []).some((x) => String(x).includes('engine-lint.mjs'));",
    "  const text = skip ? '[engine-lint] [verify-skip] SKIP（隔离环境没有 ruff）\\n' : '';",
    '  return { status: 0, signal: null, stdout: text, stderr: text, pid: 12345 };',
    '};',
    '',
  ].join('\n'), 'utf8');
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, 'scripts/verify.mjs', '--suite', 'types'], {
    cwd: vroot,
    encoding: 'utf8',
    timeout: 120_000,
    env: childEnv({
      HOME: vroot,
      USERPROFILE: vroot,
      OWLAGENT_APP_DATA: path.join(vroot, 'data'),
    }),
  });
  assert.equal(r.status, 0, `SKIP 不是硬失败：\n${r.stdout}\n${r.stderr}`);
  const files = fs.readdirSync(path.join(vroot, 'qa_reports')).filter((name) => /^verify-.*\.json$/.test(name));
  assert.equal(files.length, 1);
  const report = JSON.parse(fs.readFileSync(path.join(vroot, 'qa_reports', files[0]), 'utf8'));
  assert.equal(report.status, 'unverified');
  const lint = report.suites.find((row: { label: string }) => row.label === '引擎静态检查（致命档）');
  assert.equal(lint?.status, 'skipped');
  assert.ok(!String(r.stdout).includes('全部通过'), String(r.stdout).slice(-2500));
});

test('P1-25-B 隔离启动链环境只进入 startup-check，不污染其它测试', async () => {
  const { startupCheckEnvironment } = await import('../../../../scripts/verify-startup-env.mjs');
  const data = tmp('owl-startup-scope-');
  const task = 'OwlAgentWatchdogTestScoped';
  const port = '61351';
  fs.writeFileSync(path.join(data, 'supervisor.lock'), JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
  const ordinary = childEnv({
    OWLAGENT_APP_DATA: 'not-startup',
    OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentWatchdog',
    OWLAGENT_PORT: '8787',
    OWLAGENT_VERIFY_STARTUP_TASK_NAME: task,
    OWLAGENT_VERIFY_APP_DATA: data,
    OWLAGENT_VERIFY_PORT: port,
    OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
    OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
    OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
    OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
  });
  const isolated = startupCheckEnvironment(ordinary);
  assert.equal(ordinary.OWLAGENT_AUTOSTART_TASK_NAME, 'OwlAgentWatchdog');
  assert.equal(ordinary.OWLAGENT_APP_DATA, 'not-startup');
  assert.equal(ordinary.OWLAGENT_PORT, '8787');
  assert.equal(isolated.OWLAGENT_AUTOSTART_TASK_NAME, task);
  assert.equal(isolated.OWLAGENT_APP_DATA, data);
  assert.equal(isolated.OWLAGENT_PORT, port);
  assert.equal(isolated.OWLAGENT_VERIFY_STARTUP_TASK_NAME, undefined);
  assert.equal(isolated.OWLAGENT_VERIFY_APP_DATA, undefined);
  assert.equal(isolated.OWLAGENT_VERIFY_PORT, undefined);

  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'startup-check.mjs'), '--dry'], {
    cwd: root,
    encoding: 'utf8',
    env: isolated,
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `隔离启动检查必须真实通过：\n${r.stdout}${r.stderr}`);
  const result = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)!);
  assert.equal(result.facts.autostart.taskName, task);
  assert.equal(result.facts.probe.port, port);
  assert.equal(result.pass, 4);
  assert.equal(result.dataPass, 2);
});
