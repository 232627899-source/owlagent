// T94 · 引擎子进程 pid 台账（单元级·真跑真子进程）：登记/注销/逐项核对绝不误杀/启动回收/台账不可写降级。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  trackEngineChild,
  registerEnginePid,
  unregisterEnginePid,
  trackedEnginePids,
  verifyEnginePids,
  reclaimOrphanEngines,
  killProcessTree,
} from '../../src/runtime/engine-pids.js';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t94-pids-'));
}
function readPids(dir: string): number[] {
  const f = path.join(dir, 'engine-pids.json');
  if (!fs.existsSync(f)) return [];
  const rec = JSON.parse(fs.readFileSync(f, 'utf8')) as { pids?: number[] };
  return Array.isArray(rec.pids) ? rec.pids : [];
}
/** 假扮一个「引擎」子进程：真 node、真活着、命令行里绝无 owlagent_engine（正好当「绝不误杀」的攻击样本）。 */
function spawnFakeChild(): ReturnType<typeof spawn> {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
}

test('登记 / 注销：pid 逐条落进 engine-pids.json，注销后台账里不再有它', () => {
  const dir = tmpRoot();
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dir;
  try {
    registerEnginePid(123456);
    assert.ok(readPids(dir).includes(123456), '登记后台账必须含该 pid');
    assert.ok(trackedEnginePids().includes(123456), '内存真值同步');
    unregisterEnginePid(123456);
    assert.ok(!readPids(dir).includes(123456), '注销后台账里不再有它');
    registerEnginePid(0); // 非法 pid 一律忽略，绝不把 0/负数写进台账
    registerEnginePid(-1);
    assert.ok(!readPids(dir).some((p) => p <= 0), '非法 pid 绝不进台账');
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('trackEngineChild：真子进程登记进台账，子进程退出（close）后自动注销', async () => {
  const dir = tmpRoot();
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dir;
  const child = spawnFakeChild();
  try {
    trackEngineChild(child);
    const pid = child.pid!;
    assert.ok(readPids(dir).includes(pid), '子进程 pid 必须登记进台账');
    const closed = new Promise<void>((r) => child.once('close', () => r()));
    child.kill();
    await closed;
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!readPids(dir).includes(pid), '子进程收尾后台账必须自动注销该 pid');
  } finally {
    try { child.kill(); } catch { /* 已退出 */ }
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('逐项核对绝不误杀：映像不是 python / 命令行不含 owlagent_engine 的活进程一律不进回收名单', async () => {
  const child = spawnFakeChild();
  try {
    const hit = await verifyEnginePids([child.pid!, 99999999, 0, -3, process.pid]);
    assert.deepEqual(hit, [], '别人的 node 进程、已死 pid、非法 pid、自己，一个都不许动手');
  } finally {
    try { child.kill(); } catch { /* 已退出 */ }
  }
});

test('S-03·killProcessTree：杀整棵树——父进程拉起的孙进程一并收掉（ffmpeg 孤儿链的封口）；非法 pid 静默不炸', async () => {
  // 真树：父 node 拉起孙 node（孙每 200ms 写一次心跳文件）；杀父的树后，孙也必须死（心跳停更）。
  // 孙进程写成独立脚本文件，避开 -e 多层引号地狱。
  const dir = tmpRoot();
  const marker = path.join(dir, 'grandchild-hb.txt');
  const childScript = path.join(dir, 'grandchild.js');
  const parentScript = path.join(dir, 'parent.js');
  fs.writeFileSync(childScript, `setInterval(() => require('fs').writeFileSync(${JSON.stringify(marker)}, String(Date.now())), 200);\n`, 'utf8');
  fs.writeFileSync(parentScript, `require('child_process').spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: 'ignore', windowsHide: true }); setTimeout(() => {}, 60000);\n`, 'utf8');
  const parent = spawn(process.execPath, [parentScript], { stdio: 'ignore', windowsHide: true });
  try {
    // 等孙进程写出第一次心跳（最多 5s）
    let hb0 = 0;
    for (let i = 0; i < 25 && !hb0; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try { hb0 = Number(fs.readFileSync(marker, 'utf8')) || 0; } catch { /* 还没写出 */ }
    }
    assert.ok(hb0 > 0, '孙进程应该先活着（心跳文件写出了）');
    await killProcessTree(parent.pid);
    // 等一拍让孙进程心跳有机会再写；若孙还活着，1 秒内必更新
    const t0 = Number(fs.readFileSync(marker, 'utf8'));
    await new Promise((r) => setTimeout(r, 1000));
    const t1 = Number(fs.readFileSync(marker, 'utf8'));
    assert.equal(t1, t0, '三个平台都必须把孙进程一起收掉（心跳停更＝孙死了）');
    // 非法 pid：静默返回、绝不抛
    await killProcessTree(undefined);
    await killProcessTree(0);
    await killProcessTree(-5);
  } finally {
    try { parent.kill(); } catch { /* 已退出 */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动回收：台账里的已死 pid 与「不是引擎」的活进程都不动手，台账被清空，那个活进程仍然活着', async () => {
  const dir = tmpRoot();
  const child = spawnFakeChild();
  try {
    fs.writeFileSync(
      path.join(dir, 'engine-pids.json'),
      JSON.stringify({ pids: [99999999, child.pid], at: Date.now() }),
      'utf8',
    );
    // 兜底扫描会真查一次系统进程表，单测里关掉——本条要验的是「据台账逐项核对」这一段。
    const prevSweep = process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP;
    process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP = '0';
    const killed = await reclaimOrphanEngines(dir);
    if (prevSweep === undefined) delete process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP;
    else process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP = prevSweep;
    assert.equal(killed, 0, '核不上的一个都不许杀');
    assert.equal(child.exitCode, null, '别人的进程必须还活着（绝不误杀）');
    assert.ok(!readPids(dir).includes(99999999), '回收后台账不再留已死 pid');
  } finally {
    try { child.kill(); } catch { /* 已退出 */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('台账不可用时整模块降级 no-op：登记不抛、引擎照跑（数据根指向一个「是文件不是目录」的路径）', () => {
  const dir = tmpRoot();
  const prev = process.env.OWLAGENT_APP_DATA;
  const bogus = path.join(dir, '这是个文件不是目录');
  fs.writeFileSync(bogus, 'x', 'utf8');
  process.env.OWLAGENT_APP_DATA = bogus; // 往它下面写 engine-pids.json 必失败
  try {
    assert.doesNotThrow(() => registerEnginePid(222222), '台账写不进去也绝不能抛给调用方');
    assert.ok(trackedEnginePids().includes(222222), '内存真值照记（最坏只是这次没落盘）');
    unregisterEnginePid(222222);
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
