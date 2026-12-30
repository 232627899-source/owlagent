// 解包：zip、tar（gz / xz / zst）、deb。给 install-optional.mjs 用，只依赖 node 自带模块。
//
// 不直接调系统的 tar / unzip：精简版 Linux 常常没有 unzip；而且下载来的包要逐项核对路径，
// 「不许写到目标文件夹外面」「链接只能指到包内」「不许有设备文件」这几条得自己把关。
// xz 是唯一的例外：node 没有带 xz 解压，用系统的 xz，没有就用 Python 自带的 lzma。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const LINK = 0o120000;
const KIND = 0o170000;

// 必须用系统的 realpath：node 自己那一版把链接里的「..」按字面化简，「here → .」「up → here/..」这样绕两步就看不出已经到了外面。
const realPath = fs.realpathSync.native;

/** 把包里的一项安全地写进 root。同一个 Writer 负责一个目标文件夹，记住写过哪些路径。 */
/** 这个文件夹所在的盘是不是不分大小写：把路径的大小写反过来，看是不是同一个文件夹。 */
function ignoresCase(dir) {
  const flipped = dir.replace(/\p{L}/gu, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  try { return fs.statSync(flipped).ino === fs.statSync(dir).ino; } catch { return false; }
}

export class SafeWriter {
  constructor(root, { strip = 0, map = null } = {}) {
    fs.mkdirSync(root, { recursive: true });
    this.root = realPath(root);
    this.foldCase = ignoresCase(this.root);
    this.strip = strip;
    this.map = map; // (去掉前几层后的路径) → 要写到的路径；返回空表示这一项不要
    this.seen = new Map();
    this.files = 0;
    this.bytes = 0;
  }

  /** 包里的名字 → 目标路径；不要的返回 null，越界或重名的直接报错。 */
  resolve(name, isDir) {
    const clean = String(name).replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    if (!clean || clean === '.') return null;
    const parts = clean.split('/');
    if (clean.startsWith('/') || clean.includes('\0') || clean.includes('\\') || parts.some((part) => part === '..' || part === '.' || part === '')) {
      throw new Error(`安装包里有越界的路径，已停止：${name}`);
    }
    let rel = parts.slice(this.strip).join('/');
    if (rel && this.map) rel = this.map(rel, isDir) || '';
    if (!rel) return null;
    // 不分大小写的盘上（macOS 缺省就是），两个只差大小写的文件会互相覆盖，装出来的东西就不完整。
    // Linux 的盘分大小写，这样的两个文件是正常的，Python 带的 terminfo 里就有。
    const key = this.foldCase ? rel.normalize('NFC').toLowerCase() : rel;
    const before = this.seen.get(key);
    if (before && !(before.dir && isDir)) throw new Error(`安装包里有重复的路径，已停止：${rel}`);
    this.seen.set(key, { dir: isDir });
    return path.join(this.root, rel);
  }

  /** 建好文件夹。先看已有的那一段真实落在哪：包里先放一个链接、再经它写文件，光核对名字拦不住。 */
  folder(dir) {
    let known = dir;
    while (!fs.existsSync(known)) known = path.dirname(known);
    if (!this.inside(realPath(known))) throw new Error(`安装包想经链接写到外面，已停止：${dir}`);
    fs.mkdirSync(dir, { recursive: true });
  }

  inside(file) {
    return file === this.root || file.startsWith(this.root + path.sep);
  }

  dir(name) {
    const target = this.resolve(name, true);
    if (target) this.folder(target);
  }

  link(name, to) {
    const target = this.resolve(name, false);
    if (!target) return;
    const dest = path.resolve(path.dirname(target), to);
    const outside = () => { throw new Error(`安装包里的链接指到了包外，已停止：${name} → ${to}`); };
    if (path.isAbsolute(to) || !this.inside(dest)) outside();
    this.folder(path.dirname(target));
    fs.symlinkSync(to, target);
    if (fs.existsSync(target) && !this.inside(realPath(target))) { fs.rmSync(target); outside(); }
  }

  /** body 是 Buffer 的异步序列；size 对不上就报错。 */
  async file(name, mode, size, body) {
    const target = this.resolve(name, false);
    let written = 0;
    if (!target) {
      for await (const chunk of body) written += chunk.length;
    } else {
      this.folder(path.dirname(target));
      const out = await fs.promises.open(target, 'wx', mode & 0o111 ? 0o755 : 0o644);
      try {
        for await (const chunk of body) {
          await out.writeFile(chunk);
          written += chunk.length;
        }
      } finally {
        await out.close();
      }
      this.files += 1;
      this.bytes += written;
    }
    if (written !== size) throw new Error(`安装包不完整：${name} 应有 ${size} 字节，实际 ${written} 字节`);
  }
}

// ── 顺序读取 ────────────────────────────────────────────────────────────────

/** 从一串数据块里按需要的长度取。 */
class ByteReader {
  constructor(source) {
    this.source = source[Symbol.asyncIterator]();
    this.rest = Buffer.alloc(0);
  }

  async more() {
    const next = await this.source.next();
    if (next.done) return false;
    this.rest = this.rest.length ? Buffer.concat([this.rest, next.value]) : next.value;
    return true;
  }

  /** 取恰好 size 字节；正好在开头就没有数据了返回 null，读到一半断了报错。 */
  async take(size) {
    while (this.rest.length < size) {
      if (await this.more()) continue;
      if (!this.rest.length) return null;
      throw new Error('安装包在中途断了');
    }
    const out = this.rest.subarray(0, size);
    this.rest = this.rest.subarray(size);
    return out;
  }

  async* body(size) {
    let left = size;
    while (left > 0) {
      if (!this.rest.length && !(await this.more())) throw new Error('安装包在中途断了');
      const chunk = this.rest.subarray(0, left);
      this.rest = this.rest.subarray(chunk.length);
      left -= chunk.length;
      yield chunk;
    }
  }
}

// ── tar ─────────────────────────────────────────────────────────────────────

const text = (block, from, size) => {
  const part = block.subarray(from, from + size);
  const end = part.indexOf(0);
  return part.toString('utf8', 0, end < 0 ? size : end);
};
function number(block, from, size) {
  if (block[from] & 0x80) { // 大于 8GB 的文件用二进制写长度
    let value = BigInt(block[from] & 0x7f);
    for (let i = from + 1; i < from + size; i += 1) value = (value << 8n) | BigInt(block[i]);
    return Number(value);
  }
  return parseInt(text(block, from, size).trim() || '0', 8);
}

function paxRecords(raw) {
  const out = {};
  for (let at = 0; at < raw.length;) {
    const space = raw.indexOf(32, at);
    const size = Number(raw.toString('latin1', at, space));
    if (space < 0 || !size) break;
    const [key, ...value] = raw.toString('utf8', space + 1, at + size - 1).split('=');
    out[key] = value.join('=');
    at += size;
  }
  return out;
}

/** 解一个 tar 数据流。onEntry 可选：给了就由它处理每个普通文件（name, mode, size, body），不写进 writer。 */
export async function extractTar(source, writer, onEntry = null) {
  const reader = new ByteReader(source);
  let pax = {};
  let longName = '';
  let longLink = '';
  for (;;) {
    const header = await reader.take(512);
    if (!header || header.every((byte) => byte === 0)) {
      if (!header) return;
      continue; // 结尾是两块全零；后面可能还有补齐用的零，读到没有为止
    }
    const sum = header.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (sum !== number(header, 148, 8)) throw new Error('安装包损坏（文件头校验不符）');
    const type = String.fromCharCode(header[156] || 48);
    const prefix = text(header, 257, 5) === 'ustar' && header[263] === 48 ? text(header, 345, 155) : '';
    const size = Number(pax.size ?? number(header, 124, 12));
    const name = pax.path || longName || (prefix ? `${prefix}/` : '') + text(header, 0, 100);
    const link = pax.linkpath || longLink || text(header, 157, 100);
    const mode = number(header, 100, 8);
    const padding = (512 - (size % 512)) % 512;
    if ('xgLK'.includes(type)) {
      const parts = [];
      for await (const chunk of reader.body(size)) parts.push(Buffer.from(chunk));
      await reader.take(padding);
      const raw = Buffer.concat(parts);
      if (type === 'x') pax = paxRecords(raw);
      else if (type === 'L') longName = raw.toString('utf8').replace(/\0.*$/s, '');
      else if (type === 'K') longLink = raw.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    pax = {};
    longName = '';
    longLink = '';
    if (type === '0' || type === '7') {
      const body = reader.body(size);
      if (onEntry) await onEntry({ name, mode, size, body });
      else await writer.file(name, mode, size, body);
      await reader.take(padding);
    } else if (onEntry) {
      continue;
    } else if (type === '5') {
      writer.dir(name);
    } else if (type === '2') {
      writer.link(name, link);
    } else if (type === '1') { // 硬链接：同一个文件的另一个名字，改成指过去的相对链接
      const from = path.posix.dirname(name);
      writer.link(name, path.posix.relative(from === '.' ? '' : from, link) || link);
    } else {
      throw new Error(`安装包里有不支持的文件类型（${type}）：${name}`);
    }
  }
}

// ── 解压 ────────────────────────────────────────────────────────────────────

const XZ_PLACES = ['/usr/bin/xz', '/bin/xz', '/usr/local/bin/xz', '/opt/homebrew/bin/xz'];
const XZ_PYTHON = 'import lzma,shutil,sys; shutil.copyfileobj(lzma.open(sys.stdin.buffer), sys.stdout.buffer, 1 << 20)';

/** 把压缩流变成原始数据流。python 只在没有系统 xz 时才用到。 */
export function decompress(source, kind, { python = '' } = {}) {
  if (kind === 'gz') return source.pipe(zlib.createGunzip()).on('error', () => {});
  if (kind === 'zst') return source.pipe(zlib.createZstdDecompress()).on('error', () => {});
  if (kind === 'none') return source;
  if (kind !== 'xz') throw new Error(`不认识的压缩格式：${kind}`);
  const xz = XZ_PLACES.find((file) => fs.existsSync(file));
  if (!xz && !python) throw new Error('这台机器没有 xz，也没找到可用的 Python，解不开这个安装包。请先安装 xz（Debian / Ubuntu：sudo apt install xz-utils）');
  const child = xz ? spawn(xz, ['-dc'], { stdio: ['pipe', 'pipe', 'pipe'] }) : spawn(python, ['-I', '-c', XZ_PYTHON], { stdio: ['pipe', 'pipe', 'pipe'] });
  let said = '';
  child.stderr.on('data', (data) => { said = (said + data).slice(-400); });
  child.stdin.on('error', () => {}); // 对面提前退出时的断管道，真正的原因看退出码
  source.pipe(child.stdin);
  return Readable.from((async function* () {
    const done = new Promise((resolve) => { child.once('close', resolve); child.once('error', (error) => { said = error.message; resolve(-1); }); });
    try {
      yield* child.stdout;
      const code = await done;
      if (code !== 0) throw new Error(`解压失败：${said.trim() || `退出码 ${code}`}`);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  })());
}

export async function extractTarFile(file, writer, { kind, python, onEntry } = {}) {
  await extractTar(decompress(fs.createReadStream(file), kind, { python }), writer, onEntry);
}

// ── deb：ar 格式，正文在 data.tar.* 里 ───────────────────────────────────────

export async function extractDeb(file, writer, { python } = {}) {
  const fd = fs.openSync(file, 'r');
  let found = null;
  try {
    const magic = Buffer.alloc(8);
    fs.readSync(fd, magic, 0, 8, 0);
    if (magic.toString('latin1') !== '!<arch>\n') throw new Error(`不是有效的 deb 包：${path.basename(file)}`);
    const header = Buffer.alloc(60);
    for (let at = 8; fs.readSync(fd, header, 0, 60, at) === 60;) {
      const name = header.toString('latin1', 0, 16).trim().replace(/\/$/, '');
      const size = Number(header.toString('latin1', 48, 58).trim());
      if (name.startsWith('data.tar')) { found = { name, start: at + 60, size }; break; }
      at += 60 + size + (size % 2);
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!found) throw new Error(`deb 包里没有正文：${path.basename(file)}`);
  const kind = { 'data.tar': 'none', 'data.tar.gz': 'gz', 'data.tar.xz': 'xz', 'data.tar.zst': 'zst' }[found.name];
  if (!kind) throw new Error(`deb 包的压缩格式不支持：${found.name}`);
  const source = fs.createReadStream(file, { start: found.start, end: found.start + found.size - 1 });
  await extractTar(decompress(source, kind, { python }), writer);
}

// ── zip ─────────────────────────────────────────────────────────────────────

function zipDirectory(fd, size) {
  const tail = Buffer.alloc(Math.min(size, 65557));
  fs.readSync(fd, tail, 0, tail.length, size - tail.length);
  const at = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (at < 0) throw new Error('不是有效的 zip 包');
  let count = tail.readUInt16LE(at + 10);
  let length = tail.readUInt32LE(at + 12);
  let start = tail.readUInt32LE(at + 16);
  if (count === 0xffff || length === 0xffffffff || start === 0xffffffff) {
    const locator = tail.subarray(at - 20, at);
    if (locator.toString('latin1', 0, 4) !== 'PK\x06\x07') throw new Error('zip 包损坏');
    const record = Buffer.alloc(56);
    fs.readSync(fd, record, 0, 56, Number(locator.readBigUInt64LE(8)));
    count = Number(record.readBigUInt64LE(32));
    length = Number(record.readBigUInt64LE(40));
    start = Number(record.readBigUInt64LE(48));
  }
  const raw = Buffer.alloc(length);
  if (fs.readSync(fd, raw, 0, length, start) !== length) throw new Error('zip 包不完整');
  const entries = [];
  for (let p = 0; entries.length < count;) {
    if (raw.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 包损坏');
    const nameSize = raw.readUInt16LE(p + 28);
    const extraSize = raw.readUInt16LE(p + 30);
    const entry = {
      flags: raw.readUInt16LE(p + 8), method: raw.readUInt16LE(p + 10), crc: raw.readUInt32LE(p + 16),
      packed: raw.readUInt32LE(p + 20), size: raw.readUInt32LE(p + 24), mode: raw.readUInt32LE(p + 38) >>> 16,
      offset: raw.readUInt32LE(p + 42), name: raw.toString('utf8', p + 46, p + 46 + nameSize),
    };
    for (let e = p + 46 + nameSize; e < p + 46 + nameSize + extraSize;) { // 超过 4GB 时真实数值放在附加段里
      const id = raw.readUInt16LE(e);
      const end = e + 4 + raw.readUInt16LE(e + 2);
      if (id === 1) {
        let q = e + 4;
        for (const key of ['size', 'packed', 'offset']) {
          if (entry[key] === 0xffffffff) { entry[key] = Number(raw.readBigUInt64LE(q)); q += 8; }
        }
      }
      e = end;
    }
    entries.push(entry);
    p += 46 + nameSize + extraSize + raw.readUInt16LE(p + 32);
  }
  return entries;
}

export async function extractZip(file, writer) {
  const fd = fs.openSync(file, 'r');
  try {
    for (const entry of zipDirectory(fd, fs.fstatSync(fd).size)) {
      if (entry.flags & 1) throw new Error(`安装包带了密码：${entry.name}`);
      if (entry.name.endsWith('/')) { writer.dir(entry.name); continue; }
      const local = Buffer.alloc(30);
      fs.readSync(fd, local, 0, 30, entry.offset);
      const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      const packed = entry.packed ? fs.createReadStream('', { fd, start, end: start + entry.packed - 1, autoClose: false }) : Readable.from([]);
      if (entry.method !== 0 && entry.method !== 8) throw new Error(`安装包用了不支持的压缩方式：${entry.name}`);
      let crc = 0;
      const check = new Transform({ transform(chunk, _encoding, next) { crc = zlib.crc32(chunk, crc); next(null, chunk); } });
      const flow = pipeline([packed, ...(entry.method === 8 ? [zlib.createInflateRaw()] : []), check], { end: true }).catch((error) => { check.destroy(error); });
      if ((entry.mode & KIND) === LINK) {
        const parts = [];
        for await (const chunk of check) parts.push(chunk);
        writer.link(entry.name, Buffer.concat(parts).toString('utf8'));
      } else {
        await writer.file(entry.name, entry.mode, entry.size, check);
      }
      await flow;
      if (crc !== entry.crc) throw new Error(`安装包损坏（${entry.name} 校验不符）`);
    }
  } finally {
    fs.closeSync(fd);
  }
}
