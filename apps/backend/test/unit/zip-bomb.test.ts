/**
 * T104 单测：解压炸弹闸 + 流式解包（内存恒定）+ 两段式落位。
 *
 * 立场（铁律 0）：解压输出的上限**只跟条目自己声明的 uncompSize 走**——
 *  · 如实声明 1GB 的条目照旧能解出（能力一分不减，本文件用常跑的 8MB 版 + 可选的 1GB 版一起钉）；
 *  · 只有「声明 1KB 实际吐 1GB」这种谎报包才会在膨胀到声明值的瞬间被掐断。
 * 绝不允许出现「固定天花板」写死在代码里（测试 3 是这条的源码闸）。
 *
 * 大体量场景（1GB 解出 / 3GB 恢复）默认跳过，设 OWLAGENT_BIGZIP_TEST=1 才跑（需 ~10GB 空闲磁盘）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  readZipEntries,
  readZipEntriesFromFile,
  extractZipEntry,
  extractZipEntryToFile,
  applyZipToDirectory,
  zipDirectoryToChunks,
  maxArchiveBytes,
} from '../../src/core/zip.js';

const BIG = !!process.env.OWLAGENT_BIGZIP_TEST;
const ZIP_SRC = fs.readFileSync(new URL('../../src/core/zip.ts', import.meta.url), 'utf8');

interface FakeItem {
  name: string;
  /** 已经压好的字节（method=8）或原始字节（method=0）。 */
  payload: Buffer;
  method: number;
  /** 中央目录里声明的解压后长度——**可以谎报**（炸弹包就是靠这个骗解压器）。 */
  uncompSize: number;
  crc: number;
}

/** 手写 local header + central directory + EOCD，三个关键字段（method/uncompSize/crc）全可谎报。 */
function makeZipRaw(items: FakeItem[]): Buffer {
  const parts: Buffer[] = [];
  const central: Array<FakeItem & { off: number }> = [];
  let off = 0;
  for (const it of items) {
    const nb = Buffer.from(it.name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(it.method, 8);
    lh.writeUInt32LE(it.crc, 14);
    lh.writeUInt32LE(it.payload.length, 18);
    lh.writeUInt32LE(it.uncompSize, 22);
    lh.writeUInt16LE(nb.length, 26);
    lh.writeUInt16LE(0, 28);
    central.push({ ...it, off });
    parts.push(lh, nb, it.payload);
    off += 30 + nb.length + it.payload.length;
  }
  const cdStart = off;
  let cdBytes = 0;
  for (const e of central) {
    const nb = Buffer.from(e.name, 'utf8');
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt32LE(e.crc, 16);
    cd.writeUInt32LE(e.payload.length, 20);
    cd.writeUInt32LE(e.uncompSize, 24);
    cd.writeUInt16LE(nb.length, 28);
    cd.writeUInt32LE(e.off, 42);
    parts.push(cd, nb);
    cdBytes += 46 + nb.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length & 0xffff, 8);
  eocd.writeUInt16LE(central.length & 0xffff, 10);
  eocd.writeUInt32LE(cdBytes, 12);
  eocd.writeUInt32LE(cdStart, 16);
  parts.push(eocd);
  return Buffer.concat(parts);
}

/** 流式压出「n 字节零」的 deflateRaw 结果——不占 n 字节内存（1GB 也只用几 MB）。 */
async function deflateZeros(total: number): Promise<Buffer> {
  const CH = 4 * 1024 * 1024;
  const zero = Buffer.alloc(CH);
  let left = total;
  const src = new Readable({
    read() {
      if (left <= 0) { this.push(null); return; }
      const n = Math.min(CH, left);
      left -= n;
      this.push(n === CH ? zero : zero.subarray(0, n));
    },
  });
  const out: Buffer[] = [];
  const sink = new (await import('node:stream')).Writable({
    write(c: Buffer, _e, cb) { out.push(Buffer.from(c)); cb(); },
  });
  await pipeline(src, zlib.createDeflateRaw({ level: 9 }), sink);
  return Buffer.concat(out);
}

// ─────────────────────────── 1/2/3：膨胀上限「跟声明走、不设天花板」 ───────────────────────────

test('T104①：谎报 uncompSize 的解压炸弹包被拒（内存零增长·瞬时返回）', async () => {
  const comp = await deflateZeros(1024 * 1024 * 1024); // 1GB 零字节 → 约 1MB 压缩体
  assert.ok(comp.length < 8 * 1024 * 1024, `1GB 零字节应压到几 MB 以内（实际 ${comp.length}）`);
  const zip = makeZipRaw([{ name: 'models.json', payload: comp, method: 8, uncompSize: 1024, crc: 0 }]);
  const e = readZipEntries(zip)[0];
  assert.strictEqual(e.uncompSize, 1024, '中央目录里就是谎报的 1KB');
  if (global.gc) global.gc();
  const rss0 = process.memoryUsage().rss;
  const t0 = Date.now();
  assert.throws(() => extractZipEntry(zip, e), /声明长度与实际不符|炸弹包/, '谎报包必须被拒');
  const dt = Date.now() - t0;
  const drss = process.memoryUsage().rss - rss0;
  assert.ok(dt < 1000, `必须瞬时掐断（实际 ${dt}ms）`);
  assert.ok(drss < 100 * 1024 * 1024, `内存不得跟着涨（实际 ${Math.round(drss / 1024 / 1024)}MB）`);
});

test('T104②：如实声明多大就允许解出多大（铁律 0 反向闸·不设固定天花板）', async (t) => {
  // 常跑版：8MB 条目如实声明 → 照常解出、逐字节对得上
  const raw8 = crypto.randomBytes(8 * 1024 * 1024);
  const comp8 = zlib.deflateRawSync(raw8, { level: 1 });
  const zip8 = makeZipRaw([{ name: 'big.bin', payload: comp8, method: 8, uncompSize: raw8.length, crc: zlib.crc32(raw8) >>> 0 }]);
  const got8 = extractZipEntry(zip8, readZipEntries(zip8)[0]);
  assert.strictEqual(got8.length, raw8.length, '8MB 如实声明 → 原样解出');
  assert.ok(got8.equals(raw8), '解出内容逐字节一致');
  // 可选大版：1GB 如实声明 → 照旧解得出（证明「1GB 炸弹被拒」拒的是谎报、不是大小）
  if (!BIG) {
    t.diagnostic('1GB 如实声明版需 ~1.5GB 内存，设 OWLAGENT_BIGZIP_TEST=1 开启');
    return;
  }
  const n = 1024 * 1024 * 1024;
  const comp = await deflateZeros(n);
  let crc = 0;
  const CH = 4 * 1024 * 1024;
  const zero = Buffer.alloc(CH);
  for (let done = 0; done < n; done += CH) crc = zlib.crc32(done + CH <= n ? zero : zero.subarray(0, n - done), crc) >>> 0;
  const zip = makeZipRaw([{ name: 'huge.bin', payload: comp, method: 8, uncompSize: n, crc }]);
  const got = extractZipEntry(zip, readZipEntries(zip)[0]);
  assert.strictEqual(got.length, n, '如实声明 1GB 必须照旧解得出（绝不许因为“大”就拒）');
});

test('T104③：源码闸——解压上限只准跟条目声明走，绝不许写死数字', () => {
  assert.match(ZIP_SRC, /maxOutputLength:\s*Math\.max\(1,\s*e\.uncompSize\)/, 'extractZipEntry 的膨胀上限必须＝条目声明的 uncompSize');
  assert.ok(!/maxOutputLength:\s*\d/.test(ZIP_SRC), '绝不许把解压上限写成固定数字（铁律 0：不加不可调的天花板）');
  // 归档体积上限同理：必须可配，不能写死
  assert.match(ZIP_SRC, /OWLAGENT_MAX_ARCHIVE/, '归档体积上限必须可用 OWLAGENT_MAX_ARCHIVE 上调');
  const saved = process.env.OWLAGENT_MAX_ARCHIVE;
  try {
    delete process.env.OWLAGENT_MAX_ARCHIVE;
    const def = maxArchiveBytes();
    assert.ok(def > 3.5 * 1024 * 1024 * 1024, '缺省与 zip32 的 4GB 天花板同口径');
    process.env.OWLAGENT_MAX_ARCHIVE = String(64 * 1024 * 1024 * 1024);
    assert.strictEqual(maxArchiveBytes(), 64 * 1024 * 1024 * 1024, '环境变量能把上限调大（原本写死的硬顶变可调）');
    process.env.OWLAGENT_MAX_ARCHIVE = '不是数字';
    assert.strictEqual(maxArchiveBytes(), def, '配错值时回落缺省，绝不把上限意外清零');
  } finally {
    if (saved === undefined) delete process.env.OWLAGENT_MAX_ARCHIVE; else process.env.OWLAGENT_MAX_ARCHIVE = saved;
  }
});

// ─────────────────────────── 4：流式版同样挡炸弹，且不留半截文件 ───────────────────────────

test('T104④：流式解包同样挡谎报炸弹，半截文件必被删干净', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipbomb-'));
  try {
    const comp = await deflateZeros(256 * 1024 * 1024);
    const zip = makeZipRaw([{ name: 'models.json', payload: comp, method: 8, uncompSize: 1024, crc: 0 }]);
    const zipPath = path.join(dir, 'bomb.zip');
    fs.writeFileSync(zipPath, zip);
    // 文件句柄版只读几十 KB 元数据就能列出条目（整包绝不驻内存）
    const es = readZipEntriesFromFile(zipPath);
    assert.strictEqual(es.length, 1);
    assert.strictEqual(es[0].name, 'models.json');
    const dest = path.join(dir, 'out', 'models.json');
    if (global.gc) global.gc();
    const rss0 = process.memoryUsage().rss;
    await assert.rejects(() => extractZipEntryToFile(zipPath, es[0], dest), /声明长度与实际不符|炸弹包/, '流式版也必须掐断谎报包');
    assert.ok(process.memoryUsage().rss - rss0 < 100 * 1024 * 1024, '流式版内存恒定（掐断时也不许堆积）');
    assert.ok(!fs.existsSync(dest), '半截文件必须删干净（绝不留半成品）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────────────── 5：坏 CRC → 零改动 + 暂存目录已清 ───────────────────────────

test('T104⑤：坏 CRC 的包 → 目标目录零改动、暂存目录清干净', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipcrc-'));
  const hold = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipcrc-pkg-'));
  try {
    fs.writeFileSync(path.join(root, 'models.json'), '原始模型');
    fs.mkdirSync(path.join(root, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(root, 'memory', 'store.json'), '原始记忆');
    const chunks: Buffer[] = [];
    await zipDirectoryToChunks(root, (b) => { chunks.push(b); });
    const zip = Buffer.concat(chunks);
    // 改坏 models.json **数据区**一个字节（改包尾无效——目录里有无关字段，翻个字节包依然合法）
    const ent = readZipEntries(zip).find((e) => e.name === 'models.json')!;
    zip[ent.dataStart + 1] ^= 0xff;
    const zipPath = path.join(hold, 'torn.zip');
    fs.writeFileSync(zipPath, zip);
    // 盘上先改坏，确认失败后**没有**被恢复成原样（＝真·零改动）
    fs.writeFileSync(path.join(root, 'models.json'), '被改坏');
    fs.writeFileSync(path.join(root, 'memory', 'store.json'), '被改坏');
    await assert.rejects(() => applyZipToDirectory(zipPath, root), /校验不过|损坏|炸弹包/, '坏 CRC 必须中止');
    assert.strictEqual(fs.readFileSync(path.join(root, 'models.json'), 'utf8'), '被改坏', 'models.json 一字未动');
    assert.strictEqual(fs.readFileSync(path.join(root, 'memory', 'store.json'), 'utf8'), '被改坏', 'memory/store.json 一字未动');
    assert.deepStrictEqual(fs.readdirSync(root).filter((n) => n.startsWith('_restore-staging')), [], '暂存目录已清干净');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(hold, { recursive: true, force: true });
  }
});

// ─────────────────────────── 6：大包流式恢复内存恒定 + 逐字节一致 ───────────────────────────

test('T104⑥：大包按路径恢复时内存恒定，落位文件逐字节一致', async () => {
  const SIZE = BIG ? 3 * 1024 * 1024 * 1024 : 200 * 1024 * 1024; // 常跑 200MB；3GB 版需 OWLAGENT_BIGZIP_TEST=1 + ~10GB 磁盘
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipbig-src-'));
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipbig-dst-'));
  const hold = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipbig-pkg-'));
  try {
    fs.writeFileSync(path.join(src, 'models.json'), '{"anchor":true}');
    fs.mkdirSync(path.join(src, 'knowledge'), { recursive: true });
    const bigFile = path.join(src, 'knowledge', 'big.bin');
    const sha = crypto.createHash('sha256');
    const fd = fs.openSync(bigFile, 'w');
    try {
      const CH = 4 * 1024 * 1024;
      const buf = Buffer.alloc(CH);
      for (let done = 0, i = 0; done < SIZE; done += CH, i++) {
        buf.fill(i & 0xff);
        buf.writeUInt32LE(i, 0); // 每块带块号，防「全一样」掩盖错位
        const n = Math.min(CH, SIZE - done);
        const part = n === CH ? buf : buf.subarray(0, n);
        sha.update(part);
        fs.writeSync(fd, part, 0, n);
      }
    } finally {
      fs.closeSync(fd);
    }
    const srcSha = sha.digest('hex');
    // 打包也走边打边落盘（不整份驻内存）
    const zipPath = path.join(hold, 'big.zip');
    const zfd = fs.openSync(zipPath, 'w');
    try {
      await zipDirectoryToChunks(src, (b) => {
        let o = 0;
        while (o < b.length) o += fs.writeSync(zfd, b, o, b.length - o);
      });
    } finally {
      fs.closeSync(zfd);
    }
    assert.ok(fs.statSync(zipPath).size > SIZE, '包里确实带着大条目（STORED 直存）');
    // 恢复：全程采样 RSS 峰值
    if (global.gc) global.gc();
    const rss0 = process.memoryUsage().rss;
    let peak = rss0;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
    let r: { applied: number };
    try {
      r = await applyZipToDirectory(zipPath, dst);
    } finally {
      clearInterval(sampler);
    }
    peak = Math.max(peak, process.memoryUsage().rss);
    assert.strictEqual(r.applied, 2, 'models.json + knowledge/big.bin 都落位了');
    const limit = BIG ? 500 * 1024 * 1024 : 100 * 1024 * 1024;
    assert.ok(peak - rss0 < limit, `恢复期间内存必须恒定（峰值增量 ${Math.round((peak - rss0) / 1024 / 1024)}MB，上限 ${Math.round(limit / 1024 / 1024)}MB）——整包驻内存会当场爆表`);
    // 逐字节一致
    const outSha = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(path.join(dst, 'knowledge', 'big.bin')), new (await import('node:stream')).Writable({
      write(c: Buffer, _e, cb) { outSha.update(c); cb(); },
    }));
    assert.strictEqual(outSha.digest('hex'), srcSha, '大条目落位后 sha256 与源一致（一个字节都不许错）');
    assert.deepStrictEqual(fs.readdirSync(dst).filter((n) => n.startsWith('_restore-staging')), [], '暂存目录已清干净');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.rmSync(hold, { recursive: true, force: true });
  }
});

// ─────────────────────────── 7：Buffer 版与路径版结果全等（两条入参都留着） ───────────────────────────

test('T104⑦：applyZipToDirectory 传 Buffer 与传路径结果完全一致（既有签名零回归）', async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipeq-src-'));
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipeq-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipeq-b-'));
  const hold = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-zipeq-pkg-'));
  try {
    fs.writeFileSync(path.join(src, 'models.json'), JSON.stringify({ users: { admin: { mark: '原始' } } }));
    fs.mkdirSync(path.join(src, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(src, 'memory', 'store.json'), '记忆内容');
    fs.mkdirSync(path.join(src, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(src, 'knowledge.json'), '知识内容');
    const chunks: Buffer[] = [];
    await zipDirectoryToChunks(src, (b2) => { chunks.push(b2); });
    const zip = Buffer.concat(chunks);
    const zipPath = path.join(hold, 'ok.zip');
    fs.writeFileSync(zipPath, zip);
    const rBuf = await applyZipToDirectory(zip, a);
    const rPath = await applyZipToDirectory(zipPath, b);
    assert.strictEqual(rPath.applied, rBuf.applied, 'applied 相等');
    assert.deepStrictEqual(rPath.names.slice().sort(), rBuf.names.slice().sort(), 'names 相等');
    assert.deepStrictEqual(rPath.skipped.slice().sort(), rBuf.skipped.slice().sort(), 'skipped 相等');
    for (const n of rBuf.names) {
      const rel = n.split('/');
      assert.ok(fs.readFileSync(path.join(b, ...rel)).equals(fs.readFileSync(path.join(a, ...rel))), `${n} 两条入参落地逐字节一致`);
    }
    assert.deepStrictEqual(fs.readdirSync(a).filter((n) => n.startsWith('_restore-staging')), [], 'Buffer 版也清干净暂存目录');
    assert.deepStrictEqual(fs.readdirSync(b).filter((n) => n.startsWith('_restore-staging')), [], '路径版也清干净暂存目录');
  } finally {
    for (const d of [src, a, b, hold]) fs.rmSync(d, { recursive: true, force: true });
  }
});
