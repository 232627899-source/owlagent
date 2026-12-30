// T108 保险库门禁：主密钥宁可保留原件也绝不覆盖；备份必须写、必须能救回老密文；自检能发现主钥被换。
//
// 为什么非钉不可：旧实现的 catch 把 EACCES（杀软锁文件）/ EBUSY（同步盘占用）一并当成「文件不存在」，
// 直接写一把新钥盖在那把还活着的主钥上——全用户 models.json 里的 API Key、渠道密钥、会员刷新令牌
// 一次性全部解不开，且不可逆。本文件把每条分支都钉死。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault, setActiveVault, activeVault } from '../../src/core/vault.js';
import { backupExcluded } from '../../src/core/zip.js';
import { isSensitivePath } from '../../src/core/path-guard.js';

const mk = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t108-vault-')));
const KEY_HEX = /^[0-9a-f]{64}$/;

test('T108① .vault-key 不存在（ENOENT·首启）→ 生成新钥并同步写 .vault-key.bak', () => {
  const dir = mk();
  try {
    const v = new Vault(dir);
    const key = fs.readFileSync(path.join(dir, '.vault-key'), 'utf8').trim();
    const bak = fs.readFileSync(path.join(dir, '.vault-key.bak'), 'utf8').trim();
    assert.match(key, KEY_HEX, '首启必须生成一把 64 位十六进制主钥');
    assert.equal(bak, key, '备份必须与主钥逐字符相同（主钥只此一份＝任何文件事故都让全部密文永久报废）');
    assert.equal(v.corruptNotice, '', '正常首启不该有任何告警');
    assert.equal(v.decrypt(v.encrypt('用户的密钥')), '用户的密钥');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T108② 合法 64 hex → 一个字节都不写回（内容与 mtime 原样），老密文照常解得开', async () => {
  const dir = mk();
  try {
    const file = path.join(dir, '.vault-key');
    const v1 = new Vault(dir); // 首启生成
    const hex = fs.readFileSync(file, 'utf8');
    const cipher = v1.encrypt('老密文');
    const st1 = fs.statSync(file);
    await new Promise((r) => setTimeout(r, 20)); // 让 mtime 有机会变化，才能证明「确实没写」
    const v2 = new Vault(dir);
    assert.equal(fs.readFileSync(file, 'utf8'), hex, '合法主钥必须一个字节都不重写');
    assert.equal(fs.statSync(file).mtimeMs, st1.mtimeMs, 'mtime 也不该动');
    assert.equal(v2.corruptNotice, '');
    assert.equal(v2.decrypt(cipher), '老密文', '必须是同一把钥（老密文还解得开）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T108③ 内容损坏 → 原件原样保留为 .vault-key.corrupt-*，绝不静默覆盖', () => {
  const dir = mk();
  try {
    const file = path.join(dir, '.vault-key');
    fs.writeFileSync(file, '这不是一把钥匙', 'utf8');
    const v = new Vault(dir);
    const kept = fs.readdirSync(dir).filter((n) => n.startsWith('.vault-key.corrupt-'));
    assert.equal(kept.length, 1, '损坏的原件必须被保留（且只保留一份）');
    assert.equal(fs.readFileSync(path.join(dir, kept[0]!), 'utf8'), '这不是一把钥匙', '原件字节一字不许丢');
    assert.match(fs.readFileSync(file, 'utf8').trim(), KEY_HEX, '损坏后必须有一把可用的新钥');
    assert.equal(v.decrypt(v.encrypt('x')), 'x');
    assert.ok(v.corruptNotice.includes('主密钥损坏'), `告警必须点名「主密钥损坏」，实际：${v.corruptNotice}`);
    assert.ok(!/[0-9a-f]{64}/.test(v.corruptNotice), '告警文案里绝不许出现任何密钥字节');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T108④ 64 位但不是十六进制也算损坏（只判长度会放过 64 个 z，之后每次加密都抛 Invalid key length）', () => {
  const dir = mk();
  try {
    const file = path.join(dir, '.vault-key');
    fs.writeFileSync(file, 'z'.repeat(64), 'utf8');
    const v = new Vault(dir);
    const kept = fs.readdirSync(dir).filter((n) => n.startsWith('.vault-key.corrupt-'));
    assert.equal(kept.length, 1, '64 个 z 必须走损坏分支');
    assert.equal(fs.readFileSync(path.join(dir, kept[0]!), 'utf8'), 'z'.repeat(64));
    assert.equal(v.decrypt(v.encrypt('ok')), 'ok', '新钥必须真能用（旧实现在这里每次加密都炸）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T108⑤ 损坏但备份合法 → 自动从 .vault-key.bak 恢复，老密文照样解得开（不砍能力）', () => {
  const dir = mk();
  try {
    const file = path.join(dir, '.vault-key');
    const v1 = new Vault(dir);
    const hex = fs.readFileSync(file, 'utf8').trim();
    const cipher = v1.encrypt('已配置的模型密钥');
    fs.writeFileSync(file, '坏了', 'utf8');
    const v2 = new Vault(dir);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), hex, '必须把备份写回主钥文件');
    assert.equal(v2.decrypt(cipher), '已配置的模型密钥', '老密文必须还能解开——直接生成新钥等于一刀砍掉这条能力');
    assert.ok(v2.corruptNotice.includes('备份'), `告警要说清是从备份恢复的，实际：${v2.corruptNotice}`);
    assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('.vault-key.corrupt-')).length, 1, '坏件仍要留档');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T108⑥ selfTest：正常 ok；盘上主钥被换 / 被删都当场现形', () => {
  const dir = mk();
  try {
    const file = path.join(dir, '.vault-key');
    const v = new Vault(dir);
    assert.deepEqual(v.selfTest(), { ok: true }, '刚建好必须自检通过');

    fs.writeFileSync(file, 'a'.repeat(64), 'utf8'); // 另一把合法 hex
    const r2 = v.selfTest();
    assert.equal(r2.ok, false, '盘上主钥被换必须报出来（重启后全部密文解不开）');
    assert.ok(r2.error?.includes('不是同一把'), `实际：${r2.error}`);

    fs.writeFileSync(file, '不是钥匙', 'utf8');
    assert.ok(v.selfTest().error?.includes('不是合法主密钥'), '盘上内容坏了也要报');

    fs.rmSync(file);
    const r3 = v.selfTest();
    assert.equal(r3.ok, false);
    assert.ok(r3.error?.includes('不在盘上'), `实际：${r3.error}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T108⑦ 备份口径：.vault-key/.bak/.corrupt-* 都留在备份包里，且读闸一个都不放行', () => {
  const names = ['.vault-key', '.vault-key.bak', '.vault-key.corrupt-2026-09-05T00-00-00-000Z'];
  for (const n of names) {
    assert.equal(backupExcluded(n), false, `${n} 必须进备份包（恢复主钥就靠它）`);
    assert.equal(isSensitivePath(`/data/app/${n}`), true, `${n} 必须仍被读闸拦住（新名字没开出新口子）`);
  }
});

test('T108⑧ 保险库真源注册：setActiveVault 后 activeVault 拿到同一个实例', () => {
  const dir = mk();
  try {
    const v = new Vault(dir);
    setActiveVault(v);
    assert.equal(activeVault(), v, '代理/VPN 凭据加密与健康自检都要用同一把主钥');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
