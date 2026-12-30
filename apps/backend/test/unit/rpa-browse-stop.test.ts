/**
 * RPA 后端：路径浏览在各系统上都给得出能打开的完整路径；停止流程 / 停止录制时先让引擎自己收手，再逐级强制。
 *
 * 以前的问题：macOS / Linux 上「浏览…」是空的、子目录用反斜杠拼出来打不开；停止时立刻强杀，
 * 引擎来不及松开正按着的 Ctrl；第一次录制时录制目录还没建好就点停止，会报错且录制进程继续在后台记录按键。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { listBrowse } from '../../src/rpa/browse.js';
import { stopChildGently } from '../../src/rpa/stop-child.js';
import { finalOf } from '../../src/rpa/run-finalize.js';
import { stopButtonInfo } from '../../src/rpa/routes-recording.js';

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rpa-')); }

test('浏览起点：各系统都不为空，且每一项都是真能打开的绝对路径', () => {
  const start = listBrowse('');
  assert.equal(start.cwd, '');
  assert.ok(start.entries.length > 0, '起点是空的，用户就没有任何地方可点');
  for (const e of start.entries) {
    assert.ok(path.isAbsolute(e.path) && e.dir);
    assert.doesNotThrow(() => fs.statSync(e.path));
  }
  if (process.platform !== 'win32') {
    assert.ok(start.entries.some((e) => e.path === os.homedir()));
    assert.ok(start.entries.some((e) => e.path === '/'));
  }
});

// Linux 的中文桌面目录、XDG 配置由共用的起点负责，用例在 platform-dirs.test.ts。
test('浏览目录：子项自带完整路径，点进去就能打开；隐藏项不列；旧字段还在', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, '资 料'));
    fs.writeFileSync(path.join(root, '资 料', '报告.docx'), 'x');
    fs.writeFileSync(path.join(root, 'a.txt'), 'x');
    fs.writeFileSync(path.join(root, '.hidden'), 'x');
    if (process.platform !== 'win32') fs.symlinkSync(path.join(root, '资 料'), path.join(root, '快捷'));
    const r = listBrowse(root);
    assert.deepEqual([r.cwd, r.parent], [root, path.dirname(root)]);
    assert.ok(r.dirs.includes('资 料') && r.files.includes('a.txt'));
    assert.ok(!r.entries.some((e) => e.name.startsWith('.')));
    if (process.platform !== 'win32') assert.ok(r.entries.find((e) => e.name === '快捷')?.dir, '指向文件夹的链接要当文件夹');
    const sub = r.entries.find((e) => e.name === '资 料')!;
    assert.deepEqual(listBrowse(sub.path).files, ['报告.docx']);
    assert.throws(() => listBrowse(path.join(root, '不存在')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

async function child(code: string): Promise<ChildProcess> {
  const c = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  await once(c.stdout!, 'data'); // 等它真跑起来，免得信号发在装好处理器之前
  return c;
}
const flagLoop = (flag: string): string =>
  `const fs=require('fs');console.log('up');setInterval(()=>{if(fs.existsSync(${JSON.stringify(flag)}))process.exit(0)},10)`;

test('停止：引擎自己收手就不再发任何强制信号', async () => {
  const dir = tmp();
  try {
    const flag = path.join(dir, 'STOP');
    const c = await child(flagLoop(flag));
    setTimeout(() => fs.writeFileSync(flag, ''), 50);
    await stopChildGently(c, 3000, 3000);
    assert.deepEqual([c.exitCode, c.signalCode], [0, null], '宽限期内自行退出，不许补一刀');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('停止：不理会的进程最终一定被结束', async () => {
  const c = await child("process.on('SIGTERM',()=>{});console.log('up');setInterval(()=>{},1000)");
  const gone = once(c, 'exit');
  await stopChildGently(c, 50, 100);
  await gone;
  assert.ok(c.exitCode !== null || c.signalCode !== null);
});

test('引擎自己收完尾的，不再补写一条「已停止」的重复账', () => {
  assert.equal(finalOf('{"type": "result", "data": {"status": "stopped"}}')?.type, 'result');
  assert.equal(finalOf('{"type": "step", "step": {"detail": "\\"type\\": \\"result\\""}}'), null);
  assert.equal(finalOf(''), null);
});

test('停止按钮信息：只收认得的字段和正常的数字', () => {
  assert.deepEqual(stopButtonInfo({ title: 'OwlAgent', x: 10, y: 20, dpr: 1.5, 别的: 1 }), { title: 'OwlAgent', x: 10, y: 20, dpr: 1.5 });
  const bad = stopButtonInfo({ title: 5, x: '10', y: Infinity });
  assert.deepEqual([bad.title, bad.x, bad.y], [undefined, undefined, undefined]);
  assert.equal(stopButtonInfo(null).title, undefined);
  assert.equal(stopButtonInfo({ title: 'a'.repeat(999) }).title?.length, 200);
});
