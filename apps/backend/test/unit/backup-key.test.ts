// 备份口令·钥匙在备份包里怎么放、恢复时怎么取回（2026-09-16 用户拍板「可选口令·没设照旧带钥匙 + 常驻提醒」）。
//   钉死：没设口令 / 口令失效时备份照旧带明文主钥（绝不失去恢复能力）；设了口令才剔掉明文主钥家族；
//   恢复时包里有明文主钥逐字节照旧，只有封存件时——同机免口令、异机要口令、口令错或没给一律拒且不动数据、明说跳过则其余照常。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { sealKeyHex, keyCheckValue, SEALED_KEY_FILE } from '../../src/core/vault-seal.js';
import { keyProtectionState, filterBackupRels, backupKeyFilter, planRestoreKey, PLAIN_KEY_FILE_RE } from '../../src/admin/backup-key.js';

const PASS = '用户的备份口令2026';
const mk = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-backup-key-')));

test('备份口令①：没设口令＝plain；设了且是本机这把＝sealed；本机主钥后来换过＝stale', async () => {
  const root = mk();
  try {
    const key = randomBytes(32).toString('hex');
    assert.equal(keyProtectionState(root, keyCheckValue(key)), 'plain', '没有封存件＝没设口令');
    fs.writeFileSync(path.join(root, SEALED_KEY_FILE), JSON.stringify(await sealKeyHex(key, PASS)));
    assert.equal(keyProtectionState(root, keyCheckValue(key)), 'sealed', '封存件与本机主钥同一把');
    assert.equal(keyProtectionState(root, keyCheckValue(randomBytes(32).toString('hex'))), 'stale', '本机主钥换过＝口令保护失效');
    assert.equal(keyProtectionState(root, null), 'stale', '读不到本机主钥校验值时按失效处理（照旧带明文，绝不丢恢复能力）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('备份口令②：只有 sealed 才把明文主钥家族剔出备份包；plain / stale 原样带上', () => {
  const rels = ['models.json', '.vault-key', '.vault-key.bak', '.vault-key.corrupt-2026-09-05T00-00-00-000Z', SEALED_KEY_FILE, 'memory/store.json'];
  assert.deepEqual(filterBackupRels(rels, 'plain'), rels, '没设口令：一个都不少');
  assert.deepEqual(filterBackupRels(rels, 'stale'), rels, '口令失效：照旧带明文主钥（恢复能力绝不丢）');
  assert.deepEqual(filterBackupRels(rels, 'sealed'), ['models.json', SEALED_KEY_FILE, 'memory/store.json'], '设了口令：明文主钥家族全不进包、封存件进包');
  assert.equal(backupKeyFilter('plain'), undefined, '没设口令：手动下载也不过滤');
  assert.equal(backupKeyFilter('stale'), undefined, '口令失效：手动下载也照旧全带');
  const keep = backupKeyFilter('sealed');
  assert.ok(keep, '设了口令：手动下载拿到过滤器');
  assert.deepEqual(rels.filter(keep), filterBackupRels(rels, 'sealed'), '手动下载与自动备份同一把尺');
  for (const n of ['.vault-key', '.vault-key.bak', '.vault-key.corrupt-x']) assert.ok(PLAIN_KEY_FILE_RE.test(n), n);
  assert.ok(!PLAIN_KEY_FILE_RE.test(SEALED_KEY_FILE), '封存件不算明文主钥');
});

test('备份口令③：恢复定钥匙——明文照旧 / 没钥匙照旧 / 同机免口令 / 异机口令对才注入 / 没给或不对一律拒 / 明说跳过其余照常', async () => {
  const key = randomBytes(32).toString('hex');
  const sealedRaw = JSON.stringify(await sealKeyHex(key, PASS));
  const withSealed = ['models.json', SEALED_KEY_FILE];
  const read = async (): Promise<string | null> => sealedRaw;
  const otherKcv = keyCheckValue(randomBytes(32).toString('hex'));

  assert.deepEqual(await planRestoreKey({ names: ['models.json', '.vault-key', SEALED_KEY_FILE], readSealed: read, localKcv: otherKcv }), { mode: 'plain' }, '包里有明文主钥：与从前逐字节一致');
  assert.deepEqual(await planRestoreKey({ names: ['models.json'], readSealed: read, localKcv: otherKcv }), { mode: 'none' }, '包里没钥匙：照旧');
  assert.deepEqual(await planRestoreKey({ names: withSealed, readSealed: read, localKcv: keyCheckValue(key) }), { mode: 'same-machine' }, '同一台机器：不用口令');

  const need = await planRestoreKey({ names: withSealed, readSealed: read, localKcv: otherKcv });
  assert.equal(need.mode === 'refuse' && need.code, 'passphrase-required', '异机没给口令：拒绝（数据根一字不动）');
  const wrong = await planRestoreKey({ names: withSealed, readSealed: read, localKcv: otherKcv, passphrase: PASS + '错' });
  assert.equal(wrong.mode === 'refuse' && wrong.code, 'passphrase-wrong', '口令不对：拒绝');
  assert.ok(wrong.mode === 'refuse' && !wrong.error.includes(PASS), '回执里绝不带口令');

  const ok = await planRestoreKey({ names: withSealed, readSealed: read, localKcv: otherKcv, passphrase: PASS });
  assert.equal(ok.mode, 'unsealed');
  assert.deepEqual(ok.mode === 'unsealed' ? ok.inject.map((x) => [x.name, x.data.toString('utf-8')]) : [], [['.vault-key', key], ['.vault-key.bak', key]], '口令对：主钥与备份一起随恢复落位');

  const skip = await planRestoreKey({ names: withSealed, readSealed: read, localKcv: otherKcv, skipKey: true });
  assert.equal(skip.mode, 'skipped', '口令忘了、明说跳过：其余照常恢复');
  assert.match(skip.mode === 'skipped' ? skip.note : '', /重新填/, '回执如实说密钥要重填');

  const broken = await planRestoreKey({ names: withSealed, readSealed: async () => '{坏了', localKcv: otherKcv, passphrase: PASS });
  assert.equal(broken.mode === 'refuse' && broken.code, 'sealed-broken', '封存件读不出：如实拒绝');
});
