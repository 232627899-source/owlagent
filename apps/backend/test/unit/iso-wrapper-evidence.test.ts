// 隔离启动器（test/_run-rpa-isolated.mjs）跑挂时留后端现场（2026-09-11·known-gaps 第 7 条）。
//   面板冒烟那次偶发：点开 RPA 面板那一刻隔离后端倒了，现场只有测试自己的 report.json——后端为什么没了一个字都查不到：
//   启动器起后端时把它的输出全丢了（stdio 'ignore'），收尾又把数据根（连同后端日志）整个删了。
//   这里用假后端（OWL_ISO_BACKEND_ENTRY）真跑启动器三种收场：测试途中后端倒了 / 后端没起来 / 顺利跑完。
//   系统临时目录整个换成沙盒（TEMP / TMP / TMPDIR），隔离根与失败现场都落在沙盒里，跑完连沙盒一起删。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WRAPPER = path.join(BACKEND_ROOT, 'test', '_run-rpa-isolated.mjs');
const FAKE = path.join(BACKEND_ROOT, 'test', 'unit', 'fixtures', 'iso-fake-backend.mjs');

function runWrapper(target: string, extraEnv: Record<string, string> = {}): { status: number | null; sandbox: string; out: string; ms: number } {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-isoev-'));
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, OWL_ISO_BACKEND_ENTRY: FAKE, ...extraEnv };
  delete env.OWL_TEST_ARTIFACTS;
  const t0 = Date.now();
  const run = (): ReturnType<typeof spawnSync> => spawnSync(process.execPath, [WRAPPER, target], { cwd: BACKEND_ROOT, env, encoding: 'utf8', timeout: 90_000 });
  let r = run();
  // 2026-10-22（真机复现）：这台机器上 node 子进程偶发被系统级硬杀（0xC0000409，连本测试用的极简包装器也中过），
  //   属环境问题、与包装器逻辑无关。撞到这一码就**有痕地重试一次**（打一行日志），绝不当成包装器行为。
  if (r.status === 3221226505) {
    console.log('  [iso-ev] 包装器进程被系统级硬杀（0xC0000409）——环境问题，重试一次');
    r = run();
  }
  return { status: r.status, sandbox, out: `${r.stdout || ''}${r.stderr || ''}`, ms: Date.now() - t0 };
}
const failDir = (sandbox: string, target: string): string => path.join(sandbox, 'owl-test-artifacts', target.replace(/\.mjs$/, '') + '-fail');
const leftoverIsoRoots = (sandbox: string): string[] => fs.readdirSync(sandbox).filter((n) => n.startsWith('owl-e2e-rpa-iso-'));
const rmSandbox = (p: string): void => fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

test('ISO-EV-1 测试途中隔离后端倒了：退出码照传，当场说「后端先没了」，后端的输出、日志、退出记录连同测试工件一起留下；隔离根照样清掉', { timeout: 120_000 }, () => {
  const target = 'unit/fixtures/iso-target-backend-dies.mjs';
  const { status, sandbox, out } = runWrapper(target);
  try {
    assert.equal(status, 1, out);
    assert.match(out, /隔离后端在测试收尾前就退出了（退出码 7/, '当场说清后端先没了——这多半就是失败原因');
    const keep = failDir(sandbox, target);
    assert.ok(fs.existsSync(path.join(keep, 'probe', 'report.json')), '测试自己的工件照旧留下');
    const ev = path.join(keep, '_iso-backend');
    const boot = fs.readFileSync(path.join(ev, 'backend-boot.out'), 'utf8');
    for (const line of ['[fake-backend] 起来了', 'stderr 这一行也要留下', '模拟半路倒下']) {
      assert.ok(boot.includes(line), `后端的标准输出与标准错误都要留下（缺「${line}」）：\n${boot}`);
    }
    assert.equal(fs.readFileSync(path.join(ev, 'logs', 'app-fake.log'), 'utf8').trim(), '假后端的日志行', '后端数据根里的日志目录要留下');
    const ex = JSON.parse(fs.readFileSync(path.join(ev, 'backend-exit.json'), 'utf8'));
    assert.equal(ex.backendExitedBeforeTestEnded, true);
    assert.equal(ex.backendExit.code, 7);
    assert.equal(ex.testExitCode, 1);
    assert.deepEqual(leftoverIsoRoots(sandbox), [], '隔离数据根照样整个清掉（现场已另存）');
  } finally {
    rmSandbox(sandbox);
  }
});

test('ISO-EV-2 隔离后端没起来（一起来就退出）：不再傻等 40 秒，立刻报「就绪前就退出了」并留下它的输出', { timeout: 120_000 }, () => {
  const target = 'unit/fixtures/iso-target-pass.mjs';
  const { status, sandbox, out, ms } = runWrapper(target, { FAKE_BACKEND_MODE: 'boot-fail' });
  try {
    assert.equal(status, 2, out);
    assert.ok(ms < 30_000, `后端已经退出就不许再等满 40 秒（实际 ${ms}ms）`);
    assert.match(out, /SERVER_NOT_READY（后端在就绪前就退出了：退出码 3/);
    const ev = path.join(failDir(sandbox, target), '_iso-backend');
    assert.ok(fs.readFileSync(path.join(ev, 'backend-boot.out'), 'utf8').includes('启动失败：这是假的'), '后端没起来的原因就在它的输出里，必须留下');
    const ex = JSON.parse(fs.readFileSync(path.join(ev, 'backend-exit.json'), 'utf8'));
    assert.equal(ex.backendExit.code, 3);
    assert.equal(ex.testExitCode, null, '被测脚本根本没轮到跑');
    assert.deepEqual(leftoverIsoRoots(sandbox), []);
  } finally {
    rmSandbox(sandbox);
  }
});

test('ISO-EV-3 顺利跑完：退出 0，不留任何失败现场，隔离根清掉', { timeout: 120_000 }, () => {
  const target = 'unit/fixtures/iso-target-pass.mjs';
  const { status, sandbox, out } = runWrapper(target);
  try {
    assert.equal(status, 0, out);
    assert.equal(fs.existsSync(path.join(sandbox, 'owl-test-artifacts')), false, '跑过了就不许留失败现场');
    assert.deepEqual(leftoverIsoRoots(sandbox), [], '隔离数据根（含后端还开着的输出文件）也要删干净');
  } finally {
    rmSandbox(sandbox);
  }
});

test('ISO-EV-4 竞态防线钉：取证前先等退出事件宽限（#7 假红不再重演）', () => {
  // 2026-09-13 verify-2243300e-0934 档真抓到：被测脚本先看见「后端没了」，而启动器的 'exit' 事件还没投递到
  // （V8 插桩把全机拖慢）→ 记录写成 serverExited=false、少了那行退出码 → EV-1 假红。修法是取证前先给
  // 事件 1.5 秒宽限（serverGone 与定时器竞速），记真值不记赛跑结果。这条把宽限钉死，删掉当场红。
  const src = fs.readFileSync(WRAPPER, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/async function keepBackendEvidence/.test(src), '取证必须异步化（要能等退出事件）');
  const flat = src.replace(/\s+/g, ' ');
  assert.ok(/Promise\.race\(\[serverGone, new Promise\(\(r\) => setTimeout\(r, 1500\)\)\]\)/.test(flat),
    '取证前必须有「serverGone 与 1.5 秒定时」的宽限竞速');
  assert.ok(/await keepBackendEvidence/.test(src), '两个调用点都必须真等（await）取证完成');
});
