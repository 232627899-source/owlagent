// RWR-D05 · 并发与修订：两个写者基于同一修订保存 → 恰一个成功、另一方 RevisionConflict（可重试）；
// 修订号单调不倒退；跨进程锁（活持有拒绝 + 死持有/心跳超时接管 + 只释放自己的锁）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openRevisionStore, RevisionConflictError, acquireLock, releaseLock, heartbeatLock, lockPathFor } from '../../src/storage/revision-store.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-d05c-'));
}

test('并发丢更新根治：同一修订的两个写者，恰一个成功、另一方拿到冲突', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'c.json');
    const a = openRevisionStore<{ who: string }>(f, { who: '' });
    const b = openRevisionStore<{ who: string }>(f, { who: '' });
    a.load();
    b.load(); // 两个写者都基于 rev=0
    a.save({ who: 'A' }); // A 先提交
    assert.throws(() => b.save({ who: 'B' }), (e: Error) => e instanceof RevisionConflictError);
    // B 重读最新后重试 → 成功（可重试语义）
    b.load();
    b.save({ who: 'B2' });
    assert.strictEqual(openRevisionStore(f, { who: '' }).load().who, 'B2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('修订号单调：保存一次 +1，永不倒退/重复；__rev__ 不泄进业务数据', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'r.json');
    const st = openRevisionStore<{ list: number[] }>(f, { list: [] });
    st.load();
    for (let i = 1; i <= 5; i++) st.save({ list: [i] });
    const st2 = openRevisionStore(f, {});
    const v = st2.load() as { list: number[] };
    assert.deepStrictEqual(v.list, [5]);
    assert.strictEqual(st2.currentRev(), 5);
    assert.ok(!('__rev__' in v), '修订键不泄进业务数据');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('跨进程锁：活持有者拒绝第二锁（信息含 pid）；持有者死了/心跳超时 → 接管并留 .stale；只释放自己的锁', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'l.json');
    const info = acquireLock(f);
    assert.ok(fs.existsSync(lockPathFor(f)));
    assert.throws(() => acquireLock(f), (e: Error) => e.message.includes(`pid=${info.pid}`));
    // 死持有者（PID 不存在）→ 接管
    fs.writeFileSync(lockPathFor(f), JSON.stringify({ pid: 99999999, host: 'x', acquiredAt: 1, heartbeatAt: Date.now() }));
    const info2 = acquireLock(f);
    const stale = fs.readdirSync(dir).filter((x) => x.includes('.stale-'));
    assert.ok(stale.length >= 1, '接管前把过期锁留 .stale 备查');
    // 心跳超时同样接管
    fs.writeFileSync(lockPathFor(f), JSON.stringify({ pid: process.pid, host: 'x', acquiredAt: 1, heartbeatAt: Date.now() - 60_000 }));
    const info3 = acquireLock(f);
    heartbeatLock(f, info3);
    // 只释放自己的锁：别人（info2）的锁不被 info3 之外的人删
    releaseLock(f, { pid: -1, host: '', acquiredAt: 0, heartbeatAt: 0 } as never);
    assert.ok(fs.existsSync(lockPathFor(f)));
    releaseLock(f, info3);
    assert.ok(!fs.existsSync(lockPathFor(f)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真跨进程：子进程取锁→释放→本进程可取（锁文件跨进程真实生效）', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'x.json');
    const holder = path.join(dir, 'holder.mts');
    const url = new URL('../../src/storage/revision-store.ts', import.meta.url).href;
    fs.writeFileSync(holder, [
      "import { acquireLock, releaseLock } from '" + url + "';",
      'const info = acquireLock(process.argv[2]);',
      "console.log('LOCKED ' + info.pid);",
      'releaseLock(process.argv[2], info);',
    ].join('\n'));
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), holder, f], {
      encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr || r.error?.message);
    assert.ok((r.stdout || '').includes('LOCKED'), '子进程取锁成功：' + (r.stderr || '').slice(0, 160));
    const mine = acquireLock(f); // 子进程已释放 → 本进程可取（跨进程锁真实生效）
    releaseLock(f, mine);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
