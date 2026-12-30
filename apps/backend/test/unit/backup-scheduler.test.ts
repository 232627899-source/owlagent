/**
 * T96 · 每日自动备份 / 轮转 / 超期提醒 单测。
 * 全程隔离临时数据根 + 临时目标目录（绝不碰 ~/.owlagent，绝不碰仓库自己的 .git）。
 * 时间一律由外部喂（假时钟），不依赖真实日期。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  AUTO_RE,
  BUNDLE_RE,
  MANUAL_RE,
  autoBackupName,
  backupFileList,
  backupStatus,
  dueNow,
  ensureBackupIdentity,
  instanceTag,
  ledgerFile,
  manifestHash,
  makeRepoSnapshot,
  nextAt,
  ownRe,
  ownedNames,
  readBackupSettings,
  readBackupState,
  recordOwned,
  rotateAutoBackups,
  runBackupOnce,
  setBackupNotifier,
  sweepStaleBundles,
  STALE_BUNDLE_MS,
  tickBackup,
  validateTargetDir,
  writeBackupSettings,
  writeBackupState,
  ymd,
} from '../../src/admin/backup-scheduler.js';
import { readZipEntriesFromFile } from '../../src/core/zip.js';
import { PROGRAM_ROOT } from '../../src/config/paths.js';

const DAY = 86_400_000;

function mkRoots(tag: string): { appData: string; target: string; root: string } {
  const root = mkdtempSync(path.join(tmpdir(), `owl-t96-${tag}-`));
  const appData = path.join(root, 'app');
  const target = path.join(root, 'backups');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(appData, 'note.txt'), '起点', 'utf8');
  fs.mkdirSync(path.join(appData, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(appData, 'conversations', 'c1.json'), '{"id":"c1"}', 'utf8');
  return { appData, target, root };
}

/** 造一份「像是那天打的」自动包（内容随意——轮转只看名字、台账与 mtime）。 */
function fakeAuto(dir: string, name: string, mtimeMs: number): string {
  const f = path.join(dir, name);
  fs.writeFileSync(f, 'PK-fake', 'utf8');
  fs.utimesSync(f, mtimeMs / 1000, mtimeMs / 1000);
  return f;
}

/** 本数据根的实例标识（没铸过就现铸）。 */
const tagOf = (appData: string): string => instanceTag(appData, ensureBackupIdentity(appData));
/** 文件身份指纹（一个字节都不读）：文件号 + 字节数 + 修改时间（纳秒）——被顶替、截断、重写至少变一项；不在了＝'missing'。 */
function fileId(f: string): string {
  try {
    const st = fs.statSync(f, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return 'missing';
  }
}

test('T96 假时钟跑四天（keep=3）：前三天各一份，第四天轮转后恰好 3 份且最旧那份被删、最新在', { timeout: 120_000 }, async () => {
  const { appData, target, root } = mkRoots('4days');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 3, repoBundle: false });
    const files: string[] = [];
    for (let d = 1; d <= 4; d += 1) {
      fs.writeFileSync(path.join(appData, 'note.txt'), `第 ${d} 天的数据`, 'utf8'); // 数据变了才该真打
      const now = new Date(2026, 6, 9 + d, 3, 10 + d); // 用真实「过去」的日期：轮转按 mtime 判新旧，未来时间会把本轮新包判成最旧
      const r = await runBackupOnce(appData, { reason: 'schedule', now });
      assert.ok(r.ok, `第 ${d} 天必须打成：${r.error ?? ''}`);
      assert.ok(AUTO_RE.test(path.basename(r.file!)), '包名必须整条命中自动包正则');
      files.push(r.file!);
      // 模拟「那天打的」：把 mtime 拨到当天（轮转按 mtime 决定新旧）
      const t = now.getTime() / 1000;
      fs.utimesSync(r.file!, t, t);
      const have = fs.readdirSync(target).filter((n) => AUTO_RE.test(n));
      assert.equal(have.length, Math.min(d, 3), `第 ${d} 天目录里应有 ${Math.min(d, 3)} 份自动包`);
    }
    const left = fs.readdirSync(target).filter((n) => AUTO_RE.test(n)).sort();
    assert.equal(left.length, 3);
    assert.ok(!left.includes(path.basename(files[0])), '最旧那份该被轮转掉');
    assert.ok(left.includes(path.basename(files[3])), '最新那份任何情况下都不许删');
    // 包是真能打开的（中央目录读得出条目）
    const entries = readZipEntriesFromFile(files[3]);
    assert.ok(entries.some((e) => e.name === 'note.txt'), '包里必须真有数据文件');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 数据没变就跳过：只推进 lastAt、绝不动 lastPackedAt（不许拿「跳过」把超期徽章洗白）', { timeout: 120_000 }, async () => {
  const { appData, target, root } = mkRoots('skip');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 3, repoBundle: false });
    const t1 = new Date(2026, 8, 10, 3, 17);
    const first = await runBackupOnce(appData, { reason: 'schedule', now: t1 });
    assert.ok(first.ok && !first.skipped);
    const st1 = readBackupState(appData);

    const t2 = new Date(2026, 8, 11, 3, 17);
    const second = await runBackupOnce(appData, { reason: 'schedule', now: t2 });
    assert.equal(second.skipped, true, '数据一个字没动就该跳过');
    const st2 = readBackupState(appData);
    assert.equal(st2.lastPackedAt, st1.lastPackedAt, 'lastPackedAt 绝不许被「跳过」推进');
    assert.ok(st2.lastAt > st1.lastAt, 'lastAt 该推进（判定确实跑了）');
    assert.equal(fs.readdirSync(target).filter((n) => AUTO_RE.test(n)).length, 1, '跳过就不许多出一份包');

    // 管理员点「立即备份」＝force：他点了就打，绝不用「数据没变」搪塞
    const forced = await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 11, 9, 30) });
    assert.ok(forced.ok && !forced.skipped, 'force 必须真打');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 跳过的三条件缺一不可：包被挪走 / 距上次真落包太久 → 一律照打', { timeout: 120_000 }, async () => {
  const { appData, target, root } = mkRoots('skip3');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 5, repoBundle: false, forceEveryDays: 7 });
    const t1 = new Date(2026, 8, 10, 3, 17);
    const first = await runBackupOnce(appData, { reason: 'schedule', now: t1 });
    assert.ok(first.ok);

    // ① 上一份包被人挪走/删掉 → 哈希虽同也必须照打（否则从此再也不备份，界面还一脸「刚备过」）
    fs.unlinkSync(first.file!);
    const again = await runBackupOnce(appData, { reason: 'schedule', now: new Date(2026, 8, 11, 3, 17) });
    assert.notEqual(again.skipped, true, '包不在了就必须重打');
    assert.ok(again.ok);

    // ② 距上次真落包超过 forceEveryDays → 照打
    const st = readBackupState(appData);
    writeBackupState(appData, { lastPackedAt: st.lastPackedAt - 8 * DAY });
    const forced = await runBackupOnce(appData, { reason: 'schedule', now: new Date(2026, 8, 12, 3, 17) });
    assert.notEqual(forced.skipped, true, '太久没真落包就该强制打一份');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 2026-09-10 重定（用户 D1 点头）：此前这条按「文件名」验轮转——夹具里的四份自动包没有一份是被测实例打的，
//   却要求删掉其中 3 份。那正是这次事故的毛病本身：测试实例就是这样把真实例的备份轮转掉的。
//   现在的口径：只删「名字带本实例标识 + 记在本实例台账里 + 字节数对得上」的包；三护栏在**自己的**包上照旧逐条验。
test('T96 轮转护栏：只轮本实例台账为证的包——手动包 / 改名包 / 旧格式包 / 别的实例的包一律不碰；keep 夹到 ≥1；最新那份绝不删', () => {
  const { appData, target, root } = mkRoots('rotate');
  try {
    const tag = tagOf(appData);
    const other = 'f0f0f0f0f0f0';
    const base = Date.UTC(2026, 8, 1);
    const manual = fakeAuto(target, 'OwlAgent备份-20260901-1000.zip', base);
    const own = [1, 2, 3, 4].map((d) => fakeAuto(target, autoBackupName(new Date(2026, 8, d, 3, 17), tag), base + d * DAY));
    const newest = own[3];
    // 名字是本实例的形态、却不在台账里（比如台账坏过一次）：不认
    const unlisted = fakeAuto(target, autoBackupName(new Date(2026, 8, 1, 4, 0), tag), base + 1.5 * DAY);
    // 别的实例的包，却被写进了本实例的台账（被人改过 / 抄来的）：名字不带本实例标识，照样不认
    const foreign = fakeAuto(target, autoBackupName(new Date(2026, 8, 1, 5, 0), other), base + 0.5 * DAY);
    const legacy = fakeAuto(target, 'OwlAgent自动备份-20260901-0317.zip', base + 0.7 * DAY);
    const userNamed = fakeAuto(target, '我自己改的名字.zip', base + 5 * DAY);
    // 名字是本实例的、也记在台账里，可盘上字节数与台账对不上了（记账之后被同名顶替 / 改写过）：不认，也就不删
    const resized = fakeAuto(target, autoBackupName(new Date(2026, 8, 1, 6, 0), tag), base + 1.2 * DAY);
    recordOwned(target, tag, appData, [...own, foreign, resized].map((f) => ({ name: path.basename(f), size: fs.statSync(f).size })), base);
    fs.writeFileSync(resized, 'PK-fake（记账之后被改写过，字节数变了）', 'utf8');
    fs.utimesSync(resized, (base + 1.2 * DAY) / 1000, (base + 1.2 * DAY) / 1000);

    const owned = ownedNames(target, tag);
    assert.deepEqual([...owned].sort(), own.map((f) => path.basename(f)).sort(), '只有四份本实例的包算自己的');
    assert.ok(!owned.has(path.basename(foreign)), '台账里写着、名字却带别人的标识：不是我的');
    assert.ok(!owned.has(path.basename(resized)), '台账里写着、名字也是我的，盘上字节数却对不上：不是（或不再是）我落的那份');
    // 就算调用方误把别人的包塞进 owned，名字形态（ownRe）这一道也照样挡得住
    const r = rotateAutoBackups(target, 1, ownRe('zip', tag), new Set([...owned, path.basename(foreign)]));
    assert.deepEqual(r.deleted.sort(), own.slice(0, 3).map((f) => path.basename(f)).sort(), '恰好删掉本实例较旧的 3 份');
    assert.deepEqual(r.kept, [path.basename(newest)]);
    assert.ok(fs.existsSync(newest), '最新那份自动包任何 keep 下都不删');
    assert.ok(fs.existsSync(manual), '手动包（OwlAgent备份-）绝不许被轮转碰到');
    assert.ok(fs.existsSync(unlisted), '不在台账里的，名字再像也不删');
    assert.ok(fs.existsSync(resized), '字节数与台账对不上的，名字再像、台账里再有也不删');
    assert.ok(fs.existsSync(foreign), '别的实例的包绝不删');
    assert.ok(fs.existsSync(legacy), '旧格式的包新代码绝不删');
    assert.ok(fs.existsSync(userNamed), '用户改过名的包不属于我们，绝不碰');
    assert.ok(MANUAL_RE.test(path.basename(manual)));

    // keep=0 被夹成 1，绝不清空
    const r0 = rotateAutoBackups(target, 0, ownRe('zip', tag), ownedNames(target, tag));
    assert.equal(r0.deleted.length, 0, '只剩一份时一份都不许删');
    assert.equal(r0.kept.length, 1);
    assert.ok(fs.existsSync(newest));

    // 目录不存在也不许抛
    assert.deepEqual(rotateAutoBackups(path.join(root, '并不存在'), 3, ownRe('zip', tag), new Set()), { deleted: [], kept: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 2026-09-10 重定：旧写法拿别人的旧格式包当夹具——按台账轮转后它们本来就不在可删之列，这条会变成「怎么都绿」。
//   现在先让本实例自己打 3 份（台账为证），再用「本轮临时名先被一个目录占住」逼打包失败，看 keep=1 下一份都不许删。
test('T96 新包没打成 → 一份旧包都不许删（轮转的硬前置；旧包是本实例自己的、台账为证）', { timeout: 120_000 }, async () => {
  const { appData, target, root } = mkRoots('nopack');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 5, repoBundle: false });
    const mine: string[] = [];
    for (let d = 1; d <= 3; d += 1) {
      fs.writeFileSync(path.join(appData, 'note.txt'), `第 ${d} 份`, 'utf8');
      const now = new Date(2026, 8, d, 3, 17);
      const r = await runBackupOnce(appData, { reason: 'schedule', force: true, now });
      assert.ok(r.ok, `前提：第 ${d} 份必须打成：${r.error ?? ''}`);
      const t = now.getTime() / 1000;
      fs.utimesSync(r.file!, t, t);
      mine.push(r.file!);
    }
    const tag = tagOf(appData);
    assert.equal(ownedNames(target, tag).size, 3, '前提：三份都是本实例台账为证的——不然这条测不到「打不成就不许轮转」');
    const ids = mine.map(fileId);
    const ledgerBefore = fileId(ledgerFile(target, tag));

    writeBackupSettings(appData, { keep: 1 });
    const now = new Date(2026, 8, 10, 3, 17);
    // 让本轮的临时名先被一个**目录**占住 → 打包必然失败
    fs.mkdirSync(path.join(target, `${autoBackupName(now, tag)}.tmp-${process.pid}-${now.getTime()}`), { recursive: true });
    const r = await runBackupOnce(appData, { reason: 'schedule', force: true, now });
    assert.equal(r.ok, false, '打不成就要如实报失败，绝不假装成功');
    mine.forEach((f, i) => {
      assert.ok(fs.existsSync(f), `新包没成，旧包必须一份不少：${path.basename(f)}`);
      assert.equal(fileId(f), ids[i], `旧包一个字节都不许动：${path.basename(f)}`);
    });
    assert.ok(readBackupState(appData).lastError, '失败原因必须如实记进状态');
    assert.equal(fileId(ledgerFile(target, tag)), ledgerBefore, '台账没被重写过');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 目标目录落在数据根内 → 自动排除自身（包里绝不出现 backups/ 开头的条目）', { timeout: 120_000 }, async () => {
  const { appData, root } = mkRoots('inside');
  try {
    const inner = path.join(appData, 'backups');
    writeBackupSettings(appData, { targetDir: inner, keep: 5, repoBundle: false });
    const first = await runBackupOnce(appData, { reason: 'schedule', now: new Date(2026, 8, 10, 3, 17) });
    assert.ok(first.ok);
    fs.writeFileSync(path.join(appData, 'note.txt'), '变一下', 'utf8');
    const second = await runBackupOnce(appData, { reason: 'schedule', now: new Date(2026, 8, 11, 3, 17) });
    assert.ok(second.ok);
    const names = readZipEntriesFromFile(second.file!).map((e) => e.name);
    assert.ok(!names.some((n) => n.startsWith('backups/')), '第二份包里绝不许把第一份包也打进去（否则越滚越大）');
    assert.ok(!backupFileList(appData, inner).some((n) => n.startsWith('backups/')));
    // 全局的 backupExcluded 一个字都没被改（那是恢复/交接共用的真源）
    assert.ok(backupFileList(appData, path.join(root, '外面')).length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 无 .git → 仓库快照跳过且不报错（安装包版正常）', { timeout: 60_000 }, async () => {
  const { appData, target, root } = mkRoots('nogit');
  try {
    const fakeRepo = path.join(root, 'norepo');
    fs.mkdirSync(fakeRepo, { recursive: true });
    const r = await makeRepoSnapshot(target, new Date(2026, 8, 10), { repoRoot: fakeRepo, tag: tagOf(appData), owned: new Set() });
    assert.equal(r.ok, true, '没有仓库不是错');
    assert.deepEqual(r.files, []);
    assert.deepEqual(r.placed, [], '一份都没落，也就没有要记账的');
    assert.ok(r.note.includes('跳过'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 目标目录校验：相对路径拒、产品自身目录拒、正常临时目录放行（但绝不锁死在数据根里）', () => {
  const { target, root } = mkRoots('validate');
  try {
    assert.ok(validateTargetDir('backups')?.includes('完整路径'), '相对路径必须拒');
    assert.ok(validateTargetDir('')?.includes('备份目录'));
    assert.ok((validateTargetDir(PROGRAM_ROOT) || '').includes('产品自身目录'), '产品自身目录是写红线');
    assert.equal(validateTargetDir(target), null, '正常目录放行');
    const other = path.join(root, '另一块盘模拟');
    assert.equal(validateTargetDir(other), null, '数据根之外的目录必须能用——锁进数据根就是弱化');
    assert.ok(fs.existsSync(other), '不存在会自动建');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 到点判定与下一次时刻：今日已跑不重复、关了开关就不跑', () => {
  const { appData, root } = mkRoots('due');
  try {
    const s = writeBackupSettings(appData, { targetDir: path.join(root, 'b'), hour: 3, minute: 17, enabled: true });
    const st = readBackupState(appData);
    assert.equal(dueNow(s, st, new Date(2026, 8, 10, 3, 16)), false, '还没到点');
    assert.equal(dueNow(s, st, new Date(2026, 8, 10, 3, 17)), true, '到点就该跑');
    assert.equal(dueNow(s, { ...st, lastRunDay: ymd(new Date(2026, 8, 10)) }, new Date(2026, 8, 10, 23, 0)), false, '今天跑过就不再跑');
    assert.equal(dueNow({ ...s, enabled: false }, st, new Date(2026, 8, 10, 23, 0)), false, '关了就不跑');
    assert.equal(nextAt(s, new Date(2026, 8, 10, 1, 0)), new Date(2026, 8, 10, 3, 17).getTime(), '今天还没到＝今天');
    assert.equal(nextAt(s, new Date(2026, 8, 10, 5, 0)), new Date(2026, 8, 11, 3, 17).getTime(), '过了就是明天');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 超期判定：8 天没真落包 → overdue，从没备过 → daysAgo=null 且 overdue', () => {
  const { appData, root } = mkRoots('overdue');
  try {
    writeBackupSettings(appData, { targetDir: path.join(root, 'b'), overdueDays: 7 });
    const now = new Date(2026, 8, 20, 10, 0);
    const s0 = backupStatus(appData, now);
    assert.equal(s0.daysAgo, null, '从没备过就该如实说 null，绝不用 0 冒充');
    assert.equal(s0.overdue, true);
    assert.equal(s0.targetDirIsDefault, false);

    writeBackupState(appData, { lastPackedAt: now.getTime() - 8 * DAY });
    const s1 = backupStatus(appData, now);
    assert.equal(s1.daysAgo, 8);
    assert.equal(s1.overdue, true);

    writeBackupState(appData, { lastPackedAt: now.getTime() - 7 * DAY });
    assert.equal(backupStatus(appData, now).overdue, false, '恰好 7 天不算超期（> 才算）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 超期提醒只在「新发作」时推一条：连跑三轮只喊一次，天数往前走才再喊', { timeout: 60_000 }, async () => {
  const { appData, root } = mkRoots('notify');
  try {
    // 2026-09-19 起提醒只管开着自动备份的实例（关着是用户的选择，见 backup-default-off 那份测试）；
    //   时刻取在每天 3:17 之前，测的是「提醒该不该喊」，不是顺手备了一份
    writeBackupSettings(appData, { targetDir: path.join(root, 'b'), overdueDays: 7, enabled: true });
    const texts: string[] = [];
    setBackupNotifier((t) => texts.push(t));
    const now = new Date(2026, 8, 20, 2, 0);
    writeBackupState(appData, { lastPackedAt: now.getTime() - 8 * DAY });
    for (let i = 0; i < 3; i += 1) await tickBackup(appData, now);
    // 顺带钉住：刚装好（firstSeenAt 就是现在）且从没备份过 → 界面徽章照红，但**不**推送打扰
    assert.equal(texts.length, 1, '同一发作只许喊一次，绝不反复骚扰');
    assert.ok(texts[0].includes('8 天'), '话术要说清到底多久没备份了');

    const later = new Date(now.getTime() + DAY);
    await tickBackup(appData, later);
    assert.equal(texts.length, 2, '又过一天＝新发作，可以再喊一次');
  } finally {
    setBackupNotifier(null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 清单哈希：数据动一个字就变，没动就一样', () => {
  const { appData, target, root } = mkRoots('hash');
  try {
    const h1 = manifestHash(appData, target);
    assert.equal(manifestHash(appData, target), h1, '什么都没动就该一样');
    fs.writeFileSync(path.join(appData, 'note.txt'), '起点。', 'utf8');
    assert.notEqual(manifestHash(appData, target), h1, '动了一个字就必须不一样');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 设置读写：脏值逐字段夹回默认，绝不因为一个坏字段整份失效', () => {
  const { appData, target, root } = mkRoots('settings');
  try {
    writeBackupSettings(appData, { targetDir: target, hour: 99, minute: -5, keep: 0, overdueDays: 999 });
    const s = readBackupSettings(appData);
    assert.equal(s.hour, 23, 'hour 夹到 0-23');
    assert.equal(s.minute, 0, 'minute 夹到 0-59');
    assert.equal(s.keep, 1, 'keep 至少 1（硬下限）');
    assert.equal(s.overdueDays, 90, 'overdueDays 夹到 1-90');
    assert.equal(s.targetDir, target);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 刚装好就从没备份过：徽章照红，但不推送打扰（今晚到点自然会备一份）', { timeout: 60_000 }, async () => {
  const { appData, root } = mkRoots('fresh');
  try {
    // 开着自动备份的实例（2026-09-19 起默认关闭——关着的那一面见 backup-default-off 那份测试）
    writeBackupSettings(appData, { targetDir: path.join(root, 'b'), overdueDays: 7, enabled: true });
    const texts: string[] = [];
    setBackupNotifier((t) => texts.push(t));
    // 时刻取在每天 3:17 之前（自动备份还没到点），这样测的才是「提醒该不该喊」而不是顺手备了一份
    const now = new Date(2026, 8, 20, 2, 0);
    await tickBackup(appData, now);
    assert.equal(backupStatus(appData, now).overdue, true, '从没备过，徽章该红——那是信息');
    assert.equal(texts.length, 0, '刚装好就先喊一嗓子纯属打扰，绝不推');
    // 装了超过 overdueDays 天还是一次都没备过 → 该喊了
    await tickBackup(appData, new Date(now.getTime() + 8 * DAY)); // 同样取 02:00，仍未到点
    assert.equal(texts.length, 1, '装了 8 天一次都没备过就必须喊一声');
    assert.ok(texts[0].includes('还从来没有自动备份过'));
  } finally {
    setBackupNotifier(null);
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 代码快照那条路（2026-09-10 补）───────────────────────────────────────────
//   此前没有任何检查走到这里：备份验收脚本特意关了 repoBundle。于是它从 09-05 起
//   每天第二次跑必挂、把整份快照（约 118MB）当 .lock 残骸留下，残骸还永远没人回收，
//   真机备份目录里积了 4 个共约 470MB，一条检查都没看见。

/** 造一个最小的真 git 仓库（一个空提交就够 git bundle --all 打包）。 */
function mkGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  g('init', '-q');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init');
}

/** 目标目录里还剩几个残骸（.lock / .tmp-*）。 */
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => /\.bundle\.(lock|tmp-)/.test(n));

test('T96 代码快照·同一天连跑两次：第二次也成功、且一个残骸都不留（09-05 起真机每天第二次必挂）', { timeout: 120_000 }, async () => {
  const { appData, target, root } = mkRoots('bundle2x');
  try {
    const repo = path.join(root, 'repo');
    mkGitRepo(repo);
    const tag = tagOf(appData);
    const now = new Date(2026, 8, 10, 5, 17);
    // 照产品主流程的样子走：落完就记账，下一次拿台账为证的名单去换掉自己那份
    const a = await makeRepoSnapshot(target, now, { repoRoot: repo, tag, owned: ownedNames(target, tag) });
    assert.equal(a.ok, true, `第一次必须成功：${a.note}`);
    recordOwned(target, tag, appData, a.placed, now.getTime());
    const b = await makeRepoSnapshot(target, new Date(2026, 8, 10, 5, 54), { repoRoot: repo, tag, owned: ownedNames(target, tag) }); // 真机那天第二次就是 05:54
    assert.equal(b.ok, true, `同一天第二次也必须成功（真机上正是这一次挂的）：${b.note}`);
    const own = `repo-20260910-${tag}.bundle`;
    const bundles = fs.readdirSync(target).filter((n) => BUNDLE_RE.test(n));
    assert.deepEqual(bundles, [own], '同一实例同一天只该有一份正式快照（第二次换掉的是自己那份）');
    assert.deepEqual(leftovers(target), [], '一个 .lock / .tmp 残骸都不许留——真机上正是它们一天攒一个 118MB');
    // 成品必须是能用的：git 自己验一遍
    execFileSync('git', ['bundle', 'verify', path.join(target, own)], { cwd: repo, stdio: 'ignore' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 残骸清扫：超龄的清掉、年轻的绝不动（年轻的可能是另一轮正在写）', () => {
  const { target, root } = mkRoots('sweep');
  try {
    const nowMs = Date.now();
    const old = nowMs - STALE_BUNDLE_MS - 60_000;
    const mk = (name: string, mtime: number, bytes = 1024) => {
      const p = path.join(target, name);
      fs.writeFileSync(p, Buffer.alloc(bytes));
      fs.utimesSync(p, mtime / 1000, mtime / 1000);
      return p;
    };
    const oldLock = mk('repo-20260905.bundle.lock', old, 4096);        // 真机上那种：老残骸
    const oldTmp = mk('repo-20260906.bundle.tmp-123-456', old, 2048);  // 本轮修法用的临时名，同样可能残留
    const young = mk('repo-20260910.bundle.lock', nowMs); // 刚写的：可能还活着
    const keep = mk('repo-20260909.bundle', old);        // 正式快照：再老也不是残骸
    const other = mk('OwlAgent自动备份-20260909-0300.zip', old); // 数据包：跟本清扫无关
    const r = sweepStaleBundles(target, nowMs);
    assert.equal(r.removed, 2, `该清两个老残骸，实清 ${r.removed}`);
    assert.equal(r.bytes, 4096 + 2048, '清掉的字节数要如实报');
    // 光看「报告说清了几个」不够——变异表实测：把删除那一句拆掉，它照样报「清了 2 个」、
    //   这条照样绿。报出来的数不等于真做了，所以必须去盘上看那两个文件是不是真没了。
    assert.ok(!fs.existsSync(oldLock), '老残骸 .lock 必须真从盘上消失，不能只是报告里说清了');
    assert.ok(!fs.existsSync(oldTmp), '老残骸 .tmp 必须真从盘上消失');
    assert.ok(fs.existsSync(young), '年轻的 .lock 绝不许动——它可能正被另一轮写着');
    assert.ok(fs.existsSync(keep), '正式快照再老也不是残骸，归轮转管，清扫绝不许碰');
    assert.ok(fs.existsSync(other), '数据包不归这里管，一个字节都不许碰');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 同一时刻只许跑一轮：并发两次调用拿到的是同一轮（不再两轮同时往一个位置写）', { timeout: 120_000 }, async () => {
  const { appData, target, root } = mkRoots('mutex');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 3, repoBundle: false });
    const now = new Date(2026, 6, 20, 3, 10);
    const p1 = runBackupOnce(appData, { reason: 'schedule', now });
    const p2 = runBackupOnce(appData, { reason: 'manual', force: true, now });
    assert.strictEqual(p1, p2, '第二次进来时已有一轮在跑，必须等它、用它的结果，而不是另起一轮');
    const r = await p1;
    assert.ok(r.ok, `那一轮必须真做成：${r.error ?? ''}`);
    // 做完之后门要重新打开：再调一次必须是新的一轮，不许被上一轮永久卡住
    fs.writeFileSync(path.join(appData, 'note.txt'), '数据变了', 'utf8');
    const p3 = runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 6, 21, 3, 10) });
    assert.notStrictEqual(p3, p1, '上一轮做完后必须能再跑，绝不许一次锁上就永远不开');
    assert.ok((await p3).ok);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T96 代码快照·原样复现真机现场：当天已留下一个 .lock 残骸，照样打得成（旧写法当场报 Unable to create）', { timeout: 120_000 }, async () => {
  // 上一条「连跑两次」在干净环境里**用旧写法也会过**——没有东西拿着文件，git 覆盖得了，
  //   所以它证明不了修法有用。这一条把真机那天的现场原样造出来：当天第一次失败已经留下一个
  //   **年轻的** repo-<日期>.bundle.lock（年轻＝清扫不会动它），再跑一次。
  //   旧写法：git 要创建的正是这个名字的 .lock → 已存在 → 报日志里一字不差的 `Unable to create '...bundle.lock'`；
  //   新写法：写本轮独有的临时名，git 内部的 .lock 是另一个名字，撞不上，照样打成。
  //   2026-09-10 起正式名带本实例标识（repo-<日期>-<标识>.bundle），git 内部的 .lock 更撞不上旧格式的残骸；
  //   这条仍原样造出真机现场，钉住「当天已有一个年轻的旧格式残骸，本实例照样落得下自己的快照」。
  const { appData, target, root } = mkRoots('bundlelock');
  try {
    const repo = path.join(root, 'repo');
    mkGitRepo(repo);
    const tag = tagOf(appData);
    const stale = path.join(target, 'repo-20260910.bundle.lock');
    fs.writeFileSync(stale, Buffer.alloc(2048)); // 刚留下的，年龄不到清扫线
    const r = await makeRepoSnapshot(target, new Date(2026, 8, 10, 16, 31), { repoRoot: repo, tag, owned: ownedNames(target, tag) });
    assert.equal(r.ok, true, `当天已有残骸时必须照样打成（真机上这一步报的是 Unable to create ...lock）：${r.note}`);
    const own = path.join(target, `repo-20260910-${tag}.bundle`);
    assert.ok(fs.existsSync(own), '本实例的正式快照必须落地');
    execFileSync('git', ['bundle', 'verify', own], { cwd: repo, stdio: 'ignore' });
    assert.ok(fs.existsSync(stale), '年轻的残骸不归这一轮删（年龄线之内，可能还活着）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
