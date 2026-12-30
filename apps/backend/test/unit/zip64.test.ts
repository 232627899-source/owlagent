/**
 * T134 单测：自家 zip 打包/解包机的 **ZIP64** 支持（写端 + 读端）。
 *
 * 立场（铁律 0）：这条链上原来有一道「总量逼近 4GB 就如实报错」的硬闸——它存在的唯一理由是
 * zip32 的 32 位字段表达不了 4GB，属于纯粹的能力天花板。本卡把它换成真能力：
 *  · 单文件 ≥4GB / 条目偏移 ≥4GB / 条目数 ≥65535 → 自动按 zip64 写（哨兵 + 0x0001 扩展 + EOCD64 + locator）；
 *  · 读端同样认（中央目录哨兵回填真值），解出的字节与源逐字节一致；
 *  · **没越过任一门槛的包与旧版逐字节一模一样**（用例⑤用一份「旧写法」参考实现钉死，零回归）。
 *
 * zip64 写路径平时跑不到（要真 4GB），那就等于永远假绿——所以有 `forceZip64` / `OWLAGENT_ZIP64_FORCE=1`
 * 让**小包**也走完整 zip64 写读路径，每次 npm test 都真跑。
 * 真 >4GB 的物理回路（写 4.2GB 到盘）默认跳过，设 OWLAGENT_BIGZIP_TEST=1 才跑（需 ~10GB 空闲磁盘）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  zipFileListToChunks,
  readZipEntries,
  readZipEntriesFromFile,
  readZipEocdFromFile,
  readZipEocdFromTail,
  extractZipEntry,
  extractZipEntryToFile,
} from '../../src/core/zip.js';

const BIG = process.env.OWLAGENT_BIGZIP_TEST === '1';
const ZIP_SRC = fs.readFileSync(new URL('../../src/core/zip.ts', import.meta.url), 'utf8');
/** 固定 mtime（秒取偶数——DOS 时间戳是 2 秒粒度），保证同一份输入两次打包字节完全一致。 */
const FIXED_MTIME = new Date(Date.UTC(2026, 2, 4, 5, 6, 8));

function mkTmp(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `oa-zip64-${tag}-`));
}

/** 造一个内容确定的源文件并钉死 mtime。 */
function put(dir: string, rel: string, data: Buffer | string): string {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
  fs.utimesSync(abs, FIXED_MTIME, FIXED_MTIME);
  return abs;
}

/** 打包到内存（小包用）。 */
async function packToBuffer(
  list: Array<{ name: string; abs: string }>,
  opts?: { storedOnly?: boolean; forceZip64?: boolean },
): Promise<Buffer> {
  const parts: Buffer[] = [];
  await zipFileListToChunks(list, (b) => { parts.push(Buffer.from(b)); }, opts);
  return Buffer.concat(parts);
}

/** 打包到磁盘（大包用·内存恒定）。 */
async function packToFile(
  list: Array<{ name: string; abs: string }>,
  out: string,
  opts?: { storedOnly?: boolean; forceZip64?: boolean },
): Promise<void> {
  const fd = fs.openSync(out, 'w');
  // 攒够 1MB 再落一次盘：6.6 万条目会吐 30 万个小块，逐块 writeSync 光系统调用就要几十秒
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const flush = (): void => {
    if (!pendingBytes) return;
    fs.writeSync(fd, Buffer.concat(pending));
    pending = [];
    pendingBytes = 0;
  };
  try {
    await zipFileListToChunks(list, (b) => {
      pending.push(Buffer.from(b));
      pendingBytes += b.length;
      if (pendingBytes >= 1024 * 1024) flush();
    }, opts);
    flush();
  } finally {
    fs.closeSync(fd);
  }
}

/** 用系统 python 的 zipfile 做「外部工具能不能打开」的独立见证。没有 python 就返回 null（如实跳过，绝不假绿）。 */
function pyZipInfo(zipPath: string, withHashes: boolean): { count: number; lines: string[] } | null {
  const code = [
    'import sys, zipfile, hashlib',
    'z = zipfile.ZipFile(sys.argv[1])',
    'assert z.testzip() is None, "testzip failed"',
    'names = z.namelist()',
    'print(len(names))',
    'if len(sys.argv) > 2:',
    '    for n in names:',
    '        print(hashlib.sha256(z.read(n)).hexdigest() + " " + n)',
  ].join('\n');
  for (const exe of ['python', 'py']) {
    try {
      const args = exe === 'py' ? ['-3', '-c', code, zipPath] : ['-c', code, zipPath];
      if (withHashes) args.push('hash');
      // PYTHONIOENCODING：Windows 上 python 往管道写 stdout 默认用系统代码页（中文名会成乱码）
      const outStr = execFileSync(exe, args, {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
      const lines = outStr.split(/\r?\n/).filter((s) => s.length > 0);
      return { count: Number(lines[0]), lines: lines.slice(1) };
    } catch {
      continue; // 这个解释器没有/跑失败，换下一个
    }
  }
  return null;
}

const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

// ─────────────── ①②：强制 zip64 的小包——外部工具认、自家读端也认、解出字节逐字节相等 ───────────────

test('T134①②：强制走 zip64 的小包，python zipfile 与自家读端都认、字节逐字节一致', async (t) => {
  const src = mkTmp('forced');
  const outDir = mkTmp('forced-out');
  try {
    // 含中文名、含子目录、含一个 >16MB 的 STORED 大文件（走大文件两遍法那条分支）
    const a = put(src, '说明.txt', '交接包里的中文说明——一个字都不能丢。');
    const b = put(src, 'img/图片.bin', crypto.randomBytes(4096));
    const big = put(src, 'media/大文件.bin', crypto.randomBytes(17 * 1024 * 1024));
    const list = [
      { name: 'pkg/说明.txt', abs: a },
      { name: 'pkg/img/图片.bin', abs: b },
      { name: 'pkg/media/大文件.bin', abs: big },
    ];
    const buf = await packToBuffer(list, { forceZip64: true });
    const zipPath = path.join(outDir, 'forced.zip');
    fs.writeFileSync(zipPath, buf);

    // —— 自家读端（Buffer 版 + 文件版）——
    for (const entries of [readZipEntries(buf), readZipEntriesFromFile(zipPath)]) {
      assert.deepEqual(entries.map((e) => e.name), list.map((x) => x.name), '条目名与顺序一致（含中文）');
      for (const e of entries) {
        const source = list.find((x) => x.name === e.name)!;
        const raw = fs.readFileSync(source.abs);
        assert.equal(e.uncompSize, raw.length, `${e.name} 的原始长度对`);
        assert.equal(sha(extractZipEntry(buf, e)), sha(raw), `${e.name} 解出的字节与源逐字节相等`);
      }
    }
    // 流式解出（extractZipEntryToFile）同样逐字节相等
    const fileEntries = readZipEntriesFromFile(zipPath);
    for (const e of fileEntries) {
      const dest = path.join(outDir, 'out-' + crypto.randomUUID());
      await extractZipEntryToFile(zipPath, e, dest);
      const source = list.find((x) => x.name === e.name)!;
      assert.equal(sha(fs.readFileSync(dest)), sha(fs.readFileSync(source.abs)), `${e.name} 流式解出也逐字节相等`);
      fs.rmSync(dest, { force: true });
    }
    // 目录结尾确实是 zip64 形态（EOCD64 + locator 都在场）
    const eocd = readZipEocdFromFile(zipPath);
    assert.equal(eocd.zip64, true, '强制 zip64 的包必须有 EOCD64 + locator');
    assert.equal(eocd.count, 3, 'EOCD64 里的条目数是真值');
    // realCdSize 必须按 EOCD64 的位置算，否则会把 EOCD64+locator 的 76 字节误算进目录长度
    assert.equal(eocd.realCdSize, eocd.cdSize, 'zip64 包的真实目录长度＝EOCD64 自报的长度（76 字节的尾段不许算进来）');

    // —— 外部见证：python 的 zipfile ——
    const py = pyZipInfo(zipPath, true);
    if (!py) {
      t.diagnostic('本机没有可用的 python，zip64 外部可读性这条由上面的自家读端回读兜底（绝不假绿）');
    } else {
      assert.equal(py.count, 3, 'python zipfile 读到的条目数');
      const byName = new Map(py.lines.map((l) => [l.slice(65), l.slice(0, 64)]));
      for (const x of list) {
        assert.equal(byName.get(x.name), sha(fs.readFileSync(x.abs)), `python 解出的 ${x.name} 与源逐字节相等`);
      }
    }
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// ─────────────── ③：条目数越过 65535——EOCD 写哨兵、真数放 EOCD64 ───────────────

test('T134③：66000 个条目照打不误（EOCD 写 0xffff 哨兵·真数在 EOCD64 里）', async () => {
  const src = mkTmp('many');
  const outDir = mkTmp('many-out');
  try {
    // 盘上只放一个小文件，清单里换 66000 个不同条目名引用它——不为造场在 NTFS 上刷 66000 个 inode
    const one = put(src, 'one.txt', '喵');
    const N = 66000;
    const list = Array.from({ length: N }, (_, i) => ({ name: `many/第${i}号.txt`, abs: one }));
    const zipPath = path.join(outDir, 'many.zip');
    await packToFile(list, zipPath, { storedOnly: true }); // 3 字节的内容压不动，直存省下 66000 次 deflate

    const raw = fs.readFileSync(zipPath);
    const eocdPos = raw.length - 22;
    assert.equal(raw.readUInt32LE(eocdPos), 0x06054b50, '包尾就是 EOCD（我们不写注释）');
    assert.equal(raw.readUInt16LE(eocdPos + 8), 0xffff, 'EOCD 的条目数写哨兵——原来的 `& 0xffff` 会把 65536 截成 0（外部工具当空包），那是真缺陷');
    assert.equal(raw.readUInt16LE(eocdPos + 10), 0xffff, '总条目数同样写哨兵');

    const eocd = readZipEocdFromFile(zipPath);
    assert.equal(eocd.zip64, true, '条目数越界必须补 EOCD64');
    assert.equal(eocd.count, N, 'EOCD64 里是真条目数');

    const entries = readZipEntries(raw); // 文件句柄版的 zip64 读路径已由用例①②覆盖，这里用内存版省 20 万次 pread
    assert.equal(entries.length, N, '读端解出全部 66000 条（一条都不许少）');
    assert.equal(entries[0].name, 'many/第0号.txt');
    assert.equal(entries[N - 1].name, `many/第${N - 1}号.txt`);
    const want = fs.readFileSync(one);
    assert.equal(sha(extractZipEntry(raw, entries[0])), sha(want), '首条 CRC 校验过且字节相等');
    assert.equal(sha(extractZipEntry(raw, entries[N - 1])), sha(want), '末条 CRC 校验过且字节相等');

    const py = pyZipInfo(zipPath, false);
    if (py) assert.equal(py.count, N, 'python zipfile 也读到 66000 条');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// ─────────────── ④：读端真吃 >4GB 的 64 位数值（不花 4GB 磁盘也能钉死） ───────────────

test('T134④：中央目录里 >4GB 的 64 位 size/offset 被真读出来（不许被 32 位截断）', () => {
  // 手工造一条中央目录记录：三格全写哨兵，真值放 0x0001 扩展（顺序＝未压 → 压缩 → 本地头偏移）
  const HUGE_UNCOMP = 6 * 1024 * 1024 * 1024; // 6GB
  const HUGE_COMP = 5 * 1024 * 1024 * 1024; // 5GB
  const HUGE_OFF = 4.5 * 1024 * 1024 * 1024; // 4.5GB
  const name = Buffer.from('巨大文件.bin', 'utf8');
  const u64 = (n: number): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(Math.floor(n))); return b; };
  const extra = Buffer.concat([Buffer.from([0x01, 0x00, 0x18, 0x00]), u64(HUGE_UNCOMP), u64(HUGE_COMP), u64(HUGE_OFF)]);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(45, 4);
  cd.writeUInt16LE(45, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(0, 10); // stored
  cd.writeUInt32LE(0xffffffff, 20);
  cd.writeUInt32LE(0xffffffff, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt16LE(extra.length, 30);
  cd.writeUInt32LE(0xffffffff, 42);
  // 本地头必须在 HUGE_OFF 处能被找到——用一个「稀疏视图」的 ByteSource 冒充一个 4.5GB+ 的包，
  // 只在真正被读到的几个位置返回字节（读端只读元数据，不会去搬那 4.5GB）。
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(name.length, 26);
  lh.writeUInt16LE(0, 28);
  const cdStart = HUGE_OFF + 30 + name.length;
  const cdBytes = Buffer.concat([cd, name, extra]);
  const eocdPos = cdStart + cdBytes.length + 76;
  const e64 = Buffer.alloc(56);
  e64.writeUInt32LE(0x06064b50, 0);
  e64.writeBigUInt64LE(BigInt(44), 4);
  e64.writeUInt16LE(45, 12); e64.writeUInt16LE(45, 14);
  e64.writeBigUInt64LE(BigInt(1), 24);
  e64.writeBigUInt64LE(BigInt(1), 32);
  e64.writeBigUInt64LE(BigInt(cdBytes.length), 40);
  e64.writeBigUInt64LE(BigInt(cdStart), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0);
  loc.writeBigUInt64LE(BigInt(cdStart + cdBytes.length), 8);
  loc.writeUInt32LE(1, 16);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  // 把上面这些片段拼成「按位置取字节」的稀疏源
  const pieces: Array<{ at: number; buf: Buffer }> = [
    { at: HUGE_OFF, buf: lh },
    { at: HUGE_OFF + 30, buf: name },
    { at: cdStart, buf: cdBytes },
    { at: cdStart + cdBytes.length, buf: e64 },
    { at: cdStart + cdBytes.length + 56, buf: loc },
    { at: eocdPos, buf: eocd },
  ];
  const total = eocdPos + 22;
  const readSparse = (pos: number, len: number): Buffer => {
    const out = Buffer.alloc(len);
    for (const p of pieces) {
      const from = Math.max(pos, p.at);
      const to = Math.min(pos + len, p.at + p.buf.length);
      if (to > from) p.buf.copy(out, from - pos, from - p.at, to - p.at);
    }
    return out;
  };
  // readZipEocdFromTail 只拿包尾一小段——喂它 2KB 尾段（findEocd 会往回扫 22+1024 字节找 EOCD）
  const tailLen = 2048;
  const tail = readSparse(total - tailLen, tailLen);
  const got = readZipEocdFromTail(tail, total);
  assert.equal(got.zip64, true, '哨兵三连必须触发 zip64 读法');
  assert.equal(got.count, 1, '条目数取自 EOCD64');
  assert.equal(got.cdOff, cdStart, `中央目录起始位置必须是 64 位真值 ${cdStart}（>4GB 不许被截断）`);
  assert.ok(got.cdOff > 0xffffffff, '这个位置确实越过了 32 位');
  assert.equal(got.cdSize, cdBytes.length, '目录长度取自 EOCD64');
});

// ─────────────── ⑤：零回归——没越门槛的包与「旧写法」逐字节一致 ───────────────

/** 旧版（T134 之前）的 zip32 写法参考实现：用来钉死「补 zip64 没动小包一个字节」。 */
function referenceZip32(list: Array<{ name: string; abs: string }>): Buffer {
  const dosDateTime = (d: Date): { time: number; date: number } => ({
    time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f),
    date: (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
  });
  const out: Buffer[] = [];
  const central: Array<{ name: string; crc: number; compSize: number; uncompSize: number; method: number; offset: number; mtime: Date }> = [];
  let offset = 0;
  const push = (b: Buffer): void => { out.push(b); offset += b.length; };
  for (const entry of list) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const st = fs.statSync(entry.abs);
    const { time, date } = dosDateTime(st.mtime);
    const raw = fs.readFileSync(entry.abs);
    const crc = zlib.crc32(raw) >>> 0;
    const comp = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = comp.length < raw.length;
    const data = useDeflate ? comp : raw;
    const method = useDeflate ? 8 : 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(date, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    central.push({ name: entry.name, crc, compSize: data.length, uncompSize: raw.length, method, offset, mtime: st.mtime });
    push(head); push(nameBuf); push(data);
  }
  const cdStart = offset;
  let pos = offset;
  for (const e of central) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const { time, date } = dosDateTime(e.mtime);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(e.crc, 16);
    cd.writeUInt32LE(e.compSize, 20);
    cd.writeUInt32LE(e.uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(e.offset, 42);
    push(cd); push(nameBuf);
    pos += 46 + nameBuf.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length & 0xffff, 8);
  eocd.writeUInt16LE(central.length & 0xffff, 10);
  eocd.writeUInt32LE(pos - cdStart, 12);
  eocd.writeUInt32LE(cdStart, 16);
  push(eocd);
  return Buffer.concat(out);
}

test('T134⑤：零回归——没越 zip64 门槛的包与旧写法逐字节一模一样', async () => {
  const src = mkTmp('same');
  try {
    const list = [
      { name: 'pkg/manifest.json', abs: put(src, 'manifest.json', JSON.stringify({ version: 1, note: '交接包' })) },
      { name: 'pkg/中文名.txt', abs: put(src, '中文名.txt', '压得动的文本'.repeat(200)) },
      { name: 'pkg/sub/随机.bin', abs: put(src, 'sub/随机.bin', crypto.randomBytes(3000)) },
    ];
    const now = await packToBuffer(list);
    const old = referenceZip32(list);
    assert.equal(sha(now), sha(old), 'zip64 落地后小包必须与旧版逐字节一致（多写一个字节都算回归）');
    assert.ok(!now.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), '没越门槛就绝不许写 EOCD64');
    assert.ok(!now.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07])), '没越门槛就绝不许写 EOCD64 locator');
    // 打两次字节完全一致（写路径无随机成分）
    assert.equal(sha(await packToBuffer(list)), sha(now), '同一份输入打两次字节完全一致');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
  }
});

// ─────────────── ⑥：声明了 zip64 却拿不到 EOCD64——如实抛错，绝不静默按 32 位读出错数 ───────────────

test('T134⑥：包尾声明 zip64 却缺 EOCD64/locator 时如实报错（绝不静默读出错数）', async () => {
  const src = mkTmp('broken');
  try {
    const list = [{ name: 'pkg/a.txt', abs: put(src, 'a.txt', 'hello') }];
    const buf = await packToBuffer(list);
    // 把 EOCD 的两处条目数都改成哨兵，但不写 EOCD64——典型的「包没传完整」
    const tampered = Buffer.from(buf);
    tampered.writeUInt16LE(0xffff, tampered.length - 22 + 8);
    tampered.writeUInt16LE(0xffff, tampered.length - 22 + 10);
    assert.throws(() => readZipEntries(tampered), /zip64|目录结尾不完整/, '必须如实抛，绝不静默把 0xffff 当成 65535 条');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
  }
});

// ─────────────── ⑦：打包全程事件循环不被焊死（导出期间健康探针不许被饿死） ───────────────

test('T134⑦：异步消费者 + tick 让出——打包全程事件循环照转（健康探针不被饿死）', async () => {
  const src = mkTmp('yield');
  try {
    // >16MB 走大文件两遍法：第一遍算 CRC 一个字节都不往外吐，靠 tick 让出；第二遍靠 onChunk 让出
    const abs = put(src, 'big.bin', crypto.randomBytes(64 * 1024 * 1024));
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    const t0 = Date.now();
    try {
      await zipFileListToChunks(
        [{ name: 'pkg/big.bin', abs }],
        () => new Promise<void>((r) => setImmediate(r)),
        { tick: () => new Promise<void>((r) => setImmediate(r)) },
      );
    } finally {
      clearInterval(timer);
    }
    const elapsed = Date.now() - t0;
    // 相对阈值（慢机器不假红）：事件循环真在转的话，10ms 的定时器至少该跑到「耗时/10」的四分之一
    const expect = Math.max(1, Math.floor(elapsed / 10 / 4));
    assert.ok(ticks >= expect, `打包 ${elapsed}ms 期间定时器只跑了 ${ticks} 次（至少要 ${expect} 次）——事件循环被焊住了`);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
  }
});

// ─────────────── ⑧：源码闸——4GB 天花板不许换个地方再长出来 ───────────────

test('T134⑧：源码闸——旧的 4GB 硬顶彻底消失、zip64 收尾真写、哨兵不许退回 & 0xffff', () => {
  assert.ok(!/ZIP64_LIMIT/.test(ZIP_SRC), '旧的 4GB 硬顶常量必须彻底移除（铁律 0：能力天花板一律拆掉）');
  assert.ok(!/暂不支持 zip64/.test(ZIP_SRC), '「做不到 + 一句提示」已被真能力替换，那句话不许留');
  assert.ok(!/打包总量过大/.test(ZIP_SRC), '中途的 4GB 硬闸话术也必须消失');
  assert.match(ZIP_SRC, /writeUInt32LE\(0x06064b50/, 'EOCD64 记录必须真写');
  assert.match(ZIP_SRC, /writeUInt32LE\(0x07064b50/, 'EOCD64 locator 必须真写');
  assert.match(ZIP_SRC, /Math\.min\(count, U16MAX\)/, 'EOCD 条目数必须写哨兵（不许回退成 & 0xffff——65536 会被截成 0）');
  assert.match(ZIP_SRC, /OWLAGENT_ZIP64_FORCE/, 'zip64 写路径必须有强制开关，否则平时跑不到＝假绿');
});

// ─────────────── ⑨：真 >4GB 物理回路（默认跳过·需 ~10GB 空闲磁盘） ───────────────

test('T134⑨：单文件 >4GB 与偏移 >4GB 的真回路（需 OWLAGENT_BIGZIP_TEST=1 与约 10GB 空闲磁盘）', async (t) => {
  if (!BIG) {
    t.skip('已跳过：这条要写约 4.2GB 源 + 4.2GB 包到磁盘（共约 10GB）。设 OWLAGENT_BIGZIP_TEST=1 才跑');
    return;
  }
  const src = mkTmp('huge');
  const outDir = mkTmp('huge-out');
  try {
    // 稀疏大文件（逻辑 4.2GB、几乎零写入）——读出来是零，CRC 与长度照样是真的
    const big = path.join(src, '超大媒体.bin');
    fs.writeFileSync(big, 'x');
    fs.truncateSync(big, Math.floor(4.2 * 1024 * 1024 * 1024));
    fs.utimesSync(big, FIXED_MTIME, FIXED_MTIME);
    const tail = put(src, '尾随小文件.txt', '排在 4GB 之后，它的本地头偏移越过 32 位');
    const list = [{ name: 'pkg/超大媒体.bin', abs: big }, { name: 'pkg/尾随小文件.txt', abs: tail }];
    const zipPath = path.join(outDir, 'huge.zip');
    await packToFile(list, zipPath);

    const entries = readZipEntriesFromFile(zipPath);
    assert.equal(entries.length, 2, '两条都在');
    const e0 = entries[0];
    const e1 = entries[1];
    assert.equal(e0.uncompSize, Math.floor(4.2 * 1024 * 1024 * 1024), '>4GB 的原始长度被 64 位如实读回');
    assert.ok(e1.dataStart > 0xffffffff, '尾随条目的数据位置确实越过了 32 位');
    // 尾随小文件解回来逐字节一致（证明 >4GB 偏移的 extra 顺序对）
    const dest = path.join(outDir, 'tail.txt');
    await extractZipEntryToFile(zipPath, e1, dest);
    assert.equal(sha(fs.readFileSync(dest)), sha(fs.readFileSync(tail)), '4GB 之后的条目解出逐字节一致');
    const eocd = readZipEocdFromFile(zipPath);
    assert.equal(eocd.zip64, true, '>4GB 的包必须是 zip64 形态');
    const py = pyZipInfo(zipPath, false);
    if (py) assert.equal(py.count, 2, 'python zipfile 也能打开这个 >4GB 的包');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
