/**
 * 备份归属（2026-09-10）：一份包只归打它的那个实例，一次性实例绝不碰本机共用的备份目录。
 *
 * 背景：测试实例（数据根在系统临时目录里）按默认口径把包落进本机共用的 ~/OwlAgent备份，再按「只留最新 4 份」
 * **按文件名**轮转——真实例 09-07 / 08 / 09 三份真备份就这样被永久删掉。本支把修法的每一处都钉成行为：
 *   · 身份：标识＝sha256(机器名 ‖ 数据根身份键 ‖ 一次性随机数)——拷一份、同路径重装都是新实例，恢复回原处还是自己；
 *   · 名字：新文件名带标识，旧版本代码的正则认不出它们（旧代码删不到新包）；
 *   · 台账：只删「名字带本实例标识 + 记在本实例台账里 + 字节数对得上」的文件；
 *   · 落位：临时件自检过了再原子认领正式名，绝不覆盖任何已有文件；
 *   · 读不出≠没有（2026-09-11）：身份文件 / 台账一时被占用，绝不换身份、绝不拿空账覆盖台账
 *     （「被占用」「盘出错」在 node:fs 这一层注入，产品代码一个接缝都不加）；
 *   · 一次性数据根：默认备份落在它自己的临时目录、默认不打代码快照。
 * 每条都写了「把修法拆掉会怎样变红」（变异表实测）。
 *
 * 安全前提（本文件第一件事）：USERPROFILE / HOME 先指到一个临时假家目录，并断言 os.homedir() 已经是它——
 * 哪怕某条修法被拆掉（变异实测时），落点也只会是这个假家目录，绝不可能碰到本机真正的备份目录。
 */
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { copyDirSync } from '../../src/core/copy-dir.js';
import {
  AUTO_LEGACY_RE,
  AUTO_RE,
  BUNDLE_RE,
  MANUAL_RE,
  PATCH_RE,
  UNTRACKED_RE,
  STALE_BUNDLE_MS,
  ID_RETRY_GAP_MS,
  ID_RETRY_MAX,
  autoBackupName,
  canonKey,
  defaultTargetDir,
  dueNow,
  ensureBackupIdentity,
  identityFile,
  instanceTag,
  isThrowawayDataRoot,
  ledgerFile,
  makeRepoSnapshot,
  manifestHash,
  ownRe,
  ownedNames,
  readBackupSettings,
  readBackupState,
  recordOwned,
  repoSnapshotName,
  runBackupOnce,
  setBackupNotifier,
  settingsFile,
  sweepOwnResidues,
  sweepStaleBundles,
  tickBackup,
  writeBackupSettings,
} from '../../src/admin/backup-scheduler.js';
import { applyZipToDirectory } from '../../src/core/zip.js';
import { readJsonSafe } from '../../src/core/safe-store.js';

// —— 假家目录：必须在任何备份动作之前生效 ——
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-bkown-home-'));
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;
assert.equal(os.homedir(), FAKE_HOME, '前提：本文件的家目录必须已经换成临时假家目录，否则一条都不许跑');
const FAKE_DEFAULT = path.join(FAKE_HOME, 'OwlAgent备份');
after(() => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** 每条要真打包的测试开头再核一次：家目录仍是假的（中途有人改了环境就当场停）。 */
function mustBeFakeHome(): void {
  assert.equal(os.homedir(), FAKE_HOME, '家目录必须仍是临时假家目录');
}

const DAY = 86_400_000;

function mkRoot(label: string): { root: string; appData: string; target: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `owl-bkown-${label}-`));
  const appData = path.join(root, 'app');
  const target = path.join(root, 'backups');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(appData, 'note.txt'), '起点', 'utf8');
  fs.writeFileSync(path.join(appData, 'models.json'), '{"models":[]}', 'utf8'); // 恢复器认包的核心锚点之一
  return { root, appData, target };
}
const rm = (p: string): void => fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
/**
 * 文件身份指纹（一个字节都不读）：文件号 + 字节数 + 修改时间（纳秒）。
 * 被别的文件改名顶替（文件号变）、被截断重写（字节数 / 修改时间变）、被原地改写（修改时间变），至少变一项；
 * 不在了就是 'missing'。用它钉「这份包一个字节都没被动过」比比对内容更严：连「写回一模一样的内容」都看得出来。
 */
function fileId(f: string): string {
  try {
    const st = fs.statSync(f, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return 'missing';
  }
}
const setMtime = (f: string, ms: number): void => fs.utimesSync(f, ms / 1000, ms / 1000);
const tagOf = (appData: string): string => instanceTag(appData, ensureBackupIdentity(appData));
function mk(dir: string, name: string, mtimeMs: number, body: string | Buffer = 'x'): string {
  const f = path.join(dir, name);
  fs.writeFileSync(f, body);
  setMtime(f, mtimeMs);
  return f;
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** 目录改名（模拟网络盘断开 / 接回）：Windows 上刚写完的文件可能被安全软件短暂占着，退避重试几次。 */
async function renameDir(from: string, to: string): Promise<void> {
  for (let i = 0; ; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= 20) throw e;
      await sleep(100);
    }
  }
}

/**
 * 在 node:fs 这一层注入故障（产品代码一个接缝都不加）：对满足 hit 的前 times 次调用（Infinity＝一直）抛带 code 的错误，别的照常。
 * 产品与 safe-store 都经 `fs.xxx(...)` 调用，替换的就是它们真用到的那个函数；fn 跑完原样还回去。
 * 用来造「安全软件 / 同步盘正占着那个文件」「读回来时盘出错」这类真机上会有、测试里却等不来的现场。
 */
async function withFsFault<T>(
  method: 'readFileSync' | 'openSync' | 'copyFileSync',
  hit: (args: unknown[]) => boolean,
  code: string,
  times: number,
  fn: () => T | Promise<T>,
): Promise<{ value: T; hits: number }> {
  const real = fs[method];
  let left = times;
  let hits = 0;
  const m = mock.method(fs, method, (...args: unknown[]) => {
    if (left > 0 && hit(args)) {
      left -= 1;
      hits += 1;
      throw Object.assign(new Error(`${code}: 测试注入的故障（${method}）'${String(args[0])}'`), { code });
    }
    return Reflect.apply(real, fs, args);
  });
  try {
    return { value: await fn(), hits };
  } finally {
    m.mock.restore();
  }
}
/** 这一下是不是冲着文件 f 来的（Windows 上不分大小写）。 */
const isFile = (a: unknown, f: string): boolean => typeof a === 'string' && path.resolve(a).toLowerCase() === path.resolve(f).toLowerCase();

/** 造一个最小的真 git 仓库（一个空提交就够 git bundle --all 打包）。 */
function mkGitRepo(dir: string): (...a: string[]) => void {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a: string[]): void => {
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' });
  };
  g('init', '-q');
  g('commit', '--allow-empty', '-q', '-m', 'init');
  return g;
}

// ── 身份 ─────────────────────────────────────────────────────────────────────

test('CANON 身份键：尾部斜杠、（Windows）大小写不同都是同一串；路径还不存在就取最近存在的祖先再接上余下几段', () => {
  const { root, appData } = mkRoot('canon');
  try {
    const k = canonKey(appData);
    assert.equal(canonKey(appData + path.sep), k, '尾部分隔符不算另一个目录');
    if (process.platform === 'win32') {
      assert.equal(canonKey(appData.toUpperCase()), k, 'Windows 上大小写不同是同一个目录');
      assert.equal(k, k.toLowerCase(), 'Windows 上整串小写');
    }
    const ghost = path.join(appData, 'Not', 'There');
    const expectGhost = path.join(k, process.platform === 'win32' ? 'not' : 'Not', process.platform === 'win32' ? 'there' : 'There');
    assert.equal(canonKey(ghost), expectGhost, '不存在的路径：祖先解析过、余下几段原样接上（Windows 上同样小写）');
    assert.equal(canonKey(''), '', '空串就是空串，绝不偷偷换成当前目录');
  } finally {
    rm(root);
  }
});

test('ID-1 同一个数据根：随机数铸一次就原样读回，标识每次都一样（尾部带斜杠、Windows 上大小写不同也一样）', () => {
  const { root, appData } = mkRoot('id1');
  try {
    const nonce = ensureBackupIdentity(appData);
    assert.match(nonce, /^[0-9a-f]{32}$/);
    const t1 = instanceTag(appData, nonce);
    assert.match(t1, /^[0-9a-f]{12}$/, '标识是 12 位小写十六进制');
    assert.equal(ensureBackupIdentity(appData), nonce, '随机数铸一次、以后原样读回，绝不改写');
    const raw = readJsonSafe<{ v?: unknown; nonce?: unknown; createdAt?: unknown }>(identityFile(appData), {});
    assert.equal(raw.v, 1);
    assert.equal(raw.nonce, nonce);
    assert.equal(typeof raw.createdAt, 'number');
    assert.equal(tagOf(appData + path.sep), t1, '尾部带分隔符不算另一个数据根');
    if (process.platform === 'win32') assert.equal(tagOf(appData.toUpperCase()), t1, 'Windows 上大小写不同是同一个数据根');
  } finally {
    rm(root);
  }
});

test('ID-2 数据文件夹整个拷一份（身份文件也跟着拷过去）→ 拷出来的是另一个实例', () => {
  const { root, appData } = mkRoot('id2');
  try {
    const tA = tagOf(appData);
    const copy = path.join(root, 'copy-app');
    copyDirSync(appData, copy);
    assert.equal(ensureBackupIdentity(copy), ensureBackupIdentity(appData), '前提：随机数原样拷过去了（区分两者的只剩路径）');
    assert.notEqual(tagOf(copy), tA, '路径是身份的一部分：拷出来的那份绝不能冒充原来那个实例（否则会轮转掉原件的包）');
  } finally {
    rm(root);
  }
});

test('ID-3 数据根丢了、在同一路径重装一个全新的 → 是新实例（绝不继承旧台账去轮转那些唯一的旧备份）', () => {
  const { root, appData } = mkRoot('id3');
  try {
    const t1 = tagOf(appData);
    rm(appData);
    fs.mkdirSync(appData, { recursive: true });
    assert.notEqual(tagOf(appData), t1, '同机器同路径的全新安装必须拿到新标识——只凭「机器名 + 路径」就会继承旧台账');
  } finally {
    rm(root);
  }
});

test('ID-4 打一份包 → 数据根整个没了 → 把这份包恢复回原处 → 还是原来那个实例（随机数跟着包回来了）', { timeout: 120_000 }, async () => {
  mustBeFakeHome();
  const { root, appData, target } = mkRoot('id4');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 3, repoBundle: false });
    const r = await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 1, 3, 17) });
    assert.ok(r.ok, `必须打成：${r.error ?? ''}`);
    const t1 = tagOf(appData);
    assert.ok(path.basename(r.file!).includes(t1), '包名里带的就是本实例标识');
    rm(appData);
    fs.mkdirSync(appData, { recursive: true });
    await applyZipToDirectory(r.file!, appData);
    assert.equal(tagOf(appData), t1, '恢复回原处必须还是原来那个实例——否则恢复一次，此前的包就全成了没人轮转的孤儿');
  } finally {
    rm(root);
  }
});

test('HASH-1 铸身份文件不算「数据变了」（清单哈希前后一样，「数据没变就跳过」照常生效）', () => {
  const { root, appData, target } = mkRoot('hash1');
  try {
    const h0 = manifestHash(appData, target);
    ensureBackupIdentity(appData);
    assert.ok(fs.existsSync(identityFile(appData)), '前提：身份文件真铸出来了');
    assert.equal(manifestHash(appData, target), h0, '身份文件必须剔出哈希口径');
  } finally {
    rm(root);
  }
});

test('ID-5 身份文件一时读不出（安全软件 / 同步盘正占着）：绝不换身份——占一下就重试读回原来那个；一直占着就本轮如实报失败、不打包，身份与旧包都不动', { timeout: 120_000 }, async () => {
  mustBeFakeHome();
  const { root, appData, target } = mkRoot('id5');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 1, repoBundle: false });
    const r1 = await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 1, 3, 17) });
    assert.ok(r1.ok, `前提：第一份必须打成：${r1.error ?? ''}`);
    const idf = identityFile(appData);
    const nonce = ensureBackupIdentity(appData);
    const tag = instanceTag(appData, nonce);
    const idBefore = fileId(idf);
    const zipBefore = fileId(r1.file!);
    const onIdentity = (a: unknown[]): boolean => isFile(a[0], idf);

    // ① 只占一下：退避重试，读回的还是原来那个随机数，文件一个字节都不动
    const once = await withFsFault('readFileSync', onIdentity, 'EBUSY', 1, () => {
      try {
        return ensureBackupIdentity(appData);
      } catch (e) {
        return `（抛了：${(e as Error).message}）`;
      }
    });
    assert.equal(once.hits, 1, '前提：确实撞上了一次「被占用」');
    assert.equal(once.value, nonce, '占一下就退避重试，读回的必须还是原来那个随机数——绝不当成「没有」去换一个');
    assert.equal(fileId(idf), idBefore, '身份文件一个字节都不许动（此前这里会被新随机数覆盖掉）');

    // ② 一直占着：如实抛、绝不铸新的；整轮如实报失败、不打包，身份不换、旧包与归属一样不动
    await assert.rejects(
      withFsFault('readFileSync', onIdentity, 'EBUSY', Infinity, () => ensureBackupIdentity(appData)),
      /身份文件一时读不出/,
      '一直读不出就如实抛，绝不铸一个新的顶上',
    );
    fs.writeFileSync(path.join(appData, 'note.txt'), '数据变了', 'utf8');
    const texts: string[] = [];
    setBackupNotifier((t) => texts.push(t));
    const r2 = await withFsFault('readFileSync', onIdentity, 'EBUSY', Infinity, () =>
      runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 2, 3, 17) }),
    ).finally(() => setBackupNotifier(null));
    assert.equal(r2.value.ok, false, '身份读不出：本轮如实报失败');
    assert.match(readBackupState(appData).lastError, /身份文件一时读不出/, '失败原因如实记进状态');
    assert.ok(texts.some((t) => t.includes('身份文件一时读不出')), '像别的「今天没备成」一样主动喊一声，绝不只在状态里悄悄记一笔');
    assert.equal(fileId(idf), idBefore, '一直占着也绝不改写身份文件');
    assert.equal(ensureBackupIdentity(appData), nonce, '占用放开之后读回的仍是原来那个随机数');
    assert.deepEqual(fs.readdirSync(target).filter((n) => AUTO_RE.test(n)), [path.basename(r1.file!)], '本轮一份包都没打，旧包一份不少');
    assert.equal(fileId(r1.file!), zipBefore, '旧包一个字节都没被动');
    assert.deepEqual([...ownedNames(target, tag)], [path.basename(r1.file!)], '旧包仍归本实例（身份没换，台账没丢）');
  } finally {
    rm(root);
  }
});

test('ID-6 身份文件读得出、却不是本模块写的样子（被人改过）：先原样留证再换新身份，绝不无声覆盖', () => {
  const { root, appData } = mkRoot('id6');
  try {
    const idf = identityFile(appData);
    // 大写的随机数：本模块从来只写小写——这不是本模块写的样子
    fs.writeFileSync(idf, JSON.stringify({ v: 1, nonce: 'ABCDEF0123456789ABCDEF0123456789', createdAt: 1 }), 'utf8');
    const size0 = fs.statSync(idf).size;
    const nonce = ensureBackupIdentity(appData);
    assert.match(nonce, /^[0-9a-f]{32}$/, '换上一个合法的新随机数');
    const kept = fs.readdirSync(appData).filter((n) => n.startsWith('backup-identity.json.corrupt-'));
    assert.equal(kept.length, 1, '换之前原件必须先留证（.corrupt-*）——里面那串兴许还认得回此前的包');
    assert.equal(fs.statSync(path.join(appData, kept[0])).size, size0, '留证的是原件原样（字节数一致）');
    assert.equal(ensureBackupIdentity(appData), nonce, '换过之后就稳定下来，不再动它');
  } finally {
    rm(root);
  }
});

/** 这一下是不是往身份文件的留证件（backup-identity.json.corrupt-*）上复制。 */
const toIdentityEvidence = (appData: string) => (a: unknown[]): boolean =>
  typeof a[1] === 'string' && path.basename(a[1]).startsWith('backup-identity.json.corrupt-') && path.dirname(path.resolve(a[1])).toLowerCase() === path.resolve(appData).toLowerCase();

test('ID-7 身份文件坏了（不是合法 JSON）：原件先留证（.corrupt-*），留证真落了盘才换新身份；换过之后稳定', async () => {
  const { root, appData } = mkRoot('id7');
  try {
    const idf = identityFile(appData);
    fs.writeFileSync(idf, '{"v":1,"nonce":"0123', 'utf8'); // 半截 JSON
    const size0 = fs.statSync(idf).size;
    const nonce = ensureBackupIdentity(appData);
    assert.match(nonce, /^[0-9a-f]{32}$/, '换上一个合法的新随机数');
    const kept = fs.readdirSync(appData).filter((n) => n.startsWith('backup-identity.json.corrupt-'));
    assert.equal(kept.length, 1, '换之前原件必须先留证');
    assert.equal(fs.statSync(path.join(appData, kept[0])).size, size0, '留证的是原件原样');
    assert.equal(ensureBackupIdentity(appData), nonce, '换过之后就稳定下来');
  } finally {
    rm(root);
  }
});

test('ID-8 身份文件坏了、原件却留不了证（复制那一下失败）：绝不铸新的——本轮如实抛，身份文件原样不动；能留证了才换（「无证据不重生」）', async () => {
  const { root, appData } = mkRoot('id8');
  try {
    const idf = identityFile(appData);
    fs.writeFileSync(idf, '{"v":1,"nonce":"0123', 'utf8');
    const before = fileId(idf);
    await assert.rejects(
      withFsFault('copyFileSync', toIdentityEvidence(appData), 'EPERM', Infinity, () => ensureBackupIdentity(appData)),
      /原件却留不了证/,
      '留证不成就不铸——此前这里照铸，原件被新随机数覆盖、里面那串就此没了',
    );
    assert.equal(fileId(idf), before, '身份文件一个字节都不许动');
    assert.equal(fs.readdirSync(appData).filter((n) => n.startsWith('backup-identity.json.corrupt-')).length, 0, '前提：确实没留成证');
    // 复制恢复正常：留证成了，才换新身份
    const nonce = ensureBackupIdentity(appData);
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.equal(fs.readdirSync(appData).filter((n) => n.startsWith('backup-identity.json.corrupt-')).length, 1);
  } finally {
    rm(root);
  }
});

test('ID-9 身份文件读得出、却不是本模块写的样子，而原件留不了证：同样不铸，本轮如实抛、原样不动', async () => {
  const { root, appData } = mkRoot('id9');
  try {
    const idf = identityFile(appData);
    fs.writeFileSync(idf, JSON.stringify({ v: 1, nonce: 'ABCDEF0123456789ABCDEF0123456789', createdAt: 1 }), 'utf8');
    const before = fileId(idf);
    await assert.rejects(
      withFsFault('copyFileSync', toIdentityEvidence(appData), 'EPERM', Infinity, () => ensureBackupIdentity(appData)),
      /原件却留不了证/,
    );
    assert.equal(fileId(idf), before, '身份文件一个字节都不许动');
  } finally {
    rm(root);
  }
});

test('ID-11 定时那一轮卡在身份文件（一直被占用）：当天隔一会儿自动再试、先不喊；试满了才收工并喊一声，当天不再跑，第二天照常；再试时占用已放开就当场打成', { timeout: 120_000 }, async () => {
  mustBeFakeHome();
  const saved = process.env.OWLAGENT_RENAME_BASE_MS;
  process.env.OWLAGENT_RENAME_BASE_MS = '1'; // 每次占用重试只睡 1ms 基准（退避逻辑一字不变），整条跑得快
  const texts: string[] = [];
  setBackupNotifier((t) => texts.push(t));
  const a = mkRoot('id11a');
  const b = mkRoot('id11b');
  try {
    const at = (h: number, m: number, d = 2): Date => new Date(2026, 8, d, h, m);
    const gapMin = ID_RETRY_GAP_MS / 60_000;
    // —— A：一直占着 ——
    writeBackupSettings(a.appData, { enabled: true, hour: 3, minute: 17, targetDir: a.target, keep: 3, repoBundle: false });
    ensureBackupIdentity(a.appData);
    const idfA = identityFile(a.appData);
    const onA = (x: unknown[]): boolean => isFile(x[0], idfA);
    let t = at(3, 17);
    for (let i = 1; i <= ID_RETRY_MAX; i += 1) {
      await withFsFault('readFileSync', onA, 'EBUSY', Infinity, () => tickBackup(a.appData, t));
      const st = readBackupState(a.appData);
      assert.notEqual(st.lastRunDay, '2026-09-02', `第 ${i} 次卡住时不许把「今天」记成跑过（否则当天就再也不试了）`);
      assert.equal(st.idRetries, i);
      assert.equal(st.idRetryAt, t.getTime() + ID_RETRY_GAP_MS);
      assert.match(st.lastError, new RegExp(`${gapMin} 分钟后自动再试，今天第 ${i}/${ID_RETRY_MAX} 次`));
      assert.equal(texts.length, 0, '还在再试的阶段不喊（10 分钟后多半就好了）');
      assert.equal(dueNow(readBackupSettings(a.appData), st, new Date(t.getTime() + ID_RETRY_GAP_MS - 60_000)), false, '约好的时刻没到不跑');
      t = new Date(t.getTime() + ID_RETRY_GAP_MS);
      assert.equal(dueNow(readBackupSettings(a.appData), st, t), true, '约好的时刻一到就该再试');
    }
    await withFsFault('readFileSync', onA, 'EBUSY', Infinity, () => tickBackup(a.appData, t)); // 第 ID_RETRY_MAX+1 次尝试：试满了
    const done = readBackupState(a.appData);
    assert.equal(done.lastRunDay, '2026-09-02', '试满了才收工');
    assert.match(done.lastError, new RegExp(`再试了 ${ID_RETRY_MAX} 次`));
    assert.equal(texts.filter((x) => x.includes('身份文件一时读不出')).length, 1, '收工时喊一声（只喊一次）');
    assert.equal(fs.readdirSync(a.target).filter((n) => AUTO_RE.test(n)).length, 0, '一直占着：一份包都没打（身份一个字没改）');
    assert.equal(dueNow(readBackupSettings(a.appData), done, new Date(t.getTime() + 3_600_000)), false, '当天不再跑');
    assert.equal(dueNow(readBackupSettings(a.appData), done, at(3, 17, 3)), true, '第二天照常到点');
    // —— B：第一次卡住，约好的时刻占用已经放开 → 当场打成 ——
    writeBackupSettings(b.appData, { enabled: true, hour: 3, minute: 17, targetDir: b.target, keep: 3, repoBundle: false });
    const nonceB = ensureBackupIdentity(b.appData);
    const idfB = identityFile(b.appData);
    await withFsFault('readFileSync', (x) => isFile(x[0], idfB), 'EBUSY', Infinity, () => tickBackup(b.appData, at(3, 17)));
    assert.equal(readBackupState(b.appData).idRetries, 1);
    await tickBackup(b.appData, new Date(at(3, 17).getTime() + ID_RETRY_GAP_MS));
    const okSt = readBackupState(b.appData);
    assert.equal(okSt.lastRunDay, '2026-09-02');
    assert.equal(okSt.lastError, '', '再试成了，错误清掉');
    const zips = fs.readdirSync(b.target).filter((n) => AUTO_RE.test(n));
    assert.equal(zips.length, 1, '再试那一次真打出了一份包');
    assert.ok(zips[0].includes(instanceTag(b.appData, nonceB)), '还是原来那个身份打的');
  } finally {
    setBackupNotifier(null);
    if (saved === undefined) delete process.env.OWLAGENT_RENAME_BASE_MS; else process.env.OWLAGENT_RENAME_BASE_MS = saved;
    rm(a.root);
    rm(b.root);
  }
});

test('ID-10 身份文件读撞「被占用」的退避，与 T93 落盘同一个口径（认 OWLAGENT_RENAME_RETRIES）：调成只重试 1 次时占两下就如实读不出；默认口径下占两下照样读回', async () => {
  const { root, appData } = mkRoot('id10');
  const saved = { r: process.env.OWLAGENT_RENAME_RETRIES, b: process.env.OWLAGENT_RENAME_BASE_MS };
  try {
    const nonce = ensureBackupIdentity(appData);
    const idf = identityFile(appData);
    const onIdentity = (a: unknown[]): boolean => isFile(a[0], idf);
    process.env.OWLAGENT_RENAME_BASE_MS = '1'; // 测试跑得快：基准 1ms（退避逻辑一字不变）
    process.env.OWLAGENT_RENAME_RETRIES = '1';
    await assert.rejects(
      withFsFault('readFileSync', onIdentity, 'EBUSY', 2, () => ensureBackupIdentity(appData)),
      /身份文件一时读不出/,
      '口径调成只重试 1 次：占两下就读不出——说明这里认的是 T93 那个环境变量，不是自己另写的一份',
    );
    delete process.env.OWLAGENT_RENAME_RETRIES;
    const r = await withFsFault('readFileSync', onIdentity, 'EBUSY', 2, () => ensureBackupIdentity(appData));
    assert.equal(r.hits, 2, '前提：确实撞了两下');
    assert.equal(r.value, nonce, '默认口径（6 次）下占两下照样读回原来那个随机数');
  } finally {
    if (saved.r === undefined) delete process.env.OWLAGENT_RENAME_RETRIES; else process.env.OWLAGENT_RENAME_RETRIES = saved.r;
    if (saved.b === undefined) delete process.env.OWLAGENT_RENAME_BASE_MS; else process.env.OWLAGENT_RENAME_BASE_MS = saved.b;
    rm(root);
  }
});

// ── 名字 ─────────────────────────────────────────────────────────────────────

test('NAME-1 新旧名字都认得出（列表 / 修复入口照常），手动包口径不变，带路径的名字一个都不放进来', () => {
  const tag = '0123456789ab';
  const d = new Date(2026, 8, 11, 3, 17);
  for (const n of ['OwlAgent自动备份-20260911-0317.zip', autoBackupName(d, tag), autoBackupName(d, tag, 2), autoBackupName(d, tag, 99)]) {
    assert.ok(AUTO_RE.test(n), `自动包口径必须认得：${n}`);
    assert.ok(!MANUAL_RE.test(n), `自动包绝不能被当成手动包：${n}`);
  }
  assert.equal(autoBackupName(d, tag), `OwlAgent自动备份-20260911-0317-${tag}.zip`);
  assert.equal(autoBackupName(d, tag, 2), `OwlAgent自动备份-20260911-0317-${tag}-2.zip`);
  for (const [re, legacy, kind] of [
    [BUNDLE_RE, 'repo-20260911.bundle', 'bundle'],
    [PATCH_RE, 'repo-20260911-未提交.patch', 'patch'],
    [UNTRACKED_RE, 'repo-20260911-未跟踪清单.txt', 'untracked'],
  ] as const) {
    assert.ok(re.test(legacy), `旧格式照样认得：${legacy}`);
    assert.ok(re.test(repoSnapshotName(kind, d, tag)), `新格式认得：${kind}`);
    assert.ok(re.test(repoSnapshotName(kind, d, tag, 2)), `新格式带序号也认得：${kind}`);
  }
  assert.equal(repoSnapshotName('bundle', d, tag), `repo-20260911-${tag}.bundle`);
  assert.equal(repoSnapshotName('patch', d, tag, 3), `repo-20260911-${tag}-3-未提交.patch`);
  assert.equal(repoSnapshotName('untracked', d, tag), `repo-20260911-${tag}-未跟踪清单.txt`);
  assert.ok(MANUAL_RE.test('OwlAgent备份-20260911-0317.zip'), '手动包口径不变');
  for (const bad of [
    '..\\x.zip',
    '../x.zip',
    'x\\OwlAgent自动备份-20260911-0317.zip',
    `OwlAgent自动备份-20260911-0317-${tag.toUpperCase()}.zip`,
    `OwlAgent自动备份-20260911-0317-${tag}-100.zip`,
    `OwlAgent自动备份-20260911-0317-${tag}.zip.tmp-1-2`,
    `.OwlAgent备份台账-${tag}.json`,
  ]) {
    assert.ok(!AUTO_RE.test(bad) && !MANUAL_RE.test(bad), `这个名字不许被当成本产品的包：${bad}`);
  }
  // 只认本实例：别人的标识、旧格式一律不认
  const mine = ownRe('zip', tag);
  assert.ok(mine.test(autoBackupName(d, tag)) && mine.test(autoBackupName(d, tag, 2)));
  assert.ok(!mine.test(autoBackupName(d, 'ba9876543210')), '别的实例的包不是我的');
  assert.ok(!mine.test('OwlAgent自动备份-20260911-0317.zip'), '旧格式的包不是我的');
  assert.ok(!ownRe('bundle', tag).test(repoSnapshotName('bundle', d, 'ba9876543210')));
  assert.throws(() => autoBackupName(d, 'not-a-tag'), /标识不合法/, '标识只许 12 位十六进制——它会被拼进正则和文件名');
  assert.throws(() => ownRe('zip', '.*'), /标识不合法/);
});

test('NAME-2 旧版本代码对新名字是瞎的：旧格式的正则（原样抄在这里冻住）一个新名字、一个新临时名都认不出', () => {
  // 这几条就是改动前产品里的原样正则。还在跑旧代码的实例（旧工作树、没重建的 dist）拿它们轮转和清扫——
  //   新名字只要被其中任何一条认出来，旧代码就能删到新包。
  const OLD: Record<string, RegExp> = {
    auto: /^OwlAgent自动备份-\d{8}-\d{4}\.zip$/,
    bundle: /^repo-\d{8}\.bundle$/,
    patch: /^repo-\d{8}-未提交\.patch$/,
    untracked: /^repo-\d{8}-未跟踪清单\.txt$/,
    staleBundle: /^repo-\d{8}\.bundle(?:\.lock|\.tmp-[\w.-]+)$/,
  };
  const tag = 'c0ffee123456';
  const d = new Date(2026, 8, 11, 3, 17);
  const finals = [
    autoBackupName(d, tag),
    autoBackupName(d, tag, 2),
    ...(['bundle', 'patch', 'untracked'] as const).flatMap((k) => [repoSnapshotName(k, d, tag), repoSnapshotName(k, d, tag, 2)]),
  ];
  const temps = [
    ...finals.map((n) => `${n}.tmp-4321-${d.getTime()}`),
    `${repoSnapshotName('bundle', d, tag)}.tmp-4321-${d.getTime()}.lock`, // git 打包自己加的 .lock
  ];
  for (const n of [...finals, ...temps]) {
    for (const [k, re] of Object.entries(OLD)) assert.ok(!re.test(n), `旧代码的 ${k} 正则认出了新名字 ${n}——旧代码就能删到它`);
  }
  assert.ok(AUTO_LEGACY_RE.test('OwlAgent自动备份-20260911-0317.zip'), '冻结的旧格式口径仍认得旧名字');
  assert.ok(!AUTO_LEGACY_RE.test(autoBackupName(d, tag)), '冻结的旧格式口径不认新名字');
});

// ── 台账 ─────────────────────────────────────────────────────────────────────

test('LED-0 台账的样子（绊线脚本按这个读）：.OwlAgent备份台账-<标识>.json = {v:1, tag, host, root, rootKey, files:[{name,size,at}]}', { timeout: 120_000 }, async () => {
  mustBeFakeHome();
  const { root, appData, target } = mkRoot('led0');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 3, repoBundle: false });
    const now = new Date(2026, 8, 4, 3, 17);
    const r = await runBackupOnce(appData, { reason: 'manual', force: true, now });
    assert.ok(r.ok, `必须打成：${r.error ?? ''}`);
    const tag = tagOf(appData);
    const lf = ledgerFile(target, tag);
    assert.equal(path.basename(lf), `.OwlAgent备份台账-${tag}.json`);
    const led = readJsonSafe<Record<string, unknown>>(lf, {});
    assert.equal(led.v, 1);
    assert.equal(led.tag, tag);
    assert.equal(led.host, os.hostname().toLowerCase());
    assert.equal(led.root, path.resolve(appData));
    assert.equal(led.rootKey, canonKey(appData), 'rootKey 必须是 canonKey 量出来的（绊线拿同一把尺子比对真数据根）');
    assert.deepEqual(led.files, [{ name: path.basename(r.file!), size: fs.statSync(r.file!).size, at: now.getTime() }]);
    assert.ok(!fs.readdirSync(target).some((n) => n.includes('.tmp-')), '打完一个临时件都不留');
  } finally {
    rm(root);
  }
});

test('LED-1 目录一时读不了（网络盘断开）→ 记账一个字都不写、归属一条不丢；台账坏了 → 这一轮一份都不认、原件留证', async () => {
  const { root, appData, target } = mkRoot('led1');
  try {
    const tag = tagOf(appData);
    const a = mk(target, autoBackupName(new Date(2026, 8, 1, 3, 17), tag), Date.now() - 2 * DAY, 'AAA');
    const b = mk(target, autoBackupName(new Date(2026, 8, 2, 3, 17), tag), Date.now() - DAY, 'BBBB');
    const both = [a, b].map((f) => path.basename(f)).sort();
    recordOwned(target, tag, appData, [a, b].map((f) => ({ name: path.basename(f), size: fs.statSync(f).size })), Date.now());
    assert.deepEqual([...ownedNames(target, tag)].sort(), both, '前提：两份都记上了');
    const before = fileId(ledgerFile(target, tag));

    const away = `${target}-断开`;
    await renameDir(target, away);
    recordOwned(target, tag, appData, [{ name: autoBackupName(new Date(2026, 8, 3, 3, 17), tag), size: 1 }], Date.now());
    assert.equal(fs.existsSync(target), false, '目录读不了时一个字都不许写（连目录都不许替它建）');
    await renameDir(away, target);
    assert.equal(fileId(ledgerFile(target, tag)), before, '接回来之后台账没被重写过（文件号、字节数、修改时间一样不差）');
    assert.deepEqual([...ownedNames(target, tag)].sort(), both, '归属一条不丢');

    fs.writeFileSync(ledgerFile(target, tag), '{坏掉的台账', 'utf8');
    assert.equal(ownedNames(target, tag).size, 0, '台账坏了：这一轮一份都不认（也就一份都不删）');
    const lb = path.basename(ledgerFile(target, tag));
    assert.ok(fs.readdirSync(target).some((n) => n.startsWith(`${lb}.corrupt-`)), '坏台账原件必须留证');
    assert.ok(fs.existsSync(a) && fs.existsSync(b), '文件本身一份不少');
    recordOwned(target, tag, appData, [{ name: path.basename(a), size: fs.statSync(a).size }], Date.now());
    assert.deepEqual([...ownedNames(target, tag)], [path.basename(a)], '下一次记账从空账重新记起');
  } finally {
    rm(root);
  }
});

test('LED-2 台账一时读不出（被占用）、目录却列得出：记账绝不拿空账覆盖——占一下就重试读回、照常记上；一直占着就本轮不记账，台账一个字不改、归属一条不丢', async () => {
  const { root, appData, target } = mkRoot('led2');
  try {
    const tag = tagOf(appData);
    const at = (d: number): Date => new Date(2026, 8, d, 3, 17);
    const three = [1, 2, 3].map((d) => mk(target, autoBackupName(at(d), tag), Date.now() - (6 - d) * DAY, 'Z'.repeat(d)));
    const names = three.map((f) => path.basename(f));
    recordOwned(target, tag, appData, three.map((f) => ({ name: path.basename(f), size: fs.statSync(f).size })), Date.now());
    assert.deepEqual([...ownedNames(target, tag)].sort(), [...names].sort(), '前提：三份都记上了');
    const lf = ledgerFile(target, tag);
    const onLedger = (a: unknown[]): boolean => isFile(a[0], lf);
    const add = (f: string): Array<{ name: string; size: number }> => [{ name: path.basename(f), size: fs.statSync(f).size }];

    // ① 只占一下：退避重试读回原账——旧的三条一条不丢，新落的一份也照常记上
    const d4 = mk(target, autoBackupName(at(4), tag), Date.now() - 2 * DAY, 'ZZZZ');
    const once = await withFsFault('readFileSync', onLedger, 'EBUSY', 1, () => recordOwned(target, tag, appData, add(d4), Date.now()));
    assert.equal(once.hits, 1, '前提：确实撞上了一次「被占用」');
    const four = [...names, path.basename(d4)].sort();
    assert.deepEqual([...ownedNames(target, tag)].sort(), four, '旧的三份一条不丢，新的一份也记上了');

    // ② 一直占着：本轮不记账——台账一个字不改，归属一条不丢（这一轮落的那份照样保留，只是暂不轮转）
    const before = fileId(lf);
    const d5 = mk(target, autoBackupName(at(5), tag), Date.now() - DAY, 'ZZZZZ');
    const always = await withFsFault('readFileSync', onLedger, 'EBUSY', Infinity, () => recordOwned(target, tag, appData, add(d5), Date.now()));
    assert.ok(always.hits > 0, '前提：确实一直撞「被占用」');
    assert.equal(fileId(lf), before, '读不出就一个字都不写（此前会拿「只有新那一份」的空账把整本台账覆盖掉）');
    assert.deepEqual([...ownedNames(target, tag)].sort(), four, '归属一条不丢');
    assert.ok(fs.existsSync(d5), '这一轮落的那份照样在');
  } finally {
    rm(root);
  }
});

// ── 落位与轮转 ─────────────────────────────────────────────────────────────────

test('SAME-MIN 同一实例同一分钟连打两份：两份都在（第二份 -2），第一份一个字节都没被动', { timeout: 120_000 }, async () => {
  mustBeFakeHome();
  const { root, appData, target } = mkRoot('samemin');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 5, repoBundle: false });
    const now = new Date(2026, 8, 2, 3, 17);
    const r1 = await runBackupOnce(appData, { reason: 'manual', force: true, now });
    assert.ok(r1.ok, `第一份必须打成：${r1.error ?? ''}`);
    const id1 = fileId(r1.file!);
    fs.writeFileSync(path.join(appData, 'note.txt'), '同一分钟里数据又变了', 'utf8'); // 两份内容必然不同
    const r2 = await runBackupOnce(appData, { reason: 'manual', force: true, now });
    assert.ok(r2.ok, `第二份必须打成：${r2.error ?? ''}`);
    const tag = tagOf(appData);
    assert.equal(path.basename(r1.file!), autoBackupName(now, tag));
    assert.equal(path.basename(r2.file!), autoBackupName(now, tag, 2), '同名已被占：顺延 -2，绝不覆盖');
    assert.equal(fileId(r1.file!), id1, '第一份一个字节都不许动（没被顶替、没被重写）');
    assert.deepEqual([...ownedNames(target, tag)].sort(), [path.basename(r1.file!), path.basename(r2.file!)].sort());
  } finally {
    rm(root);
  }
});

// 「新包没成就一份旧包都不许动」的另外两条路（打包就失败那条在 backup-scheduler.test.ts 的「新包没打成」）：
//   包打好了、自检没过；自检过了、却放不到正式名。两条都先让本实例正常打三份（台账为证），再在 keep=1 下让这一轮失败。
type ThreeOwn = { appData: string; target: string; tag: string; mine: string[]; ids: string[]; ledgerId: string };
async function threeOwnZips(r: { appData: string; target: string }): Promise<ThreeOwn> {
  writeBackupSettings(r.appData, { targetDir: r.target, keep: 5, repoBundle: false });
  const mine: string[] = [];
  for (let d = 1; d <= 3; d += 1) {
    fs.writeFileSync(path.join(r.appData, 'note.txt'), `第 ${d} 份`, 'utf8');
    const now = new Date(2026, 8, d, 3, 17);
    const res = await runBackupOnce(r.appData, { reason: 'schedule', force: true, now });
    assert.ok(res.ok, `前提：第 ${d} 份必须打成：${res.error ?? ''}`);
    setMtime(res.file!, now.getTime());
    mine.push(res.file!);
  }
  const tag = tagOf(r.appData);
  assert.equal(ownedNames(r.target, tag).size, 3, '前提：三份都是本实例台账为证的——不然测不到「这一轮失败就不许轮转」');
  writeBackupSettings(r.appData, { keep: 1 });
  fs.writeFileSync(path.join(r.appData, 'note.txt'), '第 4 份', 'utf8');
  return { appData: r.appData, target: r.target, tag, mine, ids: mine.map(fileId), ledgerId: fileId(ledgerFile(r.target, tag)) };
}
function mustSurvive(s: ThreeOwn, why: string): void {
  s.mine.forEach((f, i) => {
    assert.ok(fs.existsSync(f), `${why}：新包没成，旧包必须一份不少：${path.basename(f)}`);
    assert.equal(fileId(f), s.ids[i], `${why}：旧包一个字节都不许动：${path.basename(f)}`);
  });
  assert.equal(fileId(ledgerFile(s.target, s.tag)), s.ledgerId, `${why}：台账没被重写过`);
  assert.ok(!fs.readdirSync(s.target).some((n) => n.includes('.tmp-')), `${why}：本轮的临时件清干净`);
}

test('OWN-3b 新包打好、自检也过了，却放不到正式名（本实例同一分钟的 99 个名字全被占）→ 一份旧包都不许删', { timeout: 180_000 }, async () => {
  mustBeFakeHome();
  const base = mkRoot('own3b');
  try {
    const s = await threeOwnZips(base);
    const now = new Date(2026, 8, 10, 3, 17);
    // 99 个名字全被占着（都不在台账里——不是本实例能证明自己写的，本来也轮不到它们）
    const squat = Array.from({ length: 99 }, (_, i) => mk(s.target, autoBackupName(now, s.tag, i + 1), Date.now(), 'squat'));
    const squatIds = squat.map(fileId);
    const r = await runBackupOnce(s.appData, { reason: 'schedule', force: true, now });
    assert.equal(r.ok, false, '放不下就如实报失败，绝不假装成功');
    assert.match(readBackupState(s.appData).lastError, /放不到正式名/, '失败原因如实记进状态');
    mustSurvive(s, '放不到正式名');
    squat.forEach((f, i) => assert.equal(fileId(f), squatIds[i], `占着名字的文件一个字节都不许动：${path.basename(f)}`));
  } finally {
    rm(base.root);
  }
});

test('OWN-3c 新包打好了、自检却没过（读回包尾目录时盘出错）→ 一份旧包都不许删', { timeout: 180_000 }, async () => {
  mustBeFakeHome();
  const base = mkRoot('own3c');
  try {
    const s = await threeOwnZips(base);
    const now = new Date(2026, 8, 10, 3, 17);
    const tmp = path.join(s.target, `${autoBackupName(now, s.tag)}.tmp-${process.pid}-${now.getTime()}`);
    // 只拦「以只读方式打开本轮临时件」这一下——自检读包尾目录就是这一步；打包写入与别的文件照常
    const res = await withFsFault('openSync', (a) => isFile(a[0], tmp) && (a[1] === undefined || a[1] === 'r'), 'EIO', Infinity, () =>
      runBackupOnce(s.appData, { reason: 'schedule', force: true, now }),
    );
    assert.ok(res.hits >= 1, '前提：确实走到了自检那一步（包已打好、读回来时失败）');
    assert.equal(res.value.ok, false, '自检没过就如实报失败，绝不假装成功');
    assert.match(readBackupState(s.appData).lastError, /自检没过/, '失败原因如实记进状态');
    mustSurvive(s, '自检没过');
  } finally {
    rm(base.root);
  }
});

test('OWN-1 两个实例共用一个备份目录（A 留 2 份、B 留 1 份）交替跑 4 天：谁都不碰谁，同一分钟也不撞名', { timeout: 240_000 }, async () => {
  mustBeFakeHome();
  const A = mkRoot('own1a');
  const B = mkRoot('own1b');
  const shared = path.join(A.root, '共用 备份目录');
  try {
    writeBackupSettings(A.appData, { targetDir: shared, keep: 2, repoBundle: false });
    writeBackupSettings(B.appData, { targetDir: shared, keep: 1, repoBundle: false });
    const aRuns: Array<{ file: string; id: string }> = [];
    const bRuns: Array<{ file: string; id: string }> = [];
    for (let d = 1; d <= 4; d += 1) {
      const now = new Date(2026, 7, 10 + d, 3, 17); // 两个实例都是 03:17（默认时刻）——名字只差在标识上
      for (const [who, runs] of [[A, aRuns], [B, bRuns]] as const) {
        fs.writeFileSync(path.join(who.appData, 'note.txt'), `第 ${d} 天`, 'utf8');
        const r = await runBackupOnce(who.appData, { reason: 'schedule', force: true, now });
        assert.ok(r.ok, `第 ${d} 天必须打成：${r.error ?? ''}`);
        setMtime(r.file!, now.getTime()); // 模拟「那天打的」（轮转按 mtime 决定新旧）
        runs.push({ file: r.file!, id: fileId(r.file!) });
        const other = runs === aRuns ? bRuns : aRuns;
        if (other.length) assert.ok(fs.existsSync(other[other.length - 1].file), `第 ${d} 天：一方的轮转绝不许删到另一方的最新包`);
      }
    }
    const tagA = tagOf(A.appData);
    const tagB = tagOf(B.appData);
    assert.notEqual(tagA, tagB);
    const left = (tag: string): string[] => fs.readdirSync(shared).filter((n) => ownRe('zip', tag).test(n)).sort();
    assert.deepEqual(left(tagA), aRuns.slice(-2).map((x) => path.basename(x.file)).sort(), 'A 恰好留着自己最新的 2 份');
    assert.deepEqual(left(tagB), bRuns.slice(-1).map((x) => path.basename(x.file)).sort(), 'B 恰好留着自己最新的 1 份');
    for (const x of [...aRuns.slice(-2), ...bRuns.slice(-1)]) assert.equal(fileId(x.file), x.id, `${path.basename(x.file)} 一个字节都没被动`);
  } finally {
    rm(A.root);
    rm(B.root);
  }
});

test('OWN-4 两个仓库同一天往同一目录落代码快照：干净的那一方绝不截断、删除脏的那一方的补丁，也不换掉它的快照', { timeout: 180_000 }, async () => {
  const { root, appData: appA, target } = mkRoot('own4');
  const appB = path.join(root, 'app-b');
  fs.mkdirSync(appB, { recursive: true });
  try {
    const repoA = path.join(root, 'repoA');
    const gA = mkGitRepo(repoA);
    fs.writeFileSync(path.join(repoA, 'a.txt'), '第一版\n', 'utf8');
    gA('add', 'a.txt');
    gA('commit', '-q', '-m', 'a');
    fs.writeFileSync(path.join(repoA, 'a.txt'), '第二版（未提交）\n', 'utf8'); // 脏：有未提交改动
    fs.writeFileSync(path.join(repoA, '没跟踪的.txt'), '新文件\n', 'utf8');
    const repoB = path.join(root, 'repoB');
    mkGitRepo(repoB); // 干净：没有任何改动

    const tagA = tagOf(appA);
    const tagB = tagOf(appB);
    const now = new Date(2026, 8, 10, 5, 17);
    const ra = await makeRepoSnapshot(target, now, { repoRoot: repoA, tag: tagA, owned: ownedNames(target, tagA) });
    assert.equal(ra.ok, true, `A 必须成功：${ra.note}`);
    recordOwned(target, tagA, appA, ra.placed, now.getTime());
    const aBundle = path.join(target, repoSnapshotName('bundle', now, tagA));
    const aPatch = path.join(target, repoSnapshotName('patch', now, tagA));
    assert.ok(fs.existsSync(aBundle) && fs.existsSync(aPatch), '前提：A 的快照与补丁都落了');
    assert.ok(fs.existsSync(path.join(target, repoSnapshotName('untracked', now, tagA))), 'A 的未跟踪清单也落了');
    const idBundle = fileId(aBundle);
    const idPatch = fileId(aPatch);

    const rb = await makeRepoSnapshot(target, new Date(2026, 8, 10, 5, 54), { repoRoot: repoB, tag: tagB, owned: ownedNames(target, tagB) });
    assert.equal(rb.ok, true, `B 必须成功：${rb.note}`);
    assert.ok(rb.placed.length > 0 && rb.placed.every((p) => p.name.includes(tagB)), 'B 落的每个文件名字里都带 B 的标识');
    assert.equal(fileId(aBundle), idBundle, 'A 的快照一个字节都没被换');
    assert.ok(fs.existsSync(aPatch), 'A 的补丁必须还在（此前工作区干净的一方会把它截成 0 字节再删掉）');
    assert.equal(fileId(aPatch), idPatch, 'A 的补丁一个字节都没变');
    execFileSync('git', ['bundle', 'verify', aBundle], { cwd: repoA, stdio: 'ignore' });
    execFileSync('git', ['bundle', 'verify', path.join(target, repoSnapshotName('bundle', now, tagB))], { cwd: repoB, stdio: 'ignore' });
    assert.ok(!fs.readdirSync(target).some((n) => n.includes('.tmp-')), '一个临时件都不留');
  } finally {
    rm(root);
  }
});

test('OWN-4b 名字是本实例的、却不在台账里（比如台账坏过）的当天快照：再跑一次绝不换掉它，新的一份顺延 -2', { timeout: 120_000 }, async () => {
  const { root, appData, target } = mkRoot('own4b');
  try {
    const repo = path.join(root, 'repo');
    mkGitRepo(repo);
    const tag = tagOf(appData);
    const now = new Date(2026, 8, 10, 5, 17);
    const first = await makeRepoSnapshot(target, now, { repoRoot: repo, tag, owned: ownedNames(target, tag) });
    assert.equal(first.ok, true, `第一次必须成功：${first.note}`);
    const firstBundle = path.join(target, repoSnapshotName('bundle', now, tag));
    const idFirst = fileId(firstBundle);
    // 故意不记账：这份快照名字像是自己的，却拿不出台账为证
    assert.equal(ownedNames(target, tag).size, 0, '前提：台账里什么都没有');
    const second = await makeRepoSnapshot(target, new Date(2026, 8, 10, 5, 54), { repoRoot: repo, tag, owned: ownedNames(target, tag) });
    assert.equal(second.ok, true, `第二次必须成功：${second.note}`);
    assert.deepEqual(second.files[0], repoSnapshotName('bundle', now, tag, 2), '拿不出台账为证的同名文件一律不换，新的一份顺延 -2');
    assert.equal(fileId(firstBundle), idFirst, '没有台账为证的那份一个字节都不许动');
  } finally {
    rm(root);
  }
});

test('OWN-4c 同一天再跑、工作区已干净：只删本实例台账为证的当天补丁——名字像自己的、却拿不出台账为证的一个字节都不动', { timeout: 180_000 }, async () => {
  const { root, appData, target } = mkRoot('own4c');
  try {
    const repo = path.join(root, 'repo');
    const g = mkGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), '第一版\n', 'utf8');
    g('add', 'a.txt');
    g('commit', '-q', '-m', 'a');
    const tag = tagOf(appData);
    /** 早上工作区脏着打一次（落快照 + 补丁），按 record 记账；晚上工作区干净了再打一次。 */
    const dirtyThenClean = async (morning: Date, evening: Date, record: 'all' | 'bundle-only'): Promise<{ patch: string; id: string }> => {
      fs.writeFileSync(path.join(repo, 'a.txt'), '改了、没提交\n', 'utf8');
      const r1 = await makeRepoSnapshot(target, morning, { repoRoot: repo, tag, owned: ownedNames(target, tag) });
      assert.equal(r1.ok, true, `早上那次必须成功：${r1.note}`);
      const patch = path.join(target, repoSnapshotName('patch', morning, tag));
      assert.ok(fs.existsSync(patch), '前提：脏工作区落了本实例当天的补丁');
      const id = fileId(patch);
      recordOwned(target, tag, appData, record === 'all' ? r1.placed : r1.placed.filter((p) => BUNDLE_RE.test(p.name)), morning.getTime());
      g('checkout', '--', 'a.txt'); // 工作区干净了
      const r2 = await makeRepoSnapshot(target, evening, { repoRoot: repo, tag, owned: ownedNames(target, tag) });
      assert.equal(r2.ok, true, `晚上那次必须成功：${r2.note}`);
      // 快照换的是本实例自己那份（序号 1）——补丁这一步查的才正好是早上那份的名字；不然这条测不到东西
      assert.deepEqual(r2.files, [repoSnapshotName('bundle', morning, tag)], '前提：晚上换掉的是本实例台账为证的那份快照');
      return { patch, id };
    };
    // 对照（同一实例同一天的语义不变）：补丁记在台账里 → 干净再跑就删掉它
    const mine = await dirtyThenClean(new Date(2026, 8, 9, 5, 17), new Date(2026, 8, 9, 5, 54), 'all');
    assert.ok(!fs.existsSync(mine.patch), '对照：台账为证的当天补丁，干净再跑照旧删掉（这条路确实走得到）');
    // 本条：补丁名字像自己的、却拿不出台账为证（比如台账那一轮没记上）→ 一个字节都不许动
    const unproven = await dirtyThenClean(new Date(2026, 8, 10, 5, 17), new Date(2026, 8, 10, 5, 54), 'bundle-only');
    assert.ok(fs.existsSync(unproven.patch), '拿不出台账为证的当天补丁绝不删（名字再像自己的也不行）');
    assert.equal(fileId(unproven.patch), unproven.id, '一个字节都不许动');
  } finally {
    rm(root);
  }
});

test('OWN-5 没有代码仓库的实例（安装包版）开着快照：旧格式的三件套、别的实例的三件套一份都不删', { timeout: 180_000 }, async () => {
  mustBeFakeHome();
  const { root, appData, target } = mkRoot('own5');
  try {
    writeBackupSettings(appData, { targetDir: target, keep: 1, repoBundle: true });
    const norepo = path.join(root, 'norepo');
    fs.mkdirSync(norepo, { recursive: true });
    const base = Date.UTC(2026, 8, 1);
    const fixtures: string[] = [];
    for (let d = 1; d <= 5; d += 1) {
      for (const n of [`repo-2026090${d}.bundle`, `repo-2026090${d}-未提交.patch`, `repo-2026090${d}-未跟踪清单.txt`]) fixtures.push(mk(target, n, base + d * DAY));
    }
    for (const k of ['bundle', 'patch', 'untracked'] as const) fixtures.push(mk(target, repoSnapshotName(k, new Date(2026, 8, 6), 'fedcba987654'), base + 6 * DAY));
    for (let i = 0; i < 2; i += 1) {
      fs.writeFileSync(path.join(appData, 'note.txt'), `第 ${i + 1} 轮`, 'utf8');
      const r = await runBackupOnce(appData, { reason: 'manual', force: true, now: new Date(2026, 8, 7 + i, 3, 17), repoRoot: norepo });
      assert.ok(r.ok, `必须打成：${r.error ?? ''}`);
    }
    for (const f of fixtures) assert.ok(fs.existsSync(f), `不是本实例落的就一份都不许删：${path.basename(f)}`);
    const tag = tagOf(appData);
    assert.ok(!fs.readdirSync(target).some((n) => n.startsWith('repo-') && n.includes(tag)), '没仓库就一份快照都不落');
  } finally {
    rm(root);
  }
});

test('SWEEP+ 残骸清扫：本实例的老临时件清掉、年轻的不动、别的实例的老临时件一个不碰；旧格式老 .lock 照旧清；正式包不碰', () => {
  const { root, appData, target } = mkRoot('sweepplus');
  try {
    const tag = tagOf(appData);
    const other = 'abcabcabcabc';
    const nowMs = Date.now();
    const old = nowMs - STALE_BUNDLE_MS - 60_000;
    const d = new Date(2026, 8, 9, 3, 17);
    const ownZipTmp = mk(target, `${autoBackupName(d, tag)}.tmp-11-22`, old, Buffer.alloc(3000));
    const ownBundleLock = mk(target, `${repoSnapshotName('bundle', d, tag)}.tmp-33-44.lock`, old, Buffer.alloc(2000));
    const ownLedgerTmp = mk(target, `${path.basename(ledgerFile(target, tag))}.tmp-55-66`, old, Buffer.alloc(10));
    const ownYoung = mk(target, `${autoBackupName(d, tag, 2)}.tmp-77-88`, nowMs);
    const foreignOld = mk(target, `${autoBackupName(d, other)}.tmp-99-11`, old);
    const legacyLock = mk(target, 'repo-20260905.bundle.lock', old, Buffer.alloc(4096));
    const ownFinal = mk(target, autoBackupName(d, tag), old);
    const r = sweepOwnResidues(target, tag, nowMs);
    const r2 = sweepStaleBundles(target, nowMs);
    assert.equal(r.removed, 3, `本实例的三个老临时件都该清掉，实清 ${r.removed}`);
    assert.equal(r.bytes, 3000 + 2000 + 10, '清掉的字节数要如实报');
    for (const f of [ownZipTmp, ownBundleLock, ownLedgerTmp]) assert.ok(!fs.existsSync(f), `必须真从盘上消失：${path.basename(f)}`);
    assert.ok(fs.existsSync(ownYoung), '年轻的临时件绝不许动——它可能正写着');
    assert.ok(fs.existsSync(foreignOld), '别的实例的临时件再老也不归我清（慢网络盘上它可能正写着）');
    assert.equal(r2.removed, 1);
    assert.ok(!fs.existsSync(legacyLock), '旧格式的老 .lock 残骸照旧清掉（那一段原样不动）');
    assert.ok(fs.existsSync(ownFinal), '正式包再老也不是残骸，清扫绝不碰');
  } finally {
    rm(root);
  }
});

// ── 一次性数据根（系统临时目录里的）──────────────────────────────────────────

test('F1-1 临时数据根没写设置：默认备份目录落在它自己的临时目录里、默认不打代码快照；明写了的照办', () => {
  mustBeFakeHome();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-bkown-f1-'));
  const direct = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-bkown-f1d-'));
  try {
    const app = path.join(tmpRoot, 'app');
    fs.mkdirSync(app, { recursive: true });
    assert.equal(isThrowawayDataRoot(app), true);
    const s = readBackupSettings(app);
    assert.equal(s.targetDir, path.join(tmpRoot, 'OwlAgent备份'), '落在数据根的上一级（它自己的临时目录）');
    assert.notEqual(s.targetDir, FAKE_DEFAULT, '绝不是本机共用的那个备份目录');
    assert.equal(s.repoBundle, false, '一次性数据根默认不打代码快照');
    assert.equal(
      readBackupSettings(direct).targetDir,
      path.join(direct, 'OwlAgent备份'),
      '数据根就直接建在系统临时目录下：落在数据根里面，绝不在系统临时目录下攒一个大家共用的备份目录',
    );
    fs.writeFileSync(settingsFile(app), JSON.stringify({ repoBundle: true }), 'utf8');
    assert.equal(readBackupSettings(app).repoBundle, true, '设置里明写了要打就照办');
    assert.ok(!fs.existsSync(path.join(tmpRoot, 'OwlAgent备份')), '读设置是纯读，一个目录都不建');
  } finally {
    rm(tmpRoot);
    rm(direct);
  }
});

test('F1-2 临时数据根只开了自动备份、别的设置一项没写，到点自己备：包落在它自己的临时目录（新格式名），假家目录下什么都没有，也不打代码快照', { timeout: 180_000 }, async () => {
  mustBeFakeHome();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-bkown-f1t-'));
  try {
    // 导出的源码可能没有 .git。把真实的空提交放在独立目录，即便出现回归也不会打包开发者的仓库。
    const repo = path.join(tmpRoot, '程序根');
    mkGitRepo(repo);
    assert.ok(fs.existsSync(path.join(repo, '.git')), '前提：程序根有 .git（否则「不打代码快照」测不出东西）');
    const app = path.join(tmpRoot, 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'note.txt'), '临时实例的数据', 'utf8');
    assert.ok(!fs.existsSync(settingsFile(app)), '前提：一份设置都没有（测试实例就是这样起的）');
    assert.ok(!fs.existsSync(FAKE_DEFAULT), '前提：假家目录下还没有备份目录');
    // 2026-09-19 起自动备份默认关闭：只写一项「开着」，目录与代码快照一项不写——测的仍是这两项的缺省口径
    fs.writeFileSync(settingsFile(app), JSON.stringify({ enabled: true }), 'utf8');
    // PROGRAM_ROOT 在模块加载时确定。让调度器在专用子进程里读到临时仓库，父进程和其他用例不受影响。
    const tick = `
      import assert from 'node:assert/strict';
      import os from 'node:os';
      import { PROGRAM_ROOT } from ${JSON.stringify(new URL('../../src/config/paths.ts', import.meta.url).href)};
      import { tickBackup } from ${JSON.stringify(new URL('../../src/admin/backup-scheduler.ts', import.meta.url).href)};
      assert.equal(PROGRAM_ROOT, process.env.OWLAGENT_HOME);
      assert.equal(os.homedir(), process.env.HOME);
      await tickBackup(process.env.OWLAGENT_APP_DATA, new Date(2026, 8, 3, 3, 30));
    `;
    await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', tick], {
      cwd: repo, windowsHide: true, timeout: 150_000,
      env: { ...process.env, OWLAGENT_HOME: repo, OWLAGENT_APP_DATA: app, OWLAGENT_AGENT_DATA: path.join(tmpRoot, 'agent') },
    });
    const tgt = path.join(tmpRoot, 'OwlAgent备份');
    const zips = fs.existsSync(tgt) ? fs.readdirSync(tgt).filter((n) => AUTO_RE.test(n)) : [];
    assert.equal(zips.length, 1, `到点必须真备了一份，落在它自己的临时目录里：${zips.join('、') || '（一份都没有）'}`);
    assert.ok(!AUTO_LEGACY_RE.test(zips[0]), '新落的包是带标识的新格式名');
    assert.equal(fs.existsSync(FAKE_DEFAULT), false, '家目录下的共用备份目录绝不许出现（那就是真机上测试实例闯进去的地方）');
    assert.deepEqual(fs.readdirSync(tgt).filter((n) => n.startsWith('repo-')), [], '一次性数据根默认不打代码快照');
  } finally {
    rm(tmpRoot);
  }
});

test('F1-3 不在临时目录里的数据根（纯读）：默认仍是家目录下的共用备份目录、默认照打代码快照，一个文件都不写', () => {
  mustBeFakeHome();
  const drive = path.parse(os.tmpdir()).root;
  const top = path.join(drive, '__owl_not_temp__');
  assert.ok(!fs.existsSync(top), `前提：${top} 不存在`);
  const p = path.join(top, 'app');
  assert.equal(isThrowawayDataRoot(p), false, '临时目录之外的数据根绝不当成一次性的');
  const s = readBackupSettings(p);
  assert.equal(s.targetDir, FAKE_DEFAULT, '真实例的默认位置一个字没改');
  assert.equal(s.repoBundle, true, '真实例默认照打代码快照');
  assert.equal(defaultTargetDir(p), FAKE_DEFAULT);
  assert.equal(defaultTargetDir(), FAKE_DEFAULT, '不给数据根就是家目录下的默认位置');
  assert.ok(!fs.existsSync(top), '纯读：一个目录都不许建');
});

test('F1-4 系统临时目录是盘符根、或者就是家目录：一律不猜，按真实例算', () => {
  mustBeFakeHome();
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  const setTemp = (v: string): void => {
    process.env.TEMP = v;
    process.env.TMP = v;
    process.env.TMPDIR = v;
  };
  try {
    const drive = path.parse(os.tmpdir()).root;
    setTemp(drive);
    assert.equal(canonKey(os.tmpdir()), canonKey(drive), '前提：临时目录已换成盘符根');
    const underDrive = path.join(drive, '__owl_f14__', 'app');
    assert.equal(isThrowawayDataRoot(underDrive), false, '临时目录是盘符根：整块盘都会被当成一次性的——不许');
    assert.equal(defaultTargetDir(underDrive), FAKE_DEFAULT);
    setTemp(FAKE_HOME);
    assert.equal(canonKey(os.tmpdir()), canonKey(FAKE_HOME), '前提：临时目录已换成家目录');
    const underHome = path.join(FAKE_HOME, '.owlagent', 'app');
    assert.equal(isThrowawayDataRoot(underHome), false, '临时目录就是家目录：真数据根也在里面——不许');
    assert.equal(readBackupSettings(underHome).repoBundle, true);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('F1-5 数据根是经目录联接进到临时目录里的：默认备份目录照它的真实位置算，绝不落到临时目录之外（更不会正好是家目录下那个共用目录）', () => {
  mustBeFakeHome();
  // 全在一个临时目录里造现场：simtemp 当「系统临时目录」，outside 是它外面；两个联接一个建在 outside、一个建在（假）家目录
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-bkown-f15-'));
  const simTemp = path.join(base, 'simtemp');
  const real1 = path.join(simTemp, 'owl-1', 'app');
  const real2 = path.join(simTemp, 'owl-2', 'app');
  const link1 = path.join(base, 'outside', 'app-link');
  const link2 = path.join(FAKE_HOME, 'app-link');
  for (const d of [real1, real2, path.dirname(link1)]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(real1, link1, 'junction');
  fs.symlinkSync(real2, link2, 'junction');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  try {
    for (const k of ['TEMP', 'TMP', 'TMPDIR'] as const) process.env[k] = simTemp;
    const t = canonKey(os.tmpdir());
    assert.equal(t, canonKey(simTemp), '前提：临时目录已换成 simtemp');
    const insideTemp = (p: string): boolean => {
      const rel = path.relative(t, canonKey(p));
      return !!rel && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
    };
    for (const link of [link1, link2]) {
      assert.equal(isThrowawayDataRoot(link), true, `前提：真实位置在临时目录里＝一次性数据根：${link}`);
      assert.ok(insideTemp(defaultTargetDir(link)), `默认备份目录必须在临时目录里：${defaultTargetDir(link)}`);
    }
    assert.notEqual(canonKey(defaultTargetDir(link2)), canonKey(FAKE_DEFAULT), '尤其绝不能正好是家目录下那个本机共用的备份目录');
    assert.equal(
      defaultTargetDir(link1),
      path.join(fs.realpathSync.native(path.dirname(real1)), 'OwlAgent备份'),
      '照真实位置算：落在它自己的临时目录里（真实数据根的上一级）',
    );
    assert.equal(defaultTargetDir(real1), path.join(simTemp, 'owl-1', 'OwlAgent备份'), '不经联接的临时数据根照字面算，一个字不变');
    assert.ok(!fs.existsSync(path.join(simTemp, 'owl-1', 'OwlAgent备份')) && !fs.existsSync(FAKE_DEFAULT), '纯计算：一个目录都不建');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const l of [link1, link2]) {
      try {
        fs.unlinkSync(l); // 先摘联接本身（只摘这个名字，不进去删它指向的目录）
      } catch {
        /* 已经没了 */
      }
    }
    rm(base);
  }
});
