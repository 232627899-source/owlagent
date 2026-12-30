// 备份口令·接口真跑（2026-09-16 用户拍板「可选口令」）：进程内起真 express（管理员身份）+ 真管理路由，用真请求走完
//   ①「设口令 → 看状态 → 手动下载 → 清口令」；
//   ② 恢复只带封存件的包、明说钥匙不恢复：其余照常落位、本机主钥不动、回执如实说密钥要重填；
//   ③ 恢复只带封存件的包：没给口令 / 口令错一律 400 且在打恢复前快照之前就拒；口令对 → 主钥随包落位、运行中的保险库当场换钥。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { AuthService } from '../../src/auth/service.js';
import { createAdminRouter } from '../../src/admin/routes.js';
import { backupKeyFilter } from '../../src/admin/backup-key.js';
import { Vault, setActiveVault, vaultInvalidator } from '../../src/core/vault.js';
import { SEALED_KEY_FILE, PASSPHRASE_MIN_LEN } from '../../src/core/vault-seal.js';
import { zipDirectoryToChunks, readZipEntries } from '../../src/core/zip.js';
import { registerInvalidator, _resetInvalidatorsForTest } from '../../src/storage/invalidate.js';

const PASS = '用户的备份口令2026';
const SECRET = 'sk-machine-a-secret';
const mk = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** 接口回执里用得到的几项：逐项按运行时类型取，对不上就是 undefined（不拿类型断言硬压）。 */
interface Reply {
  ok?: boolean;
  code?: string;
  error?: string;
  keyNote?: string;
  hotLoaded?: boolean;
  keyProtection?: string;
}
function parseReply(text: string): Reply {
  const j: unknown = JSON.parse(text);
  const pick = (k: string): unknown => (j && typeof j === 'object' ? Reflect.get(j, k) : undefined);
  const str = (k: string): string | undefined => {
    const v = pick(k);
    return typeof v === 'string' ? v : undefined;
  };
  const bool = (k: string): boolean | undefined => {
    const v = pick(k);
    return typeof v === 'boolean' ? v : undefined;
  };
  return { ok: bool('ok'), code: str('code'), error: str('error'), keyNote: str('keyNote'), hotLoaded: bool('hotLoaded'), keyProtection: str('keyProtection') };
}

async function serve(appData: string): Promise<{ base: string; close: () => Promise<void> }> {
  const auth = new AuthService(appData);
  auth.init();
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };
    next();
  });
  app.use('/api/admin', createAdminRouter(auth, appData));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/api/admin`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** 「另一台机器、设了备份口令」打的包：只带封存件与数据、不带明文主钥；顺手留一份用那台机器主钥加密的密钥。 */
async function sealedBackupFromAnotherMachine(): Promise<{ zip: Buffer; cipher: string; kcv: string }> {
  const other = mk('owl-bkpass-other-');
  try {
    const vault = new Vault(other);
    const cipher = vault.encrypt(SECRET);
    fs.writeFileSync(path.join(other, 'models.json'), JSON.stringify({ users: {} }));
    fs.writeFileSync(path.join(other, SEALED_KEY_FILE), JSON.stringify(await vault.sealWith(PASS)));
    const keep = backupKeyFilter('sealed');
    assert.ok(keep);
    const chunks: Buffer[] = [];
    await zipDirectoryToChunks(other, (b) => {
      chunks.push(b);
    }, { filter: keep });
    const zip = Buffer.concat(chunks);
    const names = readZipEntries(zip).map((e) => e.name);
    assert.ok(names.includes(SEALED_KEY_FILE) && !names.includes('.vault-key'), '前提：包里只有封存件、没有明文主钥');
    return { zip, cipher, kcv: vault.kcv() };
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
}

function restoreWith(base: string, zip: Buffer, headers: Record<string, string>): Promise<Response> {
  return fetch(`${base}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/zip', ...headers }, body: new Uint8Array(zip) });
}

test('备份口令·接口①：设口令（太短当场拒）→ 状态 sealed → 手动下载的包里没有明文主钥、有封存件 → 清口令回到 plain、下载照旧带主钥', { timeout: 120_000 }, async () => {
  const root = mk('owl-bkpass-set-');
  setActiveVault(new Vault(root));
  fs.writeFileSync(path.join(root, 'models.json'), JSON.stringify({ users: {} }));
  const srv = await serve(root);
  const status = async (): Promise<string | undefined> => parseReply(await (await fetch(`${srv.base}/backup/status`)).text()).keyProtection;
  const download = async (): Promise<string[]> => readZipEntries(Buffer.from(await (await fetch(`${srv.base}/backup`)).arrayBuffer())).map((e) => e.name);
  const put = (passphrase: string): Promise<Response> =>
    fetch(`${srv.base}/backup/passphrase`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passphrase }) });
  try {
    assert.equal(await status(), 'plain', '没设口令＝plain（界面据此常驻提醒）');
    assert.ok((await download()).includes('.vault-key'), '没设口令：手动下载照旧带明文主钥（与原来一致）');

    const short = await put('太短的口令');
    assert.equal(short.status, 400);
    assert.match(parseReply(await short.text()).error ?? '', new RegExp(`至少 ${PASSPHRASE_MIN_LEN} 个字`));
    assert.equal(await status(), 'plain', '太短：什么都没落');

    const set = await put(PASS);
    assert.deepEqual(await set.json(), { ok: true, keyProtection: 'sealed' });
    assert.equal(await status(), 'sealed');
    const sealedNames = await download();
    assert.ok(!sealedNames.includes('.vault-key') && !sealedNames.includes('.vault-key.bak'), '设了口令：手动下载的包里没有明文主钥');
    assert.ok(sealedNames.includes(SEALED_KEY_FILE) && sealedNames.includes('models.json'), '封存件与其余数据照常进包');

    const del = await fetch(`${srv.base}/backup/passphrase`, { method: 'DELETE' });
    assert.deepEqual(await del.json(), { ok: true, keyProtection: 'plain' });
    assert.equal(await status(), 'plain');
    assert.ok((await download()).includes('.vault-key'), '清掉口令：手动下载照旧带明文主钥');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('备份口令·接口②：恢复只带封存件的包、明说「钥匙不恢复」→ 其余数据照常落位、本机主钥不动、回执如实说密钥要重填', { timeout: 120_000 }, async () => {
  const pack = await sealedBackupFromAnotherMachine();
  const root = mk('owl-bkpass-skip-');
  const vault = new Vault(root);
  setActiveVault(vault);
  const localKcv = vault.kcv();
  const srv = await serve(root);
  try {
    assert.notEqual(localKcv, pack.kcv, '前提：本机主钥与备份那台不是同一把');
    const res = await restoreWith(srv.base, pack.zip, { 'X-OwlAgent-Restore-Skip-Key': '1' });
    const raw = await res.text();
    assert.equal(res.status, 200, raw);
    assert.match(parseReply(raw).keyNote ?? '', /重新填/, '回执如实说密钥要重填');
    assert.ok(fs.existsSync(path.join(root, 'models.json')), '其余数据照常落位');
    assert.equal(new Vault(root).kcv(), localKcv, '本机主钥没被换');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('备份口令·接口③：没给口令 / 口令错 → 400 且在打恢复前快照之前就拒；口令对 → 主钥随包落位、运行中的保险库当场换钥、那台机器加密的密钥当场解得开', { timeout: 180_000 }, async () => {
  const pack = await sealedBackupFromAnotherMachine();
  const root = mk('owl-bkpass-restore-');
  const vault = new Vault(root);
  setActiveVault(vault);
  registerInvalidator(vaultInvalidator(vault));
  const srv = await serve(root);
  try {
    const need = await restoreWith(srv.base, pack.zip, {});
    assert.equal(need.status, 400);
    assert.equal(parseReply(await need.text()).code, 'passphrase-required');
    assert.equal(fs.existsSync(path.join(root, '_restore-snapshots')), false, '没给口令：连恢复前快照都没打（数据根一字未动）');

    const wrongPass = PASS + '错';
    const wrong = await restoreWith(srv.base, pack.zip, { 'X-OwlAgent-Backup-Passphrase': encodeURIComponent(wrongPass) });
    assert.equal(wrong.status, 400);
    const wrongRaw = await wrong.text();
    assert.equal(parseReply(wrongRaw).code, 'passphrase-wrong');
    assert.ok(!wrongRaw.includes(wrongPass), '回执里绝不带口令');
    assert.equal(fs.existsSync(path.join(root, 'models.json')), false, '口令错：包里的数据一个没落');

    const good = await restoreWith(srv.base, pack.zip, { 'X-OwlAgent-Backup-Passphrase': encodeURIComponent(PASS) });
    const goodRaw = await good.text();
    assert.equal(good.status, 200, goodRaw);
    const body = parseReply(goodRaw);
    assert.match(body.keyNote ?? '', /备份口令取回密钥/);
    assert.equal(body.hotLoaded, true, '热加载全部成功（无需重启）');
    assert.equal(new Vault(root).kcv(), pack.kcv, '盘上主钥换成了备份那台的');
    assert.equal(vault.kcv(), pack.kcv, '运行中的保险库当场换钥');
    assert.equal(vault.decrypt(pack.cipher), SECRET, '那台机器加密的密钥当场解得开');
  } finally {
    await srv.close();
    _resetInvalidatorsForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
