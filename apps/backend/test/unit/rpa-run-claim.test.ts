/**
 * 同一条流程同时只能跑一次（2026-12-23）：后端收到「执行 / 继续执行」要先起一个进程查流程，再起引擎。
 * 原先查完「有没有在跑」不占位，查流程的那一段里再来一个请求（双击、另一个窗口、链式触发）也会放进来，
 * 两个引擎读同一个暂停断点，后面的点击、提交、写文件就执行两遍。
 *
 * 停止要停得住整趟执行：引擎还没起来、正跑着自动触发的下一个、上一个跑完下一个还没起，都不能漏过去（漏了就继续动鼠标键盘）。
 *
 * 桩法与 rpa-idle-watchdog 相同：真的走路由、真的起 Python 子进程，只是解释器一启动就照脚本回话，走不到真引擎。
 */
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChildProcess } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import express from 'express';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rpaclaim-')));
const calls = path.join(tmp, 'calls');     // 每起一次引擎放一个文件：子命令.流程编号.进程号，内容是后端发来的请求
const broken = path.join(tmp, 'broken');   // 这个文件在，查流程就报错
const script = path.join(tmp, 'script');   // <流程编号>.json：这条流程跑起来先报哪些行（lines）、之后装死（hang）还是回什么（answer）
const envKeys = ['OWLAGENT_APP_DATA', 'OWLAGENT_PYTHON', 'PYTHONPATH'] as const;
const saved = envKeys.map((k) => [k, process.env[k]] as const);
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(dataDir);
process.env.OWLAGENT_APP_DATA = dataDir;
process.env.OWLAGENT_PYTHON = enginePythonExe(repoRoot);
process.env.PYTHONPATH = tmp;
fs.writeFileSync(path.join(tmp, 'sitecustomize.py'), `
import json, os, sys, time
sub = sys.argv[-1]
if sub == "list-serve":
    # 这个桩一问一答就退出。列表收到一行便可回答，不能等后端关闭整条管道。
    sub = "list"
    raw = json.dumps({"ws": os.environ["OWLAGENT_RPA_LIST_WS"],
                      "archived": sys.stdin.buffer.readline().strip() == b"1"}).encode()
else:
    raw = sys.stdin.buffer.read()
flow_id = json.loads(raw.decode("utf-8") or "{}").get("id", "")
with open(os.path.join(${JSON.stringify(calls)}, "%s.%s.%d" % (sub, flow_id, os.getpid())), "wb") as f:
    f.write(raw)
answer = {"type": "result", "data": {}}
if sub == "get":
    if sum(n.startswith("get.%s." % flow_id) for n in os.listdir(${JSON.stringify(calls)})) == 1:
        time.sleep(0.4)  # 每条流程第一次查得慢一点，好让测试在这一段里插进别的请求
    answer["data"] = {"id": flow_id, "name": flow_id, "steps": [], "on_success_flow": {"first": "second", "second": "third"}.get(flow_id, "")}
    if os.path.exists(${JSON.stringify(broken)}):
        answer = {"type": "error", "error": "流程不存在"}
elif sub == "list":
    answer["data"] = [{"id": i, "name": i} for i in ("first", "second", "solo")]
elif sub == "run":
    plan = os.path.join(${JSON.stringify(script)}, flow_id + ".json")
    todo = json.loads(open(plan, encoding="utf-8").read()) if os.path.exists(plan) else {}
    for line in todo.get("lines", []):
        print(json.dumps(line), flush=True)
    time.sleep(60 if todo.get("hang") else 0.4)
    answer = todo.get("answer") or {"type": "result", "data": {"flow_id": flow_id, "flow_name": flow_id, "status": "succeeded", "steps": []}}
print(json.dumps(answer), flush=True)
os._exit(0)
`, 'utf8');

const { createRpaRouter } = await import('../../src/rpa/routes.js');
const { claimRun, launchInTrip, stopTrips, withTrip } = await import('../../src/rpa/run-claim.js');
const { operateStopFlagPath } = await import('../../src/core/operate-stop.js');

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = { username: 'qa', workspaceKey: 'qa', profileDir: 'qa', role: 'admin', permissions: {}, via: 'static' };
    next();
  });
  app.use(createRpaRouter());
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((r) => { server.close(() => r()); });
  for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(tmp, { recursive: true, force: true });
});
const forget = (): void => { for (const d of [calls, script]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); } };
beforeEach(() => { forget(); fs.rmSync(broken, { force: true }); });

/** 这个子命令替这条流程起过几次引擎。 */
const started = (sub: string, id: string): number => fs.readdirSync(calls).filter((name) => name.startsWith(`${sub}.${id}.`)).length;

async function run(id: string, accept = 'application/json'): Promise<{ status: number; text: string }> {
  const r = await fetch(`${base}/flows/${id}/run`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: accept }, body: JSON.stringify({ resume: true }),
  });
  return { status: r.status, text: await r.text() };
}

const plan = (id: string, todo: { lines?: unknown[]; hang?: boolean; answer?: unknown }): void => fs.writeFileSync(path.join(script, `${id}.json`), JSON.stringify(todo));
/** 等到这条流程的这个子命令起过几次引擎。 */
async function until(sub: string, id: string, times = 1): Promise<void> {
  for (let i = 0; i < 1500 && started(sub, id) < times; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(started(sub, id), times, `前提：${sub} ${id} 起过 ${times} 次`);
}
const stop = async (id: string): Promise<{ ok: boolean; error?: string }> =>
  await (await fetch(`${base}/flows/${id}/stop`, { method: 'POST' })).json() as { ok: boolean; error?: string };
/** 流程列表里标着正在跑的那几条。 */
const running = async (): Promise<string[]> =>
  ((await (await fetch(`${base}/flows`)).json()) as { flows: Array<{ id: string; running?: boolean }> }).flows.filter((f) => f.running).map((f) => f.id);
type Rec = { status?: string; not_started?: boolean; error?: string; steps?: unknown[]; chain?: Array<{ flow_id: string; flow_name: string; status: string; reason?: string }> };
/** 流式执行最后推来的那份结果。 */
const doneOf = (text: string): Rec => {
  // 慢机器上会收到保活注释。只解析数据帧，坏 JSON、缺失结果和尾部错误仍须让测试失败。
  const ev = text.split(/\r?\n\r?\n/)
    .map((frame) => frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, '')).join('\n'))
    .filter(Boolean)
    .map((data) => JSON.parse(data) as { type: string; run?: Rec }).at(-1);
  assert.ok(ev, text);
  assert.equal(ev.type, 'done', text);
  assert.ok(ev.run, text);
  return ev.run;
};

test('执行流：跳过首尾保活和注释，仍校验数据与最终结果', () => {
  const done = 'data: {"type":"done","run":{"status":"ok"}}\r\n\r\n';
  assert.deepEqual(doneOf(': ping\n\n: keep\r\n' + done + ': ping\n\n'), { status: 'ok' });
  assert.throws(() => doneOf('data: invalid\n\n' + done), SyntaxError);
  assert.throws(() => doneOf(': ping\n\n'), assert.AssertionError);
  assert.throws(() => doneOf(done + 'data: {"type":"error"}\n\n'), assert.AssertionError);
});
/** 后端替这条流程补记的那条运行账。 */
const recorded = (id: string): Rec => {
  const files = fs.readdirSync(calls).filter((n) => n.startsWith(`record-stopped.${id}.`));
  assert.equal(files.length, 1, '收尾只记一条账');
  return (JSON.parse(fs.readFileSync(path.join(calls, files[0]), 'utf8')) as { run: Rec }).run;
};

test('占位：第二个人拿不到；放开后才能再占；重复放开不会放掉后来的人', () => {
  const idle = (): boolean => false;
  const first = claimRun('a', idle);
  assert.ok(first);
  assert.equal(claimRun('a', idle), null);
  const other = claimRun('b', idle);
  assert.ok(other, '别的流程不受影响');
  other();
  first();
  const second = claimRun('a', idle);
  assert.ok(second);
  first();
  assert.equal(claimRun('a', idle), null, '第一个人再放一次，不能把第二个人的名额放掉');
  second();
});

test('占位：引擎已经在跑的流程拿不到名额，也不留下占着的痕迹', () => {
  const running = new Set(['a']);
  const isRunning = (id: string): boolean => running.has(id);
  assert.equal(claimRun('a', isRunning), null);
  const other = claimRun('b', isRunning);
  assert.ok(other, '只看这一条流程在不在跑');
  other();
  running.delete('a');
  const next = claimRun('a', isRunning);
  assert.ok(next, '跑完了就能再占');
  next();
});

test('双击「提交并继续」：两个请求前后脚到，只起一次引擎，另一个如实说正在执行中', async () => {
  for (const [one, two] of [['application/json', 'application/json'], ['text/event-stream', 'text/event-stream']]) {
    forget();
    const both = await Promise.all([run('solo', one), run('solo', two)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.match(both.find((r) => r.status === 409)!.text, /正在执行中/);
    assert.equal(started('run', 'solo'), 1, '后面的步骤绝不能执行两遍');
  }
  assert.equal((await run('solo')).status, 200, '跑完了就能再跑');
});

test('查流程时出错、没跑起来：名额要放开，下次照样能跑', async () => {
  fs.writeFileSync(broken, '');
  assert.notEqual((await run('solo')).status, 200, '前提：这一次没跑成');
  fs.rmSync(broken);
  assert.equal((await run('solo')).status, 200, '不能一直报「正在执行中」');
});

test('链式触发和手动执行抢同一个名额：链上正准备跑的流程，用户再点不会多跑一次', async () => {
  const chain = run('first');
  for (let i = 0; i < 1000 && !started('get', 'second'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(started('get', 'second'), 1, '前提：链已经走到「查第二条流程」这一步');
  assert.equal((await run('second')).status, 409);
  assert.equal((await chain).status, 200);
  assert.equal(started('run', 'second'), 1);
});

test('停止·引擎还没起来：说停就停，引擎不再起；这次一步没跑，记账时要写明，原来的暂停断点才保得住', async () => {
  const going = run('solo', 'text/event-stream');
  await until('get', 'solo');
  assert.deepEqual(await stop('solo'), { ok: true });
  const done = doneOf((await going).text);
  assert.equal(started('run', 'solo'), 0, '点过停止就绝不能再起引擎');
  assert.equal(done.status, 'stopped');
  assert.equal(recorded('solo').status, 'stopped');
  assert.equal(recorded('solo').not_started, true);
  assert.equal((await run('solo')).status, 200, '停完马上能再执行');
});

test('停止·引擎起来了还没开始第一步：也算没跑起来；开始过一步的，照旧是真跑过', async () => {
  for (const [lines, notStarted] of [[[], true], [[{ type: 'step_start', step: { id: 's1' } }], undefined]] as const) {
    forget();
    plan('solo', { lines: [...lines], hang: true });
    const going = run('solo');
    await until('run', 'solo');
    await new Promise((r) => setTimeout(r, 200)); // 等它把要报的行报出来
    assert.deepEqual(await stop('solo'), { ok: true });
    plan('solo', {});
    assert.equal((await run('solo')).status, 200, '回了「停成了」，引擎就已经退出，不用等上一次收尾也能再执行');
    assert.equal((JSON.parse((await going).text) as { run: Rec }).run.status, 'stopped');
    assert.equal(recorded('solo').not_started, notStarted);
  }
});

test('停止·正跑着自动触发的下一个：停起头的那个，下一个就停下，也不再往后触发', async () => {
  plan('second', { lines: [{ type: 'step_start', step: { id: 's1' } }], hang: true });
  const going = run('first', 'text/event-stream');
  await until('run', 'second');
  assert.deepEqual(await running(), ['first', 'second'], '流程列表标出哪些在跑，别的窗口才知道给「停止」按钮');
  assert.deepEqual(await stop('first'), { ok: true });
  assert.deepEqual(await running(), []);
  const done = doneOf((await going).text);
  assert.equal(done.status, 'succeeded', '起头的那个确实跑完了');
  assert.deepEqual(done.chain!.map((c) => [c.flow_id, c.status]), [['second', 'stopped']]);
  assert.equal(recorded('second').status, 'stopped');
  assert.equal(started('run', 'third'), 0);
  assert.equal(fs.existsSync(operateStopFlagPath('second')), false, '停止旗用完就清，不留给下一次');
});

test('停止·引擎没能结束：如实说没停成；起头的和正在跑的都还标着在跑，「停止」留着，再点一次能停掉', { skip: process.platform === 'win32' && 'Windows 上靠 taskkill 结束，这里换不掉' }, async (t) => {
  plan('second', { lines: [{ type: 'step_start', step: { id: 's1' } }], hang: true });
  const going = run('first', 'text/event-stream');
  await until('run', 'second');
  const kills = [t.mock.method(process, 'kill', () => true), t.mock.method(ChildProcess.prototype, 'kill', () => true)]; // 结束进程的两条路都不管用
  const failed = await stop('first');
  assert.equal(failed.ok, false);
  assert.match(String(failed.error), /可能还在跑/);
  assert.deepEqual(await running(), ['first', 'second']);
  for (const k of kills) k.mock.restore();
  assert.deepEqual(await stop('first'), { ok: true });
  assert.deepEqual(await running(), []);
  assert.deepEqual(doneOf((await going).text).chain!.map((c) => [c.flow_id, c.status]), [['second', 'stopped']]);
});

test('停止·上一个跑完、下一个还没起来的空档：下一个不再起', async () => {
  const going = run('first', 'text/event-stream');
  await until('get', 'second');
  assert.deepEqual(await stop('first'), { ok: true });
  const [next] = doneOf((await going).text).chain!;
  assert.equal(next.status, 'skipped');
  assert.match(String(next.reason), /停止/);
  assert.equal(started('run', 'second'), 0);
  assert.equal((await run('second')).status, 200, '没跑的那个名额要放开');
});

test('停止·没有在跑就如实说没有，跑完了也一样', async () => {
  assert.equal((await stop('solo')).ok, false);
  assert.equal((await run('solo')).status, 200);
  const r = await stop('solo');
  assert.equal(r.ok, false);
  assert.match(String(r.error), /没有在执行/);
});

test('自动触发的结果：排成一列，每个都写明是哪个流程；没跑的说原因', async () => {
  const chain = async (): Promise<Rec['chain']> => (JSON.parse((await run('first')).text) as { run: Rec }).run.chain;
  assert.deepEqual(await chain(), [
    { flow_id: 'second', flow_name: 'second', status: 'succeeded' }, { flow_id: 'third', flow_name: 'third', status: 'succeeded' }]);
  forget();
  plan('second', { hang: true });
  const busy = run('second');
  await until('run', 'second');
  const [skipped] = (await chain())!;
  assert.deepEqual([skipped.flow_id, skipped.flow_name, skipped.status], ['second', 'second', 'skipped']);
  assert.match(String(skipped.reason), /正在执行中/);
  await stop('second');
  await busy;
});

test('自动触发的那个没跑起来：也记一条账，把原因带回来；它没成功，就不再触发再下一个', async () => {
  plan('second', { answer: { type: 'error', error: '这个流程已归档' } });
  const one = (JSON.parse((await run('first')).text) as { run: Rec }).run.chain!;
  assert.deepEqual(one, [{ flow_id: 'second', flow_name: 'second', status: 'failed', reason: '这个流程已归档' }]);
  assert.deepEqual([recorded('second').status, recorded('second').not_started], ['failed', true]);
  forget();
  plan('second', { answer: { type: 'result', data: { status: 'waiting', steps: [], error: '等待人工审批' } } });
  const two = (JSON.parse((await run('first')).text) as { run: Rec }).run.chain!;
  assert.deepEqual(two.map((c) => [c.flow_id, c.status, c.reason]), [['second', 'waiting', '等待人工审批']]);
  assert.equal(started('run', 'third'), 0);
});

test('一趟执行：同一条流程有两趟时一起停；引擎退出后的那一趟，不会连累别人单独在跑的流程', async () => {
  let finish = (): void => {};
  const wait = new Promise<void>((r) => { finish = r; });
  const old = withTrip('a', async (trip) => {
    await launchInTrip(trip, async () => 1, () => {});
    trip.now = 'b';
    await launchInTrip(trip, async () => 1, () => {}); // b 跑完了，这一趟还在收尾
    await wait;
    return launchInTrip(trip, async () => 1, () => {});
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopTrips('b'), null, 'b 已经不在这一趟里跑了');
  const again = withTrip('a', async (trip) => { await wait; return trip.stopped; });
  assert.deepEqual(stopTrips('a'), ['a'], '只有新的那趟还有引擎要停');
  finish();
  assert.equal(await old, null, '叫停之后不再起引擎');
  assert.equal(await again, true);
  assert.equal(stopTrips('a'), null, '结束了就不再算在跑');
});
