// 备份口令·主钥封存件（2026-09-16 用户拍板「可选口令」）：口令对才解得开、改一个字节都解不开、封存件里没有明文主钥、
//   口令太短当场拒、恶意超大参数不去算、不输口令也能判断「是不是本机这把钥」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  sealKeyHex,
  unsealKeyHex,
  parseSealedKey,
  keyCheckValue,
  SealError,
  PASSPHRASE_MIN_LEN,
  type SealedKey,
} from '../../src/core/vault-seal.js';

const KEY = randomBytes(32).toString('hex');
const PASS = '用户的备份口令2026';

test('封存①：口令对 → 原样解回主钥；封存件里找不到明文主钥；kcv 与主钥一一对应', async () => {
  const sealed = await sealKeyHex(KEY, PASS);
  const raw = JSON.stringify(sealed);
  assert.ok(!raw.includes(KEY), '封存件里绝不出现明文主钥');
  assert.ok(!raw.includes(PASS), '封存件里也没有口令原文');
  assert.equal(await unsealKeyHex(raw, PASS), KEY, '同一口令解回同一把主钥');
  assert.equal(sealed.kcv, keyCheckValue(KEY), '封存件带的 kcv 就是这把主钥的校验值（同机恢复不必再问口令）');
  assert.notEqual(keyCheckValue(randomBytes(32).toString('hex')), sealed.kcv, '换一把主钥 kcv 就不同');
  const again = await sealKeyHex(KEY, PASS);
  assert.notEqual(again.ct, sealed.ct, '同钥同口令每次封存密文都不同（随机盐与 IV）');
});

test('封存②：口令不对 / 改过参数 / 改过密文 → 一律解不开，报「口令不对」而不是给出一把错钥', async () => {
  const sealed = await sealKeyHex(KEY, PASS);
  await assert.rejects(() => unsealKeyHex(sealed, PASS + '错'), (e: unknown) => e instanceof SealError && e.code === 'wrong-passphrase');
  const flip = (hex: string): string => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
  const tampered: SealedKey[] = [
    { ...sealed, ct: flip(sealed.ct) },
    { ...sealed, tag: flip(sealed.tag) },
    { ...sealed, kcv: flip(sealed.kcv) },
    { ...sealed, createdAt: sealed.createdAt + 1 },
  ];
  for (const t of tampered) {
    await assert.rejects(() => unsealKeyHex(t, PASS), (e: unknown) => e instanceof SealError && e.code === 'wrong-passphrase', '改过的封存件解不开');
  }
});

test('封存③：口令太短当场拒；主钥格式不对拒；坏 JSON / 恶意超大 KDF 参数不去算、如实报格式不对', async () => {
  await assert.rejects(() => sealKeyHex(KEY, '短'.repeat(PASSPHRASE_MIN_LEN - 1)), new RegExp(`至少 ${PASSPHRASE_MIN_LEN} 个字`));
  await assert.rejects(() => sealKeyHex('not-a-key', PASS), /主密钥格式不对/);
  assert.equal(parseSealedKey('{不是json'), null);
  const sealed = await sealKeyHex(KEY, PASS);
  const huge = { ...sealed, kdf: { ...sealed.kdf, N: 1 << 24 } };
  assert.equal(parseSealedKey(JSON.stringify(huge)), null, '超大 N（能拖垮内存）直接不认');
  await assert.rejects(() => unsealKeyHex(JSON.stringify(huge), PASS), (e: unknown) => e instanceof SealError && e.code === 'bad-format');
  assert.equal(parseSealedKey(JSON.stringify({ ...sealed, format: 'other' })), null, '不是本产品的封存件不认');
});
