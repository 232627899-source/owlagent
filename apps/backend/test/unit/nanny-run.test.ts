/* 2026-10-21：看护的看护·**真子进程**验收——不是单测判据，是真起两个进程看它拉不拉、停不停。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tryInstanceLock } from '../../../../scripts/instance-lock.mjs';

const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'nanny-run-entry.ts');
const FAKE_SUP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-supervisor.mjs');
// 子进程直接加载 tsx。经 tsx CLI 再派生会让 kill() 只结束外壳，真正的看护仍在后台。
const TSX = import.meta.resolve('tsx');

function startNanny(root: string, extraEnv: Record<string, string> = {}): ChildProcess {
  return spawn(process.execPath, ['--import', TSX, ENTRY], {
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: root,
      OWL_NANNY_SUP: FAKE_SUP,
      OWL_NANNY_INTERVAL_MS: '200',
      OWL_NANNY_STALE_MS: '150',
      OWL_NANNY_RESPAWN_GAP_MS: '300',
      ...extraEnv,
    },
    windowsHide: true,
    stdio: 'ignore',
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const count = (file: string): number => (fs.existsSync(file) ? fs.statSync(file).size : 0);

const running = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;

async function stopAndRemove(root: string, children: ChildProcess[]): Promise<void> {
  // 假监督器是独立进程。等它确认心跳已经停止，再删除目录，避免 Windows 上出现 ENOTEMPTY。
  fs.writeFileSync(path.join(root, 'backend.stop'), '1');
  const active = (): boolean => fs.readdirSync(root).some((name) => name.startsWith('fake-supervisor-active-'));
  try {
    for (let i = 0; i < 50 && (children.some(running) || active()); i++) await sleep(50);
    await Promise.all(children.filter(running).map(async (child) => {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }));
    assert.equal(active(), false, '清理前假监督器必须停止写入');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('监督器不在 → nanny 自动拉起；见到停止旗标 → 退出且不再拉', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-nanny-run-'));
  const marker = path.join(root, 'spawned.txt');
  const kid = startNanny(root);
  try {
    // 先确认脚本本身已启动，避免把加载 TypeScript 的时间算成看护的响应时间。
    for (let i = 0; i < 40 && !fs.existsSync(path.join(root, 'nanny.lock')); i++) await sleep(100);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'nanny.lock'), 'utf8')).pid, kid.pid);
    await sleep(1200);
    assert.ok(count(marker) >= 1, '没有锁时应拉起一次（真起了子进程）');
    const first = count(marker);
    fs.writeFileSync(path.join(root, 'backend.stop'), '1', 'utf8');
    await sleep(900);
    assert.equal(count(marker), first, '写停止旗标后不再拉起');
    await sleep(600);
    assert.equal(count(marker), first, '持续观察也不再拉');
    assert.equal(kid.exitCode, 0, '停止旗标必须让真正的看护退出');
    assert.equal(fs.existsSync(path.join(root, 'nanny.lock')), false);
    assert.equal(fs.existsSync(path.join(root, 'nanny.lock.lck')), false);
  } finally {
    await stopAndRemove(root, [kid]);
  }
});

test('第二个 nanny 直接退出（单例），不会把监督器拉两遍', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-nanny-one-'));
  const marker = path.join(root, 'spawned.txt');
  const a = startNanny(root);
  const children = [a];
  try {
    // 等第一个 nanny 真把锁写下来（tsx 冷启动在忙机器上可能超 1 秒）——否则第二个会以为没人、也跟着拉起
    for (let i = 0; i < 40 && !fs.existsSync(path.join(root, 'nanny.lock')); i++) await sleep(100);
    assert.ok(fs.existsSync(path.join(root, 'nanny.lock')), '第一个 nanny 应已写下自己的锁');
    const b = startNanny(root);
    children.push(b);
    await sleep(700);
    const c = startNanny(root);
    children.push(c);
    await sleep(900);
    // 确认两个后来者确实完成了登记尝试，避免把尚未加载完成当成单例验证成功。
    for (let i = 0; i < 40 && (running(b) || running(c)); i++) await sleep(100);
    assert.equal(b.exitCode, 0, '第二个看护应正常退出');
    assert.equal(c.exitCode, 0, '第三个看护应正常退出');
    assert.ok(running(a), '原看护仍应在岗');
    // 假监督器自己会一直活着并维持心跳 → 正常情况下只应拉起一次
    assert.equal(count(marker), 1, '三个 nanny 实例只该拉起一次监督器');
  } finally {
    await stopAndRemove(root, children);
  }
});
test('快速切换访问模式时，旧看护在下一次 20 秒巡检之前响应停止信号', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-nanny-stop-'));
  fs.writeFileSync(path.join(root, 'supervisor.lock'), JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
  const kid = startNanny(root, { OWL_NANNY_INTERVAL_MS: '20000', OWL_NANNY_STALE_MS: '90000' });
  try {
    for (let n = 0; n < 100 && !fs.existsSync(path.join(root, 'nanny.lock')); n++) await sleep(50);
    assert.ok(fs.existsSync(path.join(root, 'nanny.lock')));
    fs.writeFileSync(path.join(root, 'backend.stop'), '1');
    for (let n = 0; n < 50 && kid.exitCode === null; n++) await sleep(50);
    assert.equal(kid.exitCode, 0, '切换前必须先退出旧看护');
    assert.equal(count(path.join(root, 'spawned.txt')), 0);
  } finally {
    await stopAndRemove(root, [kid]);
  }
});

test('旧看护被接管后及时退出，不能再覆盖接任者的心跳或重拉监督器', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-nanny-handoff-'));
  const marker = path.join(root, 'spawned.txt');
  const lock = path.join(root, 'nanny.lock');
  const sup = path.join(root, 'supervisor.lock');
  fs.writeFileSync(sup, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
  const kid = startNanny(root, { OWL_NANNY_STALE_MS: '90000' });
  try {
    // 接任者和看护的心跳写入遵循同一短锁协议，仍在原有等待窗口内完成交接。
    let unlock: ReturnType<typeof tryInstanceLock> = null;
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(lock)) {
        unlock = tryInstanceLock(lock);
        if (unlock) break;
      }
      await sleep(50);
    }
    assert.ok(unlock, '交接前必须取得看护短锁');
    let next: string;
    try {
      assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, kid.pid);
      next = JSON.stringify({ pid: process.pid, at: Date.now() });
      const temp = lock + '.next';
      fs.writeFileSync(temp, next);
      fs.renameSync(temp, lock);
      fs.unlinkSync(sup);
    } finally {
      unlock();
    }
    for (let i = 0; i < 50 && kid.exitCode === null; i++) await sleep(50);
    assert.equal(kid.exitCode, 0, '已被接管的旧看护没有退出');
    assert.equal(fs.readFileSync(lock, 'utf8'), next);
    assert.equal(count(marker), 0, '旧看护无权再拉起监督器');
  } finally {
    await stopAndRemove(root, [kid]);
  }
});
