// T102 · 初始密码清理：内置管理员一改密，明文初始密码文件就必须消失。
//
// 为什么非钉不可：<数据根>/initial-admin-password.txt 里躺着 admin 的**明文**初始口令。
// 云端部署时它就是一张长期有效的门卡——管理员改过密码之后它还留着，等于把一份过期但仍可能被复用的
// 凭据永久摊在服务器磁盘上。这条钉死：admin 改密即删、普通用户改密绝不误删、探针如实反映文件在不在。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountStore } from '../../src/auth/accounts.js';

const withTmpRoot = (fn: (root: string, store: AccountStore, initFile: string) => void): void => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t102-acc-'));
  try {
    const store = new AccountStore(root);
    store.ensureBuiltinAdmin();
    fn(root, store, path.join(root, 'initial-admin-password.txt'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

test('T102：建号即写初始密码文件，探针如实为真', () => {
  withTmpRoot((_root, store, initFile) => {
    assert.ok(fs.existsSync(initFile), '首次建内置管理员必须写出初始密码文件');
    assert.strictEqual(store.hasInitialPasswordFile(), true);
    assert.match(fs.readFileSync(initFile, 'utf8'), /内置管理员 admin 的初始密码：\S+/, '文件格式不变（首登引导按它取密码）');
  });
});

test('T102：admin 改密后初始密码文件被清除（存在＝0），探针随之为假', () => {
  withTmpRoot((_root, store, initFile) => {
    store.updateUser('admin', { password: '新密码12345678' });
    assert.strictEqual(fs.existsSync(initFile), false, '管理员改密后明文初始密码文件必须不存在');
    assert.strictEqual(store.hasInitialPasswordFile(), false);
    // 改密本身照常生效（不能为了删文件把改密搞坏）
    const acc = store.findByUsername('admin');
    assert.ok(acc && acc.passwordHash && acc.passwordSalt, '改密后散列与盐仍在');
  });
});

test('T102：普通用户改密绝不碰初始密码文件', () => {
  withTmpRoot((_root, store, initFile) => {
    store.createUser({ username: 'bob', password: 'abc12345' } as never);
    store.updateUser('bob', { password: 'bob新密码123' });
    assert.strictEqual(fs.existsSync(initFile), true, '普通用户改密绝不能顺手删掉管理员的初始密码文件');
    assert.strictEqual(store.hasInitialPasswordFile(), true);
  });
});

test('T102：改密幂等——文件已被删掉后再改一次密码不报错（rmSync force）', () => {
  withTmpRoot((_root, store, initFile) => {
    store.updateUser('admin', { password: '新密码12345678' });
    assert.strictEqual(fs.existsSync(initFile), false);
    store.updateUser('admin', { password: '再改一次12345678' }); // 不抛即为通过
    assert.strictEqual(store.hasInitialPasswordFile(), false);
  });
});

// ★X-16（2026-09-12）：T102 管「改密那一刻」，但 T102 上线**之前**就改过密码的机器（如用户本机·7/21 改的），
//   死口令文件没人触发删除、一直躺盘上——启动期清扫 sweepStaleInitialPassword 收这条存量缝。
test('X-16：启动清扫——文件口令与当前哈希对不上（死口令）→ 删；对得上（还没改密）→ 留', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-x16-acc-'));
  try {
    const store = new AccountStore(root);
    store.ensureBuiltinAdmin();
    const initFile = path.join(root, 'initial-admin-password.txt');
    assert.ok(fs.existsSync(initFile), '建号先写出文件（活口令期间它必需）');

    // ① 没改过密码（文件口令=当前口令）→ 清扫必须**留着**它
    store.sweepStaleInitialPassword();
    assert.ok(fs.existsSync(initFile), '仍是活口令时绝不删（首登引导还指着它）');

    // ② 模拟「T102 上线前改密的存量机」：直接把 admin 换成别的哈希（等于改密没触发删文件），文件还在
    store.updateUser('admin', { password: '改过的密码123' }); // 这一条会按 T102 删掉文件，所以先把文件手工写回（模拟存量残留）
    fs.writeFileSync(initFile, '内置管理员 admin 的初始密码：某旧口令xyz\n首次登录后请尽快修改。\n', 'utf8');
    store.sweepStaleInitialPassword();
    assert.strictEqual(fs.existsSync(initFile), false, '死口令文件必须被启动清扫删掉');

    // ③ 边界全不炸：没文件/没 admin/文件形状不对，都绝不动手
    store.sweepStaleInitialPassword(); // 没文件 → no-op
    fs.writeFileSync(initFile, '别的东西\n', 'utf8');
    store.sweepStaleInitialPassword();
    assert.ok(fs.existsSync(initFile), '文件形状不是本产品那份 → 不动（用户自己放的同名文件绝不误删）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
