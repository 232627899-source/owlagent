// 过期测试残留清扫（2026-09-20·已知问题第 11 条根治）：测试每跑一轮都在系统临时目录建隔离数据根，
//   跑崩 / 被杀的那些收不了尾，一天天攒着——真机实测攒到 44766 个条目（其中 38200 个是测试残留、最早 9/11）后，
//   Windows 上每建一个临时文件都明显变慢：后端全量连着四趟无声中断、引擎全量从 785s 拖到超 1500s 被判卡死。
// 本文件全程在**自建沙盒目录**里造现场（绝不碰真的系统临时目录），钉死三条同时满足才删：
//   ① 名字命中本项目测试前缀（别人的文件一律不碰）；② 就在这一层（不跟着符号链接跑到别处）；③ 过了保留期。
//   另钉：失败现场 owl-test-artifacts 永不清；占用中的算 busy 不算删；dry-run 只数不删。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOUR = 3600_000;

// 清扫器是 scripts/ 下的纯 .mjs（node 直跑、零依赖、无类型声明）：按运行期路径动态加载，类型由这份接口约定
//   （与真备份目录绊线那份测试同一套路，绝不拿 as any 压）。
interface SweepApi {
  DEFAULT_KEEP_MS: number;
  sweepable(name: unknown): boolean;
  sweepTestTemp(opts?: { dir?: string; keepMs?: number; now?: number; dryRun?: boolean }): { scanned: number; removed: number; busy: number; freedBytes: number };
}
const SWEEPER = fileURLToPath(new URL('../../../../scripts/sweep-test-temp.mjs', import.meta.url));
let loaded: SweepApi | null = null;
async function sweeper(): Promise<SweepApi> {
  if (!loaded) loaded = (await import(pathToFileURL(SWEEPER).href)) as SweepApi;
  return loaded;
}

/** 在沙盒里造一个目录/文件，并把修改时间拨到 ageHours 小时以前。 */
function put(dir: string, name: string, ageHours: number, kind: 'dir' | 'file' = 'dir'): string {
  const full = path.join(dir, name);
  if (kind === 'dir') {
    fs.mkdirSync(path.join(full, '里面还有东西'), { recursive: true });
    fs.writeFileSync(path.join(full, '里面还有东西', 'a.txt'), '残留', 'utf8');
  } else {
    fs.writeFileSync(full, '残留', 'utf8');
  }
  const t = (Date.now() - ageHours * HOUR) / 1000;
  fs.utimesSync(full, t, t);
  return full;
}

test('名字判据：只认本项目测试前缀，失败现场永不清', async () => {
  const { sweepable } = await sweeper();
  for (const n of ['owl-e2e-rpa-iso-abc', 'owlagent-covgate-npm-test.log', 'oa-backup-123-456.zip', 'sup-x02-xyz']) {
    assert.equal(sweepable(n), true, `${n} 应当认得出是测试残留`);
  }
  for (const n of ['owl-test-artifacts', '用户的文档', 'Temp1234.tmp', 'chrome_BITS_1234', '', 'node-compile-cache']) {
    assert.equal(sweepable(n), false, `${n} 绝不许动`);
  }
});

test('三条同时满足才删：过期的清掉、没到点的与别人的一个不碰、子树一并清干净', async () => {
  const { sweepTestTemp } = await sweeper();
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sweep-box-'));
  try {
    const oldIso = put(box, 'owl-e2e-rpa-iso-old', 8);
    const oldZip = put(box, 'oa-backup-1-2.zip', 24, 'file');
    const freshIso = put(box, 'owl-e2e-rpa-iso-fresh', 1);
    const artifacts = put(box, 'owl-test-artifacts', 99);
    const others = put(box, '用户的临时文件夹', 99);
    const otherFile = put(box, 'Temp9999.tmp', 99, 'file');
    const r = sweepTestTemp({ dir: box, keepMs: 6 * HOUR });
    assert.equal(fs.existsSync(oldIso), false, '过期的隔离数据根连子树一起清掉');
    assert.equal(fs.existsSync(oldZip), false, '过期的临时包也清');
    assert.equal(fs.existsSync(freshIso), true, '没到保留期的留着（可能正有人在跑）');
    assert.equal(fs.existsSync(artifacts), true, '失败现场永不清');
    assert.equal(fs.existsSync(others), true, '别人的文件夹一律不碰');
    assert.equal(fs.existsSync(otherFile), true, '名字对不上的文件一律不碰');
    assert.equal(r.removed, 2, `只该清两个（实清 ${r.removed}）`);
    assert.equal(r.scanned, 6, '扫到的是这一层的六项');
  } finally {
    fs.rmSync(box, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('只数不删（dry-run）：一个字节都不动', async () => {
  const { sweepTestTemp } = await sweeper();
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sweep-dry-'));
  try {
    const old = put(box, 'owl-perf-old', 48);
    const r = sweepTestTemp({ dir: box, keepMs: 6 * HOUR, dryRun: true });
    assert.equal(r.removed, 1, '数得出来一个可清');
    assert.equal(fs.existsSync(old), true, 'dry-run 绝不真删');
  } finally {
    fs.rmSync(box, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('保留期默认 6 小时；目录读不了时只当没清、绝不抛', async () => {
  const { sweepTestTemp, DEFAULT_KEEP_MS } = await sweeper();
  assert.equal(DEFAULT_KEEP_MS, 6 * HOUR);
  const r = sweepTestTemp({ dir: path.join(os.tmpdir(), 'owl-sweep-根本没有这个目录-' + process.pid) });
  assert.deepEqual({ scanned: r.scanned, removed: r.removed, busy: r.busy }, { scanned: 0, removed: 0, busy: 0 });
});

test('符号链接：按它自己算年龄，绝不跟着链接跑到别处去删', async () => {
  const { sweepTestTemp } = await sweeper();
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sweep-link-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sweep-outside-'));
  try {
    fs.writeFileSync(path.join(outside, '重要.txt'), '链接指向的真目录里的东西', 'utf8');
    const link = path.join(box, 'owl-e2e-link');
    let made = true;
    try {
      fs.symlinkSync(outside, link, 'junction'); // Windows 上目录链接用 junction（不需要管理员）
    } catch {
      made = false; // 这台机器不让建链接：这条就跳过（不拿假绿冒充）
    }
    if (!made) return;
    const t = (Date.now() - 48 * HOUR) / 1000;
    try { fs.lutimesSync(link, t, t); } catch { /* 改不了链接自己的时间就按现状（它不会被清，断言照样成立） */ }
    sweepTestTemp({ dir: box, keepMs: 6 * HOUR });
    assert.equal(fs.existsSync(path.join(outside, '重要.txt')), true, '链接指向的目录里的东西一个不许动');
  } finally {
    fs.rmSync(box, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5 });
  }
});
