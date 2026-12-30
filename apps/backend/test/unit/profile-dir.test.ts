// C25-E · auth/profile-dir.ts 补测（此前零测试）。
// 这只函数决定「每个账号的数据落在哪个目录」——撞目录＝两个人的数据混在一起，
// 路径穿越串漏出去＝有人能把别人的数据根写穿。两件都是红线，逐条钉住。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileDirName } from '../../src/auth/profile-dir.js';

test('C25·目录名①：内置管理员 admin 固定 default（历史数据根的名字，改了老用户的数据就找不到了）', () => {
  assert.equal(profileDirName('admin', 'admin'), 'default', '内置管理员 → default');
  assert.equal(profileDirName('admin', 'user'), 'default', 'admin 这个名字与角色无关，一律 default');
});

test('C25·目录名②：角色前缀 a/u 区分，且同名不同角色不会撞（前缀是目录名的第一个字符）', () => {
  const a = profileDirName('zhang', 'admin');
  const u = profileDirName('zhang', 'user');
  assert.ok(a.startsWith('a-'), `管理员前缀 a-，实得 ${a}`);
  assert.ok(u.startsWith('u-'), `普通用户前缀 u-，实得 ${u}`);
  assert.notEqual(a, u, '同名不同角色目录名不同');
  assert.match(a, /^[a-z]/, '首字符必须是字母（由前缀保证）');
});

test('C25·目录名③：中文/emoji 用户名规整后不为空且互不撞（哈希后缀是防撞的唯一保险）', () => {
  const n1 = profileDirName('用户', 'user');
  const n2 = profileDirName('李老师', 'user');
  const n3 = profileDirName('🐱猫', 'user');
  assert.notEqual(n1, n2, '两个中文名规整后 slug 都为空，靠哈希后缀区分——绝不许撞');
  assert.notEqual(n1, n3, '中文与 emoji 名同样不撞');
  for (const n of [n1, n2, n3]) {
    assert.match(n, /^u-[0-9a-f]{8}$/, `slug 为空时形如 u-<8位哈希>，实得 ${n}`);
  }
});

test('C25·目录名④：同一个用户名永远得到同一个目录（确定性——换台机器/重启后数据还在原处）', () => {
  for (const name of ['alice', '用户', 'A_b-C', 'x'.repeat(200)]) {
    assert.equal(profileDirName(name, 'user'), profileDirName(name, 'user'), `「${name.slice(0, 10)}…」两次调用必须完全相同`);
  }
});

test('C25·目录名⑤★路径穿越串一律出不了目录名（.. / 斜杠 / 反斜杠 / 盘符 / 空字节全被规整掉）', () => {
  const evil = [
    '../../etc/passwd',
    '..\\..\\Windows\\System32',
    'C:/Windows',
    'a/../../b',
    '....//....//x',
    'foo\u0000bar',
    './.ssh/id_rsa',
    '~/.owlagent/app',
    'a%2e%2e%2fb',
  ];
  for (const name of evil) {
    const dir = profileDirName(name, 'user');
    assert.ok(!dir.includes('..'), `「${name}」→「${dir}」不得含 ..（否则可跳出数据根）`);
    assert.ok(!dir.includes('/') && !dir.includes('\\'), `「${name}」→「${dir}」不得含路径分隔符`);
    assert.ok(!dir.includes(':'), `「${name}」→「${dir}」不得含盘符冒号`);
    assert.ok(!/[\u0000-\u001f]/.test(dir), `「${name}」→「${dir}」不得含控制字符`);
    assert.match(dir, /^[a-z0-9_-]+$/, `「${name}」→「${dir}」只许 [a-z0-9_-]`);
    assert.match(dir, /^[au]-/, `「${name}」→「${dir}」仍带角色前缀`);
  }
});

test('C25·目录名⑥：超长用户名截到 40 字符以内（Windows 路径长度上限下不炸），且截断后仍不撞', () => {
  const long1 = 'z'.repeat(300);
  const long2 = 'z'.repeat(301);
  const d1 = profileDirName(long1, 'user');
  const d2 = profileDirName(long2, 'user');
  assert.ok(d1.length <= 40, `目录名不超过 40 字符，实得 ${d1.length}`);
  assert.ok(d2.length <= 40, `目录名不超过 40 字符，实得 ${d2.length}`);
  assert.notEqual(d1, d2, '★两个只差一个字符的超长名，截断后仍必须不同（哈希后缀在 slice(0,24) 之后拼上，正是为此）');
});

test('C25·目录名⑦：连续/首尾的非法字符被折叠，不留下 --- 或首尾横线这种脏名字', () => {
  const d = profileDirName('--a!!!@@@b--', 'user');
  assert.ok(!d.includes('---'), `不得出现三连横线，实得 ${d}`);
  assert.ok(!d.startsWith('-') && !d.endsWith('-'), `首尾不得是横线，实得 ${d}`);
  assert.ok(d.startsWith('u-a-b-'), `规整后应形如 u-a-b-<哈希>，实得 ${d}`);
});
