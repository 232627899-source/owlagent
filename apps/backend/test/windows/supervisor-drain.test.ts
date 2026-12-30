import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readSupervisorLock } from '../../src/runtime/process-guard.js';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

test('停止旗标先到时，看护等待后台写完并退出才释放锁，不会中途切断或重启', { timeout: 30_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-supervisor-drain-'));
  const data = path.join(root, 'data');
  const scripts = path.join(root, 'scripts');
  const dist = path.join(root, 'apps/backend/dist');
  try {
    for (const dir of [data, scripts, dist]) fs.mkdirSync(dir, { recursive: true });
    for (const name of ['supervisor.mjs', 'supervisor-policy.mjs', 'supervisor-forensics.mjs', 'instance-lock.mjs']) {
      const original = fileURLToPath(new URL('../../../../scripts/' + name, import.meta.url));
      fs.copyFileSync(original, path.join(scripts, name));
    }
    // 跨过真实的 5 秒探测周期。未分离的子进程在 Windows 上会随监督器提前退出。
    fs.writeFileSync(path.join(dist, 'index.js'), `
      const fs = require('node:fs');
      const dir = process.env.OWLAGENT_APP_DATA + '/';
      const pending = dir + 'pending-' + process.pid;
      fs.writeFileSync(pending, 'delivery', { flag: 'wx' });
      fs.writeFileSync(dir + 'backend.stop', 'stop');
      setTimeout(() => {
        if (!fs.existsSync(dir + 'supervisor.lock')) process.exit(2);
        fs.renameSync(pending, dir + 'committed-' + process.ppid + '-' + process.pid);
        process.exit(0);
      }, 5600);
    `);
    const child = spawn(process.execPath, [path.join(scripts, 'supervisor.mjs')], {
      cwd: root, windowsHide: true, timeout: 22_000, killSignal: 'SIGKILL',
      env: { ...process.env, OWLAGENT_APP_DATA: data, OWLAGENT_SUP_DETACHED: '1', OWLAGENT_WER_DUMPS: '0' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, errors);
    const receipts = fs.readdirSync(data).filter(name => /^(committed|pending)-/.test(name));
    assert.equal(receipts.length, 1);
    const [state, owner, writer] = receipts[0].split('-');
    assert.equal(state, 'committed');
    assert.equal(Number(owner), child.pid);
    assert.ok(Number(writer) > 0);
    assert.equal(fs.existsSync(path.join(data, 'supervisor.lock')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function supervisorRace(replaceOwner: boolean, collision?: 'brief' | 'takeover' | 'held') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-supervisor-race-'));
  const data = path.join(root, 'data');
  const scripts = path.join(root, 'scripts');
  const dist = path.join(root, 'apps/backend/dist');
  const lock = path.join(data, 'supervisor.lock');
  const stopped: Promise<unknown[]>[] = [];
  const errors: string[] = [];
  const receipt = (pid: number | undefined) => fs.existsSync(path.join(data, 'started-' + pid));
  async function until(ready: () => boolean) {
    const end = Date.now() + 12_000;
    while (!ready()) {
      if (Date.now() >= end) assert.fail('等待看护进程超时 ' + errors.join(' '));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const launch = (pause: boolean) => {
    const args = pause ? ['--require', path.join(root, 'pause.cjs')] : [];
    const child = spawn(process.execPath, [...args, path.join(scripts, 'supervisor.mjs')], {
      cwd: root, windowsHide: true, timeout: 30_000, killSignal: 'SIGKILL',
      env: { ...process.env, OWLAGENT_APP_DATA: data, OWLAGENT_SUP_DETACHED: '1', OWLAGENT_WER_DUMPS: '0' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { errors.push(chunk); });
    stopped.push(once(child, 'close'));
    return child;
  };
  try {
    for (const dir of [data, scripts, dist]) fs.mkdirSync(dir, { recursive: true });
    for (const name of ['supervisor.mjs', 'supervisor-policy.mjs', 'supervisor-forensics.mjs', 'instance-lock.mjs']) {
      fs.copyFileSync(fileURLToPath(new URL('../../../../scripts/' + name, import.meta.url)), path.join(scripts, name));
    }
    fs.writeFileSync(path.join(dist, 'index.js'), `
      const fs = require('node:fs');
      const dir = process.env.OWLAGENT_APP_DATA + '/';
      fs.writeFileSync(dir + 'started-' + process.ppid, 'yes', { flag: 'wx' });
      setInterval(() => { if (fs.existsSync(dir + 'backend.stop')) process.exit(0); }, 25);
      setTimeout(() => process.exit(1), 28000);
    `);
    if (collision) {
      // 只在测试子进程中模拟占用或接管。真实的看护进程负责读写锁并退出。
      fs.writeFileSync(path.join(root, 'pause.cjs'), `
        const fs = require('node:fs');
        const path = require('node:path');
        const dir = process.env.OWLAGENT_APP_DATA;
        const original = fs.unlinkSync;
        let attempts = 0;
        fs.unlinkSync = function (file) {
          if (file === path.join(dir, 'supervisor.lock')) {
            attempts++;
            fs.writeFileSync(path.join(dir, 'attempt-' + attempts), '', { flag: 'wx' });
            if ('${collision}' === 'takeover' && attempts === 1) {
              fs.writeFileSync(file, JSON.stringify({ pid: ${process.pid}, startedAt: 1, heartbeatAt: 1 }));
            }
            if ('${collision}' === 'held' || attempts <= 2) {
              throw Object.assign(new Error('shared lock'), { code: process.platform === 'win32' ? 'EPERM' : 'EBUSY' });
            }
          }
          return original(file);
        };
      `);
      const first = launch(true);
      await until(() => receipt(first.pid));
    } else if (replaceOwner) {
      const first = launch(false);
      await until(() => receipt(first.pid));
      // 模拟其他看护已接管。原实例退出时不能删掉新实例的记录。
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), heartbeatAt: Date.now() }));
    } else {
      // 用父进程的 PID 和旧心跳模拟锁过期，让第一个看护读完旧记录后停在 PID 探测处。
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: 1, heartbeatAt: 1 }));
      fs.writeFileSync(path.join(root, 'pause.cjs'), `
        const fs = require('node:fs');
        const dir = process.env.OWLAGENT_APP_DATA + '/';
        const kill = process.kill;
        process.kill = function (pid, signal) {
          if (pid === ${process.pid} && signal === 0 && !fs.existsSync(dir + 'go')) {
            fs.writeFileSync(dir + 'read', 'yes');
            const end = Date.now() + 12000;
            while (!fs.existsSync(dir + 'go') && Date.now() < end)
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
          return kill.call(process, pid, signal);
        };
      `);
      const first = launch(true);
      await until(() => fs.existsSync(path.join(data, 'read')));
      const second = launch(false);
      await until(() => second.exitCode !== null || receipt(second.pid));
      fs.writeFileSync(path.join(data, 'go'), 'go');
      await until(() => first.exitCode !== null || receipt(first.pid));
      const owners = [first.pid, second.pid].filter(receipt);
      assert.equal(owners.length, 1, '两个看护都启动了后台');
      assert.equal(readSupervisorLock(data).pid, owners[0]);
    }
  } finally {
    fs.writeFileSync(path.join(data, 'go'), 'go');
    fs.writeFileSync(path.join(data, 'backend.stop'), 'stop');
    try {
      const exits = await Promise.all(stopped);
      for (const [code] of exits) assert.equal(code, 0, errors.join(' '));
      if (replaceOwner) assert.equal(readSupervisorLock(data).pid, process.pid);
      if (collision) {
        const attempts = fs.readdirSync(data).filter(name => /^attempt-\d+$/.test(name)).length;
        if (collision === 'brief') {
          assert.equal(attempts, 3);
          assert.equal(fs.existsSync(lock), false);
        } else if (collision === 'takeover') {
          assert.equal(attempts, 1);
          assert.equal(readSupervisorLock(data).pid, process.pid);
        } else {
          assert.ok(attempts > 1 && attempts <= 9);
          assert.equal(fs.existsSync(lock), true);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

test('两个看护同一时间接管旧锁时只启动一个后台', { timeout: 50_000 }, () => supervisorRace(false));
test('旧看护退出时保留后来的看护已经接管的锁', { timeout: 50_000 }, () => supervisorRace(true));
test('看护退出遇到短暂占用时会清掉自己的锁', { timeout: 50_000 }, () => supervisorRace(false, 'brief'));
test('退出重试时若已换了持有人就保留新锁', { timeout: 50_000 }, () => supervisorRace(false, 'takeover'));
test('退出时锁一直被占用也不会无限等待', { timeout: 50_000 }, () => supervisorRace(false, 'held'));
