// P9（2026-09-07）· 冒烟脚本共用收尾件 `_smoke-teardown.mjs` 的**行为**测试。
//
// 它替掉的是 regression-packaging.test.ts 里两条读源码的写法闸：
//   assert.ok(/process\.kill\(c\.pid\)/.test(helper), '兜底钩子必须按 pid 发信号（绝不碰 ChildProcess 句柄）')
//   assert.ok(!/process\.on\('exit'[\s\S]{0,400}?c\.kill\(\)/.test(helper), '共用件的退出钩子里也绝不许出现 c.kill()')
// 那两条钉的是「共用件的源码里有没有那串字」。真正要保的是**行为**：退出码原样带出、子进程被真收掉、
// 临时目录被删掉，而且**兜底路径不许崩在退出上**——原始缺陷正是「断言全过、进程却以 0xC0000409 崩掉」
// （Windows 上在 libuv 已开始拆台的时刻碰 ChildProcess 句柄，撞 uv 断言 src\win\async.c:76）。
// 下面三条各起一个真的 node 子进程、真调 finishSmoke / registerSmokeCleanup，看真的退出码与真的残留。
//
// 两条样本的**分辨力**是分开设计的（实测踩过坑，写在这里免得下一个人照抄错的那种）：
//   · 正常路（finishSmoke）：孙进程**不 detach**（真实冒烟脚本就是这么起的）。本机实测，harness 一退
//     孙进程就跟着没了——所以「孙进程死没死」在这条路上**没有分辨力**（收尾件改坏了它照样死）。
//     这条改看 harness 自己在退出钩子里记下的 { killed, exitCode, signalCode }：finishSmoke 只有真的
//     kill 过、并且真的**等到**子进程收尾，killed 才会是 true、exitCode/signalCode 才会有一个落定。
//   · 兜底路（registerSmokeCleanup）：孙进程 **detach**，它不会跟着 harness 走——只有兜底钩子真的按 pid
//     发了信号它才会死，所以「死没死」在这条路上才有分辨力。
//     （detach 不能用在正常路上：detach + unref 之后事件循环空了，finishSmoke 的 await 会撞上
//       Node 的「顶层 await 未落定」退出码 13——那验的就不是收尾件了。）
//
// 已知这三条**验不到**的（如实写，不是「除此之外都覆盖了」）：
//   · 0xC0000409 是 Windows 特有的崩法，别的系统上只能验到「退出码对、没残留」，验不到那条 uv 断言本身。
//     所以对退出码是**逐值**断言（不是「非 0 即可」）：真在 Windows 上回潮时这里会看到 3221226505。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const helperUrl = new URL('../_smoke-teardown.mjs', import.meta.url).href;
const NODE_CRASH_ON_EXIT = 3221226505; // 0xC0000409：本条测试要防的那种「干完活之后崩在退出」

type Harness = { code: number; pid: number; work: string; stderr: string; childState: { killed?: boolean; exitCode?: number | null; signalCode?: string | null } | null };

/** 起一个真的 harness 子进程跑给定脚本；返回退出码、孙进程 pid、以及 harness 退出时记下的子进程状态。 */
function runHarness(body: string, opts: { detached?: boolean } = {}): Harness {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'p9-smoke-'));
  const pidFile = path.join(work, 'grandchild.pid');
  const stateFile = path.join(work, 'child-state.json');
  const victimDir = path.join(work, 'victim'); // 收尾件要删掉的临时目录
  fs.mkdirSync(victimDir);
  fs.writeFileSync(path.join(victimDir, 'leftover.txt'), 'x');
  const script = path.join(work, 'harness.mjs');
  // 只有测试 finally 才删 work（早于此时只会删 victim）。收尾失效时夹具自行结束，不向旧 PID 补发信号。
  const worker = "const fs = require('node:fs'); setInterval(() => { if (!fs.existsSync(process.argv[1])) process.exit(0); }, 250);";
  fs.writeFileSync(script, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    `const { finishSmoke, registerSmokeCleanup } = await import(${JSON.stringify(helperUrl)});`,
    // 断言期间 work 一直存在，孙进程只能被收尾件收掉。
    `const child = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}, ${JSON.stringify(work)}], { stdio: 'ignore'${opts.detached ? ', detached: true' : ''} });`,
    ...(opts.detached ? ['child.unref();'] : []),
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    // 最后一刻记下子进程状态：finishSmoke 结尾就是 process.exit(code)，这个钩子跑在它之后，
    // 记下的就是「收尾件干完活之后」的真实状态。
    `process.on('exit', () => { try { fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ killed: child.killed, exitCode: child.exitCode, signalCode: child.signalCode })); } catch {} });`,
    `const VICTIM = ${JSON.stringify(victimDir)};`,
    body,
  ].join('\n'));
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', cwd: testDir, timeout: 30_000 });
  let childState: Harness['childState'] = null;
  try { childState = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Harness['childState']; } catch { childState = null; }
  return { code: r.status ?? -1, pid: Number(fs.readFileSync(pidFile, 'utf8')), work, stderr: r.stderr || '', childState };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** 收进程是异步的：最多等 3 秒。 */
async function waitDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
function cleanup(h: Harness): void {
  fs.rmSync(h.work, { recursive: true, force: true });
}

test('finishSmoke 正常收尾：退出码原样带出、子进程真被 kill 且真被等到收尾、临时目录真被删（不崩在退出上）', () => {
  const h = runHarness('await finishSmoke(0, child, VICTIM);');
  try {
    assert.strictEqual(h.code, 0, `正常收尾必须原样退 0（实得 ${h.code}${h.code === NODE_CRASH_ON_EXIT ? '＝0xC0000409，正是这条要防的「干完活之后崩在退出」' : ''}）`);
    assert.strictEqual(h.childState?.killed, true, 'finishSmoke 必须真的 kill 过子进程（不是让它自生自灭）');
    // 「真收尾了」＝拿到退出码**或**信号码：Windows 上 kill() 走 TerminateProcess，
    // Node 报的是 signalCode='SIGTERM' 而 exitCode 仍是 null——只断 exitCode 会在 Windows 上恒红。
    // 判据与 finishSmoke 自己用的那条（c.exitCode !== null || c.signalCode）对齐。
    const settled = h.childState?.exitCode !== null || !!h.childState?.signalCode;
    assert.strictEqual(settled, true, `finishSmoke 必须**等到**子进程真收尾才退（这一步就是当年撞 uv 断言的那一步，绝不能省）；实得 ${JSON.stringify(h.childState)}`);
    assert.strictEqual(fs.existsSync(path.join(h.work, 'victim')), false, '临时目录必须真被删（否则每跑一次冒烟留一堆）');
  } finally { cleanup(h); }
});

test('finishSmoke 失败码同样原样带出（冒烟红了就得红，不许被收尾吞成 0）', () => {
  const h = runHarness('await finishSmoke(3, child, VICTIM);');
  try {
    assert.strictEqual(h.code, 3, '给什么码就退什么码');
    assert.strictEqual(h.childState?.killed, true, '失败路同样要把子进程收干净');
    assert.strictEqual(fs.existsSync(path.join(h.work, 'victim')), false, '失败路同样要删临时目录');
  } finally { cleanup(h); }
});

test('registerSmokeCleanup 兜底：异常路径带走脚本时也不留僵进程/临时目录，退出码是那个真错误、不是 0xC0000409', async () => {
  // 这条的孙进程 detach：只有兜底钩子真按 pid 发了信号它才会死（不 detach 的话它跟着 harness 一起没，
  // 钩子被改坏也照样「死了」＝样本没有分辨力）。
  const h = runHarness(['registerSmokeCleanup(child, VICTIM);', "throw new Error('冒烟中途挂了');"].join('\n'), { detached: true });
  try {
    assert.strictEqual(h.code, 1, `未捕获异常应退 1（实得 ${h.code}${h.code === NODE_CRASH_ON_EXIT ? '＝0xC0000409：兜底钩子又去碰 ChildProcess 句柄了' : ''}）`);
    assert.ok(h.stderr.includes('冒烟中途挂了'), '真错误要如实冒出来（不是被收尾件吞掉）');
    assert.strictEqual(await waitDead(h.pid), true, '兜底钩子必须把子进程收掉');
    assert.strictEqual(fs.existsSync(path.join(h.work, 'victim')), false, '兜底钩子必须把临时目录删掉');
  } finally { cleanup(h); }
});

test('#7 纪律钉：全仓 e2e/headless 脚本的 exit 钩里绝不许碰 ChildProcess 句柄（只许 process.kill(pid) 发信号）', () => {
  // 2026-09-13 扩面收口：exit 钩里 child.kill()＝libuv 拆台时刻动句柄＝0xC0000409（五支客户冒烟 9/05 栽过、
  // 六个 e2e 文件 9/13 同病换到共用件）。这条扫住全仓，谁再手写同款当场红。
  // 只盯「process.on/once('exit', …」往后 400 字符窗口里的 .kill(（句柄杀）；process.kill(pid) 是按 pid 发信号，放行。
  const dir = path.dirname(testDir); // test/
  const files = fs.readdirSync(dir).filter((f) => /^(e2e|headless|_)?.+\.mjs$/.test(f) && !f.startsWith('_smoke-teardown'));
  const offenders: string[] = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/process\.(?:on|once)\('exit'/g)) {
      const win = src.slice(m.index, (m.index ?? 0) + 400);
      const bad = win.match(/(?<!process\.)\b\w+\.kill\(\)/);
      if (bad) offenders.push(`${f}: exit 钩窗口里出现 ${bad[0]}（只许 process.kill(pid) 按 pid 发信号）`);
    }
  }
  assert.deepEqual(offenders, [], 'exit 钩里的句柄杀回潮了：\n' + offenders.join('\n'));
});

// 在独立 Node 进程中观测兜底钩。模拟 PID 只记账，避免向测试机上的无关进程发信号。
function probeSmokeExit(setup: string, trigger = '') {
  const source = [
    "import { EventEmitter } from 'node:events';",
    "import { spawn } from 'node:child_process';",
    "import { writeSync } from 'node:fs';",
    "const sent = [], touched = []; let exiting = false;",
    "process.kill = pid => { sent.push(pid); return true; };",
    "process.once('exit', () => { exiting = true; });",
    'const child = (pid, state) => new Proxy(Object.assign(new EventEmitter(),',
    '  { pid, exitCode: null, signalCode: null }, state), {',
    '  get(target, key, receiver) {',
    '    if (exiting) touched.push(String(key));',
    '    return Reflect.get(target, key, receiver);',
    '  },',
    '});',
    'const { registerSmokeCleanup } = await import(' + JSON.stringify(helperUrl) + ');',
    setup,
    "process.once('exit', () => writeSync(1, JSON.stringify({ sent, touched })));",
    trigger,
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: testDir, encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  assert.ifError(r.error);
  assert.ok(r.stdout, r.stderr);
  const result = JSON.parse(r.stdout) as { sent: number[]; touched: string[] };
  assert.deepEqual(result.touched, [], '退出钩不再读取子进程对象，包括 PID 属性');
  return { code: r.status, stderr: r.stderr, sent: result.sent };
}

test('registerSmokeCleanup 静态登记只给仍在运行的子进程发一次信号', () => {
  const r = probeSmokeExit([
    'const a = child(101), b = child(102), running = child(103);',
    'registerSmokeCleanup([a, b, running, running, child(104, { exitCode: 0 }),',
    "  child(105, { signalCode: 'SIGTERM' }), child(0), child(-1), child(process.pid)], []);",
    "a.emit('exit', 0, null);",
    "b.emit('close', null, 'SIGTERM');",
  ].join('\n'));
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepEqual(r.sent, [103]);
});

test('registerSmokeCleanup 动态登记区分同 PID 的两代实例，迟到的 close 不撤销后一代', () => {
  const r = probeSmokeExit([
    'const track = registerSmokeCleanup([], []);',
    'const old = child(201), next = child(201);',
    "track(old); old.emit('exit', 0, null); track(next);",
    "old.emit('close', 0, null);",
  ].join('\n'), "throw new Error('模拟后续实例异常');");
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /模拟后续实例异常/);
  assert.deepEqual(r.sent, [201]);
});

test('调用方在子进程 exit 回调中立即退出，旧 PID 也应先撤销', () => {
  const r = probeSmokeExit([
    'const done = child(301);',
    "done.on('exit', () => process.exit(17));",
    'registerSmokeCleanup(done, []);',
  ].join('\n'), "done.emit('exit', 0, null);");
  assert.strictEqual(r.code, 17, r.stderr);
  assert.deepEqual(r.sent, []);
});

test('子进程启动失败没有 PID，兜底不得吞掉原始启动错误', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9-empty-'));
  try {
    const missing = JSON.stringify(path.join(root, 'missing-smoke-worker.exe'));
    const r = probeSmokeExit('const track = registerSmokeCleanup([], []); track(spawn(' + missing + '));');
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /ENOENT/);
    assert.deepEqual(r.sent, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
