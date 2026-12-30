/**
 * 落盘安全的平台部分（2026-12-23）：盘分不分大小写按实测、敏感临时件只许本人读、数据根与主密钥收紧权限、
 * 恢复出来的文件不许同机他人读、写盘失败不留残留、老残留清扫、常用指令满了还能学新的、多块盘各算各的。
 * 全部真读写临时目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foldNameKey, foldsCase } from '../../src/core/platform/fs-case.js';
import { makePrivateTmp, sweepPrivateTmp } from '../../src/core/platform/private-tmp.js';
import { secureDataRoot } from '../../src/config/paths.js';
import { Vault } from '../../src/core/vault.js';
import { sweepAtomicLeftovers, writeJsonAtomic, writeTextAtomic } from '../../src/core/safe-store.js';
import { applyZipToDirectory, backupExcluded, zipFileListToChunks } from '../../src/core/zip.js';
import { SuggestionStore } from '../../src/home/suggestions.js';
import { sampleDisk } from '../../src/core/disk-monitor.js';
import { AccountStore } from '../../src/auth/accounts.js';

const POSIX = { skip: process.platform === 'win32' ? '权限位只在 macOS / Linux 上有意义' : false };
const mode = (p: string): number => fs.statSync(p).mode & 0o777;
function tmp(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-pstore-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('分不分大小写：判断与这块盘的真实行为一致，且不留下探针文件', (t) => {
  const dir = tmp(t);
  const said = foldsCase(dir);
  assert.deepEqual(fs.readdirSync(dir), [], '空目录探测后要收拾干净');
  fs.writeFileSync(path.join(dir, 'Probe.txt'), 'x');
  const real = fs.existsSync(path.join(dir, 'pROBE.TXT'));
  assert.equal(said, real);
  assert.equal(foldNameKey('Alice', dir) === foldNameKey('alice', dir), real);
  assert.equal(foldsCase(path.join(dir, '还没建', 'x')), real, '目录还没建时按最近的上级判');
});

test('数据盘不分大小写时，不许建只差大小写的两个用户（会共用一个文件夹）；分大小写的盘照旧', (t) => {
  const dir = tmp(t);
  const store = new AccountStore(dir);
  store.createUser({ username: 'Alice', password: 'secret-123456' });
  const twin = (): unknown => store.createUser({ username: 'alice', password: 'secret-123456' });
  if (foldsCase(dir)) assert.throws(twin, /只差大小写/);
  else assert.doesNotThrow(twin);
  assert.throws(() => store.createUser({ username: 'Alice', password: 'secret-123456' }), /已存在/);
  assert.doesNotThrow(() => store.assertRenamable('Alice', 'ALICE'), '同一个人只改大小写不算撞名');
});

test('私有临时目录：只有本人能进、名字猜不到；过期才清，别人的名字和同名链接不碰', POSIX, (t) => {
  const outside = tmp(t);
  fs.writeFileSync(path.join(outside, 'keep'), 'x');
  const a = makePrivateTmp('oa-ptest-');
  const b = makePrivateTmp('oa-ptest-');
  const link = path.join(os.tmpdir(), `oa-ptest-1-abcdef`);
  fs.symlinkSync(outside, link);
  t.after(() => { a.dispose(); b.dispose(); fs.rmSync(link, { force: true }); });
  assert.notEqual(a.dir, b.dir);
  assert.equal(mode(a.dir), 0o700);
  fs.writeFileSync(a.file('x.zip'), 'x');
  const old = (Date.now() - 7 * 3600_000) / 1000;
  fs.utimesSync(a.dir, old, old);
  fs.lutimesSync(link, old, old);
  sweepPrivateTmp('oa-ptest-', 6 * 3600_000);
  assert.equal(fs.existsSync(a.dir), false, '过期的清掉');
  assert.equal(fs.existsSync(b.dir), true, '刚建的不碰');
  assert.equal(fs.existsSync(path.join(outside, 'keep')), true, '绝不顺着链接删到别处');
});

test('数据根：新建的收成 0700；用户自己指定的旧目录不擅自改，只要求提醒', POSIX, (t) => {
  const dir = tmp(t);
  const made = path.join(dir, 'new');
  fs.mkdirSync(made, { mode: 0o755 });
  assert.equal(secureDataRoot(made, true), false);
  assert.equal(mode(made), 0o700);
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o755);
  assert.equal(secureDataRoot(shared, false), true, '要提醒');
  assert.equal(mode(shared), 0o755, '权限原样不动');
  assert.equal(secureDataRoot(path.join(dir, 'gone'), false), true);
});

test('主密钥文件权限过宽 → 启动时收成 0600，内容一个字节不变，密文照样解得开', POSIX, (t) => {
  const dir = tmp(t);
  const secret = new Vault(dir).encrypt('hi');
  const files = ['.vault-key', '.vault-key.bak'].map((f) => path.join(dir, f));
  const raw = fs.readFileSync(files[0], 'utf8');
  for (const f of files) fs.chmodSync(f, 0o644);
  const v = new Vault(dir);
  for (const f of files) assert.equal(mode(f), 0o600, f);
  assert.equal(fs.readFileSync(files[0], 'utf8'), raw);
  assert.equal(v.decrypt(secret), 'hi');
});

async function makeBackup(src: string, names: string[], dest: string): Promise<void> {
  const chunks: Buffer[] = [];
  await zipFileListToChunks(names.map((name) => ({ name, abs: path.join(src, name) })), (b) => { chunks.push(Buffer.from(b)); });
  fs.writeFileSync(dest, Buffer.concat(chunks));
}

test('一键恢复：主密钥、账号库解出来就只有本人能读，过程中的暂存目录也是', POSIX, async (t) => {
  const src = tmp(t);
  const dest = tmp(t);
  const names = ['.vault-key', '.vault-key.bak', 'users.json', 'models.json'];
  for (const n of names) fs.writeFileSync(path.join(src, n), `{"n":"${n}"}`);
  const zip = path.join(src, 'b.zip');
  await makeBackup(src, names, zip);
  for (const source of [zip, fs.readFileSync(zip)]) {
    let staging = 0;
    await applyZipToDirectory(source, dest, {
      onCommitStart: () => { staging = mode(path.join(dest, String(fs.readdirSync(dest).find((n) => n.startsWith('_restore-staging'))))); },
    });
    assert.equal(staging, 0o700);
    for (const n of names) {
      assert.equal(mode(path.join(dest, n)), 0o600, n);
      assert.equal(fs.readFileSync(path.join(dest, n), 'utf8'), `{"n":"${n}"}`);
    }
  }
});

test('系统代理的还原存档只属于这台电脑：不进备份；别处同名文件照常进', () => {
  assert.equal(backupExcluded('vpn-sysproxy.json'), true);
  assert.equal(backupExcluded('memory/vpn-sysproxy.json'), false);
});

test('写入或刷盘失败：临时文件当场删掉、原文件不动、原来的错照抛', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'a.json');
  writeJsonAtomic(file, { v: 1 });
  const real = fs.fsyncSync;
  const full = Object.assign(new Error('磁盘满了'), { code: 'ENOSPC' });
  fs.fsyncSync = () => { throw full; };
  try {
    for (let i = 0; i < 3; i++) {
      assert.throws(() => writeJsonAtomic(file, { v: 2 }), (e) => e === full);
      assert.throws(() => writeTextAtomic(file, 'x', { secret: true }), (e) => e === full);
    }
  } finally {
    fs.fsyncSync = real;
  }
  assert.deepEqual(fs.readdirSync(dir), ['a.json'], '一个残留都不许留');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1 });
});

test('老残留清扫：子目录里的也清；没过 24 小时的、名字对不上的、大目录里的不碰', (t) => {
  const dir = tmp(t);
  const old = (Date.now() - 25 * 3600_000) / 1000;
  const put = (rel: string, aged: boolean): string => {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x');
    if (aged) fs.utimesSync(f, old, old);
    return f;
  };
  const gone = [put('a.json.tmp-1-2', true), put('conversations/u/c.json.tmp-1-2', true)];
  const kept = [put('b.json.tmp-1-2', false), put('note.tmp', true), put('files/u/x.tmp-1-2', true)];
  assert.equal(sweepAtomicLeftovers(dir, 0), 1, '第一层');
  assert.equal(sweepAtomicLeftovers(dir, 3), 1, '子目录');
  for (const f of gone) assert.equal(fs.existsSync(f), false, f);
  for (const f of kept) assert.equal(fs.existsSync(f), true, f);
});

test('常用指令满 50 条后：反复用的新指令学得进来，高频的老指令不被挤掉', (t) => {
  const store = new SuggestionStore(tmp(t));
  for (let i = 0; i < 50; i++) for (let k = 0; k < (i < 5 ? 5 : 1); k++) store.record('u', `老指令 ${i}`);
  for (let i = 0; i < 9; i++) store.record('u', '新指令');
  const top = store.top('u', 50);
  assert.equal(top[0], '新指令', '用了 9 次，该排第一');
  for (let i = 0; i < 5; i++) assert.ok(top.includes(`老指令 ${i}`), `高频老指令 ${i} 要留着`);
  assert.equal(top.length, 50);
});

test('磁盘余量：同一块盘算一处，不同的盘各算各的', POSIX, (t) => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.equal(sampleDisk(dir).volume, sampleDisk(path.join(dir, 'sub')).volume);
  const other = ['/dev', '/proc', '/sys', '/dev/shm'].find((p) => fs.existsSync(p) && fs.statSync(p).dev !== fs.statSync(dir).dev);
  if (!other) return t.diagnostic('这台机器上没有第二个挂载点可比');
  const link = path.join(dir, 'link');
  fs.symlinkSync(other, link);
  assert.notEqual(sampleDisk(link).volume, sampleDisk(dir).volume, '链接到别的盘上的目录，要算那块盘');
});
