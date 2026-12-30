// Linux 就地升级（scripts/posix-upgrade.mjs）：在真实目录里换程序，并在每一个改动盘面的动作上各断一次电。
// 系统服务和启动命令用假的（control），文件动作全是真的。只动临时目录。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const SCRIPTS = new URL('../../../../scripts/', import.meta.url);
const { call, flushTree, inspectRecovery, isDowngrade, managedBySystemd, openToRead, parseArgs, readJournal, requestLocalJson, restore, serverInstall, serviceAccount, serviceControl, settleInterrupted, swapIn, upgrade, waitReady } = await import(new URL('posix-upgrade.mjs', SCRIPTS).href);
const { writeManifest, verifyManifest, sha256File } = await import(new URL('package-manifest.mjs', SCRIPTS).href);
const { holder, ownRecord, startMark } = await import(new URL('process-mark.mjs', SCRIPTS).href);

const posix = { skip: process.platform === 'win32' ? '只用于 macOS / Linux' : false };
const HOST = { os: 'linux', arch: 'x64', glibc: '2.39' };
const FILES = ['app/scripts/posix-launcher.mjs', 'app/内容.txt', 'runtime/node/bin/node', 'owlagent.sh'];
const real = { ...fs };
const digest = (text) => createHash('sha256').update(text).digest('hex');

// 让 sync 命令一律失败：升级会改成逐个文件落盘，每个动作才数得到。要看它好用时的样子，另有一条用例。
const TOOLS = real.mkdtempSync(path.join(os.tmpdir(), 'owl-tools-'));
after(() => real.rmSync(TOOLS, { recursive: true, force: true }));
real.writeFileSync(path.join(TOOLS, 'sync'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.PATH = `${TOOLS}:${process.env.PATH}`;

function temp(t) {
  const dir = real.realpathSync(real.mkdtempSync(path.join(os.tmpdir(), 'owl-upgrade-')));
  t.after(() => real.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 摆一份程序。extra 是这一版独有的文件，用来看「新版多带的」会不会被清干净。 */
function lay(dir, name, extra = []) {
  for (const rel of [...FILES, ...extra]) {
    real.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    real.writeFileSync(path.join(dir, rel), `${name}:${rel}`);
  }
  real.chmodSync(path.join(dir, 'runtime/node/bin/node'), 0o755);
  const metadata = JSON.stringify({ product: 'OwlAgent', os: 'linux', arch: 'x64', minGlibc: '2.28', commit: name, commitTime: `2026-12-0${name[1]}T00:00:00Z`, builtAt: `2026-12-0${name[1]}T01:00:00Z` });
  real.writeFileSync(path.join(dir, 'owlagent-version.json'), metadata);
  return digest(metadata);
}

/** 要换上的那一版比正在用的多带一个文件：没换成时它不能留在安装目录里。 */
const EXTRA = '新增的.txt';

/** 安装目录 current，可带一份上次升级留下的 prev；旁边是新安装包。数据和证书放好，最后逐个核对。 */
function scene(base, { current = 'v2', prev = 'v1', pack = 'v3' } = {}) {
  const root = path.join(base, '安装 目录');
  // 每个场景独立登记版本指纹。替身启动时核对整个版本档案，验收还要匹配传入的目标版本。
  const versions = new Map();
  const install = (dir, version, extra = []) => versions.set(lay(dir, version, extra), version);
  install(root, current, current === pack ? [EXTRA] : []);
  if (current === pack) writeManifest(root); // 同一个安装包装出来的，清单一字不差
  if (prev) install(path.join(root, '_upgrade-prev'), prev, pack ? [] : [EXTRA]);
  real.mkdirSync(path.join(root, 'data/app'), { recursive: true });
  real.mkdirSync(path.join(root, 'cert'));
  real.writeFileSync(path.join(root, 'data/app/对话.json'), '不能动');
  real.writeFileSync(path.join(root, 'cert/fullchain.pem'), '证书');
  const source = path.join(base, '新包');
  if (pack) { install(source, pack, [EXTRA]); writeManifest(source); }
  return { root, source, versions, incoming: pack || prev, flag: path.join(root, 'data/app/backend.stop') };
}

/** 目录里是哪一版。混了两版、缺文件、多出别版的文件都会在这里报错。 */
function versionAt(dir, incoming) {
  if (!real.existsSync(dir)) return '';
  const name = JSON.parse(real.readFileSync(path.join(dir, 'owlagent-version.json'), 'utf8')).commit;
  const extra = name === incoming ? [EXTRA] : [];
  for (const rel of [...FILES, ...extra]) assert.equal(real.readFileSync(path.join(dir, rel), 'utf8'), `${name}:${rel}`, `${dir} 里的程序不完整`);
  const own = new Set(['app', 'runtime', 'owlagent.sh', 'owlagent-version.json', 'owlagent-manifest.txt', 'data', 'cert', '_upgrade-prev', '.owlagent-upgrade', ...extra]);
  assert.deepEqual(real.readdirSync(dir).filter((n) => !own.has(n)), [], `${dir} 里混进了别的版本的文件`);
  return name;
}

/** 假的停止、启动。停止标记是真文件，行为与启动器一致：停止时写下，启动时删掉。 */
function fakeService(s, { running = true, broken = [], stopFails = 0 } = {}) {
  const log = [];
  const state = { running, stopFails };
  const now = () => {
    const file = path.join(s.root, 'owlagent-version.json');
    return real.existsSync(file) ? s.versions.get(sha256File(file)) || '' : '';
  };
  return {
    log, state, startHint: '（启动办法）',
    running: async () => state.running,
    flagged: () => fs.existsSync(s.flag),
    setFlag: (on) => (on ? fs.writeFileSync(s.flag, 'stop') : fs.rmSync(s.flag, { force: true })),
    stop: async () => { log.push('stop'); fs.writeFileSync(s.flag, 'stop'); if (state.stopFails-- > 0) return { ok: false, text: '还有任务' }; state.running = false; return { ok: true, text: '' }; },
    start: async () => { log.push(`start ${now()}`); fs.rmSync(s.flag, { force: true }); state.running = true; return { ok: true, text: '' }; },
    ready: async (version) => {
      const active = now();
      assert.ok(active, '当前目录必须包含登记过的完整版本档案');
      assert.equal(active, version.commit, '就绪检查必须指向实际启动的版本');
      return broken.includes(active) ? '起不来' : '';
    },
  };
}

async function quiet(fn) {
  const lines = [];
  const { log } = console;
  console.log = (text) => lines.push(String(text));
  try { return { value: await fn(), text: () => lines.join('\n') }; } catch (error) { return { error, text: () => lines.join('\n') }; } finally { console.log = log; }
}
const go = (s, control, opts = {}) => quiet(() => upgrade({ root: s.root, host: HOST, control, readyTimeoutMs: 10, ...(opts.rollback || opts.recover ? {} : { source: s.source }), ...opts }));

/**
 * 断电：第 n 个改动盘面的动作开始之前，进程就没了；之后的任何动作都不再生效（出错处理也来不及跑）。
 * 改名和删除当场算数，文件内容要等 fsync 过才算数：断电时 dir 里还没落盘的文件一律变成空的。这是最坏的情形。
 */
const MUTATORS = ['renameSync', 'mkdirSync', 'rmSync', 'writeFileSync', 'copyFileSync', 'symlinkSync', 'linkSync', 'writeSync', 'chmodSync'];
const dirty = new Set(); // 写了、还没落盘的文件（按 inode 记，改名之后还是它）
// 文件标识可能超出 Number 的精确范围。两个文件不能因为取整而共用落盘状态。
const idOf = (file) => real.statSync(file, { bigint: true }).ino;
const idOfFd = (fd) => real.fstatSync(fd, { bigint: true }).ino;
const DIRTIES = { writeFileSync: idOf, copyFileSync: (_from, to) => idOf(to), writeSync: idOfFd };
async function powerLossAt(n, dir, fn) {
  let count = 0;
  let dead = false;
  const step = () => { if (dead || (count += 1) > n) { dead = true; throw Object.assign(new Error('断电'), { code: 'POWER' }); } };
  dirty.clear();
  for (const name of MUTATORS) {
    fs[name] = (...args) => { step(); const out = real[name](...args); if (DIRTIES[name]) dirty.add(DIRTIES[name](...args)); return out; };
  }
  fs.openSync = (file, flags, ...rest) => { if (flags !== 'r') step(); return real.openSync(file, flags, ...rest); };
  fs.fsyncSync = (fd) => { if (!dead) dirty.delete(idOfFd(fd)); };
  let result;
  try { result = await fn(); } finally { for (const name of [...MUTATORS, 'fsyncSync', 'openSync']) fs[name] = real[name]; }
  if (dead) {
    for (const entry of real.readdirSync(dir, { withFileTypes: true, recursive: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isFile() && dirty.has(idOf(file))) real.truncateSync(file);
    }
  }
  return { ...result, died: dead, count };
}
const quickSync = async (fn) => { fs.fsyncSync = () => {}; try { return await fn(); } finally { fs.fsyncSync = real.fsyncSync; } };

function untouched(s) {
  assert.equal(real.readFileSync(path.join(s.root, 'data/app/对话.json'), 'utf8'), '不能动');
  assert.equal(real.readFileSync(path.join(s.root, 'cert/fullchain.pem'), 'utf8'), '证书');
}

/** 恢复之后，正在用的程序和留着的旧版必须是 allowed 里的一种搭配，而且各自完整。 */
function settled(s, allowed, note) {
  const pair = `${versionAt(s.root, s.incoming)}+${versionAt(path.join(s.root, '_upgrade-prev'), s.incoming)}`;
  assert.ok(allowed.includes(pair), `${note}：恢复后是 ${pair}，应为 ${allowed.join(' 或 ')}`);
  assert.equal(real.existsSync(path.join(s.root, '.owlagent-upgrade')), false, `${note}：临时目录没有清掉`);
  untouched(s);
}

for (const [title, setup, opts, allowed] of [
  ['第二次升级（已有上上版）', {}, {}, ['v2+v1', 'v3+v2']],
  ['首次升级', { prev: '' }, {}, ['v2+', 'v3+v2']],
  ['换回上一版', { current: 'v3', prev: 'v2', pack: '' }, { rollback: true }, ['v3+v2', 'v2+v3']],
  ['同一个安装包又装一遍', { current: 'v3', prev: 'v1' }, {}, ['v3+v1']],
]) {
  test(`${title}：在每个动作上断电，恢复后程序完整、旧版还在`, posix, async (t) => {
    const base = temp(t);
    let points = 0;
    // 恢复有两条路：再跑一次升级或 owlagent.sh（recover），系统服务启动前那一步（starting）。
    // 升级前是人工停止的（stopped），恢复之后也要还是。
    for (const [way, stopped] of [['recover', false], ['recover', true], ['starting', false]]) {
      for (let n = 0; ; n++) {
        const dir = path.join(base, `${way}-${stopped}-${n}`);
        const s = scene(dir, setup);
        if (stopped) real.writeFileSync(s.flag, 'stop');
        const run = await powerLossAt(n, s.root, () => go(s, fakeService(s, { running: !stopped }), opts));
        if (!run.died) { assert.ifError(run.error); settled(s, [allowed.at(-1)], '没有断电'); break; }
        points += 1;
        const note = `第 ${n} 个动作前断电（${way}）`;
        if (way === 'starting') await quickSync(() => settleInterrupted(s.root, { starting: true }));
        else {
          assert.ifError((await quickSync(() => go(s, fakeService(s, { running: false }), { recover: true }))).error);
          assert.equal(real.existsSync(s.flag), stopped, `${note}：停止标记要和升级前一样。升级自己写的不收走，开机自启不再启动；人工停止的被删掉，又会自己起来`);
        }
        settled(s, allowed, note);
        real.rmSync(dir, { recursive: true });
      }
    }
    assert.ok(points > 45, `只模拟到 ${points} 个断点`);
  });

  test(`${title}：恢复途中再断一次电，也能接着恢复`, posix, async (t) => {
    const base = temp(t);
    // 先断在「全部换好、正要记成换好」附近的各个位置，再在恢复的每个动作上断一次。
    for (let n = 0, going = true; going; n++) {
      for (let m = 0; ; m++) {
        const dir = path.join(base, `${n}-${m}`);
        const s = scene(dir, setup);
        const first = await powerLossAt(n, s.root, () => go(s, fakeService(s), opts));
        if (!first.died) { going = false; break; }
        const second = await powerLossAt(m, s.root, () => go(s, fakeService(s, { running: false }), { recover: true }));
        await quickSync(async () => assert.ifError((await go(s, fakeService(s, { running: false }), { recover: true })).error));
        settled(s, allowed, `第 ${n} 个动作前断电，恢复到第 ${m} 个动作前又断电`);
        real.rmSync(dir, { recursive: true });
        if (!second.died) break;
      }
    }
  });
}

test('升级比较双方都有的时间，旧版只有打包时间时不会混用提交时间', () => {
  const first = { builtAt: '2026-12-28T20:00:03.542Z' };
  const second = { commitTime: '2026-12-29T03:59:29+08:00', builtAt: '2026-12-28T20:02:10Z' };
  assert.equal(isDowngrade(first, second), false);
  assert.equal(isDowngrade(second, first), true);
  assert.equal(isDowngrade(second, { ...first, commitTime: 'invalid' }), true);
  const latest = { ...first, commitTime: '2026-12-28T20:05:00Z' };
  assert.equal(isDowngrade(second, latest), false);
  assert.equal(isDowngrade(latest, second), true);
  assert.equal(isDowngrade(second, { ...first, commitTime: second.commitTime }), true);
});

test('没有可直接比较的版本时间时，不把未知版本当成降级', () => {
  const commitTime = '2026-12-28T18:35:00Z';
  const builtAt = '2026-12-28T19:01:02Z';
  assert.equal(isDowngrade({ builtAt }, { commitTime }), false);
  assert.equal(isDowngrade({ commitTime, builtAt }, { commitTime }), false);
  assert.equal(isDowngrade({ commitTime, builtAt }, { commitTime, builtAt: 'invalid' }), false);
  assert.equal(isDowngrade({ commitTime, builtAt }, { commitTime, builtAt }), false);
  assert.equal(isDowngrade(undefined, { builtAt }), false);
});

test('版本时间只认有明确时区的公历时间，低于毫秒的差异也参与排序', () => {
  const early = { builtAt: '2024-02-29T23:59:59.1230001Z' };
  const late = { builtAt: '2024-03-01T07:59:59.1230002+08:00' };
  assert.equal(isDowngrade(late, early), true);
  assert.equal(isDowngrade(early, late), false);
  for (const value of ['2024-02-29T23:59:59.123Z', '2024-03-01t13:59:59.1230000+14:00', '2024-02-29T09:59:59.123-14:00']) {
    assert.equal(isDowngrade(early, { builtAt: value }), true, value);
  }
  // 同一时刻的提交，按打包时间排。跨过 1970 年的零点仍可区分。
  const epoch = { ...late, commitTime: '1969-12-31T19:00:00-05:00' };
  assert.equal(isDowngrade(epoch, { ...early, commitTime: '1970-01-01t00:00:00.0z' }), true);
  assert.equal(isDowngrade(early, { builtAt: '2024-03-01T07:59:59.1230001+08:00' }), false);
  assert.equal(isDowngrade({ commitTime: '1970-01-01T00:00:00Z' }, { commitTime: '1969-12-31T23:59:59.9999999Z' }), true);
});

test('无效日期、缺时区和非字符串不能参与版本比较，不会遮住可比较的打包时间', () => {
  const a = { builtAt: '2026-12-28T10:00:00Z' };
  const b = { builtAt: '2026-12-28T11:00:00Z' };
  for (const value of [
    null, 0, false, {}, ['2026-01-01T00:00:00Z'], '0', '2026', '2026-02-28', '2026-12-28T10:30:00',
    '2026-02-29T10:30:00Z', '2024-02-30T00:00:00Z', '2026-04-31T00:00:00Z', '1900-02-29T00:00:00Z',
    '2026-01-01T24:00:00Z', '2026-01-01T12:60:00Z', '2026-01-01T12:59:60Z', '2026-01-01T00:00:00+08:60',
    '2026-01-01T00:00:00+14:01', '2026-01-01T00:00:00-23:00', '2026-01-01T00:00:00+0800',
    '2026-01-01T00:00:00.00000001Z', '2026-01-01T00:00:00Z\n', ' 2026-01-01T00:00:00Z',
    '0000-01-01T00:00:00Z', '0001-01-01T00:00:00+00:01', '9999-12-31T23:59:59-00:01',
  ]) {
    const msg = JSON.stringify(value);
    assert.equal(isDowngrade({ builtAt: value }, a), false, msg);
    assert.equal(isDowngrade(b, { builtAt: value }), false, msg);
    assert.equal(isDowngrade({ ...b, commitTime: value }, { ...a, commitTime: b.builtAt }), true, msg);
    assert.equal(isDowngrade({ ...a, commitTime: value }, { ...b, commitTime: a.builtAt }), false, msg);
  }
});

test('新程序的内容在停止 OwlAgent 之前就已经落盘；落不下去就不升级，程序不动', posix, async (t) => {
  const base = temp(t);
  const s = scene(path.join(base, '甲'));
  const service = fakeService(s);
  const { stop } = service;
  const fresh = path.join(s.root, '.owlagent-upgrade/new');
  let pending;
  service.stop = async () => {
    pending ??= [fresh, ...real.readdirSync(fresh, { recursive: true }).map((rel) => path.join(fresh, rel))].filter((file) => dirty.has(idOf(file)));
    assert.equal(readJournal(s.root), null, '这时还没开始换');
    return stop();
  };
  assert.ifError((await powerLossAt(Infinity, s.root, () => go(s, service))).error);
  assert.deepEqual(pending, [], '改名换上去之后几十秒内断电，这些文件会变成空的');

  const full = scene(path.join(base, '乙'));
  const other = fakeService(full);
  fs.fsyncSync = (fd) => { if (real.fstatSync(fd).isFile() && real.existsSync(path.join(full.root, '.owlagent-upgrade/new'))) throw Object.assign(new Error('写不进去'), { code: 'EIO' }); };
  let r;
  try { r = await go(full, other); } finally { fs.fsyncSync = real.fsyncSync; }
  assert.match(r.error.message, /新程序没能写到磁盘上：写不进去。没有做任何改动/);
  assert.deepEqual(other.log, [], '还没动 OwlAgent');
  assert.deepEqual([EXTRA, '.owlagent-upgrade'].map((name) => real.existsSync(path.join(full.root, name))), [false, false], '新版一个文件都没换上去，临时目录也清掉了');
});

test('Linux 上用 sync -f 只刷安装目录所在的磁盘；这个命令用不了才逐个文件来', posix, (t) => {
  const base = temp(t);
  const bin = path.join(base, 'bin');
  const dir = path.join(base, '新 程序');
  real.mkdirSync(bin);
  real.mkdirSync(path.join(dir, '里层'), { recursive: true });
  real.writeFileSync(path.join(dir, '里层/文件'), '内容');
  real.symlinkSync('没有这个文件', path.join(dir, '链接'));
  // 参数不对也当失败。
  real.writeFileSync(path.join(bin, 'sync'), `#!/bin/sh\n[ $# = 2 ] && [ "$1" = -f ] && [ "$2" = '${dir}' ] || exit 9\nexit "$SYNC_EXIT"\n`, { mode: 0o755 });
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; delete process.env.SYNC_EXIT; fs.fsyncSync = real.fsyncSync; });
  process.env.PATH = `${bin}:${PATH}`;
  const flushed = (code, platform) => {
    const seen = new Set();
    fs.fsyncSync = (fd) => { seen.add(idOfFd(fd)); };
    process.env.SYNC_EXIT = code;
    flushTree(dir, { platform });
    return ['', '里层', '里层/文件'].filter((rel) => seen.has(idOf(path.join(dir, rel))));
  };
  assert.deepEqual(flushed('0', 'linux'), [], '一条命令就够了，不必再逐个文件来');
  assert.deepEqual(flushed('1', 'linux'), ['', '里层', '里层/文件']);
  assert.deepEqual(flushed('0', 'darwin'), ['', '里层', '里层/文件'], '别的系统没有 -f 这个选项');
  fs.fsyncSync = () => { throw Object.assign(new Error('不支持'), { code: 'EINVAL' }); };
  flushTree(dir, { platform: 'darwin' });
});

test('全换好以后断电，换上去的文件是空的：下次运行换回旧版；文件完整就留着新版', posix, async (t) => {
  const base = temp(t);
  for (const [name, spoil, stays] of [
    ['完整', () => {}, true],
    ['程序文件空了', (root) => real.truncateSync(path.join(root, 'app/内容.txt')), false],
    ['运行环境空了', (root) => real.truncateSync(path.join(root, 'runtime/node/bin/node')), false],
    ['执行权限丢失', (root) => real.chmodSync(path.join(root, 'runtime/node/bin/node'), 0o644), false],
    ['同长度链接改向', (root) => {
      const link = path.join(root, 'app/快捷入口');
      real.unlinkSync(link);
      real.symlinkSync('文档.txt', link);
    }, false],
    ['清单空了', (root) => real.truncateSync(path.join(root, 'owlagent-manifest.txt')), false],
    ['少了一个文件', (root) => real.rmSync(path.join(root, 'app/内容.txt')), false],
  ]) {
    const s = scene(path.join(base, name));
    real.symlinkSync('内容.txt', path.join(s.source, 'app/快捷入口'));
    writeManifest(s.source);
    const work = path.join(s.root, '.owlagent-upgrade');
    fs.mkdirSync(work);
    fs.renameSync(s.source, path.join(work, 'new'));
    swapIn(s.root, path.join(work, 'new'));
    spoil(s.root);
    assert.equal(readJournal(s.root).phase, 'swapped');
    assert.ifError((await go(s, fakeService(s, { running: false }), { recover: true })).error);
    assert.equal(real.existsSync(path.join(s.root, EXTRA)), stays, `${name}：这个文件只有新版才有`);
    assert.ok(FILES.every((rel) => real.statSync(path.join(s.root, rel)).size > 0), `${name}：不能留下空文件`);
    assert.equal(real.existsSync(path.join(s.root, '.owlagent-upgrade')), false, name);
  }
});

test('便携标记或程序内数据仍在时，升级和换回都要在停机之前停止', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  for (const name of ['portable.flag', 'data']) {
    const item = path.join(s.root, 'app', name);
    real.writeFileSync(item, '用户原件');
    for (const rollback of [false, true]) {
      const { error } = await go(s, service, { rollback });
      assert.match(error?.message || '', /便携.*备份/);
      assert.equal(real.readFileSync(item, 'utf8'), '用户原件');
      assert.equal(real.existsSync(path.join(s.root, '.owlagent-upgrade')), false);
    }
    real.unlinkSync(item);
  }
  assert.deepEqual(service.log, []);
  settled(s, ['v2+v1'], '程序没有改动');
});

test('升级不能把当前或上一版 app/data 内的用户资料随程序一起换掉', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  for (const place of ['_upgrade-prev', '']) {
    const file = path.join(s.root, place, 'app/data/agent/资料.txt');
    real.mkdirSync(path.dirname(file), { recursive: true });
    real.writeFileSync(file, '保留我的内容');
    for (const rollback of [false, true]) {
      const { error } = await go(s, service, { rollback });
      assert.match(error?.message || '', /便携.*备份/);
      assert.equal(real.readFileSync(file, 'utf8'), '保留我的内容');
    }
    real.rmSync(path.join(s.root, place, 'app/data'), { recursive: true });
  }
  assert.deepEqual(service.log, []);
  settled(s, ['v2+v1'], '程序没有改动');
});

test('收尾或恢复不能清除暂存版本中留下的便携数据', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  for (const dir of ['retired', 'stale', 'failed', 'new', 'OwlAgent']) {
    const location = path.join(s.root, '.owlagent-upgrade', dir);
    const file = path.join(location, 'app/data/app/保留.txt');
    real.mkdirSync(path.dirname(file), { recursive: true });
    real.writeFileSync(file, '待核对');
    const { error } = await go(s, service, { recover: true });
    assert.match(error?.message || '', /便携.*备份/);
    assert.throws(() => settleInterrupted(s.root, { starting: true }), /便携.*备份/);
    assert.equal(real.readFileSync(file, 'utf8'), '待核对');
    real.rmSync(location, { recursive: true });
  }
  assert.deepEqual(service.log, []);
  real.rmdirSync(path.join(s.root, '.owlagent-upgrade'));
  settled(s, ['v2+v1'], '保护暂存资料');
});

test('程序停止过程中才出现的便携目录也不能被改名', async (t) => {
  const s = startScene(t);
  const service = fakeService(s, { running: false });
  const file = path.join(s.root, 'app/data/保留.txt');
  service.stop = async () => {
    real.mkdirSync(path.dirname(file), { recursive: true });
    real.writeFileSync(file, '未完成的迁移');
    return { ok: true };
  };
  const { error } = await go(s, service, { rollback: true });
  assert.match(error?.message || '', /便携.*备份/);
  assert.equal(real.readFileSync(file, 'utf8'), '未完成的迁移');
  real.rmSync(path.dirname(file), { recursive: true });
  settled(s, ['v2+v1'], '停机期间保留个人资料');
});

test('换回上一版试启动时只保留已交换记录，服务账号无需恢复程序', async (t) => {
  const s = startScene(t, { current: 'v3', prev: 'v2', pack: '' });
  const service = fakeService(s, { running: false });
  const start = service.start;
  let journals;
  service.start = async () => {
    // owlagent.sh 逐个探测文件，不能只检查 readJournal 返回的最高优先级。
    journals = real.readdirSync(path.join(s.root, '.owlagent-upgrade')).filter((name) => /^journal-.*\.json$/.test(name));
    return start();
  };
  assert.ifError((await go(s, service, { rollback: true })).error);
  assert.deepEqual(journals, ['journal-swapped.json']);
  assert.equal(service.state.running, false);
  settled(s, ['v2+v3'], '试启动通过');
});

test('换回上一版移除移动记录失败时，交换记录已就位，当前程序与备份均可恢复', async (t) => {
  const s = startScene(t, { current: 'v3', prev: 'v2', pack: '' });
  const service = fakeService(s);
  const moving = path.join(s.root, '.owlagent-upgrade', 'journal-moving.json');
  let phase;
  fs.rmSync = (file, ...args) => {
    if (!phase && file === moving) {
      phase = readJournal(s.root)?.phase;
      throw Object.assign(new Error('移除记录失败'), { code: 'EIO' });
    }
    return real.rmSync(file, ...args);
  };
  let run;
  try { run = await go(s, service, { rollback: true }); } finally { fs.rmSync = real.rmSync; }
  assert.equal(phase, 'swapping');
  assert.match(run.error.message, /移除记录失败/);
  assert.equal(service.state.running, true);
  settled(s, ['v3+v2'], '清理移动记录失败');
  assert.ifError((await go(s, service, { rollback: true })).error);
  settled(s, ['v2+v3'], '重试成功');
});

test('换回上一版试启动失败后自动换回原程序，保留备份和运行状态', async (t) => {
  const s = startScene(t, { current: 'v3', prev: 'v2', pack: '' });
  const service = fakeService(s, { broken: ['v2'] });
  const run = await go(s, service, { rollback: true });
  assert.match(run.error.message, /已经换回升级前的版本[\s\S]*旧版已经重新启动/);
  assert.deepEqual(service.log.filter((event) => event.startsWith('start ')), ['start v2', 'start v3']);
  assert.equal(service.state.running, true);
  settled(s, ['v3+v2'], '试启动失败');
});

test('同一个安装包装两遍，还能换回更早的那版；没有更早的就留着刚换下来的，也不说还有更早的', posix, async (t) => {
  const base = temp(t);
  const s = scene(path.join(base, '有'), { current: 'v3', prev: 'v1' });
  for (const nth of ['第二遍', '第三遍']) {
    const again = await go(s, fakeService(s));
    assert.ifError(again.error);
    assert.match(again.text(), /还是同一版。之前留着的 2026-12-01（v1） 还在/, nth);
    settled(s, ['v3+v1'], nth);
  }
  assert.ifError((await go(s, fakeService(s), { rollback: true })).error);
  for (const rel of FILES) assert.equal(real.readFileSync(path.join(s.root, rel), 'utf8'), `v1:${rel}`, '换回的是更早的那版');

  const only = scene(path.join(base, '没有'), { current: 'v3', prev: '' });
  for (const nth of ['第二遍', '第三遍']) {
    const again = await go(only, fakeService(only));
    assert.ifError(again.error);
    assert.doesNotMatch(again.text(), /之前留着的/, nth);
    settled(only, ['v3+v3'], nth);
  }
});

test('版本号一样、内容不一样的两个包不算同一个：留的是刚换下来的那版', posix, async (t) => {
  const s = scene(temp(t), { current: 'v3', prev: 'v1' });
  const engine = path.join(s.root, 'app/内容.txt');
  real.writeFileSync(engine, '同一次编译打的另一个包');
  real.rmSync(path.join(s.root, 'owlagent-manifest.txt'));
  const prev = path.join(s.root, '_upgrade-prev');
  real.renameSync(prev, `${prev}.旁边`);
  writeManifest(s.root);
  real.renameSync(`${prev}.旁边`, prev);
  const r = await go(s, fakeService(s));
  assert.ifError(r.error);
  assert.doesNotMatch(r.text(), /同一版/);
  assert.equal(real.readFileSync(path.join(prev, 'app/内容.txt'), 'utf8'), '同一次编译打的另一个包');
});

/** 让场景里的程序答得出「现在没有在运行」，启动前的收拾才会往下走。 */
const saysCold = (s) => real.writeFileSync(path.join(s.root, 'app/scripts/launcher-state.mjs'), "console.log('COLD 0 x')");

test('换下来的那份删不掉：正在用的不停、启动不拦，以后也不再动停止标记', posix, async (t) => {
  const s = scene(temp(t), { current: 'v3', prev: 'v1' });
  const work = path.join(s.root, '.owlagent-upgrade');
  const service = fakeService(s);
  fs.rmSync = (file, ...rest) => { if (file === work) throw new Error('删不掉'); return real.rmSync(file, ...rest); };
  t.after(() => { fs.rmSync = real.rmSync; });
  const r = await go(s, service);
  assert.ifError(r.error);
  assert.equal(versionAt(path.join(s.root, '_upgrade-prev'), 'v3'), 'v1');
  assert.equal(readJournal(s.root), null, '账本收走了，启动脚本不会当成没换完');
  service.log.length = 0;
  assert.match((await go(s, service, { recover: true })).error.message, /删不掉[\s\S]*没有改动[\s\S]*手动删掉这个目录/);
  assert.deepEqual(service.log, [], '正在运行的不能被停掉');
  saysCold(s);
  real.writeFileSync(s.flag, 'stop'); // 用户后来自己点了停止
  for (let i = 0; i < 2; i++) assert.equal(settleInterrupted(s.root, { starting: false, data: path.dirname(s.flag), port: 1 }), false);
  assert.equal(real.existsSync(s.flag), true, '不能照着旧记录把用户的停止标记收走');
});

test('同一个包再装一遍：账本没收之前，刚换下来的那份一直完整地在 _upgrade-prev 里，文件坏了能救回来', posix, async (t) => {
  const base = temp(t);
  let hurt = 0;
  for (let n = 0; ; n++) {
    const s = scene(path.join(base, String(n)), { current: 'v3', prev: 'v1' });
    const run = await powerLossAt(n, s.root, () => go(s, fakeService(s)));
    if (!run.died) break;
    if (readJournal(s.root)?.phase === 'swapped') {
      hurt += 1;
      assert.equal(versionAt(path.join(s.root, '_upgrade-prev'), 'v3'), 'v3', '启动脚本和 owlagentctl 这时只到这里找能用的程序');
      real.truncateSync(path.join(s.root, 'runtime/node/bin/node'));
    }
    assert.ifError((await quickSync(() => go(s, fakeService(s, { running: false }), { recover: true }))).error);
    settled(s, ['v3+v1'], `第 ${n} 个动作前断电`);
  }
  assert.ok(hurt > 0, '一次都没断在全换好以后');
});

test('更早的那版一时放不回去：升级照样算成功，启动不受影响，下次接着放', posix, async (t) => {
  const s = scene(temp(t), { current: 'v3', prev: 'v1' });
  const prev = path.join(s.root, '_upgrade-prev');
  const service = fakeService(s);
  service.ready = async () => { fs.renameSync = (from, to) => { if (from === prev) throw new Error('挪不动'); return real.renameSync(from, to); }; return ''; };
  t.after(() => { fs.renameSync = real.renameSync; });
  const r = await go(s, service);
  assert.ifError(r.error);
  assert.match(r.text(), /之前留着的那版没能放回 .*挪不动。不影响使用/);
  assert.doesNotMatch(r.text(), /可以删掉/, '没放好就别说在那儿');
  assert.equal(service.state.running, true, '服务照常在跑');
  assert.equal(readJournal(s.root), null, '账本收走了，启动脚本不会拦');
  const record = path.join(s.root, '.owlagent-upgrade/pid');
  assert.equal(real.existsSync(record), false, '升级已经做完，旧记录不能留着，下次会照它改用户的停止标记');
  saysCold(s);
  // 换好之后、启动之前断电时，停止标记是升级自己写的：旧版没归位也要收走它，不然无人值守的机器起不来
  real.writeFileSync(record, JSON.stringify({ wasRunning: true, flagged: false }));
  real.writeFileSync(s.flag, 'stop');
  assert.equal(settleInterrupted(s.root, { data: path.dirname(s.flag), port: 1 }), false);
  assert.equal(real.existsSync(s.flag), false);
  assert.equal(real.existsSync(record), false);
  assert.equal(versionAt(path.join(s.root, '.owlagent-upgrade/retired'), 'v3'), 'v1', '唯一的更早那版还在');
  service.log.length = 0;
  assert.match((await go(s, service, { recover: true })).error.message, /没能放回[\s\S]*没有改动/);
  assert.deepEqual(service.log, [], '正在运行的不能被停掉');
  fs.renameSync = real.renameSync;
  assert.ifError((await go(s, service, { recover: true })).error);
  assert.deepEqual(service.log, []);
  settled(s, ['v3+v1'], '能挪了以后');
});

// Windows 没有 Unix 用户号，文件以只读方式打开也不能 fsync。仅为本次临时副本提供这两个系统接口。
function startScene(t, setup) {
  const base = temp(t);
  if (process.platform === 'win32') {
    process.getuid = () => 1001;
    t.after(() => { delete process.getuid; });
    t.mock.method(fs, 'openSync', (file, mode, ...args) => {
      const local = String(file).startsWith(base + path.sep);
      return real.openSync(file, local && mode === 'r' && real.statSync(file).isFile() ? 'r+' : mode, ...args);
    });
  }
  return scene(base, setup);
}

test('异常日期在停服前中止升级和换回，允许降级也不能跳过检查', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  const prev = path.join(s.root, '_upgrade-prev');
  for (const [dir, field, bad, role, opts] of [
    [s.root, 'builtAt', '2026-12-02T01:00:00', '当前版本', {}],
    [s.root, 'commitTime', null, '当前版本', { allowDowngrade: true }],
    [s.root, 'builtAt', undefined, '当前版本', {}],
    [s.source, 'builtAt', '2026-02-29T01:00:00Z', '新安装包', {}],
    [s.source, 'commitTime', ' ', '新安装包', { allowDowngrade: true }],
    [prev, 'builtAt', 0, '上一版', { rollback: true }],
    [prev, 'commitTime', '2026-03-01T12:00:00+18:00', '上一版', { rollback: true }],
  ]) {
    const file = path.join(dir, 'owlagent-version.json');
    const saved = real.readFileSync(file, 'utf8');
    const edited = JSON.stringify({ ...JSON.parse(saved), [field]: bad });
    real.writeFileSync(file, edited);
    if (dir === s.source) writeManifest(s.source);
    const { error } = await go(s, service, opts);
    assert.equal(error?.code, 3);
    assert.ok(error.message.includes(role) && error.message.includes(field), error.message);
    assert.match(error.message, /owlagent-version\.json/);
    assert.equal(real.readFileSync(file, 'utf8'), edited);
    assert.deepEqual(service.log, []);
    assert.equal(service.state.running, true);
    assert.equal(real.existsSync(s.flag), false);
    real.writeFileSync(file, saved);
    if (dir === s.source) writeManifest(s.source);
    settled(s, ['v2+v1'], field);
  }
});

test('日期本身合法但版本记录已偏离原清单时，不得误判升级顺序', async (t) => {
  const s = startScene(t, { current: 'v3', pack: 'v2' });
  const service = fakeService(s);
  const file = path.join(s.root, 'owlagent-version.json');
  writeManifest(s.root);
  const original = real.readFileSync(file, 'utf8');
  const changed = original.replace('2026-12-03T00', '2026-12-01T00');
  assert.notEqual(original, changed);
  real.writeFileSync(file, changed);
  s.versions.set(digest(changed), 'v3');
  for (const allowDowngrade of [false, true]) {
    const { error } = await go(s, service, { allowDowngrade });
    assert.equal(error?.code, 3);
    assert.match(error.message, /当前版本.*owlagent-version\.json.*清单/);
    assert.deepEqual(service.log, []);
    assert.equal(real.readFileSync(file, 'utf8'), changed);
  }
  real.writeFileSync(file, original);
  assert.match((await go(s, service)).error?.message || '', /--allow-downgrade/);
  settled(s, ['v3+v1'], '版本记录已修复');
});

test('换回前先核对上一版的文件清单，不能让同样大小的坏文件替换正常程序', async (t) => {
  const s = startScene(t, { current: 'v3', prev: 'v2', pack: '' });
  const service = fakeService(s);
  const prev = path.join(s.root, '_upgrade-prev');
  writeManifest(prev);
  for (const rel of ['app/内容.txt', 'runtime/node/bin/node', 'owlagent.sh', 'owlagent-manifest.txt']) {
    const file = path.join(prev, rel);
    const original = real.readFileSync(file);
    const changed = Buffer.alloc(original.length, 65);
    real.writeFileSync(file, changed);
    const { error } = await go(s, service, { rollback: true });
    assert.equal(error?.code, 3, rel);
    assert.match(error.message, /上一版.*清单/);
    assert.deepEqual(service.log, []);
    assert.deepEqual(real.readFileSync(file), changed);
    real.writeFileSync(file, original);
    settled(s, ['v3+v2'], rel);
  }
  assert.ifError((await go(s, service, { rollback: true })).error);
  settled(s, ['v2+v3'], '可换回的旧包');
});

// 比较整个夹具的目录结构和每一份文件的实际内容，包括证书、数据、旧程序与恢复记录。
function snapshot(root) {
  const tree = new Map();
  for (const item of real.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(item.parentPath, item.name);
    tree.set(path.relative(root, file), item.isDirectory() ? 'dir' : sha256File(file));
  }
  return tree;
}

function interruptedSwap(t, listed = false) {
  const s = startScene(t);
  if (listed) writeManifest(s.root);
  const original = snapshot(s.root);
  const work = path.join(s.root, '.owlagent-upgrade');
  const fresh = path.join(work, 'new');
  real.mkdirSync(work);
  real.renameSync(s.source, fresh);
  swapIn(s.root, fresh);
  assert.equal(readJournal(s.root).phase, 'swapped');
  return { ...s, original, work, journal: path.join(work, 'journal-swapped.json'), manifest: path.join(s.root, 'owlagent-manifest.txt') };
}

test('换版中断时损坏的文件与原件同样大小，手动恢复仍须换回旧版', async (t) => {
  const s = interruptedSwap(t);
  const file = path.join(s.root, 'app/内容.txt');
  real.writeFileSync(file, Buffer.alloc(real.statSync(file).size, 65));
  assert.ifError((await go(s, fakeService(s, { running: false }), { recover: true })).error);
  assert.deepEqual(snapshot(s.root), s.original);
});

test('换版中断后清单丢失，启动时不得把带清单的安装包当作早期版本', (t) => {
  const s = interruptedSwap(t);
  real.unlinkSync(s.manifest);
  assert.equal(settleInterrupted(s.root, { starting: true }), true);
  assert.deepEqual(snapshot(s.root), s.original);
});

test('换版中断后版本记录与清单一起变动，启动时要按换版前登记的摘要核对', (t) => {
  const s = interruptedSwap(t);
  const file = path.join(s.root, 'owlagent-version.json');
  const old = sha256File(file);
  real.writeFileSync(file, real.readFileSync(file, 'utf8').replace('2026-12-03', '2026-12-04'));
  assert.notEqual(sha256File(file), old);
  real.writeFileSync(s.manifest, real.readFileSync(s.manifest, 'utf8').replace(old, sha256File(file)));
  assert.deepEqual(verifyManifest(s.root, { extra: false }), []);
  assert.equal(settleInterrupted(s.root, { starting: true }), true);
  assert.deepEqual(snapshot(s.root), s.original);
});

test('换版中断的旧记录未登记摘要，仍须核对已有清单中的内容', (t) => {
  const s = interruptedSwap(t);
  const state = JSON.parse(real.readFileSync(s.journal, 'utf8'));
  delete state.manifestSHA256;
  real.writeFileSync(s.journal, JSON.stringify(state));
  const file = path.join(s.root, 'runtime/node/bin/node');
  real.writeFileSync(file, Buffer.alloc(real.statSync(file).size, 66));
  assert.equal(settleInterrupted(s.root, { starting: true }), true);
  assert.deepEqual(snapshot(s.root), s.original);
});

test('换版中断时备份缺件，先保留现场，补齐后可以再恢复', async (t) => {
  const s = interruptedSwap(t);
  const service = fakeService(s);
  const prev = path.join(s.root, '_upgrade-prev');
  real.unlinkSync(s.manifest);
  for (const file of [path.join(prev, 'app'), prev, path.join(s.work, 'retired')]) {
    real.renameSync(file, s.source);
    const before = snapshot(path.dirname(s.root));
    for (const opts of [{ recover: true }, { starting: true }]) {
      assert.match((await go(s, service, opts)).error?.message || '', /记录.*备份/);
      assert.deepEqual(service.log, []);
      assert.equal(readJournal(s.root).phase, 'swapped');
      assert.deepEqual(snapshot(path.dirname(s.root)), before);
    }
    real.renameSync(s.source, file);
  }
  assert.equal(settleInterrupted(s.root, { starting: true }), true);
  assert.deepEqual(snapshot(s.root), s.original);
});

test('换版中断时两份程序都损坏，不停服也不丢弃备份，修复后再次核对', async (t) => {
  const s = interruptedSwap(t, true);
  const service = fakeService(s);
  const file = path.join(s.root, '_upgrade-prev/app/内容.txt');
  const saved = real.readFileSync(file);
  real.writeFileSync(file, Buffer.alloc(saved.length, 67));
  real.unlinkSync(s.manifest);
  const broken = snapshot(s.root);
  assert.match((await go(s, service, { recover: true })).error?.message || '', /备份.*清单/);
  assert.deepEqual(service.log, []);
  assert.throws(() => settleInterrupted(s.root, { starting: true }), /备份.*清单/);
  assert.deepEqual(snapshot(s.root), broken);
  real.writeFileSync(file, saved);
  assert.equal(settleInterrupted(s.root, { starting: true }), true);
  assert.deepEqual(snapshot(s.root), s.original);
});

test('原包预检只读，启动恢复时重新核对两份程序，不沿用预检结果', (t) => {
  const s = interruptedSwap(t, true);
  const complete = snapshot(s.root);
  const check = inspectRecovery(s.root);
  assert.equal(check.phase, 'swapped');
  assert.equal(check.undo, false);
  assert.equal(check.manifestSHA256, sha256File(s.manifest));
  assert.deepEqual(snapshot(s.root), complete);
  real.unlinkSync(s.manifest);
  const damaged = snapshot(s.root);
  assert.equal(inspectRecovery(s.root).undo, true);
  assert.deepEqual(snapshot(s.root), damaged);
  assert.equal(settleInterrupted(s.root, { starting: true }), true);
  assert.equal(inspectRecovery(s.root), null);
  assert.deepEqual(snapshot(s.root), s.original);
});

test('从原包恢复时只清理指定数据目录的临时停止标记，拒绝误指定程序目录', async (t) => {
  const s = startScene(t);
  const work = path.join(s.root, '.owlagent-upgrade');
  const data = path.join(path.dirname(s.root), '外部 数据');
  const flag = path.join(data, 'backend.stop');
  real.mkdirSync(data);
  real.mkdirSync(work);
  real.writeFileSync(s.flag, '原有停止标记');
  real.writeFileSync(flag, '临时停止标记');
  real.writeFileSync(path.join(work, 'pid'), JSON.stringify({ flagged: false }));
  const snapshotBefore = snapshot(path.dirname(s.root));
  const args = ['--recover', '--root', s.root, '--recover-app-data'];
  const invalid = parseArgs([...args, path.join(s.root, 'app')]);
  assert.match((await go(s, null, invalid)).error?.message || '', /顶层 data/);
  assert.throws(() => parseArgs([...args, '相对路径']), /绝对路径/);
  assert.throws(() => parseArgs(['--rollback', '--root', s.root, '--recover-app-data', data]), /--recover/);
  assert.deepEqual(snapshot(path.dirname(s.root)), snapshotBefore);
  assert.ifError((await go(s, null, parseArgs([...args, data]))).error);
  assert.equal(real.existsSync(flag), false);
  assert.equal(sha256File(s.flag), digest('原有停止标记'));
  assert.equal(real.existsSync(work), false);
});

test('换回移动中断后备份同时出现两处或全部缺失，不得擅自丢弃任何一份', async (t) => {
  const s = startScene(t);
  const original = snapshot(path.dirname(s.root));
  const service = fakeService(s);
  const work = path.join(s.root, '.owlagent-upgrade');
  const prev = path.join(s.root, '_upgrade-prev');
  const fresh = path.join(work, 'new');
  real.mkdirSync(work);
  real.writeFileSync(path.join(work, 'journal-moving.json'), JSON.stringify({ rollback: true }));
  real.renameSync(s.source, fresh);
  for (const both of [true, false]) {
    if (!both) { real.renameSync(fresh, s.source); real.renameSync(prev, path.join(s.source, '备份')); }
    const before = snapshot(path.dirname(s.root));
    for (const opts of [{ recover: true }, { starting: true }]) {
      assert.match((await go(s, service, opts)).error?.message || '', /记录.*备份/);
      assert.deepEqual(service.log, []);
      assert.equal(readJournal(s.root).phase, 'moving');
      assert.deepEqual(snapshot(path.dirname(s.root)), before);
    }
  }
  real.renameSync(path.join(s.source, '备份'), fresh);
  assert.equal(settleInterrupted(s.root, { starting: true }), true);
  assert.deepEqual(snapshot(path.dirname(s.root)), original);
});

test('恢复记录不完整、含重复项或保留目录时，启动和升级均须原地保留记录', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  const work = path.join(s.root, '.owlagent-upgrade');
  real.mkdirSync(work);
  const record = { names: ['app', 'runtime'], had: ['app', 'runtime'], hadPrev: true, rollback: false };
  for (const [phase, data] of [
    ['settle', {}], ['moving', { rollback: false }], ['swapped', null], ['undo', { ...record, had: ['其他'] }],
    ['swapping', { ...record, rollback: 'false' }], ['swapping', { ...record, had: ['app', 'app'] }],
    ['swapped', { ...record, manifestSHA256: 'a'.repeat(64) }],
    ...[null, '', ['a'.repeat(64)], 'x'.repeat(64)].map((manifestSHA256) => ['swapped', {
      ...record, names: [...record.names, 'owlagent-manifest.txt'], manifestSHA256,
    }]),
    ...['app', 'data', 'cert', 'app/其他'].map((name) => ['swapping', { ...record, names: [...record.names, name] }]),
  ]) {
    const file = path.join(work, 'journal-' + phase + '.json');
    real.writeFileSync(file, JSON.stringify(data));
    for (const opts of [{ recover: true }, { starting: true }, {}]) {
      const { error } = await go(s, service, opts);
      assert.match(error?.message || '', /升级.*记录/);
      assert.equal(real.readFileSync(file, 'utf8'), JSON.stringify(data));
      assert.deepEqual(service.log, []);
      untouched(s);
    }
    real.unlinkSync(file);
  }
  real.rmdirSync(work);
  settled(s, ['v2+v1'], '无效记录');

  // 两目录旧账本可能在换好 app 后直接转入撤销。仅接受未动的旧运行时和暂存的新运行时都在的情形。
  const old = real.mkdtempSync(path.join(os.tmpdir(), 'owl-legacy-'));
  t.after(() => real.rmSync(old, { force: true, recursive: true }));
  const stage = path.join(old, '.owlagent-upgrade');
  const undo = path.join(stage, 'journal-undo.json');
  const swapped = path.join(stage, 'journal-swapped.json');
  const app = 'app/scripts/posix-launcher.mjs';
  const node = 'runtime/node/bin/node';
  const parts = [app, '_upgrade-prev/' + app, node, '.owlagent-upgrade/new/' + node];
  for (const rel of parts) {
    real.mkdirSync(path.dirname(path.join(old, rel)), { recursive: true });
    real.writeFileSync(path.join(old, rel), rel);
  }
  real.writeFileSync(undo, JSON.stringify({ ...record, hadPrev: false }));
  const blocked = () => {
    const before = snapshot(old);
    assert.throws(() => inspectRecovery(old), /记录.*备份/);
    assert.throws(() => settleInterrupted(old, { starting: true }), /记录.*备份/);
    assert.deepEqual(snapshot(old), before);
  };
  real.renameSync(undo, swapped);
  blocked();
  real.renameSync(swapped, undo);
  for (const rel of parts) {
    const file = path.join(old, rel);
    real.unlinkSync(file);
    blocked();
    real.writeFileSync(file, '');
    blocked();
    real.writeFileSync(file, rel);
  }
  for (const dir of [old, path.join(old, '_upgrade-prev'), path.join(stage, 'new')]) {
    const manifest = path.join(dir, 'owlagent-manifest.txt');
    real.writeFileSync(manifest, '保留');
    blocked();
    real.unlinkSync(manifest);
  }
  assert.equal(inspectRecovery(old).undo, true);
  assert.equal(settleInterrupted(old, { starting: true }), true);
  assert.deepEqual(real.readdirSync(old).sort(), ['app', 'runtime']);
  assert.equal(real.readFileSync(path.join(old, app), 'utf8'), '_upgrade-prev/' + app);
  assert.equal(real.readFileSync(path.join(old, node), 'utf8'), node);
});

test('旧暂存中有无法识别的文件时保留它，不清空整个目录', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  const work = path.join(s.root, '.owlagent-upgrade');
  real.mkdirSync(work);
  const note = path.join(work, '待核对.txt');
  real.writeFileSync(note, '保留原文');
  for (const opts of [{ recover: true }, { starting: true }, {}]) {
    assert.match((await go(s, service, opts)).error?.message || '', /暂存/);
    assert.equal(real.readFileSync(note, 'utf8'), '保留原文');
    assert.deepEqual(service.log, []);
    untouched(s);
  }
  real.unlinkSync(note);
  assert.ifError((await go(s, service, { recover: true })).error);
  settled(s, ['v2+v1'], '可收尾的暂存');
});

test('中断前在运行且现在仍在运行，遇到无效新包时不能重复启动', async (t) => {
  const s = startScene(t);
  const work = path.join(s.root, '.owlagent-upgrade');
  const bad = path.join(s.source, 'owlagent-version.json');
  real.writeFileSync(bad, '{}');
  writeManifest(s.source);
  for (const running of [true, false]) {
    real.mkdirSync(work);
    real.writeFileSync(path.join(work, 'pid'), JSON.stringify({ wasRunning: true, flagged: false }));
    const service = fakeService(s, { running });
    const { error } = await go(s, service);
    assert.equal(error?.code, 3);
    assert.deepEqual(service.log, running ? [] : ['start v2']);
    assert.equal(service.state.running, true);
    settled(s, ['v2+v1'], '中断重试');
  }
});

test('已安装的版本记录损坏时保留程序和备份，恢复中断不依赖可解析的日期', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  const file = path.join(s.root, 'owlagent-version.json');
  const original = real.readFileSync(file);
  for (const text of ['{', 'null', '[]', '{"product":"OwlAgent","builtAt":"0"}']) {
    real.writeFileSync(file, text);
    const { error } = await go(s, service);
    assert.match(error?.message || '', /当前版本.*owlagent-version\.json/);
    assert.ifError((await go(s, service, { recover: true })).error);
    assert.equal(real.readFileSync(file, 'utf8'), text);
    assert.deepEqual(service.log, []);
  }
  real.writeFileSync(file, original);
  settled(s, ['v2+v1'], '异常版本记录');
});

test('没有提交时间的旧版仍可升级，显式降级仅用于可核对的旧包', async (t) => {
  const s = startScene(t, { current: 'v3', prev: '', pack: 'v2' });
  const file = path.join(s.source, 'owlagent-version.json');
  const service = fakeService(s, { running: false });
  for (const commitTime of [undefined, '']) {
    const metadata = JSON.stringify({ ...JSON.parse(real.readFileSync(file, 'utf8')), commitTime });
    real.writeFileSync(file, metadata);
    s.versions.set(digest(metadata), 'v2');
    writeManifest(s.source);
    assert.match((await go(s, service)).error?.message || '', /--allow-downgrade/);
    assert.deepEqual(service.log, []);
  }
  assert.ifError((await go(s, service, { allowDowngrade: true })).error);
  settled(s, ['v2+v3'], '获准降级');
  assert.equal(service.state.running, false);
});

test('升级启动失败且没有输出：不能跳过验收报成功，旧版必须重新启动', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  const { start } = service;
  const checked = [];
  let attempts = 0;
  service.start = async () => (++attempts === 1 ? call(process.execPath, ['-e', 'process.exit(23)']) : start());
  service.ready = async (version) => { checked.push(version.commit); return ''; };
  const r = await go(s, service);
  assert.match(r.error?.message || '', /新版本没有启动成功[\s\S]*旧版已经重新启动/);
  assert.doesNotMatch(r.text(), /升级完成/);
  assert.deepEqual(checked, ['v2']);
  assert.equal(service.state.running, true);
  settled(s, ['v2+v1'], '静默启动失败后');
});

test('升级恢复旧版时启动失败且没有输出：说明需要手动启动', async (t) => {
  const s = startScene(t);
  const service = fakeService(s, { broken: ['v3'] });
  const { start } = service;
  let attempts = 0;
  service.start = async () => (++attempts === 1 ? start() : { ok: false, text: '' });
  const r = await go(s, service);
  assert.match(r.error.message, /旧版没有自动启动成功，请手动启动/);
  assert.doesNotMatch(r.error.message, /旧版已经重新启动/);
  assert.equal(service.state.running, false);
  settled(s, ['v2+v1'], '静默重启失败后');
});

test('升级验收后未能恢复停止状态：保留已验证的新版并报错，不承诺已经停止', async (t) => {
  const s = startScene(t);
  const service = fakeService(s, { running: false });
  fs.writeFileSync(s.flag, 'stop');
  const { stop } = service;
  let attempts = 0;
  service.stop = async () => (++attempts === 1 ? stop() : { ok: false, text: '还有任务' });
  const r = await go(s, service);
  assert.match(r.error?.message || '', /程序已更新[\s\S]*未能.*停止[\s\S]*还有任务/);
  assert.doesNotMatch(r.text(), /保持停止|升级完成/);
  assert.equal(service.state.running, true);
  assert.equal(service.flagged(), true);
  assert.equal(attempts, 2);
  settled(s, ['v3+v2'], '换好后停不下来');
});

test('升级识别 systemd 入口的完整路径，支持引号和空格，排除其他安装', (t) => {
  const unit = path.join(temp(t), 'owlagent.service');
  const root = '/opt/外接 磁盘/OwlAgent';
  const entry = root + '/owlagent.sh';
  const check = (command) => {
    fs.writeFileSync(unit, '[Service]\nExecStart = ' + command + '\n');
    return managedBySystemd(root, unit);
  };
  for (const cmd of ['"' + entry + '" run', "'" + entry + "'\trun", '/bin/sh "' + entry + '" run', entry + ' run']) {
    assert.equal(check(cmd), true, cmd);
  }
  fs.writeFileSync(unit, '[Service]\nExecStart=/usr/bin/env LANG=C /bin/bash -e "/opt/资料 %% $$ 目录/owlagent.sh" run\n');
  assert.equal(managedBySystemd('/opt/资料 % $ 目录', unit), true);
  for (const cmd of ['/var/cache' + entry + ' run', '"/旧目录 ' + entry + '" run', '"' + entry + '.bak" run', '/bin/echo "' + entry + '"']) {
    assert.equal(check(cmd), false, cmd);
  }
});

test('升级识别 systemd 设置文件和数据目录的引号，读取原停止标记', (t) => {
  const base = temp(t);
  const root = path.join(base, '安装 目录');
  const data = path.join(base, '另放的 数据');
  const unit = path.join(base, '测试.service');
  const more = path.join(base, '个人 设置.env');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'backend.stop'), 'stop');
  for (const outer of ['', '"', "'"]) for (const inner of ['', '"', "'"]) {
    fs.writeFileSync(unit, '[Service]\nEnvironmentFile=-' + outer + more + outer + '\nExecStart=' + root + '/owlagent.sh run\n');
    fs.writeFileSync(more, 'OWLAGENT_APP_DATA=' + inner + data + inner + '\n');
    const service = serviceControl(root, { unit, serverEnv: path.join(base, '不存在') });
    assert.equal(service.flagged(), true);
  }
});

test('升级验收后停机和清账同时失败：不能在程序运行时换回旧版', async (t) => {
  const s = startScene(t);
  const service = fakeService(s, { running: false });
  const { stop } = service;
  let attempts = 0;
  service.stop = async () => (++attempts === 1 ? stop() : { ok: false, text: '' });
  const journal = path.join(s.root, '.owlagent-upgrade', 'journal-swapped.json');
  t.mock.method(fs, 'rmSync', (file, opts) => {
    if (file === journal) throw new Error('账本暂时删不掉');
    return real.rmSync(file, opts);
  });
  const r = await go(s, service);
  assert.match(r.error?.message || '', /程序已更新/);
  assert.equal(service.state.running, true);
  assert.equal(versionAt(s.root, 'v3'), 'v3');
  assert.equal(versionAt(path.join(s.root, '_upgrade-prev'), 'v3'), 'v2');
  assert.equal(readJournal(s.root).phase, 'swapped');
  untouched(s);
});

test('升级识别 systemd 带参数的启动程序和间接调用，不把服务错当桌面版', (t) => {
  const unit = path.join(temp(t), 'sample.service');
  const root = '/opt/owlagent';
  for (const prefix of ['/usr/bin/env -i ', '/usr/bin/nice -n 10 ', '/usr/bin/stdbuf -oL ', '/usr/bin/setsid ']) {
    fs.writeFileSync(unit, '[Service]\nExecStart=' + prefix + root + '/owlagent.sh run\n');
    assert.equal(managedBySystemd(root, unit), true, prefix);
    assert.equal(managedBySystemd('/owlagent', unit), false, prefix);
  }
  for (const command of ['/opt/其他程序', '/usr/bin/env /bin/echo']) {
    fs.writeFileSync(unit, '[Service]\nExecStart=' + command + ' ' + root + '/owlagent.sh run\n');
    assert.equal(managedBySystemd(root, unit), false);
    assert.throws(() => serviceControl(root, { unit }), /无法确认系统服务/);
  }
});

test('升级回滚缺少新文件的旧包时，程序清单和文件一起归位，用户文件保持不变', async (t) => {
  const s = startScene(t);
  const prev = path.join(s.root, '_upgrade-prev');
  const manifest = 'owlagent-manifest.txt';
  const userFile = path.join(s.root, '用户笔记.txt');
  fs.writeFileSync(userFile, '用户资料');
  const service = fakeService(s);
  assert.ifError((await go(s, service)).error);
  assert.ifError((await go(s, service, { rollback: true })).error);
  assert.equal(sha256File(userFile), digest('用户资料'));
  assert.equal(fs.existsSync(path.join(s.root, EXTRA)), false);
  assert.equal(fs.existsSync(path.join(s.root, manifest)), false);
  assert.equal(versionAt(prev, 'v3'), 'v3');
  assert.equal(sha256File(path.join(prev, manifest)), sha256File(path.join(s.source, manifest)));
  assert.deepEqual(verifyManifest(prev), [], '旧版缺少的程序和原清单要完整留在回滚备份里');
  assert.ifError((await go(s, service, { rollback: true })).error);
  assert.equal(sha256File(path.join(s.root, EXTRA)), digest('v3:' + EXTRA));
  assert.equal(sha256File(userFile), digest('用户资料'));
  assert.equal(fs.existsSync(path.join(prev, manifest)), false);
  untouched(s);
});

test('升级回滚中途失败时，新版独有文件可以恢复，用户改过的文件不当成原样程序', async (t) => {
  const s = startScene(t);
  const service = fakeService(s);
  assert.ifError((await go(s, service)).error);
  const target = path.join(s.root, EXTRA);
  const prev = path.join(s.root, '_upgrade-prev');
  let moved = false;
  const swap = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === target && to === path.join(prev, EXTRA) && !moved) {
      moved = true;
      throw new Error('最后一项暂时不能改名');
    }
    real.renameSync(from, to);
  });
  const failure = await go(s, service, { rollback: true });
  swap.mock.restore();
  assert.equal(moved, true);
  assert.match(failure.error?.message || '', /恢复原样/);
  settled(s, ['v3+v2'], '回滚时移动独有文件失败');
  fs.writeFileSync(target, '用户另存的内容');
  assert.ifError((await go(s, service, { rollback: true })).error);
  assert.equal(sha256File(target), digest('用户另存的内容'));
  untouched(s);
});

test('新版起不来：换回旧版并重新启动，上上版也还在', posix, async (t) => {
  const s = scene(temp(t));
  const service = fakeService(s, { broken: ['v3'] });
  const r = await go(s, service);
  assert.match(r.error.message, /已经换回升级前的版本[\s\S]*旧版已经重新启动/);
  settled(s, ['v2+v1'], '换回之后');
  assert.deepEqual(service.log, ['stop', 'start v3', 'stop', 'start v2']);
  assert.equal(service.state.running, true);
});

test('新版起不来又停不下来：账本留着，下次运行先换回旧版', posix, async (t) => {
  const s = scene(temp(t));
  const service = fakeService(s, { broken: ['v3'] });
  const { stop } = service;
  let n = 0;
  service.stop = async () => ((n += 1) === 2 ? { ok: false, text: '停不下来' } : stop());
  const r = await go(s, service);
  assert.match(r.error.message, /停不下来/);
  assert.equal(readJournal(s.root).phase, 'undo');
  assert.ifError((await go(s, service, { recover: true })).error);
  settled(s, ['v2+v1'], '下次运行之后');
});

test('改名第一次就失败：正在用的版本和上上版都不变', posix, (t) => {
  for (const prev of ['v1', '']) {
    const s = scene(path.join(temp(t), prev || '无'), { prev });
    const work = path.join(s.root, '.owlagent-upgrade');
    fs.mkdirSync(work);
    fs.renameSync(s.source, path.join(work, 'new'));
    assert.throws(() => swapIn(s.root, path.join(work, 'new'), { rename: () => { throw new Error('改不动'); } }), /已恢复原样/);
    assert.equal(versionAt(s.root, 'v3'), 'v2');
    assert.equal(versionAt(path.join(s.root, '_upgrade-prev'), 'v3'), prev);
    assert.equal(restore(s.root), false, '账本已经收走，再恢复一次什么都不做');
  }
});

test('换回上一版途中改名失败：旧版一件不少地留着，还能再换', posix, async (t) => {
  const base = temp(t);
  for (let fail = 1; fail <= 9; fail++) {
    const s = scene(path.join(base, String(fail)), { current: 'v3', prev: 'v2', pack: '' });
    let n = 0;
    fs.renameSync = (from, to) => { if (/安装 目录\/(?!\.)[^/]+$/.test(to) && !/_upgrade-prev$/.test(to) && (n += 1) === fail) throw new Error('改不动'); return real.renameSync(from, to); };
    let r;
    try { r = await go(s, fakeService(s), { rollback: true }); } finally { fs.renameSync = real.renameSync; }
    if (!r.error) { assert.ok(fail > 3); break; }
    settled(s, ['v3+v2'], `第 ${fail} 件换不上`);
    assert.ifError((await go(s, fakeService(s), { rollback: true })).error);
    settled(s, ['v2+v3'], '再换一次');
  }
});

test('停止标记和运行状态恢复成升级前的样子', posix, async (t) => {
  const base = temp(t);
  const run = async (name, { flagged, ...o }, opts) => {
    const s = scene(path.join(base, name));
    if (flagged) real.writeFileSync(s.flag, 'stop');
    const service = fakeService(s, o);
    const r = await go(s, service, opts);
    return { ...r, s, service, flag: real.existsSync(s.flag) };
  };
  let r = await run('人工停止的', { running: false, flagged: true });
  assert.ifError(r.error);
  assert.deepEqual([r.flag, r.service.state.running, versionAt(r.s.root, 'v3')], [true, false, 'v3'], '先 stop 再 upgrade：能装上，装完仍是停止的');
  assert.match(r.text(), /升级前 OwlAgent 没有在运行/);

  r = await run('没在运行也没点过停止', { running: false });
  assert.deepEqual([r.flag, r.service.state.running], [false, false], '不能留下停止标记，否则下次开机自启会被当成手动停止');

  r = await run('正在运行', { running: true });
  assert.deepEqual([r.flag, r.service.state.running], [false, true]);

  r = await run('人工停止的新版又起不来', { running: false, flagged: true, broken: ['v3'] });
  assert.ok(r.error);
  assert.deepEqual([r.flag, r.service.state.running, versionAt(r.s.root, 'v3')], [true, false, 'v2']);

  r = await run('要求不启动', { running: true }, { start: false });
  assert.deepEqual([r.flag, r.service.state.running, versionAt(r.s.root, 'v3')], [true, false, 'v3']);
  assert.match(r.text(), /已按要求没有启动/);
  assert.doesNotMatch(r.text(), /升级前 OwlAgent 没有在运行/, '明明是升级把它停下的');
});

test('停不下来：程序没有动，停止标记收走让看护把它拉回来，并如实说明', posix, async (t) => {
  const s = scene(temp(t));
  const r = await go(s, fakeService(s, { stopFails: 1 }));
  assert.match(r.error.message, /程序没有改动/);
  assert.match(r.error.message, /任务结束后自己重新启动/);
  assert.equal(real.existsSync(s.flag), false);
  settled(s, ['v2+v1'], '没升级成');
});

test('后台有导出、整理在做：停之前先说、先问；不同意就什么都不动。旧版后台说不清的只提醒，不拦', posix, async (t) => {
  const attempt = async (health, { answer = false, waits, running = true } = {}) => {
    const s = scene(temp(t));
    const seen = { asked: 0, stops: 0 };
    const service = {
      waits, running: async () => running, flagged: () => false, ready: async () => '',
      health: async () => ({ product: 'OwlAgent', ...health }),
      stop: async () => { seen.stops += 1; return { ok: true, text: '' }; },
      start: async () => ({ ok: true, text: '' }),
    };
    const { error, text } = await go(s, service, { ask: async () => { seen.asked += 1; return answer; } });
    return { error: error?.message, text: text(), ...seen, upgraded: fs.existsSync(path.join(s.root, EXTRA)), locked: fs.existsSync(path.join(s.root, '.owlagent-upgrade')) };
  };
  let r = await attempt({ busy: 0, background: 1 });
  assert.match(r.error, /已取消，没有做任何改动/);
  assert.match(r.text, /后台还有导出、整理或恢复在做，现在停下会中断它们/);
  assert.deepEqual([r.asked, r.stops, r.upgraded, r.locked], [1, 0, false, false]);
  r = await attempt({ busy: 0, background: 1 }, { answer: true });
  assert.deepEqual([r.error, r.asked, r.upgraded], [undefined, 1, true]);

  r = await attempt({ busy: 2, background: 0 });
  assert.deepEqual([r.error, r.asked, r.upgraded], [undefined, 0, true], '启动器会等这些写完，不用问');
  r = await attempt({ busy: 2, background: 0 }, { waits: false });
  assert.match(r.text, /手上有 2 个任务在做，现在停下会中断它们/, '系统服务等不到它们写完');
  assert.deepEqual([r.asked, r.upgraded], [1, false]);

  r = await attempt({ busy: 0 });
  assert.match(r.text, /说不清后台有没有/);
  assert.deepEqual([r.error, r.asked, r.upgraded], [undefined, 0, true]);
  r = await attempt({ busy: 0, background: 1 }, { running: false });
  assert.deepEqual([r.error, r.asked, r.upgraded], [undefined, 0, true], '没在运行就没有可中断的，端口上答话的是别人');
});

test('上次断电留下的进程号被别的程序用上：照样能恢复；真有升级在跑才拦', posix, async (t) => {
  const s = scene(temp(t));
  const work = path.join(s.root, '.owlagent-upgrade');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'spawn');
  const attempt = async (record) => { fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'pid'), record); return (await go(s, fakeService(s, { running: false }), { recover: true })).error; };
  assert.ifError(await attempt(JSON.stringify({ pid: child.pid, mark: '上次开机的标记' })));
  assert.ifError(await attempt(String(child.pid)), '旧格式只有数字：看命令行，不是升级就不算');
  assert.ifError(await attempt(''), '还没写就断了');
  assert.match((await attempt(JSON.stringify({ pid: child.pid, mark: startMark(child.pid) })))?.message, /另一个升级正在进行/);
  assert.equal(holder(ownRecord(), /./), 0, '自己不算别人');
});

test('起子命令：不和终端共用进程组，超时能结束，失败给得出原因', posix, async () => {
  // Debian 最小安装可能没有 ps。Linux 从本进程的 stat 读第 5 列，先跳过可能含空格和括号的进程名。
  const group = await call(process.execPath, ['-e', `
    if (process.platform === 'linux') {
      const row = require('node:fs').readFileSync('/proc/self/stat', 'utf8');
      console.log(process.pid, row.slice(row.lastIndexOf(')') + 1).trim().split(/\\s+/)[2]);
    } else {
      console.log(process.pid, require('node:child_process').execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)]).toString().trim());
    }`]);
  assert.equal(group.ok, true, group.text);
  assert.match(group.text, /^[1-9]\d* [1-9]\d*$/);
  const [pid, pgid] = group.text.split(' ');
  assert.equal(pgid, pid, '自成一组，按 Ctrl+C 才不会连它一起结束');
  assert.deepEqual(await call('/bin/sh', ['-c', 'echo 原因 >&2; exit 3']), { ok: false, text: '原因' });
  const slow = await call('/bin/sh', ['-c', 'exec sleep 30'], { timeout: 200 });
  assert.equal(slow.ok, false);
  assert.match(slow.text, /还没有结束/);
  assert.equal((await call('/没有/这个程序', [])).ok, false);
});

test('端口上应答的是另一份 OwlAgent 时，不当成自己启动成功', posix, async (t) => {
  const server = http.createServer((q, r) => r.end(JSON.stringify(q.url === '/api/health' ? { product: 'OwlAgent', ready: true } : { commit: 'v3' }))).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  assert.equal(await waitReady(port, { commit: 'v3' }, 5000), '');
  assert.match(await waitReady(port, { commit: 'v3' }, 50, async () => false), /另一份 OwlAgent/);
  assert.match(await waitReady(port, { commit: 'v9' }, 50), /另一个版本/);
});

test('升级后拒绝错误状态、丢失版本和同一提交的旧构建，导出源码没有提交号时仍核对构建时间', async (t) => {
  const next = { commit: 'v3', builtAt: '2026-12-24T19:00:00.000Z' };
  const health = { product: 'OwlAgent', ready: true };
  const version = { product: 'OwlAgent', commit: next.commit, buildAt: next.builtAt };
  let replies;
  const server = http.createServer((req, res) => {
    const [status, body] = req.url === '/api/health' ? replies.health : replies.version;
    res.writeHead(status).end(JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  for (const [what, h, v, expected = next] of [
    ['健康页返回错误', [503, health], [200, version]],
    ['版本页返回错误', [200, health], [500, version]],
    ['就绪字段不是布尔值', [200, { ...health, ready: 'false' }], [200, version]],
    ['缺少提交号', [200, health], [200, { buildAt: next.builtAt }]],
    ['同一提交的旧构建', [200, health], [200, { ...version, buildAt: '2026-12-23' }]],
    ['没有提交号的导出包还在运行旧构建', [200, health], [200, { buildAt: '2026-12-23' }], { builtAt: next.builtAt }],
  ]) {
    replies = { health: h, version: v };
    assert.notEqual(await waitReady(port, expected, 80), '', what);
  }
  replies = { health: [200, health], version: [200, version] };
  assert.equal(await waitReady(port, next, 5000), '');
  replies.version = [200, { buildAt: next.builtAt }];
  assert.equal(await waitReady(port, { builtAt: next.builtAt }, 5000), '');
  replies.version = [200, { ...version, buildAt: '2026-12-25T03:00:00+08:00' }];
  assert.equal(await waitReady(port, next, 1000), '');
  replies.version = [200, { ...version, buildAt: '2026-12-24T19:00:00.0000001Z' }];
  assert.notEqual(await waitReady(port, next, 80), '');
  replies.version = [200, { ...version, buildAt: '2026-12-24T19:00:00' }];
  assert.notEqual(await waitReady(port, next, 80), '');
});

test('升级检查的本机接口不跟随重定向，不接收过大的响应，持续收到零星数据也要按时结束', async (t) => {
  let redirected = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') return res.writeHead(307, { Location: '/other' }).end('{}');
    if (req.url === '/other') { redirected = true; return res.end('{}'); }
    if (req.url === '/large') return res.end(JSON.stringify('汉'.repeat(350_000)));
    const tick = setInterval(() => res.write(' '), 10);
    const finish = setTimeout(() => res.end('{"ready":true}'), 1500);
    res.once('close', () => { clearInterval(tick); clearTimeout(finish); });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  assert.equal(await requestLocalJson(port, '/redirect', { payload: '{}', token: 'test' }), null);
  assert.equal(redirected, false);
  assert.equal(await requestLocalJson(port, '/large'), null);
  assert.equal(await requestLocalJson(port, '/slow', { timeout: 150 }), null);
});

test('认得出系统服务安装：看单元指向，也看安装标记', posix, (t) => {
  const root = temp(t);
  const unit = path.join(root, 'owlagent.service');
  assert.equal(serverInstall(root, unit), false);
  fs.writeFileSync(unit, `[Service]\nUser=owl-svc\nExecStart=${root}/owlagent.sh run\n`);
  assert.equal(managedBySystemd(root, unit), true);
  assert.equal(managedBySystemd(`${root}2`, unit), false);
  assert.equal(serviceAccount(unit), 'owl-svc');
  fs.rmSync(unit);
  fs.writeFileSync(path.join(root, 'owlagent-server-install'), '');
  assert.equal(serverInstall(root, unit), true);
});

test('系统服务：先 owlagentctl stop 再升级也装得上；动停止标记一律用服务账号，装完恢复原样', posix, async (t) => {
  const base = temp(t);
  const s = scene(base);
  const unit = path.join(base, 'owlagent.service');
  const serverEnv = path.join(base, 'server.env');
  fs.writeFileSync(unit, `[Service]\nUser=owl-svc\nExecStart=${s.root}/owlagent.sh run\n`);
  fs.writeFileSync(serverEnv, `OWLAGENT_PUBLIC_MODE=1\nOWLAGENT_PORT=8799\nOWLAGENT_APP_DATA=${s.root}/data/app\n`);
  // 替身：停止标记还在时，systemctl start 跳过启动却照样返回 0，和真的 systemd 一样。
  const bin = path.join(base, 'bin');
  const log = path.join(base, 'log');
  const active = path.join(base, 'active');
  fs.mkdirSync(bin);
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`, { mode: 0o755 });
  stub('runuser', 'shift 3; exec "$@"');
  stub('systemctl', `case "$1 $2" in
  "start owlagent.service") [ -e '${s.flag}' ] || : > '${active}' ;;
  "stop owlagent.service") rm -f '${active}' ;;
  "is-active --quiet") [ -e '${active}' ] ;;
  "is-active owlagent.service") if [ -e '${active}' ]; then echo active; else echo inactive; exit 3; fi ;;
  is-enabled*) exit 1 ;;
esac`);
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  const control = { ...serviceControl(s.root, { unit, serverEnv }), ready: async () => (fs.existsSync(active) ? '' : '没有在运行') };
  const run = async (opts) => { fs.writeFileSync(log, ''); const r = await go(s, control, opts); return { ...r, log: fs.readFileSync(log, 'utf8') }; };

  fs.writeFileSync(s.flag, 'stop');
  const stopped = await run();
  assert.ifError(stopped.error);
  assert.equal(versionAt(s.root, 'v3'), 'v3');
  assert.deepEqual([fs.existsSync(s.flag), fs.existsSync(active)], [true, false], '升级前是人工停止的，装完还是');
  assert.match(stopped.log, /runuser -u owl-svc -- rm -f .*backend\.stop[\s\S]*systemctl start owlagent\.service[\s\S]*runuser -u owl-svc -- touch /);

  fs.rmSync(s.flag);
  fs.writeFileSync(active, '');
  const live = await run({ rollback: true, start: false });
  assert.ifError(live.error);
  assert.deepEqual([fs.existsSync(s.flag), fs.existsSync(active)], [false, false]);
  assert.match(live.text(), /重启这台机器后它会自动启动/, '系统服务没有写停止标记，不能说自启不会恢复');
  fs.writeFileSync(path.join(s.root, 'owlagent-server-install'), '');
  assert.throws(() => serviceControl(s.root, { unit: '/没有/这个单元', serverEnv }), /没有指向 .* 的 owlagent 服务/, '服务单元不见了，绝不能退回去按桌面版自己启动');
});

test('用户自己写的服务单元：端口、数据目录按单元里写的来；没写账号就直接动停止标记；不提不存在的 owlagentctl', posix, async (t) => {
  const base = temp(t);
  const s = scene(base);
  const data = path.join(base, '另放的 数据');
  const unit = path.join(base, 'owlagent.service');
  const more = path.join(base, 'more.env');
  fs.mkdirSync(data);
  const server = http.createServer((q, r) => r.end(JSON.stringify({ product: 'OwlAgent', ready: true }))).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  fs.writeFileSync(more, `OWLAGENT_PORT=${port}\n`);
  fs.writeFileSync(unit, `[Service]\nEnvironment=OWLAGENT_PORT=1 "OWLAGENT_APP_DATA=${data}"\nEnvironmentFile=-${more}\nExecStart=${s.root}/owlagent.sh run\n`);
  const control = serviceControl(s.root, { unit, serverEnv: '/没有/这个设置' });
  assert.match(await control.ready(null, 50), new RegExp(`端口 ${port} 上应答的`), '按 8787 去等的话，新版明明起来了也会被当成失败换回去');
  assert.equal(control.flagged(), false);
  assert.equal((await control.setFlag(true)).ok, true, '没写账号的服务是用管理员身份运行的，不经过 runuser');
  assert.deepEqual([control.flagged(), fs.existsSync(path.join(data, 'backend.stop'))], [true, true]);
  assert.match(control.startHint, /sudo systemctl start owlagent\.service/);
  assert.doesNotMatch(control.startHint, /owlagentctl/);
});

test('系统服务安装里不带 sudo 直接升级：什么都不动，说清该用哪条命令', { skip: posix.skip || (process.getuid() === 0 && '管理员身份走的是另一条路') }, async (t) => {
  const s = scene(temp(t));
  fs.writeFileSync(path.join(s.root, 'owlagent-server-install'), '');
  fs.chmodSync(s.root, 0o555); // 程序归管理员所有，普通账号写不进去
  const r = await go(s, undefined);
  fs.chmodSync(s.root, 0o755);
  assert.equal(r.error.code, 2);
  assert.match(r.error.message, /sudo owlagentctl upgrade/);
  assert.equal(fs.existsSync(path.join(s.root, '.owlagent-upgrade')), false);
});

test('来源目录权限收得很紧时，换上去的程序别的账号仍然读得了', posix, (t) => {
  const dir = path.join(temp(t), 'app');
  fs.mkdirSync(path.join(dir, '里层'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, '里层/程序'), '', { mode: 0o700 });
  fs.writeFileSync(path.join(dir, '数据'), '', { mode: 0o600 });
  fs.symlinkSync('不存在', path.join(dir, '链接'));
  openToRead(dir);
  const mode = (rel) => (fs.statSync(path.join(dir, rel)).mode & 0o777).toString(8);
  assert.deepEqual(['', '里层', '里层/程序', '数据'].map(mode), ['755', '755', '755', '644']);
});

test('升级命令先核对操作和安装目录。重复指定或把新包和换回、恢复混用都不读取安装目录', () => {
  const script = new URL('posix-upgrade.mjs', SCRIPTS);
  const dir = path.join(TOOLS, '未创建的安装位置');
  const pack = path.join(TOOLS, '新包.tar.gz');
  const root = ['--root', dir];
  for (const [args, hint] of [
    [[...root, pack, '--rollback'], /只能选一个操作/],
    [[...root, '--recover', pack], /只能选一个操作/],
    [[...root, '--rollback', '--starting'], /只能选一个操作/],
    [[...root, '--recover', '--starting'], /只能选一个操作/],
    [[...root, '--root', pack, '--rollback'], /参数只能指定一次/],
    [[...root, '--no-start', '--no-start', pack], /参数只能指定一次/],
    [['--root', '--rollback', pack], /--root 后面缺安装目录/],
  ]) {
    const r = spawnSync(process.execPath, [fileURLToPath(script), ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, hint);
    assert.equal(fs.existsSync(dir), false);
  }
  const read = spawnSync(process.execPath, ['--input-type=module', '-'], {
    encoding: 'utf8',
    input: 'import { upgrade } from ' + JSON.stringify(script.href) + '; console.log(typeof upgrade);',
  });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stdout.trim(), 'function');
});
