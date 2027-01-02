/**
 * 门禁：T130 铁律 0 同款清扫——RPA 的「600 秒硬铡刀」换成「活性看门狗」。
 *
 * 病根（弱化）：原先 runRpaEngine 挂一把**固定 600 秒**的定时器，到点无条件 kill 并回一句「RPA 操作超时」——
 *   ① 12 步 × 每步 70 秒的**正常**流程（总 14 分钟）必被腰斩；② 已经跑完的步骤全丢（不落账、不通知、不审计），
 *   下次只能从头再来。这正是「把本来能做到的事换成做不到 + 一句提示」。
 * 终局：判据换成「连续 idleMs 一声不吭」——引擎吐一个字节就算还活着（步骤事件、心跳、日志、半行都算），
 *   与 chat/jobs.ts 的 NO_PROGRESS_MS 同一把尺；真判死时也走与手动停止**完全同一条**收尾路，
 *   把已跑完的步骤如实落账 → 落产物 → 发通知 → 记审计。
 *
 * 桩法（真跑·非模拟）：OWLAGENT_PYTHON 指向真 python，PYTHONPATH 指向临时目录里的 sitecustomize.py——
 *   解释器启动时先执行它，按脚本吐事件 / 装死，**根本走不到真引擎**。这样测的是 runRpaEngine 真实的
 *   子进程 + 管道 + 看门狗链路，而不是把被测逻辑重写一遍。
 */
import test from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mintJobWorkspace, resolveJobWorkspace, unregisterJobWorkspace } from '../../src/runtime/job-workspace.js';
import { renewFileLease } from '../../src/runtime/file-lease.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { raiseOperateStopFlag, operateStopFlagPath } from '../../src/core/operate-stop.js';
import { runRpaEngine } from '../../src/rpa/routes.js';
import {
  RPA_IDLE_MS, createIdleWatchdog, collectPartialSteps, abortedKind, finalizeAbortedRun,
  type RpaFinalizeDeps,
} from '../../src/rpa/run-finalize.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
// 引擎解释器的**唯一真源**（受控 venv > OWLAGENT_PYTHON > 全局默认名）。这里原本逐字抄了一份
// 同样的解析：venv 布局一变，收口过的那几处会跟着变、这里不会，桩就会静默挂在另一个解释器上。
// 用 URL 形态的动态 import 而不是静态 import，理由见 secret-shapes-parity.test.ts 同处注释。
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};
const PY = enginePythonExe(repoRoot);

/** 造一个「解释器一启动就照脚本演」的假引擎：返回临时目录，用完自己删。 */
function makeStub(pyBody: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t130-'));
  fs.writeFileSync(path.join(d, 'sitecustomize.py'), `import sys, time, json, os\n${pyBody}\n`, 'utf8');
  return d;
}
async function withStub<T>(pyBody: string, fn: () => Promise<T>): Promise<T> {
  const d = makeStub(pyBody);
  const oldPy = process.env.OWLAGENT_PYTHON;
  const oldPath = process.env.PYTHONPATH;
  process.env.OWLAGENT_PYTHON = PY;
  process.env.PYTHONPATH = d;
  try {
    return await fn();
  } finally {
    if (oldPy === undefined) delete process.env.OWLAGENT_PYTHON; else process.env.OWLAGENT_PYTHON = oldPy;
    if (oldPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = oldPath;
    fs.rmSync(d, { recursive: true, force: true });
  }
}

test('自动化执行中按原目录续期一次，不能新增写权限或在收尾后续期', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-run-permit-'));
  const owner = { username: 'test-user', workspaceKey: 'test-role', profileDir: 'test-profile' };
  const job = mintJobWorkspace(owner);
  const token = randomUUID();
  let key = '';
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests++;
    if (req.method !== 'POST' || req.url !== '/api/engine-internal/renew-files' ||
        req.headers['x-owlagent-internal'] !== token) return res.writeHead(403).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    key = data.key;
    const until = renewFileLease(data.job, key, (user, profile) =>
      user === owner.username && profile === owner.profileDir);
    if (!until) return res.writeHead(403).end();
    res.end(JSON.stringify({ expires_at: until }));
  });
  const body = [
    'sys.path.insert(0,os.getcwd())',
    'from owlagent_engine.capability_permit import apply_rpa_capability_permit',
    'from owlagent_engine.tooling import policy',
    'req=json.loads(sys.stdin.read())',
    'permit=apply_rpa_capability_permit(req)',
    'permit["expires_at"]=1',
    'root=os.environ["OWLAGENT_FS_ROOT"]',
    'inside=os.path.join(root,"file.txt")',
    'outside=os.path.join(root,"..","outside.txt")',
    'checks=[policy.check_path(a,p)[0] for a,p in [("read",inside),("read",inside),("read",outside),("write",inside)]]',
    'print(json.dumps({"type":"result","data":{"status":"succeeded","checks":checks}}),flush=True)',
    'os._exit(0)',
  ].join('\n');
  const names = ['OWLAGENT_INTERNAL_TOKEN', 'OWLAGENT_PORT', 'OWLAGENT_PUBLIC_MODE'];
  const saved = names.map(k => process.env[k]);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    process.env.OWLAGENT_INTERNAL_TOKEN = token;
    process.env.OWLAGENT_PORT = String(addr.port);
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    const result = await withStub(body, () => runRpaEngine('run', {
      id: 'check', job_id: job, capabilityPermit: {
        expires_at: Date.now() + 60_000, fs: { enabled: true, roots: [root], actions: ['read'] },
      },
    }, 10_000, undefined, undefined, owner.workspaceKey, root, owner));
    assert.deepEqual(result, { ok: true, data: { status: 'succeeded', checks: [true, true, false, false] } });
    assert.equal(requests, 1);
    assert.ok(key);
    assert.equal(resolveJobWorkspace(job), null);
    assert.equal(renewFileLease(job, key, () => true), undefined);
  } finally {
    server.close();
    names.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i];
    });
    unregisterJobWorkspace(job);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T130 长流程绝不被腰斩：每步都吐事件、总时长远超 idle，照样跑完拿到结果', async () => {
  // 12 步 × 每步 250ms ＝ 3 秒，idle 只给 900ms——「正在真干活」本身就是判据，绝不按总时长砍。
  const body = [
    'for i in range(12):',
    '    print(json.dumps({"type": "step", "step": {"id": "s%d" % i}}), flush=True)',
    '    time.sleep(0.25)',
    'print(json.dumps({"type": "result", "data": {"status": "succeeded", "steps": []}}), flush=True)',
    'os._exit(0)',
  ].join('\n');
  const r = await withStub(body, () => runRpaEngine('run', { id: 'x' }, 900));
  assert.equal(r.ok, true, '一直有进展的流程必须正常跑完（旧的固定铡刀会在总时长到点时腰斩它）');
  assert.equal(abortedKind(r.data), '', '正常跑完绝不该被标成停止/中断');
  assert.equal((r.data as { status?: string }).status, 'succeeded');
});

test('T130 真挂死才判死：吐了 3 步后彻底静默 → __timeout 且已跑完的 3 步一个不丢', async () => {
  const body = [
    'for i in range(3):',
    '    print(json.dumps({"type": "step", "step": {"id": "s%d" % i}}), flush=True)',
    'time.sleep(60)',   // 装死：一个字节都不吐
    'os._exit(0)',
  ].join('\n');
  const r = await withStub(body, () => runRpaEngine('run', { id: 'x' }, 700));
  assert.equal(r.ok, true, '判死也要给结构化结果，绝不再回一句「RPA 操作超时」把账吞掉');
  assert.equal(abortedKind(r.data), 'timeout');
  const steps = (r.data as { steps?: unknown[] }).steps || [];
  assert.equal(steps.length, 3, '已经跑完的步骤必须原样带回来（丢了就只能从头再跑＝弱化）');
  assert.deepEqual(steps[0], { id: 's0' });
});

test('冷启动耗时超过短的步骤超时时间，首步后仍按真实静默时间判定', async () => {
  const body = [
    'time.sleep(0.75)',
    'print(json.dumps({"type": "step", "step": {"id": "cold"}}), flush=True)',
    'time.sleep(60)',
  ].join('\n');
  const result = await withStub(body, () => runRpaEngine('run', { id: 'cold' }, 350));
  assert.equal(abortedKind(result.data), 'timeout');
  assert.deepEqual((result.data as { steps?: unknown[] }).steps, [{ id: 'cold' }]);
});

test('结果已完整返回但子进程收尾卡住，不把已完成的操作误报为超时', async () => {
  const body = [
    'print(json.dumps({"type": "result", "data": {"status": "succeeded"}}), flush=True)',
    'time.sleep(60)',
  ].join('\n');
  const result = await withStub(body, () => runRpaEngine('run', { id: 'complete' }, 700));
  assert.deepEqual(result, { ok: true, data: { status: 'succeeded' } });
});

test('T130 心跳算活性：只吐 heartbeat 不吐步骤，也绝不被当成卡死', async () => {
  // RPA 回放期间引擎已注入 set_task_event，长工具执行期每 30 秒一条 heartbeat——这条钉死后端认这个判据。
  // 阈值 2 秒、心跳持续约 3.6 秒（2026-09-18）：原先 700ms——全量并发时真 Python 解释器光启动就可能超过 700ms，
  //   第一条心跳还没吐出来就被判死（连着两趟全量红、单跑 3/3 绿）。判据不变：心跳持续时长仍明显超过阈值，
  //   心跳若不算活性，照样会在 2 秒被判死——这条的鉴别力一点没丢，只是不再把「启动慢」当「卡死」。
  const body = [
    'for i in range(12):',
    '    print(json.dumps({"type": "heartbeat", "tool": "generate_image", "elapsedMs": i * 300}), flush=True)',
    '    time.sleep(0.3)',
    'print(json.dumps({"type": "result", "data": {"status": "succeeded"}}), flush=True)',
    'os._exit(0)',
  ].join('\n');
  const r = await withStub(body, () => runRpaEngine('run', { id: 'x' }, 2000));
  assert.equal(r.ok, true, '只吐心跳的长步（批量出图）必须被认作"正在真干活"');
  assert.equal(abortedKind(r.data), '', '有心跳就绝不判死');
});

test('T130 结果行不再取"最后一行"：心跳排在 result 之后也照样解析得出来', async () => {
  const body = [
    'print(json.dumps({"type": "result", "data": {"status": "succeeded", "steps": []}}), flush=True)',
    'print(json.dumps({"type": "heartbeat", "tool": "tail"}), flush=True)',
    'os._exit(0)',
  ].join('\n');
  const r = await withStub(body, () => runRpaEngine('run', { id: 'x' }, 3000));
  assert.equal(r.ok, true, '从后往前找 result/error 行——取最后一行会被尾随心跳脏读成失败');
  assert.equal((r.data as { status?: string }).status, 'succeeded');
});

test('T130 看门狗纯件：有动静就不响、停了就响、stop 之后永不响', async () => {
  let fired = 0;
  const w = createIdleWatchdog(300, () => { fired += 1; });
  for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 120)); w.touch(); } // 600ms 内一直有动静
  assert.equal(fired, 0, '持续有动静期间绝不判死（这正是"正常长流程被腰斩"的根治点）');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(fired, 1, '连续静默超过阈值才判死，且只判一次');
  w.stop();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fired, 1, 'stop 之后绝不再响（子进程已收尾还响＝重复记账）');
});

test('T130 阈值与对话链同一把尺：默认 15 分钟、可用环境变量调', () => {
  assert.equal(RPA_IDLE_MS, Number(process.env.OWLAGENT_RPA_IDLE_MS) || 15 * 60_000,
    'RPA 的无进展阈值必须与 chat/jobs.ts 的 NO_PROGRESS_MS 同口径，绝不另立一套');
});

test('T130 收拢已跑完的步骤：只认 step 事件，心跳与非 JSON 行一概不当步骤', () => {
  const out = [
    '{"type":"step","step":{"id":"a"}}',
    '{"type":"heartbeat","tool":"t"}',
    '引擎的一行普通日志（不是 JSON）',
    '{"type":"step_start","step":{"id":"b"}}',   // 只是"开始跑"，还没跑完，不算账
    '{"type":"step","step":{"id":"c"}}',
    '',
  ].join('\n');
  assert.deepEqual(collectPartialSteps(out), [{ id: 'a' }, { id: 'c' }]);
});

test('T130 非正常收尾唯一真源：四件事顺序钉死、终态与错因如实', async () => {
  const calls: string[] = [];
  let recorded: Record<string, unknown> | undefined;
  const deps: RpaFinalizeDeps = {
    record: async (r) => { calls.push('record'); recorded = r; return { ok: true }; },
    persist: async (r) => { calls.push('persist'); return { ...r, files: [] }; },
    notify: async () => { calls.push('notify'); return { sent: true }; },
    annotate: (r) => { calls.push('annotate'); return r; },
    audit: () => { calls.push('audit'); },
  };
  const run2 = await finalizeAbortedRun('timeout', 'flow-1', { startedAt: 111, steps: [{ id: 'a' }] }, deps);
  // 顺序不能变：先落账（产物才有账可挂）→ 落产物（通知里才读得到下载链接）→ 通知 → 标注 → 审计
  assert.deepEqual(calls, ['record', 'persist', 'notify', 'annotate', 'audit']);
  assert.equal(recorded?.status, 'timeout', '终态如实是 timeout，绝不被写死成 stopped');
  assert.equal(recorded?.flow_id, 'flow-1');
  assert.equal(recorded?.started_at, 111, '开始时间取真实开跑时刻，耗时才算得准');
  assert.deepEqual(recorded?.steps, [{ id: 'a' }], '已跑完的步骤必须一并落账');
  assert.match(String(recorded?.error), /没有任何进展|无进展/, '错因要说人话（"连续 N 分钟没有任何进展"），别只写一句"超时"');
  assert.equal(run2.status, 'timeout');
});

test('T130 引擎级失败也走同一条收尾（原先只通知不落账＝运行历史查不到这次失败）', async () => {
  const calls: string[] = [];
  let recorded: Record<string, unknown> | undefined;
  const deps: RpaFinalizeDeps = {
    record: async (r) => { calls.push('record'); recorded = r; return { ok: true }; },
    persist: async (r) => { calls.push('persist'); return r; },
    notify: async () => { calls.push('notify'); return undefined; },
    annotate: (r) => r,
    audit: () => { calls.push('audit'); },
  };
  await finalizeAbortedRun('failed', 'flow-2', { steps: [] }, deps, '流程不存在　本次运行差这些权限：浏览器');
  assert.ok(calls.includes('record'), '失败也要落账——不落账就等于这次运行从没发生过');
  assert.equal(recorded?.status, 'failed');
  assert.match(String(recorded?.error), /差这些权限/, '指路话必须一起进账，用户查历史时才知道该去开什么');
  assert.equal(recorded?.not_started, true,
    '压根没起跑的账必须打上标记——引擎侧 latest_run 据此跳过它，「点了继续被拒一次」才不会把可续跑的暂停断点埋掉');
});

test('T130 真跑过的终态不打 not_started：停止 / 无进展中断照旧顶掉旧断点（BUG-31 零回归）', async () => {
  const seen: Record<string, unknown>[] = [];
  const deps: RpaFinalizeDeps = {
    record: async (r) => { seen.push(r); return { ok: true }; },
    persist: async (r) => r,
    notify: async () => undefined,
    annotate: (r) => r,
    audit: () => {},
  };
  await finalizeAbortedRun('stopped', 'f', { steps: [{ id: 'a' }] }, deps);
  await finalizeAbortedRun('timeout', 'f', { steps: [{ id: 'a' }] }, deps);
  assert.equal(seen[0].not_started, undefined, '手动停止是真跑过的终态，绝不能被当成"没起跑"而不顶掉旧断点');
  assert.equal(seen[1].not_started, undefined, '无进展中断同上');
});

test('T130 终态判别：停止 / 无进展中断认得出，正常结果不误判', () => {
  assert.equal(abortedKind({ __stopped: true }), 'stopped');
  assert.equal(abortedKind({ __timeout: true }), 'timeout');
  assert.equal(abortedKind({ status: 'succeeded' }), '');
  assert.equal(abortedKind(undefined), '');
});

test('停完马上再执行：上一次停止留下的旗不许把新的一次也停掉', async () => {
  // 2026-12-23 移植时踩过：引擎每一步开始前都看停止旗，而旗要 3 秒后才清，用户停完接着点「执行」就立刻又停了
  const id = 'flow-stop-then-run';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stopflag-'));
  const old = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    assert.ok(raiseOperateStopFlag(id, '用户停止了这条流程'));
    const flag = String(operateStopFlagPath(id));
    assert.ok(fs.existsSync(flag));
    const body = `sys.stdout.write(json.dumps({"type": "result", "data": {"flag": os.path.exists(${JSON.stringify(flag)})}}) + "\\n"); sys.stdout.flush(); os._exit(0)`;
    const r = await withStub(body, () => runRpaEngine('run', { id }, 20_000, undefined, id));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.data, { flag: false }, '引擎起来时旗已经清掉');
  } finally {
    if (old === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = old;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
