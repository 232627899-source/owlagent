// 程序内检查更新 + 一键下载升级包（2026-09-22）：假发布页 + 真落盘，行为级。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { UpdateChecker, beijingDate, tagDate, isNewer, pickAssetName, type ReleaseAsset, type UpdateCheckerOptions, type UpdateFetch } from '../../src/admin/update-check.js';
import { PROGRAM_ROOT } from '../../src/config/paths.js';
import { createUpdateRouter } from '../../src/admin/update-routes.js';
import * as alerts from '../../src/core/alerts.js';
import { mockRes, runRouteChain } from '../regression-helpers.js';

const ASSET = (name: string, size: number, updatedAt = '2026-09-22T11:43:00Z'): ReleaseAsset => ({ name, size, updatedAt, apiUrl: `https://api.github.com/repos/x/y/releases/assets/${name}` });

const digestOf = (value: Buffer | string) => 'sha256:' + createHash('sha256').update(value).digest('hex');
function release(tag: string, assets: Array<{ name: string; size: number; updated_at: string; digest?: string }>) {
  return { tag_name: tag, published_at: '2026-09-22T05:30:00Z', body: '这次带来的：更快', assets: assets.map((a, i) => ({ ...a, url: `https://api.github.com/repos/x/y/releases/assets/${i}` })) };
}

async function* bytes(parts: Buffer[]) {
  for (const p of parts) yield new Uint8Array(p);
}

/** 缺省按 Windows 桌面版跑（下载后要解压的只有它），在哪个系统上跑测试结果都一样。 */
function fresh(fetchImpl: UpdateFetch, opts: UpdateCheckerOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-update-'));
  const checker = new UpdateChecker(dir, { fetchImpl, repo: 'x/y', localBuild: () => ({ version: '0.1.0', buildAt: '2026-09-21T09:00:00.000Z' }), deployment: () => 'desktop', platform: 'win32', arch: 'x64', ...opts });
  return { dir, checker };
}

test('日期与新旧判定：标签按北京日期比；同一天里发布件比本机构建晚半小时以上也算新；本机构建时间拿不到就当有新版', () => {
  assert.equal(beijingDate('2026-09-21T17:30:00Z'), '2026-09-22', '北京时间已是 22 日');
  assert.equal(tagDate('pkg-2026.09.22'), '2026-09-22');
  assert.equal(tagDate('v1.2'), '');
  const a = ASSET('OwlAgent-public-upgrade.zip', 10, '2026-09-22T06:00:00Z');
  assert.equal(isNewer('pkg-2026.09.22', a, '2026-09-21T09:00:00Z'), true, '标签日期更新');
  assert.equal(isNewer('pkg-2026.09.20', a, '2026-09-21T09:00:00Z'), false, '标签更旧');
  assert.equal(isNewer('pkg-2026.09.22', a, '2026-09-22T05:00:00Z'), true, '同一天但发布件比本机构建晚 1 小时（换件刷新）');
  assert.equal(isNewer('pkg-2026.09.22', a, '2026-09-22T06:10:00Z'), false, '同一天且本机构建更晚＝已是最新');
  assert.equal(isNewer('pkg-2026.09.22', a, undefined), true);
  assert.equal(pickAssetName('desktop', 'win32', 'x64'), 'OwlAgent-public-upgrade.zip');
  assert.equal(pickAssetName('cloud', 'win32', 'x64'), 'OwlAgent-public-cloud-server-upgrade.zip');
  assert.equal(pickAssetName('desktop', 'darwin', 'arm64'), '');
  assert.equal(pickAssetName('cloud', 'darwin', 'x64'), '');
  assert.equal(pickAssetName('desktop', 'linux', 'arm64'), 'OwlAgent-public-linux-arm64.tar.gz');
  assert.equal(pickAssetName('cloud', 'linux', 'arm'), '');
  assert.equal(pickAssetName('desktop', 'freebsd', 'x64'), '');
  assert.equal(pickAssetName('cloud', 'linux', 'x64'), 'OwlAgent-public-linux-x64.tar.gz');
});

test('更新日期必须真实存在，显式异常与旧版未提供日期分开处理', () => {
  const tag = 'pkg-2026.03.01';
  const local = '2026-03-01T00:00:00Z';
  for (const bad of ['2026-02-29T00:00:00Z', '2026-02-30T23:00:00Z', '2026-03-02T00:00:00', '2026-03-01T24:00:00Z',
    '2026-03-01T18:00:00+14:01', '2026-03-02T00:00:00.00000001Z', '0000-01-01T00:00:00Z', '9999-12-31T23:59:59-00:01']) {
    assert.equal(beijingDate(bad), '', bad);
    assert.equal(isNewer(tag, undefined, local, { commit: '', builtAt: bad }), false, bad);
    assert.equal(isNewer(tag, undefined, bad, { commit: '', builtAt: local }), false, bad);
    assert.equal(isNewer(tag, ASSET('a', 1, bad), local), false, bad);
  }
  assert.equal(tagDate('pkg-2100.02.29'), '');
  assert.equal(tagDate('pkg-2026.02.30'), '');
  assert.equal(tagDate('pkg-2026.13.01'), '');
  assert.equal(tagDate('pkg-2000.02.29'), '2000-02-29');
  assert.equal(isNewer(tag, undefined, undefined), true);
  assert.equal(isNewer(tag, undefined, 'broken'), false);
});

test('检查更新保留七位小数，跨时区和同日半小时边界按实际时刻比较', () => {
  const mine = '2028-02-29T23:59:59.1234567Z';
  const tag = 'pkg-2028.03.01';
  assert.equal(beijingDate(mine), '2028-03-01');
  assert.equal(isNewer(tag, undefined, mine, { commit: '', builtAt: '2028-03-01T07:59:59.1234567+08:00' }), false);
  assert.equal(isNewer(tag, undefined, mine, { commit: '', builtAt: '2028-02-29T09:59:59.1234568-14:00' }), true);
  assert.equal(isNewer(tag, ASSET('a', 1, '2028-03-01T00:29:59.1234567Z'), mine), false);
  assert.equal(isNewer(tag, ASSET('a', 1, '2028-03-01T00:29:59.1234568Z'), mine), true);
  assert.equal(isNewer(tag, undefined, '1969-12-31T23:59:59.9999999Z', { commit: '', builtAt: '1970-01-01T00:00:00Z' }), true);
  assert.equal(beijingDate('1969-12-31T15:59:59.9999999Z'), '1969-12-31');
});

test('应用内发现无效构建日期时提示核对，不能按较晚标签或上传时间误报有新版', async () => {
  const name = 'OwlAgent-public-linux-arm64.tar.gz';
  let builtAt = '2026-02-30T00:00:00Z';
  let local = '2026-02-28T00:00:00Z';
  const { dir, checker } = fresh(async (url) => ({
    status: 200, ok: true, body: null,
    json: async () => (url.endsWith('/releases/latest') ? release('pkg-2026.03.01', [
      { name, size: 10, digest: digestOf('0123456789'), updated_at: '2026-03-01T09:00:00Z' },
      { name: name + '.build.json', size: 120, updated_at: '2026-03-01T09:00:00Z' },
    ]) : { commit: 'a', builtAt }),
  }), { platform: 'linux', arch: 'arm64', localBuild: () => ({ version: '0.1.0', buildAt: local }) });
  try {
    for (const bad of ['2026-02-30T00:00:00Z', '2026-02-28T10:00:00', 'broken', '']) {
      builtAt = bad;
      const result = await checker.check({ force: true });
      assert.equal(!result.ok && result.reason, 'shape');
      assert.match(result.ok ? '' : result.error, /日期/);
    }
    builtAt = '2026-03-01T00:00:00Z';
    local = '2026-02-29T00:00:00Z';
    const invalid = await checker.check({ force: true });
    assert.equal(!invalid.ok && invalid.reason, 'shape');
    local = '2026-02-28T00:00:00Z';
    const repaired = await checker.check({ force: true });
    assert.ok(repaired.ok && repaired.newer && repaired.pick === name);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('发布件带了构建记录：装的就是这一版时不提示有新版，不管它打完包多久才上传；真有更新的构建才提示', async () => {
  const mine = '2026-09-22T01:00:00.000Z';
  const late = ASSET('OwlAgent-public-upgrade.zip', 10, '2026-09-22T09:00:00Z'); // 打完包 8 小时后才上传
  assert.equal(isNewer('pkg-2026.09.22', late, mine), true, '没有记录时只能按上传时间猜，会误报');
  assert.equal(isNewer('pkg-2026.09.23', late, mine, { commit: 'a', builtAt: mine }), false, '跨零点发布，标签日期晚一天也不算');
  assert.equal(isNewer('pkg-2026.09.22', late, mine, { commit: 'b', builtAt: '2026-09-22T01:00:01.000Z' }), true);

  let builtAt = mine;
  const { dir, checker } = fresh(async (url) => ({
    status: 200, ok: true, body: null,
    json: async () => (url.endsWith('/releases/latest') ? release('pkg-2026.09.22', [
      { name: 'OwlAgent-public-upgrade.zip', size: 10, updated_at: '2026-09-22T09:00:00Z' },
      { name: 'OwlAgent-public-upgrade.zip.build.json', size: 120, updated_at: '2026-09-22T09:00:00Z' },
    ]) : { commit: 'a', builtAt, sha256: 'F'.repeat(64) }),
  }), { localBuild: () => ({ version: '0.1.0', buildAt: mine }) });
  try {
    const same = await checker.check({ force: true });
    assert.equal(same.ok && same.newer, false);
    assert.equal(same.ok && same.assets[0].sha256, 'f'.repeat(64), '发布页没登记摘要时用记录里的，下载后照样核对');
    builtAt = '2026-09-23T01:00:00.000Z';
    const next = await checker.check({ force: true });
    assert.equal(next.ok && next.newer, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('默认不后台访问 GitHub，手动检查匿名请求，结果落盘且一小时内复用', async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const { dir, checker } = fresh(async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    return { status: 200, ok: true, json: async () => release('pkg-2026.09.22', [{ name: 'OwlAgent-public-upgrade.zip', size: 3, digest: digestOf('abc'), updated_at: '2026-09-22T06:00:00Z' }]), body: null };
  });
  try {
    assert.equal(checker.settings().automatic, false);
    assert.equal(await checker.patrol(), false);
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'update-settings.json')), false);
    const r1 = await checker.check();
    assert.equal(r1.ok, true);
    assert.equal(r1.ok && r1.latestTag, 'pkg-2026.09.22');
    assert.equal(r1.ok && r1.newer, true);
    assert.equal(r1.ok && r1.pick, 'OwlAgent-public-upgrade.zip');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/repos/x/y/releases/latest');
    assert.equal('Authorization' in calls[0].headers, false);
    await checker.check();
    assert.equal(calls.length, 1, '一小时内复用上次结果');
    await checker.check({ force: true });
    assert.equal(calls.length, 2, 'force 才再问');
    assert.equal(checker.settings().hasToken, false);
    assert.equal(fs.existsSync(path.join(dir, 'update-settings.json')), true);
    assert.equal(checker.lastResult()?.ok, true);
    assert.equal(await checker.patrol(), false);
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('匿名发布页拒绝访问和网络异常分类提示，开启每日检查后有新版只提醒一次', async () => {
  let mode: 'auth' | 'net' | 'ok' = 'auth';
  const { dir, checker } = fresh(async () => {
    if (mode === 'auth') return { status: 401, ok: false, json: async () => ({}), body: null };
    if (mode === 'net') throw new Error('ECONNRESET');
    return { status: 200, ok: true, json: async () => release('pkg-2026.09.22', [{ name: 'OwlAgent-public-upgrade.zip', size: 3, digest: digestOf('abc'), updated_at: '2026-09-22T06:00:00Z' }]), body: null };
  });
  alerts._resetAlertsForTest();
  alerts.initAlerts(dir);
  try {
    checker.setAutomatic(true);
    assert.equal(checker.settings().automatic, true);
    const a = await checker.check({ force: true });
    assert.equal(!a.ok && a.reason, 'http');
    assert.equal(!a.ok && a.status, 401);
    assert.ok(!a.ok && !a.error.includes('令牌'));
    mode = 'net';
    const n = await checker.check({ force: true });
    assert.equal(!n.ok && n.reason, 'network');
    assert.equal(await checker.patrol(), false, '够不着不提醒');
    mode = 'ok';
    assert.equal(await checker.patrol(), true, '有新版提醒一次');
    assert.equal(alerts.issues().filter((i) => i.key === 'update:available').length, 1);
    assert.equal(await checker.patrol(), false, '同一版第二次不提醒');
  } finally {
    alerts._resetAlertsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('下载：流式落盘、字节数与发布页登记一致才改正式名并解压出「一键升级」；字节数不对就删掉报错；已下好的直接复用', async () => {
  // 造一个真 zip（stored 方式）：里面一份 OwlAgent-升级包/一键升级.cmd
  const { zipDirectoryToChunks } = await import('../../src/core/zip.js');
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-update-src-'));
  fs.mkdirSync(path.join(srcDir, 'OwlAgent-升级包'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'OwlAgent-升级包', '一键升级.cmd'), '@echo off\r\necho hi\r\n');
  const chunks: Buffer[] = [];
  await zipDirectoryToChunks(srcDir, (buf) => { chunks.push(Buffer.from(buf)); });
  const zip = Buffer.concat(chunks);
  let advertised = createHash('sha256').update(zip).digest('hex');
  let serveTruncated = false;
  let downloads = 0;
  const { dir, checker } = fresh(async (url) => {
    if (url.endsWith('/releases/latest')) {
      const page = release('pkg-2026.09.22', [{ name: 'OwlAgent-public-upgrade.zip', size: zip.length, digest: digestOf(zip), updated_at: '2026-09-22T06:00:00Z' }]);
      if (advertised) Object.assign(page.assets[0], { digest: 'sha256:' + advertised });
      return { status: 200, ok: true, json: async () => page, body: null };
    }
    downloads += 1;
    const body = serveTruncated ? zip.subarray(0, zip.length - 5) : zip;
    return { status: 200, ok: true, json: async () => ({}), body: bytes([body.subarray(0, 100), body.subarray(100)]) };
  });
  try {
    serveTruncated = true;
    await checker.startDownload();
    for (let i = 0; i < 100 && ['downloading', 'verifying', 'extracting'].includes(checker.downloadStatus().state); i++) await new Promise((r) => setTimeout(r, 20));
    const bad = checker.downloadStatus();
    assert.equal(bad.state, 'error', JSON.stringify(bad));
    assert.match(bad.error || '', /字节数/);
    const finalPath = path.join(dir, 'updates', 'public', 'pkg-2026.09.22', 'OwlAgent-public-upgrade.zip');
    assert.equal(fs.existsSync(finalPath), false, '残缺文件不许冒充下好');
    assert.equal(fs.existsSync(finalPath + '.part'), false, '半截临时文件删掉');

    serveTruncated = false;
    const resumed = await Promise.all(Array.from({ length: 6 }, () => checker.startDownload()));
    assert.ok(resumed.every(r => r.state === 'downloading'));
    for (let i = 0; i < 200 && checker.downloadStatus().state !== 'done' && checker.downloadStatus().state !== 'error'; i++) await new Promise((r) => setTimeout(r, 20));
    const ok = checker.downloadStatus();
    assert.equal(ok.state, 'done', JSON.stringify(ok));
    assert.equal(fs.statSync(finalPath).size, zip.length);
    assert.equal(ok.received, zip.length);
    assert.ok(ok.launcher && fs.existsSync(ok.launcher), '解压出「一键升级」：' + ok.launcher);
    assert.equal(fs.readFileSync(ok.launcher!, 'utf8'), '@echo off\r\necho hi\r\n');
    assert.equal(downloads, 2, '一次失败、一次重试，并发调用不能重复写文件');
    const before = downloads;
    await checker.startDownload();
    for (let i = 0; i < 200 && checker.downloadStatus().state !== 'done'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(downloads, before, '核对公开摘要后复用原包');
    const again = async () => {
      await checker.startDownload();
      for (let i = 0; i < 200 && !['done', 'error'].includes(checker.downloadStatus().state); i++) await new Promise((r) => setTimeout(r, 20));
      return checker.downloadStatus();
    };
    const damaged = Buffer.from(zip);
    damaged[0] ^= 1;
    fs.writeFileSync(finalPath, damaged);
    assert.equal((await again()).state, 'done');
    assert.equal(downloads, before + 1, '识别同大小损坏并重下');
    assert.equal((await again()).state, 'done');
    assert.equal(downloads, before + 1, '补下的完整文件可以直接复用');

    // 旧缓存仍有正确长度，但发布记录已换成另一份同大小的文件。
    advertised = createHash('sha256').update(damaged).digest('hex');
    await checker.check({ force: true });
    const mismatch = await again();
    assert.equal(mismatch.state, 'error');
    assert.match(mismatch.error ?? '', /摘要/);
    assert.equal(downloads, before + 2);
    assert.ok(!fs.existsSync(finalPath + '.part'));
    advertised = createHash('sha256').update(zip).digest('hex');
    await checker.check({ force: true });
    assert.equal((await again()).state, 'done');
    assert.equal(downloads, before + 2, '下载内容不符不能覆盖原缓存，恢复正确摘要后应直接复用');
    fs.writeFileSync(finalPath, damaged);
    assert.equal((await again()).state, 'done');
    assert.equal(downloads, before + 3, '损坏缓存重新获取');
    assert.equal((await again()).state, 'done');
    assert.equal(downloads, before + 3, '重新获取后核对发布摘要，避免重复下载');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
});

test('解压：先看装不装得下，不够就说清楚、不用重新下载；中途写满不留半套；已经解好的不重写、不再要空间', async (t) => {
  const { zipDirectoryToChunks } = await import('../../src/core/zip.js');
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-update-src-'));
  const files: Record<string, Buffer> = { '一键升级.cmd': Buffer.from('@echo off\r\n'), 'a.txt': Buffer.from('甲'), 'z.bin': Buffer.alloc(5 * 1048576) };
  fs.mkdirSync(path.join(srcDir, 'OwlAgent-升级包'));
  for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(srcDir, 'OwlAgent-升级包', n), body);
  const chunks: Buffer[] = [];
  await zipDirectoryToChunks(srcDir, (buf) => { chunks.push(Buffer.from(buf)); });
  const zip = Buffer.concat(chunks);
  assert.ok(zip.length < 1048576, '前提：解开后比压缩包大得多');
  let free: number | null = 201 * 1048576; // 够下载，不够解压
  let downloads = 0;
  const { dir, checker } = fresh(async (url) => {
    if (url.endsWith('/releases/latest')) return { status: 200, ok: true, json: async () => release('pkg-2026.09.22', [{ name: 'OwlAgent-public-upgrade.zip', size: zip.length, digest: digestOf(zip), updated_at: '2026-09-22T06:00:00Z' }]), body: null };
    downloads += 1;
    return { status: 200, ok: true, json: async () => ({}), body: bytes([zip]) };
  }, { freeBytes: () => free });
  const out = path.join(dir, 'updates', 'public', 'pkg-2026.09.22', 'OwlAgent-升级包');
  const onDisk = (): string[] => (fs.existsSync(out) ? fs.readdirSync(out).sort() : []);
  const run = async () => {
    await checker.startDownload();
    for (let i = 0; i < 400 && !['done', 'error'].includes(checker.downloadStatus().state); i++) await new Promise((r) => setTimeout(r, 20));
    return checker.downloadStatus();
  };
  try {
    const small = await run();
    assert.equal(small.state, 'error');
    assert.match(small.error ?? '', /升级包已经下好，但解压时磁盘空间不够：要留出约 206 MB，这个磁盘只剩 201 MB。.*不用重新下载/);
    assert.deepEqual(onDisk(), [], '一个文件都没开始写');

    // 剩多少取不到、写到一半才发现满了
    free = null;
    const realRename = fs.renameSync;
    const failSecond = (code: string) => {
      let n = 0;
      return t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (String(from).startsWith(out) && ++n === 2) throw Object.assign(new Error(code), { code });
        realRename(from, to);
      });
    };
    let broken = failSecond('ENOSPC');
    const full = await run();
    broken.mock.restore();
    assert.equal(full.state, 'error');
    assert.match(full.error ?? '', /升级包已经下好，但解压时磁盘空间不够。.*不用重新下载/);
    assert.deepEqual(onDisk(), [], '半套文件不留');

    // 上次解好的那几个（升级窗口可能正在用）不许跟着删
    fs.writeFileSync(path.join(out, 'a.txt'), files['a.txt']);
    broken = failSecond('EIO');
    const other = await run();
    broken.mock.restore();
    assert.deepEqual([other.state, other.launcher], ['done', undefined], '不是空间的问题：压缩包还在，叫人自己解压');
    assert.deepEqual(onDisk(), ['a.txt']);

    free = 250 * 1048576;
    const ok = await run();
    assert.deepEqual([ok.state, ok.launcher], ['done', path.join(out, '一键升级.cmd')], JSON.stringify(ok));
    for (const [n, body] of Object.entries(files)) assert.ok(fs.readFileSync(path.join(out, n)).equals(body), n);

    free = 0; // 都解好了，再点一次不该再要空间，也不重写
    const before = fs.statSync(path.join(out, 'z.bin')).ino;
    assert.equal((await run()).launcher, ok.launcher);
    assert.equal(fs.statSync(path.join(out, 'z.bin')).ino, before);

    free = null; // 大小一样、内容不对（同一天换过件）：要换掉
    fs.writeFileSync(path.join(out, 'a.txt'), '乙');
    assert.equal((await run()).state, 'done');
    assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), '甲');
    assert.equal(downloads, 1, '从头到尾只下载过一次');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
});

test('Linux 下载完给的升级命令：只有 install.sh --server 装的才叫人用 owlagentctl，开着公开模式不算；容器里不给命令', async () => {
  const name = 'OwlAgent-public-linux-x64.tar.gz';
  const own = `'${path.join(path.dirname(PROGRAM_ROOT), 'owlagent.sh')}' upgrade`;
  const cases: Array<[string, 'desktop' | 'cloud', { serverInstall: boolean; container: boolean }, string | undefined]> = [
    ['公开模式，install.sh --server 装的', 'cloud', { serverInstall: true, container: false }, 'sudo owlagentctl upgrade'],
    ['公开模式，自己写的服务单元', 'cloud', { serverInstall: false, container: false }, own],
    ['公开模式，在容器里', 'cloud', { serverInstall: false, container: true }, undefined],
    ['桌面版', 'desktop', { serverInstall: false, container: false }, own],
  ];
  for (const [title, deployment, install, want] of cases) {
    const { dir, checker } = fresh(async (url) => (url.endsWith('/releases/latest')
      ? { status: 200, ok: true, json: async () => release('pkg-2026.09.22', [{ name, size: 3, digest: digestOf('abc'), updated_at: '2026-09-22T06:00:00Z' }]), body: null }
      : { status: 200, ok: true, json: async () => ({}), body: bytes([Buffer.from('abc')]) }), { platform: 'linux', deployment: () => deployment, install: () => install });
    try {
      await checker.startDownload();
      for (let i = 0; i < 200 && !['done', 'error'].includes(checker.downloadStatus().state); i++) await new Promise((r) => setTimeout(r, 20));
      const done = checker.downloadStatus();
      assert.equal(done.state, 'done', `${title}：${JSON.stringify(done)}`);
      const file = path.join(dir, 'updates', 'public', 'pkg-2026.09.22', name);
      assert.equal(done.file, file, `${title}：没有命令时也要说得出下载到了哪里`);
      assert.equal(done.command, want && `${want} '${file}'`, title);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('只有管理员能操作更新。旧浏览器只能显式清理令牌，不能提交任何凭据', async () => {
  const { dir, checker } = fresh(async () => { throw new Error('状态和开关不应联网'); });
  try {
    const router = createUpdateRouter(checker);
    const admin = { username: 'admin', role: 'admin', workspaceKey: 'admin', profileDir: 'default', permissions: {} };
    const user = { username: 'bob', role: 'user', workspaceKey: 'bob', profileDir: 'u-bob', permissions: {} };
    for (const [method, path] of [['get', '/status'], ['post', '/token'], ['post', '/check'], ['post', '/download'], ['post', '/automatic']] as const) {
      const response = mockRes(user);
      runRouteChain(router, method, path, { body: { enabled: true } }, response);
      assert.equal(response.statusCode, 403, path);
    }
    const setting = path.join(dir, 'update-settings.json');
    for (const body of [{}, { token: 42 }, { token: 'synthetic-rejected-input' }, { token: '' }, { clear: true }, { token: 'x', clear: true }]) {
      const invalid = mockRes(admin);
      runRouteChain(router, 'post', '/token', { body }, invalid);
      assert.equal(invalid.statusCode, 400);
      assert.doesNotMatch(JSON.stringify(invalid.body), /synthetic-rejected-input/);
    }
    assert.equal(fs.existsSync(setting), false, '公开服务不保存旧请求中的令牌');
    for (const enabled of [null, 1, 0, 'false', {}, undefined]) {
      const invalid = mockRes(admin);
      runRouteChain(router, 'post', '/automatic', { body: { enabled } }, invalid);
      assert.equal(invalid.statusCode, 400);
    }
    for (const enabled of [true, false]) {
      const changed = mockRes(admin);
      runRouteChain(router, 'post', '/automatic', { body: { enabled } }, changed);
      assert.deepEqual(changed.body, { ok: true, automatic: enabled });
      const status = mockRes(admin);
      runRouteChain(router, 'get', '/status', {}, status);
      const meta = status.body as Record<string, unknown>;
      assert.equal(meta.channel, 'public');
      assert.equal(meta.automatic, enabled);
      assert.equal(meta.hasToken, false);
      assert.equal(meta.repo, 'x/y');
    }
    fs.writeFileSync(setting, JSON.stringify({ tokenEncrypted: 'synthetic-sealed-input' }));
    const beforeClear = fileIdentity(setting);
    const cleared = mockRes(admin);
    runRouteChain(router, 'post', '/token', { body: { token: '', clear: true } }, cleared);
    assert.equal(cleared.statusCode, 200);
    assert.deepEqual(cleared.body, { ok: true, hasToken: false });
    assert.notDeepEqual(fileIdentity(setting), beforeClear, '显式清除后替换旧记录');
    assert.equal(checker.settings().automatic, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('并发检查共享请求，关闭自动检查后迟到的旧检查不会覆盖新结果', async () => {
  let releaseFirst!: () => void;
  const hold = new Promise<void>(resolve => { releaseFirst = resolve; });
  let requests = 0;
  const { dir, checker } = fresh(async () => {
    const id = ++requests;
    if (id === 1) await hold;
    return { status: 200, ok: true, json: async () => release('pkg-2026.09.2' + id, []), body: null };
  });
  try {
    checker.setAutomatic(true);
    const first = checker.check({ force: true });
    const same = checker.check();
    assert.equal(requests, 1);
    checker.setAutomatic(false);
    const second = await checker.check();
    assert.equal(requests, 2);
    assert.ok(second.ok && second.latestTag === 'pkg-2026.09.22');
    releaseFirst();
    assert.equal((await first).ok, false);
    assert.equal((await same).ok, false);
    assert.deepEqual(checker.lastResult(), JSON.parse(JSON.stringify(second)));
  } finally {
    releaseFirst();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function completedDownload(checker: UpdateChecker) {
  await checker.startDownload();
  for (let i = 0; i < 300; i++) {
    const state = checker.downloadStatus();
    if (state.state === 'done' || state.state === 'error') return state;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('升级包下载未能结束');
}

function fileIdentity(file: string) {
  const st = fs.statSync(file, { bigint: true });
  return [st.dev, st.ino, st.size, st.mtimeNs];
}

const sampleAt = '2026-09-22T12:00:00Z';
const sampleTag = 'pkg-2026.09.22';
const sampleFile = 'OwlAgent-public-linux-arm64.tar.gz';
const sampleOptions: UpdateCheckerOptions = {
  platform: 'linux', arch: 'arm64', deployment: () => 'desktop',
  install: () => ({ serverInstall: false, container: false }), freeBytes: () => 1024 ** 3,
};
function samplePage(size: number) {
  return release(sampleTag, [{ name: sampleFile, size, digest: digestOf('abc'), updated_at: sampleAt }]);
}

test('重启后按实际版本判断，安装后不重复提示，回退到更早版本或改装中间版本还能升级', async () => {
  let local = '2026-09-20T09:00:00Z';
  let pageReads = 0;
  const fetchImpl: UpdateFetch = async (url) => {
    if (url.endsWith('/releases/latest')) {
      pageReads++;
      return { status: 200, ok: true, body: null, json: async () => release(sampleTag, [
        { name: sampleFile, size: 3, updated_at: sampleAt },
        { name: sampleFile + '.build.json', size: 120, updated_at: sampleAt },
      ]) };
    }
    if (url.endsWith('/1')) return { status: 200, ok: true, body: null, json: async () => ({ builtAt: sampleAt, sha256: digestOf('abc').slice(7) }) };
    return { status: 200, ok: true, json: async () => ({}), body: bytes([Buffer.from('abc')]) };
  };
  const opts = { ...sampleOptions, localBuild: () => ({ version: '0.1.0', buildAt: local }) };
  const { dir, checker } = fresh(fetchImpl, opts);
  const restart = () => new UpdateChecker(dir, { ...opts, fetchImpl, repo: 'x/y' });
  try {
    assert.equal((await completedDownload(checker)).state, 'done');
    const cached = await restart().check();
    assert.ok(cached.ok && cached.newer);
    assert.equal(pageReads, 1);
    local = sampleAt;
    const installed = restart();
    assert.equal(installed.lastResult(), undefined);
    const current = await installed.check();
    assert.ok(current.ok && !current.newer);
    assert.equal((await installed.startDownload()).state, 'error');
    for (local of ['2026-09-19T09:00:00Z', '2026-09-21T19:00:00Z']) {
      const next = await restart().check({ force: true });
      assert.ok(next.ok && next.newer);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('切换部署方式或系统时钟调回会重查，不沿用其他安装包的结论', async () => {
  let clock = Date.parse(sampleAt), reads = 0;
  let mode: 'cloud' | 'desktop' = 'desktop';
  const { dir, checker } = fresh(async () => {
    reads++;
    const name = pickAssetName(mode, 'win32', 'x64');
    return { ok: true, status: 200, body: null, json: async () => release(sampleTag, [{ name, size: 3, digest: digestOf('abc'), updated_at: sampleAt }]) };
  }, { now: () => clock, deployment: () => mode });
  try {
    await checker.check();
    await checker.check();
    assert.equal(reads, 1);
    mode = 'cloud';
    assert.equal(checker.lastResult(), undefined);
    const switched = await checker.check();
    assert.ok(switched.ok && switched.pick === 'OwlAgent-public-cloud-server-upgrade.zip');
    clock -= 24 * 3600_000;
    assert.equal(checker.lastResult(), undefined);
    const reset = await checker.check();
    assert.equal(reset.checkedAt, clock);
    assert.equal(reads, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('发布页摘要与构建记录不符时停止，修正后能重新检查', async () => {
  let hash = 'b'.repeat(64);
  const { dir, checker } = fresh(async (url) => ({
    status: 200, ok: true, body: null, json: async () => {
      if (!url.endsWith('/releases/latest')) return { builtAt: sampleAt, sha256: hash };
      const page = release(sampleTag, [
        { name: sampleFile, size: 3, updated_at: sampleAt },
        { name: sampleFile + '.build.json', size: 120, updated_at: sampleAt },
      ]);
      Object.assign(page.assets[0], { digest: 'sha256:' + 'a'.repeat(64) });
      return page;
    },
  }), sampleOptions);
  try {
    const bad = await checker.check();
    assert.ok(!bad.ok && bad.reason === 'shape' && bad.error.includes('摘要'));
    assert.equal((await checker.startDownload()).state, 'error');
    hash = 'invalid';
    const invalid = await checker.check({ force: true });
    assert.ok(!invalid.ok && invalid.reason === 'shape' && invalid.error.includes('摘要'));
    hash = 'A'.repeat(64);
    const good = await checker.check();
    assert.ok(good.ok && good.newer);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('停滞下载可重试，超出登记长度时停止写入，保留已有下载和同名临时文件', async () => {
  let attempts = 0;
  const { dir, checker } = fresh(async (url, init) => {
    if (url.endsWith('/releases/latest')) return { status: 200, ok: true, body: null, json: async () => samplePage(3) };
    attempts++;
    if (attempts === 1) {
      assert.ok(init?.signal);
      await new Promise<never>((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('停滞')), { once: true }));
    }
    return { status: 200, ok: true, json: async () => ({}), body: bytes([Buffer.from(attempts === 2 ? 'abcd' : 'abc')]) };
  }, { ...sampleOptions, idleTimeoutMs: 500 });
  try {
    const folder = path.join(dir, 'updates', 'public', sampleTag);
    const out = path.join(folder, sampleFile), prior = out + '.part';
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(out, 'old');
    fs.writeFileSync(prior, 'other');
    fs.utimesSync(prior, 1_600_000_000, 1_600_000_000);
    const original = fileIdentity(out), partial = fileIdentity(prior);
    const timed = await completedDownload(checker);
    assert.ok(timed.state === 'error' && timed.error?.includes('网络'));
    const overflow = await completedDownload(checker);
    assert.ok(overflow.state === 'error' && overflow.error?.includes('字节数'));
    assert.deepEqual(fileIdentity(out), original);
    assert.deepEqual(fileIdentity(prior), partial);
    assert.equal((await completedDownload(checker)).state, 'done');
    const saved = fileIdentity(out);
    assert.notDeepEqual(saved, original);
    assert.deepEqual(fileIdentity(prior), partial);
    assert.equal((await completedDownload(checker)).state, 'done');
    assert.equal(attempts, 3, '新文件可直接通过校验，无需再下载');
    assert.deepEqual(fileIdentity(out), saved);
    assert.deepEqual(fs.readdirSync(folder).sort(), [sampleFile, sampleFile + '.part']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('已有整套解压结果时中途切换失败，恢复原件并保留其他临时文件，重试只解压一次', async (t) => {
  const { zipDirectoryToChunks } = await import('../../src/core/zip.js');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-retry-src-'));
  const root = 'OwlAgent-升级包';
  const names = ['a.txt', 'b.txt', '一键升级.cmd'];
  let downloads = 0;
  const zip: Buffer[] = [];
  const { dir, checker } = fresh(async (url) => {
    if (url.endsWith('/releases/latest')) {
      const page = release(sampleTag, [{ name: 'OwlAgent-public-upgrade.zip', size: Buffer.concat(zip).length, digest: digestOf(Buffer.concat(zip)), updated_at: sampleAt }]);
      return { status: 200, ok: true, json: async () => page, body: null };
    }
    downloads++;
    return { status: 200, ok: true, json: async () => ({}), body: bytes(zip) };
  }, { freeBytes: () => 1024 ** 3 });
  try {
    const out = path.join(dir, 'updates', 'public', sampleTag, root);
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(path.join(src, root));
    for (const name of names) {
      fs.writeFileSync(path.join(src, root, name), 'new-' + name);
      fs.writeFileSync(path.join(out, name), 'old-' + name);
      fs.writeFileSync(path.join(out, name + '.part'), 'other');
    }
    const main = () => names.map(n => fileIdentity(path.join(out, n)));
    const other = () => names.map(n => fileIdentity(path.join(out, n + '.part')));
    const original = main(), partials = other();
    await zipDirectoryToChunks(src, buf => { zip.push(Buffer.from(buf)); });
    let placed = 0;
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (a: fs.PathLike, b: fs.PathLike) => {
      if (String(a).endsWith('.part') && path.dirname(String(b)) === out && ++placed === 2) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      rename(a, b);
    });
    const first = await completedDownload(checker);
    fault.mock.restore();
    assert.equal(placed, 2);
    assert.equal(first.launcher, undefined);
    assert.deepEqual(main(), original, '原文件均已恢复，修改时间不变');
    assert.deepEqual(other(), partials);
    const second = await completedDownload(checker);
    assert.equal(second.launcher, path.join(out, '一键升级.cmd'));
    assert.equal(downloads, 1);
    assert.equal(fs.readdirSync(out).length, names.length * 2);
    const saved = main();
    assert.deepEqual(other(), partials);
    for (let i = 0; i < names.length; i++) assert.notDeepEqual(saved[i], original[i]);
    assert.equal((await completedDownload(checker)).launcher, second.launcher);
    assert.deepEqual(main(), saved, '逐个文件核对长度和 CRC 后没有重复解压');
    assert.equal(downloads, 1);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('从旧配置迁移时忘记凭据和旧检查结果，发布页、构建记录和安装包均匿名访问', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-update-migration-'));
  const legacy = path.join(dir, 'update-settings.json');
  const oldDir = path.join(dir, 'updates', sampleTag);
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl: UpdateFetch = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    if (url.endsWith('/releases/latest')) return { status: 200, ok: true, body: null, json: async () => release(sampleTag, [
      { name: 'OwlAgent-linux-arm64.tar.gz', size: 3, updated_at: sampleAt },
      { name: sampleFile, size: 3, updated_at: sampleAt },
      { name: sampleFile + '.build.json', size: 100, updated_at: sampleAt },
    ]) };
    if (url.endsWith('/2')) return { status: 200, ok: true, body: null, json: async () => ({ builtAt: sampleAt, sha256: digestOf('abc').slice(7) }) };
    return { status: 200, ok: true, body: bytes([Buffer.from('abc')]), json: async () => ({}) };
  };
  try {
    fs.mkdirSync(oldDir, { recursive: true });
    const old = path.join(oldDir, sampleFile);
    fs.writeFileSync(old, 'old');
    const original = fileIdentity(old);
    fs.writeFileSync(legacy, JSON.stringify({
      tokenEncrypted: 'sealed-before-migration', automatic: true, checkedFor: sampleFile, notifiedTag: sampleTag,
      lastResult: { ok: true, latestTag: 'stale', checkedAt: Date.now() },
      downloaded: { asset: sampleFile }, cachedArchive: { asset: sampleFile },
    }));
    const options = { ...sampleOptions, fetchImpl, repo: 'x/y' };
    const checker = new UpdateChecker(dir, options);
    assert.equal(checker.lastResult(), undefined);
    assert.equal(checker.settings().automatic, false);
    assert.equal(await checker.patrol(), false);
    assert.equal(calls.length, 0, '启动和默认巡检均不访问网络');
    assert.deepEqual(JSON.parse(fs.readFileSync(legacy, 'utf8')), { source: 'public:x/y' });
    const downloaded = await completedDownload(checker);
    assert.equal(downloaded.state, 'done', downloaded.error);
    assert.equal(downloaded.file, path.join(dir, 'updates', 'public', sampleTag, sampleFile));
    assert.deepEqual(fileIdentity(old), original, '旧下载的文件、长度与写入时间保持不变');
    assert.deepEqual(calls.map(({ url }) => url.split('/').at(-1)), ['latest', '2', '1']);
    for (const call of calls) {
      assert.ok(call.url.startsWith('https://api.github.com/repos/x/y/releases/'));
      assert.deepEqual(Object.keys(call.headers).sort(), ['Accept', 'User-Agent', 'X-GitHub-Api-Version']);
      assert.doesNotMatch(JSON.stringify(call), /sealed-before-migration/i);
    }
    checker.setAutomatic(true);
    const restarted = new UpdateChecker(dir, options);
    assert.equal(restarted.settings().automatic, true);
    assert.ok(restarted.lastResult()?.ok);
    assert.equal((await completedDownload(restarted)).state, 'done');
    assert.equal(calls.length, 3, '重启已核对过的附件可复用');
    const replacement = new UpdateChecker(dir, { ...options, repo: 'other/project' });
    assert.equal(replacement.settings().automatic, false);
    assert.equal(replacement.lastResult(), undefined);
    assert.equal(replacement.settings().hasToken, false);
    assert.equal(await replacement.patrol(), false);
    assert.equal(calls.length, 3, '配置不能跨更新源触发自动检查');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('不会将旧包、其他仓库的附件或没有校验摘要的包提供给安装器', async () => {
  let page = release(sampleTag, [{ name: 'OwlAgent-linux-arm64.tar.gz', size: 3, updated_at: sampleAt }]);
  let unwanted = 0;
  const { dir, checker } = fresh(async url => {
    if (!url.endsWith('/releases/latest')) unwanted++;
    return { status: 200, ok: true, body: null, json: async () => page };
  }, sampleOptions);
  try {
    const old = await checker.check();
    assert.ok(old.ok && !old.pick && !old.newer && old.assets.length === 0);
    assert.equal((await checker.startDownload()).state, 'error');
    page = samplePage(3);
    page.assets[0].url = 'https://api.github.com/repos/another/project/releases/assets/1';
    const foreign = await checker.check({ force: true });
    assert.ok(foreign.ok && !foreign.pick && !foreign.newer);
    assert.equal((await checker.startDownload()).state, 'error');
    page = release(sampleTag, [{ name: sampleFile, size: 3, updated_at: sampleAt }]);
    const missing = await checker.check({ force: true });
    assert.ok(!missing.ok && missing.reason === 'shape' && missing.error.includes('SHA-256'));
    assert.equal((await checker.startDownload()).state, 'error');
    assert.equal(unwanted, 0);
    assert.equal(fs.existsSync(path.join(dir, 'updates')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS 两种芯片的桌面和云端模式只提供便携包手动升级指引，不自动下载便携包或磁盘映像', async () => {
  for (const [deployment, arch] of [
    ['desktop', 'arm64'], ['desktop', 'x64'], ['cloud', 'arm64'], ['cloud', 'x64'],
  ] as const) {
    let calls = 0;
    const { dir, checker } = fresh(async () => {
      calls++;
      const names = [
        'OwlAgent-public-macos-arm64.tar.gz', 'OwlAgent-public-macos-x64.tar.gz',
        'OwlAgent-public-macos-arm64.tar.gz.build.json', 'OwlAgent-public-macos-x64.tar.gz.build.json',
        'OwlAgent-macos-arm64.dmg', 'OwlAgent-public-macos-arm64.dmg', 'OwlAgent-public-macos-x64.dmg',
        'OwlAgent-public-upgrade.zip',
      ];
      return { status: 200, ok: true, body: null, json: async () => release(sampleTag,
        names.map(name => ({ name, size: 3, digest: digestOf('abc'), updated_at: sampleAt }))) };
    }, { platform: 'darwin', arch, deployment: () => deployment });
    try {
      checker.setAutomatic(true);
      const result = await checker.check();
      assert.ok(result.ok && !result.newer && !result.pick);
      assert.equal(await checker.patrol(), false);
      const status = await checker.startDownload();
      assert.ok(status.state === 'error' && /GitHub.*芯片.*macOS.*便携包.*手动升级/.test(status.error ?? ''));
      assert.equal(calls, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('关闭每日检查后不再读取构建记录、保存迟到的结果或继续发出提醒', async () => {
  let resume!: () => void;
  const paused = new Promise<void>(ok => { resume = ok; });
  let requests = 0;
  const { dir, checker } = fresh(async () => {
    requests++;
    await paused;
    return { status: 200, ok: true, body: null, json: async () => release(sampleTag, [
      { name: sampleFile, size: 3, digest: digestOf('abc'), updated_at: sampleAt },
      { name: sampleFile + '.build.json', size: 100, updated_at: sampleAt },
    ]) };
  }, sampleOptions);
  try {
    checker.setAutomatic(true);
    const pending = checker.patrol();
    assert.equal(requests, 1);
    checker.setAutomatic(false);
    resume();
    assert.equal(await pending, false);
    assert.equal(checker.lastResult(), undefined);
    assert.equal(await checker.patrol(), false);
    assert.equal(requests, 1);
  } finally {
    resume();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GitHub 暂时限流、没有公开发布和断网时，不会要求用户填写令牌', async () => {
  let code = 403;
  const { dir, checker } = fresh(async () => {
    if (!code) throw new Error('synthetic-proxy-message');
    return { status: code, ok: false, body: null, json: async () => ({}) };
  });
  try {
    for (const status of [401, 403, 404, 429, 500, 0]) {
      code = status;
      const r = await checker.check({ force: true });
      assert.ok(!r.ok);
      assert.doesNotMatch(r.error, /令牌|synthetic-proxy-message/);
      if (status === 403 || status === 429) assert.match(r.error, /限制/);
      if (status === 404) assert.match(r.error, /公开发布/);
      if (!status) assert.match(r.error, /网络.*代理/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
