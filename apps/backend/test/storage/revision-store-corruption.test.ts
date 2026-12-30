import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EmptyFileError, openRevisionStore } from '../../src/storage/revision-store.js';
import { DataCorruptionError } from '../../src/core/safe-store.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-p0-data-revision-'));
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

test('P0-DATA-01：revision-store 非法 JSON 先逐字留 corrupt 副本，再抛 DataCorruptionError', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'data.json');
    const raw = Buffer.from('{"users":\r\n  ["张三",\r\n', 'utf8');
    fs.writeFileSync(file, raw);
    const store = openRevisionStore<{ users: string[] }>(file, { users: [] });
    assert.throws(() => store.load(), (e: Error) => e instanceof DataCorruptionError);
    assert.deepEqual(fs.readFileSync(file), raw, '原件一个字节都不能改');
    const backups = fs.readdirSync(dir).filter((x) => x.startsWith('data.json.corrupt-'));
    assert.equal(backups.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(dir, backups[0])), raw, '留证必须是事故件的逐字副本');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-DATA-01：非法 JSON 留证失败仍抛 DataCorruptionError、文案诚实且保存不得写回', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'data.json');
    const raw = Buffer.from('{"users":[', 'utf8');
    fs.writeFileSync(file, raw);
    const store = openRevisionStore<{ users: string[] }>(file, { users: [] });
    withCopyFault(file, () => {
      assert.throws(
        () => store.save({ users: ['不得落盘'] }),
        (e: Error) => {
          assert.ok(e instanceof DataCorruptionError);
          assert.match(e.message, /留证失败/);
          assert.doesNotMatch(e.message, /已备份为/);
          return true;
        },
      );
    });
    assert.deepEqual(fs.readFileSync(file, undefined), raw);
    assert.equal(fs.readdirSync(dir).some((x) => x.includes('.corrupt-')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-DATA-01：空文件留证失败仍是错误，文案不得谎称已备份且保存不得写回', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'data.json');
    const raw = Buffer.from(' \r\n\t', 'utf8');
    fs.writeFileSync(file, raw);
    const store = openRevisionStore<{ users: string[] }>(file, { users: [] });
    withCopyFault(file, () => {
      assert.throws(
        () => store.save({ users: ['不得落盘'] }),
        (e: Error) => {
          assert.ok(e instanceof EmptyFileError);
          assert.match(e.message, /留证失败/);
          assert.doesNotMatch(e.message, /已备份为/);
          return true;
        },
      );
    });
    assert.deepEqual(fs.readFileSync(file), raw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-DATA-01：revision-store 仅真正 ENOENT 回退，其他读取错误原样抛出', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'data.json');
    const raw = Buffer.from('{"value":7}', 'utf8');
    fs.writeFileSync(file, raw);
    withReadFault(file, () => {
      assert.throws(
        () => openRevisionStore(file, { value: 0 }).load(),
        (e: NodeJS.ErrnoException) => e.code === 'EACCES',
      );
      assert.throws(
        () => openRevisionStore(file, { value: 0 }).currentRev(),
        (e: NodeJS.ErrnoException) => e.code === 'EACCES',
      );
    });
    assert.deepEqual(fs.readFileSync(file), raw);
    const missing = path.join(dir, 'missing.json');
    assert.deepEqual(openRevisionStore(missing, { value: 9 }).load(), { value: 9 });
    assert.equal(fs.existsSync(missing), false, '合法回退本身不得创建文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
