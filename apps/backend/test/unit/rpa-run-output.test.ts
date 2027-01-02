/**
 * 引擎交回来的东西，一件都不能悄悄丢：
 * 结果那一行再长也要收全；中文不许被切坏；做好的文件，停止、超时、引擎中途没了都要留下来，留不下的说明原因；
 * 引擎没回话、回的话读不出来，不能当成功；刚停下、结果还没记完的流程，列表要看得出来。
 *
 * 真的走路由、真的起 Python 子进程，只是解释器一启动就照 engine() 给的几行脚本回话，走不到真引擎。
 */
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { STREAM_PULSE_MS } from '../../src/core/http.js';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import express from 'express';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rpaout-')));
const script = path.join(tmp, 'script'); // <子命令>.py：这个子命令怎么回话；没有就用下面的默认
const seen = path.join(tmp, 'seen');     // 每起一次引擎放一个文件：子命令.进程号
const dataDir = path.join(tmp, 'data');
const box = path.join(dataDir, 'rpa', 'logs', 'outputs');
const envKeys = ['OWLAGENT_APP_DATA', 'OWLAGENT_PYTHON', 'PYTHONPATH', 'OWLAGENT_FILES_ROOT'] as const;
const saved = envKeys.map((k) => [k, process.env[k]] as const);
delete process.env.OWLAGENT_FILES_ROOT;
process.env.OWLAGENT_APP_DATA = dataDir;
process.env.OWLAGENT_PYTHON = enginePythonExe(repoRoot);
process.env.PYTHONPATH = tmp;
fs.writeFileSync(path.join(tmp, 'sitecustomize.py'), `
import json, os, sys, time
sub = sys.argv[-1]
if sub == "list-serve":
    # 列表按行读。复用下面同一份 list 脚本，残缺回执和中途退出也照测。
    sub = "list"
    req = {"ws": os.environ["OWLAGENT_RPA_LIST_WS"], "archived": sys.stdin.buffer.readline().strip() == b"1"}
else:
    req = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
open(os.path.join(${JSON.stringify(seen)}, "%s.%d" % (sub, os.getpid())), "w").close()
box = ${JSON.stringify(box)}
book = os.path.join(${JSON.stringify(tmp)}, "history.json")
def raw(data):
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
def say(**ev):
    raw((json.dumps(ev, ensure_ascii=False) + "\\n").encode("utf-8"))
def make(name, size=2048):
    os.makedirs(box, exist_ok=True)
    with open(os.path.join(box, name), "wb") as f:
        f.write(b"x" * size)
def bye(code=0):
    os._exit(code)
def history(change=None):
    rows = json.load(open(book, encoding="utf-8")) if os.path.exists(book) else []
    if change:
        change(rows)
        with open(book, "w", encoding="utf-8") as f:
            json.dump(rows, f)
    return rows
plan = os.path.join(${JSON.stringify(script)}, sub + ".py")
if os.path.exists(plan):
    exec(compile(open(plan, encoding="utf-8").read(), plan, "exec"))
if sub == "get":
    say(type="result", data={"id": req.get("id"), "name": "甲", "steps": []})
elif sub == "list":
    say(type="result", data=[{"id": "x", "name": "甲", "last_run": (history() or [None])[-1]}])
elif sub == "record-stopped":
    history(lambda rows: rows.append(req["run"]))
    say(type="result", data={})
elif sub == "runs-annotate":
    history(lambda rows: rows[-1].get("started_at") == req.get("started_at") and rows[-1].update(files=req["files"]))
    say(type="result", data={})
elif sub == "runs":
    say(type="result", data=history())
else:
    say(type="result", data={})
bye()
`, 'utf8');

const { createRpaRouter, runRpaEngine } = await import('../../src/rpa/routes.js');
const { MediaStore } = await import('../../src/media/store.js');
const { trackedEnginePids } = await import('../../src/runtime/engine-pids.js');
const { backupExcluded } = await import('../../src/core/zip.js');

const media = new MediaStore(path.join(tmp, 'media'));
let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = { username: 'qa', workspaceKey: 'qa', profileDir: 'qa', role: 'admin', permissions: {}, via: 'static' };
    next();
  });
  app.use(createRpaRouter({ media }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((r) => { server.close(() => r()); });
  // 超时回执可能早于子进程退出。等最后一条台账写完再恢复数据根，避免写进其他测试的目录。
  const deadline = performance.now() + 15_000;
  while (trackedEnginePids().length && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(trackedEnginePids().length, 0, '测试引擎尚未退出，保留隔离的数据根');
  for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  for (const d of [script, seen, dataDir]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
  fs.rmSync(path.join(tmp, 'history.json'), { force: true });
});

/** 这个子命令怎么回话：几行 Python。写完 bye() 就不再走默认的回话。 */
const engine = (sub: string, body: string): void => fs.writeFileSync(path.join(script, `${sub}.py`), body);
const started = (sub: string): number => fs.readdirSync(seen).filter((n) => n.startsWith(`${sub}.`)).length;
async function until(sub: string): Promise<void> {
  for (let i = 0; i < 1500 && !started(sub); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(started(sub), 1, `前提：${sub} 已经起来`);
}

interface OutFile { stepId: string; name: string; url?: string; type: string; error?: string }
interface Run { status?: string; error?: string; chain?: Array<{ flow_name: string; status: string; reason?: string }>; not_started?: boolean; steps?: Array<{ id?: string; detail?: string; outputs?: unknown[] }>; files?: OutFile[] }
interface Reply { status: number; ok?: boolean; error?: string; run?: Run; files?: OutFile[]; flows?: Array<{ id: string; running?: boolean; finishing?: boolean; last_run?: Run }>; runs?: Run[]; preview?: unknown[] }
async function call(method: string, url: string, body?: unknown): Promise<Reply> {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, ...(await r.json() as object) };
}
const run = (): Promise<Reply> => call('POST', '/flows/x/run', {});
/** 流式执行，返回原样的文字。 */
async function stream(): Promise<{ status: number; text: string; accel: string | null }> {
  const r = await fetch(`${base}/flows/x/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: '{}' });
  return { status: r.status, text: await r.text(), accel: r.headers.get('x-accel-buffering') };
}
const events = (text: string): Array<{ type: string; step?: { detail?: string }; run?: Run; error?: string; files?: OutFile[] }> =>
  text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)));
/** 这些文件在媒体库里各有多少字节。 */
const sizes = (files?: OutFile[]): number[] => (files || []).map((f) => (f.url ? fs.statSync(media.resolveUrlToPath(f.url)!).size : -1));
const inBox = (): string[] => (fs.existsSync(box) ? fs.readdirSync(box).sort() : []);

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const file = (handoff: string, more = ''): string => `{"type": "file", "kind": "file", "name": "报价.pptx", "mime": "application/x", "ext": "pptx", "handoff": "${handoff}"${more}}`;

test('做好的文件：引擎只交文件名，后端收进媒体库、给出下载链接、补进运行历史，交接用的那份删掉', async () => {
  engine('run', `
make("${A}", 5000); make("${B}", 3000)
history(lambda rows: rows.append({"status": "succeeded", "started_at": 5}))
say(type="result", data={"status": "succeeded", "started_at": 5, "steps": [
  {"id": "s1", "outputs": [${file(A)}]},
  {"id": "s2", "outputs": [{"type": "image", "kind": "image", "mime": "image/jpeg", "handoff": "${B}"}]},
  {"id": "s3", "outputs": [{"type": "file", "kind": "file", "name": "复用上次的.docx"}]}]})
bye()`);
  const r = await run();
  assert.equal(r.status, 200);
  assert.deepEqual(r.run!.files!.map((f) => [f.stepId, f.name, f.type, f.error]), [['s1', '报价.pptx', 'file', undefined], ['s2', '图片', 'image', undefined]], '复用上次结果的那步这次没有做文件，不算丢');
  assert.deepEqual(sizes(r.run!.files), [5000, 3000]);
  assert.match(r.run!.files![0].url!, /\.pptx$/);
  assert.match(r.run!.files![1].url!, /\.jpg$/);
  assert.deepEqual(r.run!.steps![0].outputs, [{ type: 'file', name: '报价.pptx', mime: 'application/x' }]);
  assert.deepEqual(inBox(), []);
  assert.equal(backupExcluded(path.relative(dataDir, path.join(box, A))), true, '还没来得及收的，也不打进备份');
  assert.deepEqual((await call('GET', '/flows/x/runs')).runs!.at(-1)!.files, r.run!.files);
});

test('结果那一行有 3MB：状态、步骤、文件一样不少', async () => {
  engine('run', `
make("${A}")
say(type="result", data={"status": "succeeded", "steps": [{"id": "s1", "detail": "长" * 1000000, "outputs": [${file(A)}]}]})
bye()`);
  const { run: got } = await run();
  assert.equal(got!.status, 'succeeded');
  assert.equal(got!.steps![0].detail!.length, 1_000_000);
  assert.equal(got!.files!.length, 1);
});

test('录制预览带着几百张截图、有 3MB：一条不少', async () => {
  engine('record-status', `
say(type="result", data={"events": 300, "preview": [{"type": "click", "shot_url": "data:image/png;base64," + "A" * 10000}] * 300})
bye()`);
  const r = await call('POST', '/recording/preview', {});
  assert.equal(r.ok, true);
  assert.equal(r.preview!.length, 300);
});

test('录制内容没读出来：要说原因，不能说成录到 0 个动作', async () => {
  engine('record-status', 'raw(b\'{"type": "result", "data": {"preview": [\\n\'); bye()');
  const r = await call('POST', '/recording/preview', {});
  assert.equal(r.ok, false);
  assert.match(String(r.error), /读不出来/);
});

test('引擎正常退出，结果却读不出来：保存类说可能已经生效，读取类请用户重试，都不算成功', async () => {
  for (const body of ['raw(b\'{"type": "result", "data": {"name": \\n\'); bye()', 'bye()']) {
    engine('update', body);
    engine('list', body);
    const put = await call('PUT', '/flows/x', { name: '乙' });
    assert.equal(put.status, 400);
    assert.match(String(put.error), /读不出来.*可能已经生效/);
    const list = await call('GET', '/flows');
    assert.deepEqual(list.flows, []);
    assert.match(String(list.error), /读不出来.*重试/);
  }
});

test('引擎异常退出且没留下回执：保留退出码，保存先核对，读取可重试，执行仍按失败处理', async () => {
  for (const sub of ['update', 'list', 'run']) engine(sub, 'bye(-1)');
  const code = process.platform === 'win32' ? 4294967295 : 255;
  const reason = `引擎中途退出了（退出码 ${code}）`;
  const update = await runRpaEngine('update', {});
  assert.equal(update.ok, false);
  assert.ok(update.error?.startsWith(reason));
  assert.match(update.error!, /可能已经生效.*刷新核对/);
  assert.doesNotMatch(update.error!, /请重试/);
  assert.deepEqual(await runRpaEngine('list', {}), { ok: false, error: reason + '。请重试' });
  const exec = await runRpaEngine('run', {});
  assert.deepEqual([exec.ok, exec.error], [false, reason]);
});

test('执行的结果读不出来：不报成功；已经做完的步骤和文件留下来，也记进运行历史', async () => {
  engine('run', `
make("${A}", 4000)
say(type="step", step={"id": "s1", "status": "succeeded", "outputs": [${file(A)}]})
raw(b'{"type": "result", "data": {"status": "succ\\n')
bye()`);
  const r = await run();
  assert.equal(r.status, 400);
  assert.match(String(r.error), /读不出来/);
  assert.deepEqual(sizes(r.files), [4000]);
  const [row] = (await call('GET', '/flows/x/runs')).runs!;
  assert.deepEqual([row.status, row.not_started, row.steps!.length, sizes(row.files)], ['failed', undefined, 1, [4000]]);
});

test('引擎跑到一半自己没了：做完的步骤和文件留下来；一步都没跑起来的照旧写明没跑', async () => {
  engine('run', `
make("${A}", 4000)
say(type="step", step={"id": "s1", "status": "succeeded", "outputs": [${file(A)}]})
bye(3)`);
  const last = events((await stream()).text).at(-1)!;
  assert.equal(last.type, 'error');
  assert.deepEqual(sizes(last.files), [4000]);
  engine('run', 'say(type="recoverable_restart", error="模型超时，引擎要重启"); bye(75)');
  assert.equal((await run()).error, '模型超时，引擎要重启', '引擎说了原因就用它的，不只写退出码');
  const rows = (await call('GET', '/flows/x/runs')).runs!;
  assert.deepEqual(rows.map((r) => [r.status, r.not_started, r.steps!.length]), [['failed', undefined, 1], ['failed', true, 0]]);
});

test('做完一步后卡住、点了停止：前面做好的文件还在，运行历史里也有链接', async () => {
  engine('run', `
make("${A}", 6000)
say(type="step", step={"id": "s1", "status": "succeeded", "outputs": [${file(A)}]})
say(type="step_start", step={"id": "s2"})
time.sleep(60)`);
  const going = run();
  await until('run');
  await new Promise((r) => setTimeout(r, 200)); // 等它把做完的那一步报出来
  assert.equal((await call('POST', '/flows/x/stop')).ok, true);
  const { run: got } = await going;
  assert.equal(got!.status, 'stopped');
  assert.deepEqual(sizes(got!.files), [6000]);
  assert.deepEqual((await call('GET', '/flows/x/runs')).runs![0].files, got!.files);
});

test('这次的运行记录没写成：在结果里说出来；做好的文件照样给，不挂到上一次的记录上', async () => {
  const old = [{ status: 'succeeded', started_at: 1, files: [{ stepId: 's1', name: '上次的.pptx', type: 'file', url: '/old' }] }];
  fs.writeFileSync(path.join(tmp, 'history.json'), JSON.stringify(old));
  engine('record-stopped', 'say(type="error", error="拒绝访问"); bye()');
  const oneStep = `
make("${A}", 6000)
say(type="step", step={"id": "s1", "status": "succeeded", "outputs": [${file(A)}]})
`;
  engine('run', `${oneStep}time.sleep(60)`);
  const going = run();
  await until('run');
  await new Promise((r) => setTimeout(r, 200)); // 等它把做完的那一步报出来
  assert.equal((await call('POST', '/flows/x/stop')).ok, true);
  const { run: stopped } = await going;
  assert.match(String(stopped!.error), /已被手动停止.*运行记录可能没有保存下来/);
  assert.deepEqual(sizes(stopped!.files), [6000]);
  engine('run', `${oneStep}bye(3)`);
  const broke = await run();
  assert.match(String(broke.error), /中途退出.*运行记录可能没有保存下来/);
  assert.deepEqual(sizes(broke.files), [6000]);
  assert.deepEqual((await call('GET', '/flows/x/runs')).runs, old);
});

test('跑成功了，却没查到成功后要自动跑哪个：说出来，不能当成没设过', async () => {
  engine('get', `
if sum(n.startswith("get.") for n in os.listdir(${JSON.stringify(seen)})) > 1:
    say(type="error", error="引擎忙"); bye()`);
  engine('run', 'say(type="result", data={"status": "succeeded", "steps": []}); bye()');
  const { run: got } = await run();
  assert.deepEqual(got!.chain!.map((c) => c.status), ['failed']);
  assert.match(String(got!.chain![0].reason), /没查到.*没有接着跑.*引擎忙/);
});

test('没能留下来的文件要说明是哪个、为什么：引擎写不进去的，文件名带路径的，交接目录里找不到的', async () => {
  const outside = path.join(dataDir, 'rpa', '别人的.txt');
  engine('run', `
make("${A}")
os.makedirs(os.path.dirname(${JSON.stringify(outside)}), exist_ok=True)
open(${JSON.stringify(outside)}, "w").write("x" * 2000)
say(type="result", data={"status": "succeeded", "steps": [{"id": "s1", "outputs": [
  {"type": "file", "kind": "file", "name": "一.docx", "lost": "磁盘满了"},
  ${file('../../别人的.txt')}, ${JSON.stringify({ type: 'file', name: '二', handoff: outside })}, ${file(B)}, ${file(A)}]}]})
bye()`);
  const { run: got } = await run();
  assert.deepEqual(got!.files!.map((f) => [f.name, !!f.url]), [['一.docx', false], ['报价.pptx', false], ['二', false], ['报价.pptx', false], ['报价.pptx', true]]);
  assert.equal(got!.files![0].error, '磁盘满了');
  assert.ok(got!.files!.slice(1, 4).every((f) => f.error), '每一个都有原因');
  assert.ok(fs.existsSync(outside), '交接目录以外的文件不读也不删');
});

test('Windows 上文件正被别的程序占着：读不了就等一下再读；收好以后删不掉不算失败，留着到期再清', async (t) => {
  engine('run', `
make("${A}", 5000)
say(type="result", data={"status": "succeeded", "steps": [{"id": "s1", "outputs": [${file(A)}]}]})
bye()`);
  const busy = (): never => { throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY', syscall: 'open' }); };
  const open = fs.openSync;
  const unlink = fs.unlinkSync;
  let blocked = 2;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => (String(args[0]).endsWith(A) && blocked-- > 0 ? busy() : open(...args)));
  t.mock.method(fs, 'unlinkSync', (p: fs.PathLike) => (String(p).endsWith(A) ? busy() : unlink(p)));
  const { run: got } = await run();
  assert.deepEqual([sizes(got!.files), blocked < 0, inBox()], [[5000], true, [A]]);
});

test('没人来取的交接文件：放满七天才清，刚放进去的不动', async () => {
  fs.mkdirSync(box, { recursive: true });
  for (const [name, days] of [[A, 8], [B, 6]] as const) {
    fs.writeFileSync(path.join(box, name), 'x');
    const at = new Date(Date.now() - days * 86400_000);
    fs.utimesSync(path.join(box, name), at, at);
  }
  assert.equal((await run()).status, 200);
  assert.deepEqual(inBox(), [B]);
});

test('一个中文字分两次到：结果和实时步骤里的字都完整', async () => {
  engine('run', `
def split(ev):
    line = (json.dumps(ev, ensure_ascii=False) + "\\n").encode("utf-8")
    at = line.index("中".encode("utf-8")) + 1
    raw(line[:at]); time.sleep(0.05); raw(line[at:])
split({"type": "step", "step": {"id": "s1", "detail": "点中间"}})
split({"type": "result", "data": {"status": "succeeded", "steps": [{"id": "s1", "detail": "点中间"}]}})
bye()`);
  const got = events((await stream()).text);
  assert.deepEqual(got.map((e) => [e.type, e.step?.detail ?? e.run!.steps![0].detail]), [['step', '点中间'], ['done', '点中间']]);
  engine('update', `
line = "没存上：中文".encode("utf-8")
sys.stderr.buffer.write(line[:-4]); sys.stderr.buffer.flush(); time.sleep(0.05)
sys.stderr.buffer.write(line[-4:]); sys.stderr.buffer.flush(); bye(1)`);
  assert.equal((await call('PUT', '/flows/x', {})).error, '没存上：中文');
});

test('引擎一直不回话：只有执行按「超时中断」收尾，别的命令如实说没完成；保存类要说清可能已经生效', async () => {
  for (const sub of ['update', 'list', 'run']) engine(sub, 'time.sleep(60)');
  const [update, list, exec] = await Promise.all(['update', 'list', 'run'].map((sub) => runRpaEngine(sub, {}, 1500)));
  assert.equal(update.ok, false);
  assert.match(String(update.error), /2 秒没有回应.*可能已经生效.*刷新核对/);
  assert.equal(list.ok, false);
  assert.match(String(list.error), /没有回应.*重试/);
  assert.doesNotMatch(String(list.error), /已经生效/);
  assert.deepEqual([exec.ok, (exec.data as { __timeout?: boolean }).__timeout], [true, true]);
});

test('删除类没做成：回的是失败，不能让界面说已经删掉；读流程出错也不说成流程不存在', async () => {
  for (const sub of ['delete', 'runs-clear', 'delete-template', 'get']) engine(sub, 'say(type="error", error="数据目录没有权限"); bye()');
  for (const [method, url] of [['DELETE', '/flows/x'], ['DELETE', '/flows/x/runs'], ['DELETE', '/templates/x'], ['GET', '/flows/x'], ['POST', '/flows/x/precheck']]) {
    const r = await call(method, url);
    assert.deepEqual([r.status, r.error], [400, '数据目录没有权限'], `${method} ${url}`);
  }
});

test('流程已经被删掉时点执行：说清楚不存在，不起引擎；再点还是这句，名额放开了', async () => {
  engine('get', 'say(type="error", error="流程不存在"); bye()');
  for (let i = 0; i < 2; i++) {
    const r = await stream();
    assert.deepEqual([r.status, (JSON.parse(r.text) as { error: string }).error], [404, '流程不存在']);
  }
  assert.deepEqual([started('run'), started('record-stopped')], [0, 0], '不给已经删掉的流程留记录');
});

test('流式执行：隔一会儿发一行注释，免得代理以为没数据把连接掐断；也告诉代理别攒着', async (t) => {
  const beats: Array<() => void> = [];
  const real = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms?: number) => {
    if (ms === STREAM_PULSE_MS) beats.push(fn);
    return real(fn, ms);
  });
  engine('run', 'time.sleep(0.5)');
  const going = stream();
  await until('run');
  assert.equal(beats.length, 1);
  beats[0]();
  const got = await going;
  assert.equal(got.accel, 'no');
  assert.equal(got.text.startsWith(': ping\n\n'), true);
  assert.equal(events(got.text).at(-1)!.type, 'done');
  beats[0](); // 结束以后再响一次，不能往关掉的连接里写
});

test('停下来、结果还没记完：列表标「正在收尾」，这时的上次执行还是旧的；记完了就不标，结果是已停止', async () => {
  engine('run', 'time.sleep(60)');
  engine('record-stopped', 'time.sleep(1.5)');
  const going = run();
  await until('run');
  const list = async (): Promise<unknown[]> => { const f = (await call('GET', '/flows')).flows![0]; return [f.running, f.finishing, f.last_run?.status]; };
  assert.deepEqual(await list(), [true, undefined, undefined]);
  assert.equal((await call('POST', '/flows/x/stop')).ok, true);
  assert.deepEqual(await list(), [undefined, true, undefined]);
  await going;
  assert.deepEqual(await list(), [undefined, undefined, 'stopped']);
});
