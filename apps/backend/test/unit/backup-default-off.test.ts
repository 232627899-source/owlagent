/**
 * 每日自动备份默认关闭 · 删除旧备份 · 唯一备份（用户 2026-09-19：「备份功能默认关闭，云端版也一样」
 * 「可以在使用体验页面删除之前备份的文件，否则旧版本越攒越大占空间」「加一个唯一备份：每次备份只保留一份最新的」）。钉死：
 *  ① 默认关闭：全新数据根读出来是关着的；到点一份都不备；过了超期线也不推提醒（关着是用户的选择）；开着的照旧提醒；
 *  ② 删除：只删本产品备份文件名、就在备份目录里的普通文件；带路径 / 别的名字 / 目录一律拒绝并说明原因、一个字节不动；如实报腾出多少；
 *  ③ 唯一备份：开着时每轮备份做完只留最新一份，关掉恢复「保留 N 份」；
 *  ④ 打开唯一备份那一刻清旧包：每种只留最新一份、只动本实例台账为证的；别的实例的一份不碰；正在备份时不动手；
 *  ⑤ 接口：普通用户碰不到（403）；管理员删完回最新列表；参数不对 400；
 *  ⑥ 图片 / 录屏的旧副本（files-留观-*）和 files 同一口径不进备份（真机：它让每份包从 0.14GB 胀成 77GB）。
 * 全程隔离临时数据根 + 临时目标目录（绝不碰 ~/.owlagent 与真备份目录）；时间由外部喂。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { AuthService } from '../../src/auth/service.js';
import { createAdminRouter } from '../../src/admin/routes.js';
import { backupExcluded, collectFiles } from '../../src/core/zip.js';
import {
  autoBackupName,
  backupStatus,
  deleteBackupFiles,
  dueNow,
  ensureBackupIdentity,
  instanceTag,
  keepNewestOnly,
  ownedNames,
  readBackupSettings,
  readBackupState,
  recordOwned,
  runBackupOnce,
  setBackupNotifier,
  tickBackup,
  writeBackupSettings,
  writeBackupState,
} from '../../src/admin/backup-scheduler.js';

const DAY = 86_400_000;

function mkRoots(tag: string): { appData: string; target: string; root: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `owl-bkoff-${tag}-`)));
  const appData = path.join(root, 'app');
  const target = path.join(root, 'backups');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(appData, 'note.txt'), '起点', 'utf8');
  return { appData, target, root };
}

/** 数据包：本实例名下的自动包（数据用随意内容——这几条只看名字、台账与修改时间）。 */
function put(dir: string, name: string, body: string, mtimeMs?: number): string {
  const f = path.join(dir, name);
  fs.writeFileSync(f, body, 'utf8');
  if (mtimeMs) fs.utimesSync(f, mtimeMs / 1000, mtimeMs / 1000);
  return f;
}

const zipsIn = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.endsWith('.zip')).sort();

test('①默认关闭：全新数据根是关着的，到点一份不备、过了超期线也不推提醒；开着的照旧提醒', { timeout: 60_000 }, async () => {
  const { appData, target, root } = mkRoots('fresh');
  const texts: string[] = [];
  setBackupNotifier((t) => texts.push(t));
  try {
    const s = readBackupSettings(appData);
    assert.equal(s.enabled, false, '没存过设置＝关着（桌面版、云端版同一处缺省）');
    assert.equal(s.single, false, '唯一备份缺省也是关着');
    assert.equal(backupStatus(appData).enabled, false);
    assert.equal(dueNow(s, readBackupState(appData), new Date(2026, 8, 20, 3, 17)), false, '到点也不跑');
    for (const d of [new Date(2026, 8, 20, 3, 17), new Date(2026, 8, 28, 3, 17), new Date(2026, 9, 25, 3, 17)]) await tickBackup(appData, d);
    assert.equal(readBackupState(appData).lastPackedAt, 0, '关着一份都不备');
    assert.equal(texts.length, 0, '关着过了超期线也不推提醒（天天催「多久没备份」只会打扰人）');

    // 开着的：久久没备成（悄悄失败）照旧喊——时刻取在 3:17 之前，只测提醒不顺手备份
    writeBackupSettings(appData, { enabled: true, targetDir: target, overdueDays: 7 });
    const now = new Date(2026, 9, 26, 2, 0);
    writeBackupState(appData, { lastPackedAt: now.getTime() - 9 * DAY });
    await tickBackup(appData, now);
    assert.equal(texts.length, 1, '开着却 9 天没备成＝要喊一声');
    assert.ok(texts[0].includes('9 天'), texts[0]);
    // 又关掉：同样的超期也不再推
    writeBackupSettings(appData, { enabled: false });
    await tickBackup(appData, new Date(now.getTime() + DAY));
    assert.equal(texts.length, 1, '关掉之后不再推');
  } finally {
    setBackupNotifier(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('②删除：只删本产品备份文件名、就在备份目录里的普通文件；别的一律拒绝、一个字节不动；如实报腾出多少', () => {
  const { appData, target, root } = mkRoots('del');
  try {
    writeBackupSettings(appData, { targetDir: target });
    const autoZip = 'OwlAgent自动备份-20260913-0317-ff49c6c65023.zip';
    const bundle = 'repo-20260913-ff49c6c65023.bundle';
    const manual = 'OwlAgent备份-20260901-1200.zip';
    put(target, autoZip, '0123456789'); // 10 字节
    put(target, bundle, 'abcde'); // 5 字节
    put(target, manual, 'xyz'); // 3 字节
    const notes = put(target, 'notes.txt', '别删我');
    const dirLike = 'OwlAgent自动备份-20260914-0317-ff49c6c65023.zip';
    fs.mkdirSync(path.join(target, dirLike)); // 名字像备份包的目录
    const outside = put(root, 'outside.zip', '外面的文件');
    const r = deleteBackupFiles(appData, [
      autoZip,
      bundle,
      manual,
      'notes.txt',
      dirLike,
      'OwlAgent自动备份-20260915-0317-ff49c6c65023.zip', // 不存在
      '../outside.zip',
      outside, // 绝对路径
      `..${path.sep}${autoZip}`,
      autoZip, // 重复的只算一次
    ]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.deleted.map((d) => d.name).sort(), [autoZip, bundle, manual].sort());
    assert.equal(r.freedBytes, 18, '腾出的字节数如实相加');
    for (const n of [autoZip, bundle, manual]) assert.equal(fs.existsSync(path.join(target, n)), false, `${n} 该删掉`);
    assert.ok(fs.existsSync(notes), '别的名字一个字节不动');
    assert.ok(fs.existsSync(outside), '备份目录外的文件一个字节不动');
    assert.ok(fs.statSync(path.join(target, dirLike)).isDirectory(), '目录不删');
    const why = (n: string): string => r.rejected.find((x) => x.name === n)?.reason || '';
    assert.ok(why('notes.txt').includes('不像本产品打的备份文件'), why('notes.txt'));
    assert.ok(why('../outside.zip').includes('不像本产品打的备份文件'), '带路径的一律不认');
    assert.ok(why(outside).includes('不像本产品打的备份文件'), '绝对路径一律不认');
    assert.ok(why(`..${path.sep}${autoZip}`).includes('不像本产品打的备份文件'), '拼了上级目录的一律不认');
    assert.ok(why(dirLike).includes('不是普通文件'), why(dirLike));
    assert.ok(why('OwlAgent自动备份-20260915-0317-ff49c6c65023.zip').includes('不在了'));
    assert.equal(r.rejected.length, 6);
    // 参数不对：不是数组 / 空数组 ⇒ 不删任何东西
    assert.equal(deleteBackupFiles(appData, 'OwlAgent备份-20260901-1200.zip').ok, false);
    assert.equal(deleteBackupFiles(appData, []).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('③唯一备份：开着时每轮备份做完只留最新一份；关掉恢复「保留 N 份」', { timeout: 180_000 }, async () => {
  const { appData, target, root } = mkRoots('single');
  try {
    writeBackupSettings(appData, { enabled: true, targetDir: target, single: true, keep: 4, repoBundle: false });
    for (let d = 20; d <= 22; d += 1) {
      fs.writeFileSync(path.join(appData, 'note.txt'), `第 ${d} 天`, 'utf8'); // 数据动了，才会真打一份
      const r = await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, d, 3, 17) });
      assert.equal(r.ok, true, `第 ${d} 天备份要成：${r.error || ''}`);
      assert.equal(zipsIn(target).length, 1, `唯一备份：第 ${d} 天做完只留一份`);
    }
    const tag = instanceTag(appData, ensureBackupIdentity(appData));
    assert.deepEqual(zipsIn(target), [autoBackupName(new Date(2026, 8, 22, 3, 17), tag)], '留下的是最新那份');
    assert.equal(readBackupSettings(appData).keep, 4, '「保留 N 份」原值留着');

    writeBackupSettings(appData, { single: false });
    for (let d = 23; d <= 24; d += 1) {
      fs.writeFileSync(path.join(appData, 'note.txt'), `第 ${d} 天`, 'utf8');
      await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, d, 3, 17) });
    }
    assert.equal(zipsIn(target).length, 3, '关掉唯一备份：按保留 4 份算，旧的不再删');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('④打开唯一备份那一刻：每种只留最新一份、只动本实例台账为证的；别的实例的不碰；正在备份时不动手', { timeout: 120_000 }, async () => {
  const { appData, target, root } = mkRoots('trim');
  try {
    writeBackupSettings(appData, { enabled: true, targetDir: target, repoBundle: false });
    assert.equal(keepNewestOnly(appData).deleted.length, 0, '本机还没打过备份（没有身份）：什么都不删');
    const tag = instanceTag(appData, ensureBackupIdentity(appData));
    const t0 = Date.UTC(2026, 8, 10);
    const zips = [0, 1, 2].map((i) => autoBackupName(new Date(2026, 8, 10 + i, 3, 17), tag));
    const bundles = [0, 1].map((i) => `repo-2026091${i}-${tag}.bundle`);
    zips.forEach((n, i) => put(target, n, 'Z'.repeat(10 + i), t0 + i * DAY));
    bundles.forEach((n, i) => put(target, n, 'B'.repeat(5), t0 + i * DAY));
    recordOwned(target, tag, appData, [...zips, ...bundles].map((name) => ({ name, size: fs.statSync(path.join(target, name)).size })), Date.now());
    const foreign = put(target, 'OwlAgent自动备份-20260901-0317-aaaaaaaaaaaa.zip', '别的实例的包', t0 - 5 * DAY);

    // 正在备份时不动手（那一轮做完、按唯一备份轮转，自然只留最新一份）
    const running = runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 13, 3, 17) });
    const during = keepNewestOnly(appData);
    assert.equal(during.deleted.length, 0);
    assert.ok(during.note.includes('正在备份'), during.note);
    assert.equal((await running).ok, true);

    const r = keepNewestOnly(appData);
    const newestZip = autoBackupName(new Date(2026, 8, 13, 3, 17), tag); // 刚才那一轮打的就是最新
    assert.deepEqual(r.deleted.sort(), [...zips, bundles[0]].sort(), '每种只留最新一份');
    assert.equal(r.freedBytes, 10 + 11 + 12 + 5, '腾出的字节数如实相加');
    assert.deepEqual(zipsIn(target).sort(), [path.basename(foreign), newestZip].sort(), '别的实例的包一份不碰');
    assert.ok(fs.existsSync(path.join(target, bundles[1])), '最新那份代码快照留着');
    assert.deepEqual([...ownedNames(target, tag)].sort(), [bundles[1], newestZip].sort(), '台账剔掉了盘上没了的');
    assert.equal(keepNewestOnly(appData).deleted.length, 0, '再点一次：只有最新这一份，不用清');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function serve(appData: string, role: 'admin' | 'user'): Promise<{ base: string; close: () => Promise<void> }> {
  const auth = new AuthService(appData);
  auth.init();
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = { username: role === 'admin' ? 'admin' : '小李', role, workspaceKey: role === 'admin' ? 'admin' : '小李', permissions: {} };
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

/** 接口回执：逐项按运行时类型取（不拿类型断言硬压）。 */
function field(o: unknown, k: string): unknown {
  return o !== null && typeof o === 'object' ? Reflect.get(o, k) : undefined;
}

test('⑤接口：普通用户碰不到（403）；管理员删完回最新列表；参数不对 400；唯一备份能存能读', async () => {
  const { appData, target, root } = mkRoots('route');
  writeBackupSettings(appData, { targetDir: target });
  const autoZip = 'OwlAgent自动备份-20260913-0317-ff49c6c65023.zip';
  put(target, autoZip, '0123456789');
  const post = async (base: string, p: string, body: unknown): Promise<{ status: number; json: unknown }> => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const user = await serve(appData, 'user');
  const admin = await serve(appData, 'admin');
  try {
    assert.equal((await post(user.base, '/backup/delete', { files: [autoZip] })).status, 403, '普通用户删不了');
    assert.equal((await post(user.base, '/backup/keep-newest', {})).status, 403, '普通用户清不了');
    assert.ok(fs.existsSync(path.join(target, autoZip)), '被拒的请求一个字节不动');

    assert.equal((await post(admin.base, '/backup/delete', { files: 'x' })).status, 400, '参数不是数组 ⇒ 400');
    const ok = await post(admin.base, '/backup/delete', { files: [autoZip, 'notes.txt'] });
    assert.equal(ok.status, 200);
    assert.equal(field(ok.json, 'freedBytes'), 10);
    const files = field(ok.json, 'files');
    assert.ok(Array.isArray(files) && files.length === 0, '回的是删完之后的最新列表');
    const rejected = field(ok.json, 'rejected');
    assert.ok(Array.isArray(rejected) && rejected.length === 1, '别的名字如实列进被拒清单');
    assert.equal(fs.existsSync(path.join(target, autoZip)), false);

    const put1 = await fetch(admin.base + '/backup/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ single: true }) });
    assert.equal(put1.status, 200);
    assert.equal(field(field(await put1.json(), 'settings'), 'single'), true, '唯一备份能存');
    const st = await (await fetch(admin.base + '/backup/status')).json();
    assert.equal(field(st, 'single'), true, '状态里读得到唯一备份');
    assert.equal(field(st, 'enabled'), false, '存别的设置不会顺手把自动备份打开');
    const kn = await post(admin.base, '/backup/keep-newest', {});
    assert.equal(kn.status, 200);
    assert.ok(Array.isArray(field(kn.json, 'deleted')));
  } finally {
    await user.close();
    await admin.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('只改时间和保留策略时保留默认目录标记，明确指定后始终保留原路径', () => {
  const { appData, target, root } = mkRoots('implicit-dir');
  try {
    const before = backupStatus(appData);
    assert.equal(before.targetDirIsDefault, true);
    writeBackupSettings(appData, { hour: 9, keep: 6, enabled: true });
    const changed = backupStatus(appData);
    assert.equal(changed.targetDirIsDefault, true);
    assert.equal(changed.targetDir, before.targetDir);
    assert.equal(changed.hour, 9);
    writeBackupSettings(appData, { targetDir: target });
    writeBackupSettings(appData, { enabled: false });
    const explicit = backupStatus(appData);
    assert.equal(explicit.targetDirIsDefault, false);
    assert.equal(explicit.targetDir, target);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('备份目录变更后拒绝旧页面的写入，不能操作新目录的同名文件', async () => {
  const { appData, target, root } = mkRoots('changed-dir');
  const admin = await serve(appData, 'admin');
  const file = 'OwlAgent自动备份-20260913-0317-ff49c6c65023.zip';
  try {
    const expectedDir = path.join(root, 'previous');
    writeBackupSettings(appData, { targetDir: target, enabled: false, single: true, repoBundle: false });
    const issued = put(target, file, '保留新目录里的同名文件');
    for (const [action, payload] of [
      ['delete', { files: [file] }], ['repair', { file }], ['settings', { enabled: true }],
      ['keep-newest', {}], ['run-now', {}],
    ] as const) {
      const reply = await fetch(admin.base + '/backup/' + action, {
        method: action === 'settings' ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedDir, ...payload }),
      });
      assert.equal(reply.status, 409, action);
      assert.equal(field(await reply.json(), 'code'), 'BACKUP_DIR_CHANGED');
      assert.equal(fs.readFileSync(issued, 'utf8'), '保留新目录里的同名文件');
      assert.equal(readBackupSettings(appData).enabled, false);
    }
  } finally {
    await admin.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('仅留最新一份关闭时拒绝清理，确认开启后仍按原策略保留最新备份', async () => {
  const { appData, target, root } = mkRoots('changed-policy');
  const admin = await serve(appData, 'admin');
  try {
    writeBackupSettings(appData, { targetDir: target, single: false });
    const tag = instanceTag(appData, ensureBackupIdentity(appData));
    const files = [0, 1].map(i => autoBackupName(new Date(2026, 8, 10 + i, 3, 17), tag));
    files.forEach((name, i) => put(target, name, 'test', Date.UTC(2026, 8, 10 + i)));
    recordOwned(target, tag, appData, files.map(name => ({ name, size: 4 })), Date.now());
    const clean = () => fetch(admin.base + '/backup/keep-newest', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedDir: target }),
    });
    const stale = await clean();
    assert.equal(stale.status, 409);
    assert.equal(field(await stale.json(), 'code'), 'BACKUP_POLICY_CHANGED');
    assert.deepEqual(zipsIn(target), files);
    writeBackupSettings(appData, { single: true });
    const active = await clean();
    assert.equal(active.status, 200);
    assert.deepEqual(field(await active.json(), 'deleted'), [files[0]]);
    assert.deepEqual(zipsIn(target), [files[1]]);
  } finally {
    await admin.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('⑥图片录屏的旧副本（files-留观-*）和 files 同一口径不进备份；名字只是相近的照旧进包', () => {
  const { appData, root } = mkRoots('quarantine');
  try {
    const q = path.join(appData, 'files-留观-20260912', 'default', 'recordings');
    fs.mkdirSync(q, { recursive: true });
    fs.writeFileSync(path.join(q, 'a.webm'), 'x'.repeat(64), 'utf8');
    fs.mkdirSync(path.join(appData, 'files', 'admin'), { recursive: true });
    fs.writeFileSync(path.join(appData, 'files', 'admin', 'b.png'), 'png', 'utf8');
    fs.mkdirSync(path.join(appData, 'files-notes'), { recursive: true });
    fs.writeFileSync(path.join(appData, 'files-notes', 'c.txt'), '名字相近、不是副本', 'utf8');
    fs.writeFileSync(path.join(appData, 'memory.json'), '{}', 'utf8');
    assert.equal(backupExcluded('files-留观-20260912/default/recordings/a.webm'), true);
    assert.equal(backupExcluded('files-留观-20260912'), true);
    assert.equal(backupExcluded('files-notes/c.txt'), false, '名字只是相近的不误伤');
    const got = collectFiles(appData).sort();
    assert.deepEqual(got, ['files-notes/c.txt', 'memory.json', 'note.txt'], '留观副本与 files 都不进包，核心数据一份不少');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
