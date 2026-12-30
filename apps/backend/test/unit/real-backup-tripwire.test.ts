/**
 * 真备份目录绊线（scripts/real-backup-tripwire.mjs）单测：TW-1~TW-11 + 命令行 + 每关守卫。
 *
 * 全程密封：每一条都先把 USERPROFILE / HOME 换成系统临时目录下的假家目录，并**先断言 os.homedir() 真的
 * 变成了它**，才准往下写任何夹具——绝不让一个没生效的环境把东西写进真家目录（~/OwlAgent备份 是用户唯一的
 * 真备份所在）。OWL_REAL_DATA_ROOTS / OWL_TRIPWIRE_EXTRA_DIRS 也逐条自己设、用完原样还回去。
 * 夹具一律是真目录真文件（拍照 / 判据都是真跑），不读任何源码文本。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TRIPWIRE = fileURLToPath(new URL('../../../../scripts/real-backup-tripwire.mjs', import.meta.url));

type Entry = { type: string; size: number; mtimeMs: number };
type Ledger = { file: string; tag: string; rootKey: string; root: string; names: string[] };
type DirSnap = {
  dir: string;
  key: string;
  why: string;
  exists: boolean;
  entries: Record<string, Entry>;
  subs: Record<string, Record<string, Entry>>;
  ledgers: Record<string, Ledger>;
};
type Snapshot = {
  v: number;
  takenAt: number;
  home: string;
  roots: Array<{ root: string; key: string; targetDir: string }>;
  dirs: DirSnap[];
  notes: string[];
};
type Verdict = { ok: boolean; red: string[]; warnings: string[]; explained: string[]; realInstanceSeen?: boolean };
type GuardResult = { status: 'ok' | 'red' | 'skipped'; lines?: string[]; reason?: string };
type SuiteRow = { label: string; ms: number; status: string; exitCode?: number; retried?: boolean };
type Tally = { ok: number; red: number; skipped: number };
type SettleAct = {
  push: (row: SuiteRow) => void;
  error: (line: string) => void;
  writeReport: (status: string) => void;
  exit: (code: number) => void;
  tally?: Tally;
};
interface TripwireApi {
  STALE_MS: number;
  canonKey(p: string): string;
  machineDefaultBackupDir(): string;
  snapshotRealBackups(opts?: { env?: NodeJS.ProcessEnv; alsoWatch?: string[] }): Snapshot;
  judgeRealBackups(before: Snapshot, after: Snapshot): Verdict;
  formatRedReport(label: string, v: Verdict): string[];
  createStageGuard(o: {
    snapshot0: Snapshot | null;
    onRed?: (label: string, lines: string[]) => void;
    onSkip?: (label: string, reason: string) => void;
    onOk?: (label: string, v: Verdict) => void;
    take?: (alsoWatch: string[]) => Snapshot;
  }): { check(label: string): GuardResult };
  tripwireRowLabel(label: string): string;
  settleStageTripwire(
    tw: { status: string } | null,
    stage: { label: string; ms: number; exitCode: number | null; retried?: boolean },
    act: SettleAct,
  ): 'stopped' | 'continue';
  formatTripwireSummary(t: Partial<Tally>): { level: 'info' | 'warn'; line: string } | null;
}

// 绊线是 scripts/ 下的纯 .mjs（node 直跑、零依赖、无类型声明）：按运行期路径动态加载，类型由上面的接口约定。
let loaded: TripwireApi | null = null;
async function tw(): Promise<TripwireApi> {
  if (loaded) return loaded;
  const mod: TripwireApi = await import(pathToFileURL(TRIPWIRE).href);
  loaded = mod;
  return mod;
}

const ENV_KEYS = ['USERPROFILE', 'HOME', 'OWL_REAL_DATA_ROOTS', 'OWL_TRIPWIRE_EXTRA_DIRS'];
type Sandbox = { base: string; home: string; real: string };

/** 假家目录沙盒：换好环境 → 先断言生效 → 才跑用例；结束原样还回环境、整棵临时树删掉。 */
async function inFakeHome(tag: string, fn: (s: Sandbox) => Promise<void> | void): Promise<void> {
  const saved = new Map<string, string | undefined>(ENV_KEYS.map((k): [string, string | undefined] => [k, process.env[k]]));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `owl-tw-${tag}-`));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  delete process.env.OWL_REAL_DATA_ROOTS;
  delete process.env.OWL_TRIPWIRE_EXTRA_DIRS;
  try {
    assert.equal(os.homedir(), home, '假家目录没生效——就此停手，一个字都不许往下写');
    await fn({ base, home, real: path.join(home, 'OwlAgent备份') });
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** 放一个文件（ageMs>0 时把修改时间拨回那么久以前）。目录一律是沙盒里的显式路径。 */
function put(dir: string, name: string, body = 'PK-fake', ageMs = 0): string {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(f, body);
  if (ageMs > 0) {
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(f, t, t);
  }
  return f;
}

/**
 * 按设计稿 §3.4 的格式写一本台账（产品侧写的就是这个形状；TW-10 用产品真写的那本再钉一次）。
 * 字节数默认记 7＝put() 默认正文 'PK-fake' 的长度（绊线要求台账上的包字节数与台账一致）；sizes 可逐个改。
 */
function writeLedger(dir: string, tag: string, root: string, rootKey: string, names: string[], sizes: Record<string, number> = {}): void {
  put(dir, `.OwlAgent备份台账-${tag}.json`, JSON.stringify({
    v: 1, tag, host: os.hostname().toLowerCase(), root, rootKey,
    files: names.map((name) => ({ name, size: sizes[name] ?? 7, at: Date.now() })),
  }));
}

type HandEntry = { name: string; dirKey: string; at: number };

/** 写一个数据根的备份状态（只写判据用得到的几个字段：三个时刻 / 最后那份包 + 界面上亲手删的记录）。 */
function writeState(root: string, st: { lastAt: number; lastPackedAt?: number; lastFile?: string; userDeleted?: HandEntry[] }): void {
  put(root, 'backup-state.json', JSON.stringify({ lastPackedAt: st.lastAt, lastFile: '', ...st }));
}

const MIN = 60_000;

test('TW-1 什么都没动：两张照片判绿；默认盯的就是（假）家目录下的 OwlAgent备份', async () => {
  const t = await tw();
  await inFakeHome('tw1', (s) => {
    put(s.real, 'OwlAgent自动备份-20260910-1631.zip');
    put(path.join(s.real, '_保护副本-20260910'), 'OwlAgent自动备份-20260910-1631.zip');
    const a = t.snapshotRealBackups();
    assert.equal(a.dirs[0].dir, s.real);
    assert.equal(a.dirs[0].exists, true);
    const v = t.judgeRealBackups(a, t.snapshotRealBackups());
    assert.equal(v.ok, true, v.red.join('\n'));
    assert.deepEqual(v.red, []);
  });
});

test('TW-2 来路不明的包（旧格式名 / 带陌生标识的新格式名）落进真备份目录：红，点名文件和目录', async () => {
  const t = await tw();
  await inFakeHome('tw2', (s) => {
    put(s.real, 'OwlAgent自动备份-20260910-1631.zip');
    const before = t.snapshotRealBackups();
    put(s.real, 'OwlAgent自动备份-20260911-0317.zip');
    put(s.real, 'OwlAgent自动备份-20260911-0317-0123456789ab.zip');
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    for (const n of ['OwlAgent自动备份-20260911-0317.zip', 'OwlAgent自动备份-20260911-0317-0123456789ab.zip']) {
      assert.ok(v.red.some((l) => l.startsWith('新增') && l.includes(path.join(s.real, n))), `必须点名 ${n} 和它所在的目录：\n${v.red.join('\n')}`);
    }
  });
});

test('TW-3 台账能「解释」这份包、但写台账的数据根不是已知真实数据根：照红，并点出那个数据根', async () => {
  const t = await tw();
  await inFakeHome('tw3', (s) => {
    const testRoot = path.join(s.base, 'owl-e2e-leak', 'app');
    fs.mkdirSync(testRoot, { recursive: true });
    const before = t.snapshotRealBackups();
    const tag = 'a1b2c3d4e5f6';
    const zip = `OwlAgent自动备份-20260911-0317-${tag}.zip`;
    put(s.real, zip);
    writeLedger(s.real, tag, testRoot, t.canonKey(testRoot), [zip]);
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false, '非真实数据根的台账绝不许替它自己的包作证');
    assert.ok(v.red.some((l) => l.includes(zip) && l.includes(testRoot)), `必须点出写进来的那个数据根：\n${v.red.join('\n')}`);
    assert.ok(v.red.some((l) => l.includes(`.OwlAgent备份台账-${tag}.json`)), '那本台账本身也是来路不明的新增');
  });
});

test('TW-4 已知真实数据根的台账解释得了新增和删除（主人轮转并划了账）：判绿', async () => {
  const t = await tw();
  await inFakeHome('tw4', (s) => {
    const realRoot = path.join(s.base, 'real-b', 'app');
    fs.mkdirSync(realRoot, { recursive: true });
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const tag = '0f0f0f0f0f0f';
    const key = t.canonKey(realRoot);
    const [z1, z2, z3] = ['20260908', '20260909', '20260910'].map((d) => `OwlAgent自动备份-${d}-0317-${tag}.zip`);
    put(s.real, z1);
    put(s.real, z2);
    writeLedger(s.real, tag, realRoot, key, [z1, z2]);
    writeState(realRoot, { lastAt: 1000 });
    const before = t.snapshotRealBackups();
    put(s.real, z3);
    fs.rmSync(path.join(s.real, z1));
    writeLedger(s.real, tag, realRoot, key, [z2, z3]);
    writeState(realRoot, { lastAt: 2000 }); // 主人这一轮落包、轮转、划账，紧跟着写 lastAt（产品就是这个顺序）
    // 主人读到过一本坏台账时，产品会在旁边原样留一份 .corrupt-*：那也是主人自己的
    put(s.real, `.OwlAgent备份台账-${tag}.json.corrupt-2026-09-11T03-17-00-000Z`, '{坏');
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, true, v.red.join('\n'));
    assert.ok(v.explained.some((l) => l.startsWith('新增') && l.includes(z3)), v.explained.join('\n'));
    assert.ok(v.explained.some((l) => l.startsWith('删除') && l.includes(z1)), v.explained.join('\n'));
  });
});

test('TW-4b 真实例台账上还记着的包凭空没了（主人没动手、没划账）：红；主人正在这个目录里干活时放行', async () => {
  const t = await tw();
  await inFakeHome('tw4b', (s) => {
    const realRoot = path.join(s.base, 'real-b2', 'app');
    fs.mkdirSync(realRoot, { recursive: true });
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const tag = '1a2b3c4d5e6f';
    const z1 = `OwlAgent自动备份-20260909-0317-${tag}.zip`;
    const z2 = `OwlAgent自动备份-20260910-0317-${tag}.zip`;
    put(s.real, z1);
    put(s.real, z2);
    writeLedger(s.real, tag, realRoot, t.canonKey(realRoot), [z1, z2]);
    const before = t.snapshotRealBackups();
    fs.rmSync(path.join(s.real, z1)); // 别的进程直接删了主人的包，台账一个字没动
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false, '主人没划账的包没了＝说不清来路');
    assert.ok(v.red.some((l) => l.startsWith('删除') && l.includes(z1)), v.red.join('\n'));
    // 主人正在打代码快照（它名下的临时件就在目录里）：轮转在前、划账在后，这几十秒里放行
    put(s.real, `repo-20260911-${tag}.bundle.tmp-4242-1757580000000.lock`);
    const v2 = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v2.ok, true, v2.red.join('\n'));
  });
});

test('TW-HAND 主人在界面上亲手删（删除按钮 / 唯一备份清旧包）：备份状态里记着「这一关、这个目录、这个名字」才放行；别的目录 / 早先 / 别的名字的记录照红', async () => {
  const t = await tw();
  await inFakeHome('twhand', (s) => {
    const realRoot = path.join(s.base, 'real-h', 'app');
    fs.mkdirSync(realRoot, { recursive: true });
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const tag = '2b2b2b2b2b2b';
    const z1 = `OwlAgent自动备份-20260914-0509-${tag}.zip`;
    const z2 = `OwlAgent自动备份-20260916-2129-${tag}.zip`;
    const legacy = 'OwlAgent自动备份-20260901-0317.zip'; // 旧格式、谁的台账上都没有：界面上一样能删
    for (const n of [z1, z2, legacy]) put(s.real, n);
    writeLedger(s.real, tag, realRoot, t.canonKey(realRoot), [z1, z2]);
    writeState(realRoot, { lastAt: 1000 });
    const before = t.snapshotRealBackups();
    // 产品的删除：先记「亲手删的」、再删、再把台账里没了的划掉；这一关没跑备份（lastAt 不动）
    const here = t.canonKey(s.real);
    const now = Date.now();
    fs.rmSync(path.join(s.real, z1));
    fs.rmSync(path.join(s.real, legacy));
    writeLedger(s.real, tag, realRoot, t.canonKey(realRoot), [z2]);
    const judgeWith = (userDeleted: HandEntry[]): Verdict => {
      writeState(realRoot, { lastAt: 1000, userDeleted });
      return t.judgeRealBackups(before, t.snapshotRealBackups());
    };
    const ok = judgeWith([{ name: z1, dirKey: here, at: now }, { name: legacy, dirKey: here, at: now }]);
    assert.equal(ok.ok, true, ok.red.join('\n'));
    for (const n of [z1, legacy]) {
      assert.ok(ok.explained.some((l) => l.startsWith('删除') && l.includes(n) && l.includes('亲手删')), ok.explained.join('\n'));
    }
    // 记的是别的目录：不算
    const elsewhere = judgeWith([{ name: z1, dirKey: t.canonKey(path.join(s.base, 'elsewhere')), at: now }, { name: legacy, dirKey: here, at: now }]);
    assert.equal(elsewhere.ok, false, '别的目录里删的记录替这里作不了证');
    assert.ok(elsewhere.red.some((l) => l.includes(z1)), elsewhere.red.join('\n'));
    // 记在这一关之前（早于前一张照片 1 分钟）：不算
    const stale = judgeWith([{ name: z1, dirKey: here, at: before.takenAt - MIN }, { name: legacy, dirKey: here, at: now }]);
    assert.equal(stale.ok, false, '早先的记录替这一关作不了证');
    assert.ok(stale.red.some((l) => l.includes(z1)), stale.red.join('\n'));
    // 记的是别的名字：不算
    const other = judgeWith([{ name: z2, dirKey: here, at: now }, { name: legacy, dirKey: here, at: now }]);
    assert.equal(other.ok, false, '记的是 z2、没的是 z1：说不清来路');
    assert.ok(other.red.some((l) => l.includes(z1)), other.red.join('\n'));
  });
});

test('TW-HAND2 产品真删（删除按钮 / 打开唯一备份时清旧包）：绊线认得出是主人亲手删的、台账也划掉了；绕过产品直接删照红', { timeout: 120_000 }, async () => {
  const t = await tw();
  const bs = await import('../../src/admin/backup-scheduler.js');
  await inFakeHome('twhand2', async (s) => {
    const appData = path.join(s.base, 'real-e', 'app');
    const target = path.join(s.base, 'watched-hand');
    fs.mkdirSync(appData, { recursive: true });
    fs.mkdirSync(target);
    bs.writeBackupSettings(appData, { targetDir: target, keep: 5, repoBundle: false, enabled: false });
    process.env.OWL_TRIPWIRE_EXTRA_DIRS = target;
    process.env.OWL_REAL_DATA_ROOTS = appData;
    const made: string[] = [];
    for (const day of ['第一天', '第二天', '第三天']) {
      fs.writeFileSync(path.join(appData, 'note.txt'), day, 'utf8');
      const r = await bs.runBackupOnce(appData, { reason: 'manual', force: true });
      assert.ok(r.ok, r.error ?? '');
      assert.ok(r.file, '真跑必须落成一份包');
      made.push(path.basename(r.file));
    }
    // 台账记着哪些名字：用绊线自己拍的照片看（它读台账的口径就是判据的口径）
    const ledgerNames = (): string[] => {
      const d = t.snapshotRealBackups().dirs.find((x) => x.dir === target);
      assert.ok(d, '目标目录必须在被盯的目录里');
      const books = Object.values(d.ledgers);
      assert.equal(books.length, 1, '产品必须在目标目录里写一本自己的台账');
      return books[0].names;
    };
    assert.deepEqual(made.filter((n) => ledgerNames().includes(n)), made, '三份都记在台账上（否则下面的判绿是空转）');
    // ① 删除按钮
    const before = t.snapshotRealBackups();
    const del = bs.deleteBackupFiles(appData, [made[0]]);
    assert.deepEqual(del.deleted.map((d) => d.name), [made[0]]);
    assert.equal(ledgerNames().includes(made[0]), false, '删完台账里就不再记着它');
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, true, v.red.join('\n'));
    assert.ok(v.explained.some((l) => l.includes(made[0]) && l.includes('亲手删')), v.explained.join('\n'));
    // ② 打开唯一备份那一刻清旧包
    const before2 = t.snapshotRealBackups();
    const k = bs.keepNewestOnly(appData);
    assert.deepEqual(k.deleted, [made[1]], '只留最新那一份');
    const v2 = t.judgeRealBackups(before2, t.snapshotRealBackups());
    assert.equal(v2.ok, true, v2.red.join('\n'));
    assert.ok(v2.explained.some((l) => l.includes(made[1]) && l.includes('亲手删')), v2.explained.join('\n'));
    // ③ 反例：绕过产品直接删掉最后那份（台账还记着、也没有亲手删的记录）
    const before3 = t.snapshotRealBackups();
    fs.rmSync(path.join(target, made[2]));
    const v3 = t.judgeRealBackups(before3, t.snapshotRealBackups());
    assert.equal(v3.ok, false, '不是经产品删的＝说不清来路');
    assert.ok(v3.red.some((l) => l.includes(made[2])), v3.red.join('\n'));
  });
});

test('TW-WATCH 真实数据根显式设置的备份目录也在盯；设置读不出就如实拍不成（绝不当盯全了）', async () => {
  const t = await tw();
  await inFakeHome('tww', (s) => {
    const realRoot = path.join(s.base, 'real-w', 'app');
    const custom = path.join(s.base, 'custom-bk');
    // 带 UTF-8 BOM（记事本另存过的样子）：照样认得出它把包放在哪
    put(realRoot, 'backup-settings.json', String.fromCharCode(0xfeff) + JSON.stringify({ targetDir: custom, keep: 4 }));
    fs.mkdirSync(custom);
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const before = t.snapshotRealBackups();
    assert.ok(before.dirs.some((d) => d.dir === custom && d.why.includes(realRoot)), JSON.stringify(before.dirs.map((d) => d.dir)));
    put(custom, 'OwlAgent自动备份-20260911-0317.zip');
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    assert.ok(v.red.some((l) => l.includes(path.join(custom, 'OwlAgent自动备份-20260911-0317.zip'))), v.red.join('\n'));
    put(realRoot, 'backup-settings.json', '{坏的');
    assert.throws(() => t.snapshotRealBackups(), /备份设置/);
    // 读错误不是「文件不在」（这里用「设置文件的位置上是个目录」造出 EISDIR，不必动权限）：同样如实拍不成（核验 D6）
    fs.rmSync(path.join(realRoot, 'backup-settings.json'));
    fs.mkdirSync(path.join(realRoot, 'backup-settings.json'));
    assert.throws(() => t.snapshotRealBackups(), /读不了真实数据根.*备份设置/);
  });
});

test('TW-WATCH2 两张照片之间监视集变了（例：真实例改了备份目录设置）：那个目录这一关比不了，如实记 WARN，其余目录照判', async () => {
  const t = await tw();
  await inFakeHome('tww2', (s) => {
    const extra = path.join(s.base, 'extra-late');
    fs.mkdirSync(extra);
    const before = t.snapshotRealBackups();
    process.env.OWL_TRIPWIRE_EXTRA_DIRS = extra;
    put(extra, 'OwlAgent自动备份-20260911-0317.zip');
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.ok(v.warnings.some((w) => w.includes('监视目录前后不一致') && w.includes(extra)), v.warnings.join('\n'));
    // 默认目录照常在判：这一关往里丢一份来路不明的包，照红
    put(s.real, 'OwlAgent自动备份-20260911-0318.zip');
    const v2 = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes('OwlAgent自动备份-20260911-0318.zip')), v2.red.join('\n'));
  });
});

test('TW-5 旧格式包被删、这个目录里没有真实例台账、真实例 lastAt 也没推进：红', async () => {
  const t = await tw();
  await inFakeHome('tw5', (s) => {
    const appRoot = path.join(s.home, '.owlagent', 'app'); // 内置的那个真实数据根
    writeState(appRoot, { lastAt: 1000, lastFile: path.join(s.real, 'OwlAgent自动备份-20260910-1631.zip') });
    put(s.real, 'OwlAgent自动备份-20260910-1407.zip');
    put(s.real, 'OwlAgent自动备份-20260910-1631.zip');
    const before = t.snapshotRealBackups();
    fs.rmSync(path.join(s.real, 'OwlAgent自动备份-20260910-1407.zip'));
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    assert.ok(v.red.some((l) => l.startsWith('删除') && l.includes('OwlAgent自动备份-20260910-1407.zip')), v.red.join('\n'));
  });
});

test('TW-6 旧版本真实例（没台账、lastAt 推进）落包 + 旧格式轮转：放行但记 WARN；夹带一份别的包照红；新版本真实例在场时旧格式包被删照红', async () => {
  const t = await tw();
  await inFakeHome('tw6', (s) => {
    const appRoot = path.join(s.home, '.owlagent', 'app');
    const t0 = new Date(2026, 8, 9, 3, 17).getTime();
    writeState(appRoot, { lastAt: t0, lastFile: path.join(s.real, 'OwlAgent自动备份-20260909-0317.zip') });
    for (const d of ['20260906', '20260907', '20260908', '20260909']) put(s.real, `OwlAgent自动备份-${d}-0317.zip`, 'PK', (20 - Number(d.slice(6))) * 86_400_000);
    put(s.real, 'repo-20260906.bundle', 'B', 4 * 86_400_000);
    const before = t.snapshotRealBackups();
    // 旧代码真实例 09-10 03:17 这一轮：落包 + 三件套，按旧格式轮转删掉最旧的包和快照
    const t1 = new Date(2026, 8, 10, 3, 17).getTime();
    const newZip = 'OwlAgent自动备份-20260910-0317.zip';
    put(s.real, newZip);
    for (const n of ['repo-20260910.bundle', 'repo-20260910-未提交.patch', 'repo-20260910-未跟踪清单.txt']) put(s.real, n);
    fs.rmSync(path.join(s.real, 'OwlAgent自动备份-20260906-0317.zip'));
    fs.rmSync(path.join(s.real, 'repo-20260906.bundle'));
    writeState(appRoot, { lastAt: t1, lastPackedAt: t1, lastFile: path.join(s.real, newZip) });
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, true, v.red.join('\n'));
    assert.ok(v.warnings.length >= 6, `旧版本真实例的每一处动作都要记 WARN：\n${v.warnings.join('\n')}`);
    // 同一轮里夹带一份不是 lastFile 的包：说不清
    put(s.real, 'OwlAgent自动备份-20260910-0318.zip');
    const v2 = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes('OwlAgent自动备份-20260910-0318.zip')), v2.red.join('\n'));
    // 真实例已换上新版本（这个目录里有它的台账）：新代码从不删旧格式包，旧格式包没了就是别人删的
    const tag = 'c0ffee000001';
    writeLedger(s.real, tag, appRoot, t.canonKey(appRoot), []);
    const before3 = t.snapshotRealBackups();
    fs.rmSync(path.join(s.real, 'OwlAgent自动备份-20260907-0317.zip'));
    writeState(appRoot, { lastAt: t1 + MIN, lastPackedAt: t1, lastFile: path.join(s.real, newZip) });
    const v3 = t.judgeRealBackups(before3, t.snapshotRealBackups());
    assert.equal(v3.ok, false, '有台账的真实例不许再按旧格式认领删除');
    assert.ok(v3.red.some((l) => l.includes('OwlAgent自动备份-20260907-0317.zip')), v3.red.join('\n'));
  });
});

test('TW-7 旧格式 .lock 残骸：满 15 分钟且真实例跑过备份才算清扫；年轻的、或没人跑过备份时被删，都红', async () => {
  const t = await tw();
  await inFakeHome('tw7', (s) => {
    const appRoot = path.join(s.home, '.owlagent', 'app');
    writeState(appRoot, { lastAt: 1000 });
    put(s.real, 'repo-20260905.bundle.lock', 'L', 20 * MIN);
    put(s.real, 'repo-20260906.bundle.lock', 'L', 20 * MIN);
    put(s.real, 'repo-20260910.bundle.lock', 'L', 1 * MIN);
    // ① 老残骸 + 真实例这一关跑过：放行
    const b1 = t.snapshotRealBackups();
    fs.rmSync(path.join(s.real, 'repo-20260905.bundle.lock'));
    writeState(appRoot, { lastAt: 2000 });
    const v1 = t.judgeRealBackups(b1, t.snapshotRealBackups());
    assert.equal(v1.ok, true, v1.red.join('\n'));
    // ② 年轻的残骸（可能还活着）被删：哪怕真实例也跑过，照红
    const b2 = t.snapshotRealBackups();
    fs.rmSync(path.join(s.real, 'repo-20260910.bundle.lock'));
    writeState(appRoot, { lastAt: 3000 });
    const v2 = t.judgeRealBackups(b2, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes('repo-20260910.bundle.lock')), v2.red.join('\n'));
    // ③ 老残骸被删、但这一关没有真实例跑过备份：照红
    const b3 = t.snapshotRealBackups();
    fs.rmSync(path.join(s.real, 'repo-20260906.bundle.lock'));
    const v3 = t.judgeRealBackups(b3, t.snapshotRealBackups());
    assert.equal(v3.ok, false);
    assert.ok(v3.red.some((l) => l.includes('repo-20260906.bundle.lock')), v3.red.join('\n'));
  });
});

test('TW-8 子目录（_保护副本-*）里删一份 / 加一份：一律红，哪怕真实例这一关跑过备份', async () => {
  const t = await tw();
  await inFakeHome('tw8', (s) => {
    const appRoot = path.join(s.home, '.owlagent', 'app');
    writeState(appRoot, { lastAt: 1000 });
    const keepDir = path.join(s.real, '_保护副本-20260910');
    put(keepDir, 'OwlAgent自动备份-20260910-1631.zip');
    const before = t.snapshotRealBackups();
    fs.rmSync(path.join(keepDir, 'OwlAgent自动备份-20260910-1631.zip'));
    writeState(appRoot, { lastAt: 2000 });
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    assert.ok(v.red.some((l) => l.includes('删除') && l.includes(path.join(keepDir, 'OwlAgent自动备份-20260910-1631.zip'))), v.red.join('\n'));
    const b2 = t.snapshotRealBackups();
    put(keepDir, 'OwlAgent自动备份-20260911-0317.zip');
    const v2 = t.judgeRealBackups(b2, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes('新增') && l.includes('_保护副本-20260910')), v2.red.join('\n'));
  });
});

test('TW-9 拍一张不存在的目录：记 exists:false，绝不顺手建出来；之后有人建了它还往里放包：红', async () => {
  const t = await tw();
  await inFakeHome('tw9', (s) => {
    const extra = path.join(s.base, 'extra-never-made');
    process.env.OWL_TRIPWIRE_EXTRA_DIRS = extra;
    const before = t.snapshotRealBackups();
    const d = before.dirs.find((x) => x.dir === s.real);
    assert.ok(d, '默认目录必须在监视集里');
    assert.equal(d.exists, false);
    assert.equal(fs.existsSync(s.real), false, '拍照绝不许把默认目录建出来');
    assert.equal(fs.existsSync(extra), false, '拍照绝不许把点名的目录建出来');
    assert.equal(fs.existsSync(path.join(s.home, '.owlagent')), false, '拍照绝不许把真实数据根建出来');
    put(s.real, 'OwlAgent自动备份-20260911-0317.zip');
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    assert.ok(v.red.some((l) => l.includes('目录被新建') && l.includes(s.real)), v.red.join('\n'));
    assert.ok(v.red.some((l) => l.includes('OwlAgent自动备份-20260911-0317.zip')), v.red.join('\n'));
    // 整个目录没了：红
    const b2 = t.snapshotRealBackups();
    fs.rmSync(s.real, { recursive: true, force: true });
    const v2 = t.judgeRealBackups(b2, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes('整个目录不见了') && l.includes(s.real)), v2.red.join('\n'));
  });
});

test('TW-KEY canonKey：同一目录不论结尾分隔符 / 大小写都是同一把钥匙；不存在的尾巴按原样接回；win32 一律小写', async () => {
  const t = await tw();
  await inFakeHome('twkey', (s) => {
    const dir = path.join(s.base, 'KeyDir');
    fs.mkdirSync(dir);
    const k = t.canonKey(dir);
    assert.equal(t.canonKey(dir + path.sep), k);
    assert.equal(t.canonKey(path.join(dir, 'Not', 'Yet')), path.join(k, process.platform === 'win32' ? 'not' : 'Not', process.platform === 'win32' ? 'yet' : 'Yet'));
    if (process.platform === 'win32') {
      assert.equal(k, k.toLowerCase());
      assert.equal(t.canonKey(dir.toUpperCase()), k);
    }
    assert.equal(t.canonKey(''), '');
    assert.equal(fs.existsSync(path.join(dir, 'Not')), false, '算钥匙绝不许建目录');
  });
});

test('TW-10 产品真跑一轮（数据根点名为真实）：产品写的台账 rootKey 与绊线算的对得上、判绿；不点名就红并点出那个数据根', { timeout: 120_000 }, async () => {
  const t = await tw();
  const bs = await import('../../src/admin/backup-scheduler.js');
  await inFakeHome('tw10', async (s) => {
    const appData = path.join(s.base, 'real-c', 'app');
    const target = path.join(s.base, 'watched');
    fs.mkdirSync(appData, { recursive: true });
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(appData, 'note.txt'), '第一天', 'utf8');
    bs.writeBackupSettings(appData, { targetDir: target, keep: 2, repoBundle: false, enabled: false });
    process.env.OWL_TRIPWIRE_EXTRA_DIRS = target;
    process.env.OWL_REAL_DATA_ROOTS = appData;
    const before = t.snapshotRealBackups();
    const r = await bs.runBackupOnce(appData, { reason: 'manual', force: true });
    assert.ok(r.ok, r.error ?? '');
    assert.ok(r.file, '真跑必须落成一份包');
    assert.equal(path.dirname(r.file), target);
    const zipName = path.basename(r.file);
    const after = t.snapshotRealBackups();
    const d = after.dirs.find((x) => x.dir === target);
    assert.ok(d);
    assert.ok(d.entries[zipName], '包必须真在被盯的目录里（否则这条判绿是空转）');
    assert.equal(Object.keys(d.ledgers).length, 1, '产品必须在目标目录里写一本自己的台账');
    const v = t.judgeRealBackups(before, after);
    assert.equal(v.ok, true, `产品写的 rootKey 与绊线的 canonKey 必须逐字一致：\n${v.red.join('\n')}`);
    assert.ok(v.explained.some((l) => l.includes(zipName)), v.explained.join('\n'));
    // 反例：同一个产品、同一个数据根，只是没被点名为真实——它往被盯的目录里写的包就是说不清的
    delete process.env.OWL_REAL_DATA_ROOTS;
    fs.writeFileSync(path.join(appData, 'note.txt'), '第二天', 'utf8');
    const before2 = t.snapshotRealBackups();
    const r2 = await bs.runBackupOnce(appData, { reason: 'manual', force: true });
    assert.ok(r2.ok, r2.error ?? '');
    assert.ok(r2.file);
    const v2 = t.judgeRealBackups(before2, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes(path.basename(r2.file ?? '')) && l.includes(path.resolve(appData))), v2.red.join('\n'));
  });
});

test('TW-11 绊线的「本机默认备份目录」与产品 defaultTargetDir(非临时数据根) 逐字相同', async () => {
  const t = await tw();
  const bs = await import('../../src/admin/backup-scheduler.js');
  await inFakeHome('tw11', (s) => {
    const nonTemp = path.join(path.parse(s.base).root, '__owl_not_temp__', 'app');
    assert.equal(fs.existsSync(path.dirname(nonTemp)), false, '前置：这个非临时路径必须不存在（纯计算，不建东西）');
    assert.equal(t.machineDefaultBackupDir(), path.join(s.home, 'OwlAgent备份'));
    assert.equal(t.machineDefaultBackupDir(), bs.defaultTargetDir(nonTemp));
    assert.equal(fs.existsSync(path.join(s.home, 'OwlAgent备份')), false);
  });
});

test('TW-CLI 命令行：没动退 0；往（假）家目录的真备份目录里丢一份来路不明的包退 1 并点名；照片读不了退 2', async () => {
  await inFakeHome('twcli', (s) => {
    const snapFile = path.join(s.base, 'snap.json');
    const env = { ...process.env, OWL_REAL_DATA_ROOTS: '', OWL_TRIPWIRE_EXTRA_DIRS: '' }; // 此刻 process.env 里已是假家目录
    put(s.real, 'OwlAgent自动备份-20260910-1631.zip');
    const run = (args: string[]) => spawnSync(process.execPath, [TRIPWIRE, ...args], { env, encoding: 'utf8', timeout: 60_000 });
    const r0 = run(['--snapshot', snapFile]);
    assert.equal(r0.status, 0, r0.stdout + r0.stderr);
    assert.ok(r0.stdout.includes(s.real), `子进程必须盯的是假家目录下的目录（先确认，再往下丢包）：\n${r0.stdout}`);
    const r1 = run(['--check', snapFile, '--label', 'CLI 空跑']);
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    put(s.real, 'OwlAgent自动备份-20260911-0317.zip');
    const r2 = run(['--check', snapFile, '--label', 'CLI 丢包']);
    assert.equal(r2.status, 1, r2.stdout + r2.stderr);
    assert.ok(r2.stderr.includes('OwlAgent自动备份-20260911-0317.zip') && r2.stderr.includes('CLI 丢包'), r2.stderr);
    const r3 = run(['--check', path.join(s.base, 'no-such-snap.json'), '--label', 'x']);
    assert.equal(r3.status, 2, '照片读不了＝没法比对，绝不算绿');
    const r4 = run([]);
    assert.equal(r4.status, 2);
  });
});

test('TW-GUARD 每关守卫：盯着的目录一变就 onRed(这一关, 报文)；拍不成照片记 skipped 绝不当绿，且改动不会因此漏掉', async () => {
  const t = await tw();
  await inFakeHome('twguard', (s) => {
    put(s.real, 'OwlAgent自动备份-20260910-1631.zip');
    const reds: Array<{ label: string; lines: string[] }> = [];
    const skips: string[] = [];
    const onRed = (label: string, lines: string[]) => { reds.push({ label, lines }); };
    const onSkip = (label: string) => { skips.push(label); };
    const g = t.createStageGuard({ snapshot0: t.snapshotRealBackups(), onRed, onSkip });
    assert.equal(g.check('第一关').status, 'ok');
    assert.equal(reds.length, 0);
    put(s.real, 'OwlAgent自动备份-20260911-0317.zip');
    assert.equal(g.check('x').status, 'red');
    assert.equal(reds.length, 1);
    assert.equal(reds[0].label, 'x');
    assert.ok(reds[0].lines[0].includes('「x」'), reds[0].lines.join('\n'));
    assert.ok(reds[0].lines.some((l) => l.includes('OwlAgent自动备份-20260911-0317.zip')), reds[0].lines.join('\n'));
    // 开跑前那张没拍成：第一关只能记 skipped，从第二关起照常判
    const g2 = t.createStageGuard({ snapshot0: null, onRed, onSkip });
    assert.equal(g2.check('没底片').status, 'skipped');
    assert.equal(g2.check('补上底片之后').status, 'ok');
    // 某一关这一刻读不了：记 skipped；底片不换，那一关里发生的改动下一关照样逮住
    const g3 = t.createStageGuard({ snapshot0: t.snapshotRealBackups(), onRed, onSkip });
    const unreadable = put(s.base, 'not-a-dir.txt');
    process.env.OWL_TRIPWIRE_EXTRA_DIRS = unreadable; // 点名的「目录」其实是个文件：读不了
    put(s.real, 'OwlAgent自动备份-20260911-0318.zip');
    assert.equal(g3.check('读不了的一关').status, 'skipped');
    assert.ok(skips.includes('读不了的一关'));
    delete process.env.OWL_TRIPWIRE_EXTRA_DIRS;
    assert.equal(g3.check('下一关').status, 'red', '读不了那一关里落进来的包，下一关必须照样逮住');
    assert.ok(reds.some((r) => r.label === '下一关' && r.lines.some((l) => l.includes('OwlAgent自动备份-20260911-0318.zip'))));
  });
});

// ═══ 2026-09-11 对抗核验提出的缺口（D1~D8、N-10 与十条没钉住的分支），逐条一个夹具 ═══

test('TW-6b 旧版本真实例只是「数据没变、跳过本轮」（lastAt 推进、lastPackedAt 没动）：同一关里别人截断 / 删掉旧格式真备份，照红（核验 D1）', async () => {
  const t = await tw();
  await inFakeHome('tw6b', (s) => {
    const appRoot = path.join(s.home, '.owlagent', 'app');
    const t0 = new Date(2026, 8, 10, 16, 31).getTime();
    const real1631 = 'OwlAgent自动备份-20260910-1631.zip';
    const real1407 = 'OwlAgent自动备份-20260910-1407.zip';
    writeState(appRoot, { lastAt: t0, lastPackedAt: t0, lastFile: path.join(s.real, real1631) });
    put(s.real, real1407);
    put(s.real, real1631, 'PK-the-only-real-backup');
    const before = t.snapshotRealBackups();
    // 真实例凌晨这一轮：数据没变、跳过——只推 lastAt（旧代码跳过的一轮直接返回，一个文件都不碰）
    writeState(appRoot, { lastAt: t0 + 11 * 3_600_000, lastPackedAt: t0, lastFile: path.join(s.real, real1631) });
    fs.writeFileSync(path.join(s.real, real1631), ''); // 同一关里有人把唯一那份真备份截成 0 字节
    fs.rmSync(path.join(s.real, real1407));
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false, `跳过的一轮不许替别人的截断 / 删除作证：\n${v.warnings.join('\n')}`);
    assert.ok(v.red.some((l) => l.startsWith('改动') && l.includes(real1631)), v.red.join('\n'));
    assert.ok(v.red.some((l) => l.startsWith('删除') && l.includes(real1407)), v.red.join('\n'));
    assert.equal(v.warnings.filter((w) => w.includes('旧版本真实例')).length, 0, '跳过的一轮不该出现任何「按旧版本真实例认领」');
  });
});

test('TW-SIZE 真实例台账上的包被原地截断 / 改写（字节数与台账对不上）：红，并说出台账记的字节数；主人换新快照、台账跟着改：绿（核验 D3）', async () => {
  const t = await tw();
  await inFakeHome('twsize', (s) => {
    const realRoot = path.join(s.base, 'real-s', 'app');
    fs.mkdirSync(realRoot, { recursive: true });
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const tag = '5a5a5a5a5a5a';
    const key = t.canonKey(realRoot);
    const zip = `OwlAgent自动备份-20260911-0317-${tag}.zip`;
    const bundle = `repo-20260911-${tag}.bundle`;
    put(s.real, zip, 'PK-real-0317'); // 12 字节
    put(s.real, bundle, 'BUNDLE-1'); // 8 字节
    writeLedger(s.real, tag, realRoot, key, [zip, bundle], { [zip]: 12, [bundle]: 8 });
    writeState(realRoot, { lastAt: 1000 });
    const before = t.snapshotRealBackups();
    fs.writeFileSync(path.join(s.real, zip), ''); // 截成 0 字节
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    assert.ok(v.red.some((l) => l.startsWith('改动') && l.includes(zip) && l.includes('台账记的是 12 字节')), v.red.join('\n'));
    assert.ok(!v.explained.some((l) => l.includes(zip)), '不许再把这处损坏记成「记在真实例台账上」');
    fs.writeFileSync(path.join(s.real, zip), 'junk'); // 改写成 4 字节垃圾
    assert.equal(t.judgeRealBackups(before, t.snapshotRealBackups()).ok, false);
    fs.writeFileSync(path.join(s.real, zip), 'PK-real-0317');
    // 主人同一天换新代码快照：盘上换了、台账记的字节数跟着改——正常活，绿
    const b2 = t.snapshotRealBackups();
    fs.writeFileSync(path.join(s.real, bundle), 'BUNDLE-22'); // 9 字节
    writeLedger(s.real, tag, realRoot, key, [zip, bundle], { [zip]: 12, [bundle]: 9 });
    writeState(realRoot, { lastAt: 2000 });
    const v2 = t.judgeRealBackups(b2, t.snapshotRealBackups());
    assert.equal(v2.ok, true, v2.red.join('\n'));
  });
});

test('TW-LEDGER 真实例台账被写坏、或被改写成「已划掉」而主人这一关根本没跑：删掉台账上的包照红；主人真跑过才算划账（核验 D4）', async () => {
  const t = await tw();
  await inFakeHome('twled', (s) => {
    const realRoot = path.join(s.base, 'real-l', 'app');
    fs.mkdirSync(realRoot, { recursive: true });
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const tag = '6b6b6b6b6b6b';
    const key = t.canonKey(realRoot);
    const ledgerName = `.OwlAgent备份台账-${tag}.json`;
    const [z1, z2] = ['0909', '0910'].map((d) => `OwlAgent自动备份-2026${d}-0317-${tag}.zip`);
    put(s.real, z1);
    put(s.real, z2);
    writeLedger(s.real, tag, realRoot, key, [z1, z2]);
    writeState(realRoot, { lastAt: 1000 });
    const before = t.snapshotRealBackups();
    // ① 台账写坏 + 删掉台账上的一份包
    fs.writeFileSync(path.join(s.real, ledgerName), '{坏');
    fs.rmSync(path.join(s.real, z1));
    const v1 = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v1.ok, false);
    assert.ok(v1.red.some((l) => l.startsWith('改动') && l.includes(ledgerName)), `写坏的台账不许再算「主人自己的台账」：\n${v1.red.join('\n')}`);
    assert.ok(v1.red.some((l) => l.startsWith('删除') && l.includes(z1)), v1.red.join('\n'));
    // ② 台账被合法地改写成「已划掉 z1」，可主人这一关根本没跑过备份（lastAt 没动）
    writeLedger(s.real, tag, realRoot, key, [z2]);
    const v2 = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v2.ok, false, '主人只在一轮备份里划账——它这一关没跑，这笔划账就不是它划的');
    assert.ok(v2.red.some((l) => l.startsWith('删除') && l.includes(z1) && l.includes('没跑过备份')), v2.red.join('\n'));
    // ③ 同样的改动、主人这一关确实跑过：就是 TW-4 那种正常轮转，绿
    writeState(realRoot, { lastAt: 2000 });
    const v3 = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v3.ok, true, v3.red.join('\n'));
    // ④ 主人这一关跑过，可台账改完之后读不出：写坏的台账划不了账，删掉的包照红
    fs.writeFileSync(path.join(s.real, ledgerName), '{坏');
    const v4 = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v4.ok, false);
    assert.ok(v4.red.some((l) => l.startsWith('删除') && l.includes(z1)), v4.red.join('\n'));
    // ⑤ 台账里缺字节数的条目，产品自己都不认领（也就绝不会去轮转它）：它没了照红，哪怕主人跑过、台账也「划掉」了
    const z3 = `OwlAgent自动备份-20260911-0317-${tag}.zip`;
    put(s.real, z3);
    put(s.real, ledgerName, JSON.stringify({ v: 1, tag, root: realRoot, rootKey: key, files: [{ name: z2, size: 7, at: 1 }, { name: z3, at: 1 }] }));
    const b5 = t.snapshotRealBackups();
    fs.rmSync(path.join(s.real, z3));
    writeLedger(s.real, tag, realRoot, key, [z2]);
    writeState(realRoot, { lastAt: 3000 });
    const v5 = t.judgeRealBackups(b5, t.snapshotRealBackups());
    assert.equal(v5.ok, false, '缺字节数的条目不是主人认领的，它没了不许记在主人头上');
    assert.ok(v5.red.some((l) => l.startsWith('删除') && l.includes(z3)), v5.red.join('\n'));
  });
});

test('TW-WATCH3 真实例中途改了备份目录：旧目录不会从此没人看——守卫下一关照样比它，往里丢包照红（核验 D5）', async () => {
  const t = await tw();
  await inFakeHome('tww3', (s) => {
    const realRoot = path.join(s.base, 'real-w3', 'app');
    const dirA = path.join(s.base, 'bk-A');
    const dirB = path.join(s.base, 'bk-B');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    put(realRoot, 'backup-settings.json', JSON.stringify({ targetDir: dirA }));
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const snap0 = t.snapshotRealBackups();
    assert.ok(snap0.dirs.some((d) => d.dir === dirA), '前置：开跑时盯着 A');
    const g = t.createStageGuard({ snapshot0: snap0 });
    put(realRoot, 'backup-settings.json', JSON.stringify({ targetDir: dirB })); // 第一关里真实例把备份目录改成了 B
    assert.equal(g.check('改设置那一关').status, 'ok');
    put(dirA, 'OwlAgent自动备份-20260911-0317.zip'); // 第二关：有人往旧目录 A 里丢了一份来路不明的包
    const r = g.check('下一关');
    assert.equal(r.status, 'red', '掉出监视集的旧目录此后照样要比');
    assert.ok((r.lines || []).some((l) => l.includes(path.join(dirA, 'OwlAgent自动备份-20260911-0317.zip'))), (r.lines || []).join('\n'));
    // 注入的拍照函数收到的就是底片上盯过的目录清单（命令行 --check 走同一条：开头照片里盯过的目录这一刻照样盯）
    const seen: string[][] = [];
    const g2 = t.createStageGuard({ snapshot0: snap0, take: (also) => { seen.push(also); return t.snapshotRealBackups({ alsoWatch: also }); } });
    g2.check('看参数');
    assert.deepEqual(seen[0], snap0.dirs.map((d) => d.dir));
    // 命令行同理：开头照片盯着 A，--check 时设置已改成 B，往 A 里丢的包照样退 1 并点名
    fs.rmSync(path.join(dirA, 'OwlAgent自动备份-20260911-0317.zip'));
    put(realRoot, 'backup-settings.json', JSON.stringify({ targetDir: dirA }));
    const snapFile = path.join(s.base, 'w3-snap.json');
    const env = { ...process.env, OWL_TRIPWIRE_EXTRA_DIRS: '' }; // 此刻 process.env 里已是假家目录 + 点名的真实数据根
    const cli = (args: string[]) => spawnSync(process.execPath, [TRIPWIRE, ...args], { env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(cli(['--snapshot', snapFile]).status, 0);
    put(realRoot, 'backup-settings.json', JSON.stringify({ targetDir: dirB }));
    put(dirA, 'OwlAgent自动备份-20260911-0320.zip');
    const rc = cli(['--check', snapFile, '--label', '改了设置之后']);
    assert.equal(rc.status, 1, rc.stdout + rc.stderr);
    assert.ok(rc.stderr.includes('OwlAgent自动备份-20260911-0320.zip'), rc.stderr);
  });
});

test('TW-BUSY 「主人正在干活」那条缝只给那个主人自己：另一个真实例在忙，不许顺带放过这一个的包被删；陌生标识的临时件不算谁的（核验 N17 / N1）', async () => {
  const t = await tw();
  await inFakeHome('twbusy', (s) => {
    const r1 = path.join(s.base, 'real-1', 'app');
    const r2 = path.join(s.base, 'real-2', 'app');
    fs.mkdirSync(r1, { recursive: true });
    fs.mkdirSync(r2, { recursive: true });
    process.env.OWL_REAL_DATA_ROOTS = [r1, r2].join(path.delimiter);
    const [t1, t2] = ['111111aaaaaa', '222222bbbbbb'];
    const z1 = `OwlAgent自动备份-20260910-0317-${t1}.zip`;
    put(s.real, z1);
    writeLedger(s.real, t1, r1, t.canonKey(r1), [z1]);
    writeLedger(s.real, t2, r2, t.canonKey(r2), []);
    const before = t.snapshotRealBackups();
    put(s.real, `repo-20260911-${t2}.bundle.tmp-4242-1757580000000.lock`); // 真实例 2 正在这个目录里打快照
    fs.rmSync(path.join(s.real, z1)); // 真实例 1 的包没划账就没了
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false, '别人的「正在干活」不许替这一个作证');
    assert.ok(v.red.some((l) => l.startsWith('删除') && l.includes(z1)), v.red.join('\n'));
    assert.ok(v.explained.some((l) => l.includes(`${t2}.bundle.tmp-`)), '真实例 2 自己的临时件照常放行');
    const b2 = t.snapshotRealBackups();
    put(s.real, 'OwlAgent自动备份-20260911-0317-deadbeef0000.zip.tmp-1-2'); // 没有哪本真台账是这个标识
    const v2 = t.judgeRealBackups(b2, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes('deadbeef0000.zip.tmp-1-2')), v2.red.join('\n'));
  });
});

test('TW-OLD2 旧版本真实例真落了包，也只认 lastFile 所在目录里的那一份、lastPackedAt 那一天的三件套（核验 N3 / N4）', async () => {
  const t = await tw();
  await inFakeHome('twold2', (s) => {
    const appRoot = path.join(s.home, '.owlagent', 'app');
    const other = path.join(s.base, 'other-watched');
    fs.mkdirSync(other);
    process.env.OWL_TRIPWIRE_EXTRA_DIRS = other;
    const t0 = new Date(2026, 8, 9, 3, 17).getTime();
    writeState(appRoot, { lastAt: t0, lastFile: path.join(s.real, 'OwlAgent自动备份-20260909-0317.zip') });
    put(s.real, 'OwlAgent自动备份-20260909-0317.zip');
    const before = t.snapshotRealBackups();
    const t1 = new Date(2026, 8, 10, 3, 17).getTime();
    const newZip = 'OwlAgent自动备份-20260910-0317.zip';
    writeState(appRoot, { lastAt: t1, lastPackedAt: t1, lastFile: path.join(s.real, newZip) });
    put(s.real, newZip); // 这一份是它真打的：放行（记 WARN）
    put(other, newZip); // 同名包出现在另一个被盯的目录里——lastFile 不在那儿
    put(s.real, 'repo-20260908.bundle'); // 不是 lastPackedAt 那一天的三件套
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    assert.ok(v.red.some((l) => l.includes(path.join(other, newZip))), v.red.join('\n'));
    assert.ok(v.red.some((l) => l.includes('repo-20260908.bundle')), v.red.join('\n'));
    assert.ok(v.warnings.some((w) => w.includes(path.join(s.real, newZip))), v.warnings.join('\n'));
  });
});

test('TW-MTIME 同样大小却被改写过（修改时间变了）也算改动；子目录只动了修改时间也红（核验 N8 / N9）', async () => {
  const t = await tw();
  await inFakeHome('twmtime', (s) => {
    const f = put(s.real, 'OwlAgent自动备份-20260910-1631.zip', 'PK-AAAA', 3_600_000);
    const keepDir = path.join(s.real, '_保护副本-20260910');
    put(keepDir, 'OwlAgent自动备份-20260910-1631.zip');
    const old = (Date.now() - 7_200_000) / 1000;
    fs.utimesSync(keepDir, old, old);
    const before = t.snapshotRealBackups();
    fs.writeFileSync(f, 'PK-BBBB'); // 同样 7 字节，内容换了，修改时间变成现在
    const v = t.judgeRealBackups(before, t.snapshotRealBackups());
    assert.equal(v.ok, false);
    assert.ok(v.red.some((l) => l.startsWith('改动') && l.includes(f)), v.red.join('\n'));
    const b2 = t.snapshotRealBackups();
    const later = (Date.now() - 60_000) / 1000;
    fs.utimesSync(keepDir, later, later); // 子目录里一个文件都没变，只动了它自己的修改时间（加了又删就是这个样子）
    const v2 = t.judgeRealBackups(b2, t.snapshotRealBackups());
    assert.equal(v2.ok, false);
    assert.ok(v2.red.some((l) => l.includes(keepDir) && l.includes('有改动')), v2.red.join('\n'));
  });
});

test('TW-TAG 台账里写的标识与文件名对不上（写成别的串、或写成数字）：整本不认，它替谁作证都不算（核验 D8 / N10·与产品同口径）', async () => {
  const t = await tw();
  await inFakeHome('twtag', (s) => {
    const realRoot = path.join(s.base, 'real-t', 'app');
    fs.mkdirSync(realRoot, { recursive: true });
    process.env.OWL_REAL_DATA_ROOTS = realRoot;
    const tag = '7c7c7c7c7c7c';
    const zip = `OwlAgent自动备份-20260911-0317-${tag}.zip`;
    for (const badTag of ['0000000000ff', 123]) {
      fs.rmSync(s.real, { recursive: true, force: true });
      fs.mkdirSync(s.real);
      const before = t.snapshotRealBackups();
      put(s.real, zip);
      put(s.real, `.OwlAgent备份台账-${tag}.json`, JSON.stringify({ v: 1, tag: badTag, root: realRoot, rootKey: t.canonKey(realRoot), files: [{ name: zip, size: 7, at: 1 }] }));
      const v = t.judgeRealBackups(before, t.snapshotRealBackups());
      assert.equal(v.ok, false, `tag=${JSON.stringify(badTag)} 的台账不许替包作证`);
      assert.ok(v.red.some((l) => l.includes(zip)), v.red.join('\n'));
    }
  });
});

test('TW-CLI2 命令行两条「拍不成」：--check 这一刻拍不成退 2；--snapshot 拍不成退 2 且不留照片（绝不算绿）（核验 N13 / N12）', async () => {
  await inFakeHome('twcli2', (s) => {
    const realRoot = path.join(s.base, 'real-cli', 'app');
    fs.mkdirSync(realRoot, { recursive: true });
    const snapFile = path.join(s.base, 'snap.json');
    const env = { ...process.env, OWL_REAL_DATA_ROOTS: realRoot, OWL_TRIPWIRE_EXTRA_DIRS: '' }; // 此刻 process.env 里已是假家目录
    const run = (args: string[]) => spawnSync(process.execPath, [TRIPWIRE, ...args], { env, encoding: 'utf8', timeout: 60_000 });
    const r0 = run(['--snapshot', snapFile]);
    assert.equal(r0.status, 0, r0.stdout + r0.stderr);
    put(realRoot, 'backup-settings.json', '{坏的'); // 真实数据根的设置读不懂：这一刻拍不成
    const r1 = run(['--check', snapFile, '--label', 'x']);
    assert.equal(r1.status, 2, `这一刻拍不成照片＝没法比对，绝不算绿：\n${r1.stdout}${r1.stderr}`);
    const snap2 = path.join(s.base, 'snap2.json');
    const r2 = run(['--snapshot', snap2]);
    assert.equal(r2.status, 2, r2.stdout + r2.stderr);
    assert.equal(fs.existsSync(snap2), false, '拍不成就不许留下一张照片');
  });
});

test('TW-REPORT 红的报文：点这一关的名、逐条列改动，并带上实话实说的几种可能（核验 N23）', async () => {
  const t = await tw();
  const lines = t.formatRedReport('某一关', { ok: false, red: ['新增 X'], warnings: ['旧版本 Y'], explained: [], realInstanceSeen: true });
  assert.ok(lines[0].includes('「某一关」'), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('新增 X')) && lines.some((l) => l.includes('旧版本 Y')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('①') && l.includes('没隔离开')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('②') && l.includes('手动')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('③')), '真实例出现过时要提「它恰好在打包、还没打完」这种可能');
  const noReal = t.formatRedReport('y', { ok: false, red: ['z'], warnings: [], explained: [], realInstanceSeen: false });
  assert.ok(!noReal.some((l) => l.includes('③')), '没有真实例在跑时，不许拿「真实例恰好在打包」替人开脱');
});

test('TW-SETTLE verify 每一关之后的判定：红＝记这一关 + 记绊线失败 + 落失败报告 + 以 1 退出（按这个顺序）；跳过＝只记 skipped；认不出的状态按跳过（核验 D2）', async () => {
  const t = await tw();
  const mk = () => {
    const log: string[] = [];
    const rows: SuiteRow[] = [];
    const tally: Tally = { ok: 0, red: 0, skipped: 0 };
    const act: SettleAct = {
      push: (row) => { rows.push(row); log.push(`push:${row.status}`); },
      error: () => { log.push('error'); },
      writeReport: (st) => { log.push(`report:${st}`); },
      exit: (code) => { log.push(`exit:${code}`); },
      tally,
    };
    return { log, rows, tally, act };
  };
  // 红·这一关自己过了：先记它自己的 passed（绝不一红就失忆），再记绊线 failed，落失败报告，最后以 1 退出
  const a = mk();
  assert.equal(t.settleStageTripwire({ status: 'red' }, { label: '构建', ms: 12, exitCode: 0 }, a.act), 'stopped');
  assert.deepEqual(a.log, ['push:passed', 'push:failed', 'error', 'report:failed', 'exit:1']);
  assert.deepEqual(a.rows, [
    { label: '构建', ms: 12, status: 'passed' },
    { label: t.tripwireRowLabel('构建'), ms: 0, status: 'failed', exitCode: 1 },
  ]);
  assert.deepEqual(a.tally, { ok: 0, red: 1, skipped: 0 });
  // 红·这一关自己也挂了（含被信号杀掉、退出码为 null）：这一关照记 failed，绊线照样以 1 退出
  for (const exitCode of [3, null]) {
    const m = mk();
    assert.equal(t.settleStageTripwire({ status: 'red' }, { label: '后端', ms: 5, exitCode, retried: true }, m.act), 'stopped');
    assert.deepEqual(m.rows[0], { label: '后端', ms: 5, status: 'failed', exitCode: exitCode ?? 1, retried: true });
    assert.deepEqual(m.log.slice(-2), ['report:failed', 'exit:1']);
  }
  // 红·重跑过才过的一关，passed 那行要带 retried 标记
  const r = mk();
  t.settleStageTripwire({ status: 'red' }, { label: '构建', ms: 1, exitCode: 0, retried: true }, r.act);
  assert.deepEqual(r.rows[0], { label: '构建', ms: 1, status: 'passed', retried: true });
  // 跳过：只记一行 skipped——不落报告、不退出，这一关自己照常往下判
  const sk = mk();
  assert.equal(t.settleStageTripwire({ status: 'skipped' }, { label: '前端', ms: 1, exitCode: 0 }, sk.act), 'continue');
  assert.deepEqual(sk.rows, [{ label: t.tripwireRowLabel('前端'), ms: 0, status: 'skipped' }]);
  assert.deepEqual(sk.log, ['push:skipped']);
  assert.deepEqual(sk.tally, { ok: 0, red: 0, skipped: 1 });
  // 绿：什么都不记
  const ok = mk();
  assert.equal(t.settleStageTripwire({ status: 'ok' }, { label: '引擎', ms: 1, exitCode: 0 }, ok.act), 'continue');
  assert.deepEqual(ok.log, []);
  assert.deepEqual(ok.tally, { ok: 1, red: 0, skipped: 0 });
  // 认不出的状态 / 压根没结果：按跳过记（默认拒绝那一侧），绝不当绿
  for (const tw0 of [{ status: 'r3d' }, null]) {
    const m = mk();
    assert.equal(t.settleStageTripwire(tw0, { label: '某关', ms: 1, exitCode: 0 }, m.act), 'continue');
    assert.deepEqual(m.rows, [{ label: t.tripwireRowLabel('某关'), ms: 0, status: 'skipped' }]);
  }
});

test('TW-SUMMARY 收尾汇总：一关都没核成要用警告明说「这一轮没盯住」；有核成的照实报几关（核验 N-10）', async () => {
  const t = await tw();
  const all = t.formatTripwireSummary({ ok: 0, red: 0, skipped: 5 });
  assert.equal(all?.level, 'warn');
  assert.ok(all?.line.includes('5 关全都没核成'), all?.line);
  const mixed = t.formatTripwireSummary({ ok: 9, red: 0, skipped: 2 });
  assert.equal(mixed?.level, 'warn');
  assert.ok(mixed?.line.includes('核了 9 关') && mixed.line.includes('2 关没核成'), mixed?.line);
  const redOne = t.formatTripwireSummary({ ok: 3, red: 1, skipped: 0 });
  assert.equal(redOne?.level, 'warn');
  assert.ok(redOne?.line.includes('其中 1 关红'), redOne?.line);
  const clean = t.formatTripwireSummary({ ok: 12, red: 0, skipped: 0 });
  assert.equal(clean?.level, 'info');
  assert.ok(clean?.line.includes('核了 12 关'), clean?.line);
  assert.equal(t.formatTripwireSummary({}), null, '这一档一关都没跑，就没有汇总可打');
});
