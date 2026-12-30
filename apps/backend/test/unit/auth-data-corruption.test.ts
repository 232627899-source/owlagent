import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthService } from '../../src/auth/service.js';
import { DataCorruptionError } from '../../src/core/safe-store.js';
import { EmptyFileError } from '../../src/storage/revision-store.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-p0-data-auth-'));
}

function healthyUsers(): { users: Array<Record<string, unknown>> } {
  const account = (username: string, role: 'admin' | 'user', profiles: boolean): Record<string, unknown> => ({
    username,
    passwordHash: 'hash',
    passwordSalt: 'salt',
    role,
    profileDir: username === 'admin' ? 'default' : username,
    modelAccess: { mode: 'all' },
    permissions: { profiles },
    disabled: false,
    createdAt: 1,
    updatedAt: 1,
  });
  return { users: [account('admin', 'admin', true), account('legacy', 'user', false)] };
}

function assertNoInitialization(root: string): void {
  assert.equal(fs.existsSync(path.join(root, 'initial-admin-password.txt')), false, '不得生成初始密码');
  assert.equal(fs.existsSync(path.join(root, '.token')), false, '不得继续生成静态令牌');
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

test('P0-DATA-01：auth 坏 JSON 停止全部初始化；恢复良好备份后存量迁移照常', () => {
  const root = tmp();
  try {
    const file = path.join(root, 'users.json');
    const goodBackup = path.join(root, 'users.good-backup.json');
    const raw = Buffer.from('{"users":\r\n[', 'utf8');
    fs.writeFileSync(file, raw);
    fs.writeFileSync(goodBackup, JSON.stringify(healthyUsers()));
    assert.throws(() => new AuthService(root).init(), (e: Error) => e instanceof DataCorruptionError);
    assert.deepEqual(fs.readFileSync(file), raw, '不得回空库后覆盖 users.json');
    assertNoInitialization(root);

    fs.copyFileSync(goodBackup, file);
    const recovered = new AuthService(root);
    assert.doesNotThrow(() => recovered.init());
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      users: Array<{ username: string; permissions: { profiles: boolean } }>;
      migrations?: Record<string, boolean>;
    };
    assert.equal(data.users.filter((u) => u.username === 'admin').length, 1, '恢复后不得重复建 admin');
    assert.equal(data.users.find((u) => u.username === 'legacy')?.permissions.profiles, true, '存量迁移保持不变');
    assert.equal(data.migrations?.profilesDefaultOpen, true);
    assert.equal(fs.existsSync(path.join(root, '.token')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：auth 空文件停止建 admin、迁移、初始密码和后续写回', () => {
  const root = tmp();
  try {
    const file = path.join(root, 'users.json');
    const raw = Buffer.from(' \r\n\t', 'utf8');
    fs.writeFileSync(file, raw);
    assert.throws(() => new AuthService(root).init(), (e: Error) => e instanceof EmptyFileError);
    assert.deepEqual(fs.readFileSync(file), raw);
    assertNoInitialization(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：auth 非 ENOENT 读取错误不得当成首次启动', () => {
  const root = tmp();
  try {
    const file = path.join(root, 'users.json');
    const raw = Buffer.from(JSON.stringify({ users: [] }), 'utf8');
    fs.writeFileSync(file, raw);
    withReadFault(file, () => {
      assert.throws(
        () => new AuthService(root).init(),
        (e: NodeJS.ErrnoException) => e.code === 'EACCES',
      );
    });
    assert.deepEqual(fs.readFileSync(file), raw);
    assertNoInitialization(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：auth 事故件留证失败也停止初始化且不谎称已备份', () => {
  const root = tmp();
  try {
    const file = path.join(root, 'users.json');
    const raw = Buffer.from('{"users":[', 'utf8');
    fs.writeFileSync(file, raw);
    withCopyFault(file, () => {
      assert.throws(
        () => new AuthService(root).init(),
        (e: Error) => {
          assert.ok(e instanceof DataCorruptionError);
          assert.match(e.message, /留证失败/);
          assert.doesNotMatch(e.message, /已备份为/);
          return true;
        },
      );
    });
    assert.deepEqual(fs.readFileSync(file), raw);
    assertNoInitialization(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：auth 真正 ENOENT 的健康首次启动仍创建 admin 和初始凭据', () => {
  const root = tmp();
  try {
    const auth = new AuthService(root);
    assert.doesNotThrow(() => auth.init());
    assert.deepEqual(auth.accounts.list().map((u) => u.username), ['admin']);
    assert.equal(fs.existsSync(path.join(root, 'initial-admin-password.txt')), true);
    assert.equal(fs.existsSync(path.join(root, '.token')), true);
    const data = JSON.parse(fs.readFileSync(path.join(root, 'users.json'), 'utf8')) as { migrations?: Record<string, boolean> };
    assert.equal(data.migrations?.profilesDefaultOpen, true, '健康首启的迁移账本项目不变');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
