// 备份口令·落地两件真跑（2026-09-16 用户拍板「可选口令」）：
//   ① 恢复时口令解开的主钥与包内其余文件同一批落位，注入名不安全整体中止、数据根零改动；
//   ② 设了口令且封存件有效的自动备份包里没有明文主钥、有封存件；本机主钥换过（封存失效）照旧带明文主钥（恢复能力绝不丢）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { zipDirectoryToChunks, applyZipToDirectory, readZipEntriesFromFile } from '../../src/core/zip.js';
import { Vault, setActiveVault } from '../../src/core/vault.js';
import { sealKeyHex, keyCheckValue, SEALED_KEY_FILE } from '../../src/core/vault-seal.js';
import { writeBackupSettings, runBackupOnce } from '../../src/admin/backup-scheduler.js';

const PASS = '用户的备份口令2026';
const mk = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-bkpass-')));

test('备份口令·注入：解开的主钥与包内文件同批落位、保险库当场认得出；注入名不安全 → 整体中止、数据根零改动', async () => {
  const src = mk();
  const dest = mk();
  try {
    fs.writeFileSync(path.join(src, 'models.json'), '{"users":{}}');
    const chunks: Buffer[] = [];
    await zipDirectoryToChunks(src, (b) => {
      chunks.push(b);
    });
    const zip = Buffer.concat(chunks);
    const key = randomBytes(32).toString('hex');

    const r = await applyZipToDirectory(zip, dest, { inject: [{ name: '.vault-key', data: Buffer.from(key) }, { name: '.vault-key.bak', data: Buffer.from(key) }] });
    assert.ok(r.names.includes('models.json') && r.names.includes('.vault-key') && r.names.includes('.vault-key.bak'), '注入件与包内文件一起落位');
    assert.equal(new Vault(dest).kcv(), keyCheckValue(key), '落位后保险库读到的就是口令解开的那把钥');

    const before = fs.statSync(path.join(dest, 'models.json')).mtimeMs;
    await assert.rejects(() => applyZipToDirectory(zip, dest, { inject: [{ name: '../evil-key', data: Buffer.from('x') }] }), /不安全/);
    assert.equal(fs.existsSync(path.join(dest, '..', 'evil-key')), false, '穿越名绝不落盘');
    assert.equal(fs.statSync(path.join(dest, 'models.json')).mtimeMs, before, '中止时包内文件也一个没动');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test('备份口令·自动备份：封存有效 → 包里没有明文主钥、有封存件；封存失效（主钥换过）→ 照旧带明文主钥', { timeout: 180_000 }, async () => {
  const root = mk();
  const appData = path.join(root, 'app');
  fs.mkdirSync(appData, { recursive: true });
  try {
    const vault = new Vault(appData);
    setActiveVault(vault);
    fs.writeFileSync(path.join(appData, 'models.json'), '{}');
    writeBackupSettings(appData, { targetDir: path.join(root, 'out'), keep: 5, repoBundle: false });

    fs.writeFileSync(path.join(appData, SEALED_KEY_FILE), JSON.stringify(await vault.sealWith(PASS)));
    const sealedRun = await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 16, 3, 17) });
    assert.ok(sealedRun.ok && sealedRun.file, sealedRun.error);
    const sealedNames = readZipEntriesFromFile(sealedRun.file).map((e) => e.name);
    assert.ok(!sealedNames.includes('.vault-key') && !sealedNames.includes('.vault-key.bak'), '设了口令：明文主钥与它的备份都不进包');
    assert.ok(sealedNames.includes(SEALED_KEY_FILE), '设了口令：封存件进包（换电脑凭口令取回密钥）');

    fs.writeFileSync(path.join(appData, SEALED_KEY_FILE), JSON.stringify(await sealKeyHex(randomBytes(32).toString('hex'), PASS)));
    const staleRun = await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 17, 3, 17) });
    assert.ok(staleRun.ok && staleRun.file, staleRun.error);
    assert.ok(readZipEntriesFromFile(staleRun.file).map((e) => e.name).includes('.vault-key'), '封存失效：照旧带明文主钥（恢复能力绝不丢）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('备份口令·注入同名：包里本来就有 .vault-key 时以注入件为准、只落位一次（不会同一个暂存件 rename 两次半路失败）', async () => {
  const src = mk();
  const dest = mk();
  try {
    const inPack = randomBytes(32).toString('hex');
    const injected = randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(src, 'models.json'), '{"users":{}}');
    fs.writeFileSync(path.join(src, '.vault-key'), inPack);
    const chunks: Buffer[] = [];
    await zipDirectoryToChunks(src, (b) => {
      chunks.push(b);
    });
    const r = await applyZipToDirectory(Buffer.concat(chunks), dest, { inject: [{ name: '.vault-key', data: Buffer.from(injected) }] });
    assert.equal(r.names.filter((n) => n === '.vault-key').length, 1, '同名只落位一次');
    assert.equal(new Vault(dest).kcv(), keyCheckValue(injected), '落位的是注入件');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});
