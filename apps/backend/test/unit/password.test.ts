// C25-E · auth/password.ts 补测（此前零测试）。
//
// 为什么它必须有测试：这是全站口令的唯一哈希/校验件（scrypt + 每用户随机盐 + timingSafeEqual 恒定时间比较）。
// 本卡侦察阶段的方案曾建议把它从「无测试文件」名单里剔掉、好让数字凑成文档写的 13——那等于拿数字对齐
// 换安全覆盖面。实测它在 apps/backend/test/ 全体测试文本里**零命中**，是真的零测试，故照实补上。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, verifyPasswordAsync, MIN_PASSWORD_LENGTH } from '../../src/auth/password.js';

test('C25·口令①：同一口令两次哈希，盐与哈希都不同（每用户随机盐——彩虹表/撞库一次算不出两个人）', () => {
  const a = hashPassword('pw123456');
  const b = hashPassword('pw123456');
  assert.notEqual(a.salt, b.salt, '两次的盐必须不同（盐固定＝同口令同哈希，一次泄露全员遭殃）');
  assert.notEqual(a.hash, b.hash, '两次的哈希必须不同');
  assert.match(a.salt, /^[0-9a-f]{32}$/, '盐＝16 字节随机数的十六进制（32 个 hex 字符）');
  assert.match(a.hash, /^[0-9a-f]{128}$/, '哈希＝64 字节 scrypt 派生的十六进制（128 个 hex 字符）');
  assert.ok(!a.hash.includes('pw123456'), '哈希里绝不能出现明文口令');
});

test('C25·口令②：正确口令验得过、错口令验不过（含只差一个字符、大小写、前后空格）', () => {
  const { hash, salt } = hashPassword('Correct-Horse-9');
  assert.equal(verifyPassword('Correct-Horse-9', hash, salt), true, '原口令验得过');
  assert.equal(verifyPassword('Correct-Horse-8', hash, salt), false, '差一个字符验不过');
  assert.equal(verifyPassword('correct-horse-9', hash, salt), false, '大小写不同验不过（口令区分大小写）');
  assert.equal(verifyPassword('Correct-Horse-9 ', hash, salt), false, '尾部多一个空格验不过（绝不做 trim 宽容）');
  assert.equal(verifyPassword('', hash, salt), false, '空口令验不过');
});

test('C25·口令③：换一份盐就验不过（盐真的参与派生，不是摆设）', () => {
  const a = hashPassword('samepassword');
  const b = hashPassword('samepassword');
  assert.equal(verifyPassword('samepassword', a.hash, a.salt), true, '各自配对验得过');
  assert.equal(verifyPassword('samepassword', a.hash, b.salt), false, '拿另一份盐去验同一个哈希 → 不过');
  assert.equal(verifyPassword('samepassword', b.hash, a.salt), false, '反过来同样不过');
});

test('C25·口令④：坏盐/坏哈希一律返回 false，绝不抛错（半损坏的账号档不能把登录接口打成 500）', () => {
  const { hash, salt } = hashPassword('pw123456');
  // scryptSync 对超长/非法盐会抛——verifyPassword 必须把它吞掉返回 false
  assert.equal(verifyPassword('pw123456', hash, 'x'.repeat(5_000_000)), false, '异常长的盐 → false 不抛');
  assert.doesNotThrow(() => verifyPassword('pw123456', 'zzzz', salt), '非 hex 哈希不抛');
  assert.equal(verifyPassword('pw123456', 'zzzz', salt), false, '非 hex 哈希 → false');
  assert.equal(verifyPassword('pw123456', '', salt), false, '空哈希 → false');
  // 长度不等必须**先**返 false 再谈比较：timingSafeEqual 对长度不等的入参会直接抛 RangeError，
  // 少了这道长度闸，一条 8 字节的坏哈希就能把登录接口打成 500（这正是源码里那行 length 判断的存在意义）。
  assert.doesNotThrow(() => verifyPassword('pw123456', 'aabbccdd', salt), '短哈希（长度不等）不抛 RangeError');
  assert.equal(verifyPassword('pw123456', 'aabbccdd', salt), false, '短哈希 → false');
  assert.equal(verifyPassword('pw123456', hash + 'aabb', salt), false, '长哈希 → false');
});

test('C25·口令⑤：MIN_PASSWORD_LENGTH 钉成字面量 6（口令长度下限只许抬高、不许调低）', () => {
  assert.equal(MIN_PASSWORD_LENGTH, 6, '最短口令长度＝6；要改先改这条断言并解释——往下调就是弱化安全能力');
  assert.ok(MIN_PASSWORD_LENGTH >= 6, '任何时候都不得低于 6');
});

test('C25·口令⑥：任意 Unicode 口令（中文/emoji/超长）都能正确往返，绝不因编码丢字', () => {
  for (const pw of ['中文口令一二三', '🔐🔑✅密码', 'a'.repeat(4096), '  前后有空格  ', 'tab\t和\n换行']) {
    const { hash, salt } = hashPassword(pw);
    assert.equal(verifyPassword(pw, hash, salt), true, `口令「${pw.slice(0, 12)}…」应验得过`);
    assert.equal(verifyPassword(pw + 'x', hash, salt), false, `口令「${pw.slice(0, 12)}…」加一个字符应验不过`);
  }
});

test('登录异步校验与已有账号兼容，错误密码和损坏的记录不能通过', async () => {
  const { hash, salt } = hashPassword('仅用于测试-42');
  assert.deepEqual(await Promise.all([
    verifyPasswordAsync('仅用于测试-42', hash, salt),
    verifyPasswordAsync('仅用于测试-43', hash, salt),
    verifyPasswordAsync('仅用于测试-42', '', salt),
  ]), [true, false, false]);
});
