import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobScheduler } from '../../src/jobs/scheduler.js';
import { JobsStore } from '../../src/jobs/store.js';
import { DataCorruptionError } from '../../src/core/safe-store.js';
import { EmptyFileError } from '../../src/storage/revision-store.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-p0-data-jobs-'));
}

function attemptsProbe(): { value: { recover: number; release: number }; store: never } {
  const value = { recover: 0, release: 0 };
  const store = {
    recoverExpiredLeases: () => {
      value.recover += 1;
      return [];
    },
    releaseMine: () => {
      value.release += 1;
      return 0;
    },
    heartbeat: () => {},
  } as never;
  return { value, store };
}

function assertNoTimer(scheduler: JobScheduler): void {
  const state = scheduler as unknown as { timer: unknown; attemptHeartbeats: Set<unknown> };
  assert.equal(state.timer, null, '不得安装主调度 timer');
  assert.equal(state.attemptHeartbeats.size, 0, '预检失败不得安装任何真实 attempt 心跳 timer');
}

function withReadFault(file: string, body: () => void): void {
  const original = fs.readFileSync;
  (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = ((target: fs.PathOrFileDescriptor, options?: unknown) => {
    if (path.resolve(String(target)) === path.resolve(file)) {
      throw Object.assign(new Error('注入读取失败'), { code: 'EACCES' });
    }
    return Reflect.apply(original, fs, options === undefined ? [target] : [target, options]);
  }) as typeof fs.readFileSync;
  try {
    body();
  } finally {
    (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = original;
  }
}

function withCopyFault(file: string, body: () => void): void {
  const original = fs.copyFileSync;
  (fs as unknown as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = ((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
    if (path.resolve(String(src)) === path.resolve(file)) {
      throw Object.assign(new Error('注入留证失败'), { code: 'EACCES' });
    }
    return Reflect.apply(original, fs, mode === undefined ? [src, dest] : [src, dest, mode]);
  }) as typeof fs.copyFileSync;
  try {
    body();
  } finally {
    (fs as unknown as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = original;
  }
}

for (const fixture of [
  { name: '坏 JSON', raw: Buffer.from('{"users":\r\n{', 'utf8'), expected: DataCorruptionError },
  { name: '空文件', raw: Buffer.from(' \r\n\t', 'utf8'), expected: EmptyFileError },
] as const) {
  test(`P0-DATA-01：scheduler ${fixture.name} 预检失败即停，不恢复 attempt、不写 ledger、不装 timer`, () => {
    const root = tmp();
    const store = new JobsStore(root);
    const attempts = attemptsProbe();
    const scheduler = new JobScheduler(store, async () => ({ summary: '不得执行' }), attempts.store);
    try {
      const file = path.join(root, 'jobs.json');
      fs.writeFileSync(file, fixture.raw);
      assert.throws(() => scheduler.start(), (e: Error) => e instanceof fixture.expected);
      assert.deepEqual(fs.readFileSync(file), fixture.raw, '原字节不变，也就没有新 ledger');
      assert.equal(attempts.value.recover, 0);
      assertNoTimer(scheduler);
    } finally {
      scheduler.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('P0-DATA-01：scheduler 非 ENOENT 读取错误不得回空库初始化', () => {
  const root = tmp();
  const store = new JobsStore(root);
  const attempts = attemptsProbe();
  const scheduler = new JobScheduler(store, async () => ({ summary: '不得执行' }), attempts.store);
  try {
    const file = path.join(root, 'jobs.json');
    const raw = Buffer.from('{"users":{}}', 'utf8');
    fs.writeFileSync(file, raw);
    withReadFault(file, () => {
      assert.throws(() => scheduler.start(), (e: NodeJS.ErrnoException) => e.code === 'EACCES');
    });
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ledgerSince, undefined);
    assert.equal(attempts.value.recover, 0);
    assertNoTimer(scheduler);
  } finally {
    scheduler.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：scheduler 留证失败仍停止，原字节与 timer 状态不变', () => {
  const root = tmp();
  const store = new JobsStore(root);
  const attempts = attemptsProbe();
  const scheduler = new JobScheduler(store, async () => ({ summary: '不得执行' }), attempts.store);
  try {
    const file = path.join(root, 'jobs.json');
    const raw = Buffer.from('{"users":{', 'utf8');
    fs.writeFileSync(file, raw);
    withCopyFault(file, () => {
      assert.throws(
        () => scheduler.start(),
        (e: Error) => {
          assert.ok(e instanceof DataCorruptionError);
          assert.match(e.message, /留证失败/);
          assert.doesNotMatch(e.message, /已备份为/);
          return true;
        },
      );
    });
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.equal(attempts.value.recover, 0);
    assertNoTimer(scheduler);
  } finally {
    scheduler.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：refreshNextRuns 的 ledger 异常不得被吞掉后继续安装 timer', () => {
  const root = tmp();
  const store = new JobsStore(root);
  const scheduler = new JobScheduler(store, async () => ({ summary: '不得执行' }));
  try {
    fs.writeFileSync(path.join(root, 'jobs.json'), '{"users":{}}');
    (store as unknown as { ledgerSince: () => number }).ledgerSince = () => {
      throw new Error('注入 ledger 失败');
    };
    assert.throws(() => scheduler.start(), /注入 ledger 失败/);
    assertNoTimer(scheduler);
  } finally {
    scheduler.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：scheduler 真正 ENOENT 可初始化，良好备份恢复后可正常启动', () => {
  const missingRoot = tmp();
  const missingScheduler = new JobScheduler(new JobsStore(missingRoot), async () => ({ summary: 'ok' }));
  try {
    assert.doesNotThrow(() => missingScheduler.start());
    const initialized = JSON.parse(fs.readFileSync(path.join(missingRoot, 'jobs.json'), 'utf8')) as {
      users: Record<string, unknown>;
      ledgerSince?: number;
    };
    assert.deepEqual(initialized.users, {});
    assert.equal(typeof initialized.ledgerSince, 'number');
    assert.notEqual((missingScheduler as unknown as { timer: unknown }).timer, null);
  } finally {
    missingScheduler.stop();
    fs.rmSync(missingRoot, { recursive: true, force: true });
  }

  const root = tmp();
  const store = new JobsStore(root);
  const scheduler = new JobScheduler(store, async () => ({ summary: 'ok' }));
  try {
    const file = path.join(root, 'jobs.json');
    const goodBackup = path.join(root, 'jobs.good-backup.json');
    fs.writeFileSync(file, '{"users":{');
    fs.writeFileSync(goodBackup, '{"users":{},"ledgerSince":123}');
    assert.throws(() => scheduler.start(), (e: Error) => e instanceof DataCorruptionError);
    assertNoTimer(scheduler);
    fs.copyFileSync(goodBackup, file);
    assert.doesNotThrow(() => scheduler.start());
    assert.notEqual((scheduler as unknown as { timer: unknown }).timer, null);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ledgerSince, 123);
  } finally {
    scheduler.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
