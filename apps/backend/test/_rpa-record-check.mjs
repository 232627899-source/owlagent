// 独立检查：node test/_rpa-record-check.mjs [Python 可执行文件]。不启动浏览器、不连接桌面。
import assert from 'node:assert/strict';
import cp, { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const py = process.argv[2] || process.env.OWLAGENT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const engine = fileURLToPath(new URL('../../../engine/', import.meta.url));
const root = fs.mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-iso-'));
const app = path.join(root, 'app');
const rec = path.join(app, 'rpa', 'recording');
fs.mkdirSync(app);
const env = {
  ...process.env, HOME: root, USERPROFILE: root, OWLAGENT_APP_DATA: app,
  OWLAGENT_AGENT_DATA: path.join(root, 'agent'), PYTHONNOUSERSITE: '1',
  PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1',
};
process.env.OWLAGENT_APP_DATA = app;
const preload = new URL('./_rpa-record-fixture.mjs', import.meta.url);
preload.searchParams.set('root', root);

// 双保险。预加载失效时，不准真的起录制。Python 里若回退到真实桌面入口，也会在读取之前退出。
const deny = String.raw`
import os
from owlagent_engine import desktop_port, cscreen
from owlagent_engine.rpa import capture
def forbidden(*args, **kwargs):
    os._exit(84)
desktop_port.status = desktop_port.request_permission = desktop_port.windows_session_problem = forbidden
desktop_port.native = cscreen.virtual_screen_bounds = forbidden
capture._make_source = capture.DesktopCapture = capture.WinKeys = forbidden
capture._foreground_title = capture._foreground_process = forbidden
`;
const original = cp.spawn;
let expected;
cp.spawn = (file, args, opts) => {
  assert.equal(file, py);
  assert.equal(opts, expected.opts);
  if (['desktop-status', 'record-loop'].includes(expected.sub)) {
    assert.equal(args[0], '-c', '禁止启动未隔离的录制器');
    assert.deepEqual(args.slice(2), ['rpa', expected.sub]);
    return original(file, ['-c', deny + args[1], ...args.slice(2)], opts);
  }
  assert.equal(args, expected.args, '预览和转换必须使用原版命令');
  return original(file, args, opts);
};
syncBuiltinESMExports();

function start(sub, body = {}) {
  const linked = sub === 'record-loop';
  const args = ['-m', 'owlagent_engine.cli', 'rpa', sub];
  const opts = { cwd: engine, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: linked ? { ...env, OWLAGENT_RECORD_LINK: '1' } : env };
  expected = { sub, args, opts };
  const child = spawn(py, args, opts);
  const output = [];
  child.stdout.on('data', (data) => output.push(data));
  const errors = [];
  child.stderr.on('data', (data) => errors.push(data));
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, sub + ' ' + Buffer.concat(errors).toString('utf8').slice(-400));
        const result = Buffer.concat(output).toString('utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line)).find((row) => row.type === 'result');
        assert.ok(result, sub);
        resolve(result.data);
      } catch (err) { reject(err); }
    });
  });
  if (!linked) child.stdin.end(JSON.stringify(body));
  return { child, done };
}

async function recording(events, closePipe) {
  const meta = path.join(rec, 'meta.json');
  const stop = path.join(rec, 'STOP');
  const ev = path.join(rec, 'events.jsonl');
  const shots = path.join(rec, 'shots');
  fs.mkdirSync(rec, { recursive: true });
  fs.rmSync(meta, { force: true });
  fs.rmSync(stop, { force: true });
  fs.writeFileSync(ev, JSON.stringify({ type: 'input', value: 'previous-session' }) + '\n');
  const { child, done } = start('record-loop');
  try {
    const until = Date.now() + 30_000;
    while (!(fs.existsSync(meta) && fs.existsSync(shots))) {
      if (child.exitCode !== null || child.signalCode !== null) { await done; assert.fail('初始化前退出'); }
      assert.ok(Date.now() < until, '录制初始化超时');
      await wait(40);
    }
    // 从实际预览接口确认启动时清掉了上一段输入，避免把源码文本当作测试结果。
    const initial = await start('record-status', { preview: true }).done;
    assert.equal(initial.events, 0, '启动要清掉旧事件');
    assert.deepEqual(initial.preview, []);
    const text = events.map((e) => JSON.stringify(e) + '\n').join('');
    if (events.length) fs.writeFileSync(ev, text);
    await wait(600);
    assert.equal(child.exitCode, null);
    if (closePipe) child.stdin.end();
    else fs.writeFileSync(stop, '{}');
    const report = await done;
    assert.equal(report.events, 0, '输入源不应生成任何真实事件');
    const final = await start('record-status', { preview: true }).done;
    assert.equal(final.events, events.length);
    assert.deepEqual(final.preview, events, '不应混入桌面输入或屏幕截图');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  }
}

try {
  await import(preload.href);
  assert.throws(() => spawn(py, ['-m', 'owlagent_engine.cli', 'rpa', 'record-loop'], { env: { OWLAGENT_APP_DATA: root } }), /隔离启动器不一致/);
  const status = await start('desktop-status').done;
  assert.equal(status.session, 'isolated-test');
  assert.equal(status.ready.record.ok, true);
  assert.equal((await start('desktop-status', { request: 'screen' }).done).ok, false);
  await recording([], true);
  assert.equal((await start('record-status', { preview: true }).done).events, 0);
  const edge = '测试 - Microsoft Edge';
  const note = '无标题 - 记事本';
  const now = Date.now();
  const events = [
    ['click', '', edge], ['input', 'www.baidu.com', edge], ['hotkey', 'enter', edge],
    ['input', 'nihao ', edge], ['input', 'hello', note], ['input', 'www.keepme.com', note],
    ['hotkey', 'enter', note], ['input', 'foo.bar', edge], ['hotkey', 'enter', edge],
  ].map(([type, value, window], i) => ({
    type, value, window, timestamp: now + i * 1500, ...(i === 3 ? { ime: true } : {}),
    target: { window, ...(i === 0 ? { x: 390, y: 306, button: 'left' } : {}) },
  }));
  await recording(events, false);
  const view = await start('record-status', { preview: true }).done;
  assert.equal(view.events, 9);
  assert.deepEqual(view.preview, events);
  const draft = await start('record-convert', { name: '仅测试' }).done;
  assert.equal(draft.steps.length, 8);
  assert.equal(draft.steps[1].kind, 'browser.navigate');
  assert.equal(draft.steps[1].params.url, 'https://www.baidu.com');
  assert.equal(draft.steps.filter((s) => s.kind === 'desktop.type').length, 4);
  assert.equal(draft.steps.filter((s) => s.kind === 'desktop.hotkey').length, 2);
  assert.equal(draft.recording_metadata.step_count, 8);
  assert.equal(draft.recording_metadata.original_event_count, 9);
  assert.deepEqual([draft.recording_metadata.screen_w, draft.recording_metadata.screen_h], [1280, 860]);
  console.log('PASS isolated input, no desktop, closed pipe, STOP, preview 9/9, conversion 8/8');
} finally {
  cp.spawn = original;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

