// macOS / Linux 可选组件安装器：下载续传与校验、解包时的越界防护、要么全换要么不换。
// 用本机的假下载服务器和现场造的小安装包真跑，不连外网。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

interface Writer { files: number }
const scripts = new URL('../../../../scripts/', import.meta.url);
const { SafeWriter, extractDeb, extractTarFile, extractZip } = await import(new URL('archive-read.mjs', scripts).href) as {
  SafeWriter: new (root: string, options?: { strip?: number; map?: (rel: string, isDir: boolean) => string }) => Writer;
  extractDeb: (file: string, writer: Writer, options?: object) => Promise<void>;
  extractTarFile: (file: string, writer: Writer, options: { kind: string }) => Promise<void>;
  extractZip: (file: string, writer: Writer) => Promise<void>;
};
interface Result { id: string; ok: boolean; message: string }
const { fetchOnly, install, inspectRecovery, libraryCommand, list, loadSources, obtain, planModule, platformKey, recover, swapIn, systemProblem } = await import(new URL('install-optional.mjs', scripts).href) as {
  fetchOnly: (ids: string[], options: object) => Promise<void>;
  install: (ids: string[], options: object) => Promise<Result[]>;
  libraryCommand: (has?: (name: string) => boolean) => string;
  list: (options: object) => Promise<Array<{ id: string; supported: boolean; state?: string }>>;
  loadSources: () => Sources;
  planModule: (sources: unknown, id: string, key: string, info?: object) => { unsupported?: string; downloadBytes: number; need: string[]; places: string[]; minimum?: object };
  platformKey: (facts?: object) => string;
  obtain: (spec: object, options: object) => Promise<unknown>;
  inspectRecovery: (target: string, sources?: object) => { journal: boolean; staged: boolean; committed: boolean; pid: number };
  recover: (target: string, log?: (message: string) => void, sources?: object) => void;
  swapIn: (places: string[], stage: string, target: string, commit?: () => void) => void;
  systemProblem: (need: object, facts?: object) => string;
};
interface Sources {
  files: Record<string, { bytes: number; sha256: string; urls: string[]; digest: string }>;
  modules: Record<string, { steps: Record<string, Array<{ file?: string; pip?: string; program?: string; to: string }>>; places: string[] }>;
  pip: Record<string, { requirements: string[] }>;
}

const posix = { skip: process.platform === 'win32' && '这个安装器只用于 macOS / Linux' };
const temp = (t: TestContext): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-optional-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const sha = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

// 对现场生成的安装包和恢复文件按原始字节计算摘要，换行和编码的差别也能检出。
async function fileSha(file: string): Promise<string> {
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

test('安装目录与组件目录一致，显式安装目标也识别当前用户的主目录', (t) => {
  const base = temp(t);
  const home = path.join(base, '测试 用户');
  fs.mkdirSync(home);
  const where = (value: string, ...args: string[]): string => execFileSync(process.execPath,
    [fileURLToPath(new URL('install-optional.mjs', scripts)), '--where', ...args],
    { cwd: base, env: { ...process.env, HOME: home, USERPROFILE: home, OWLAGENT_COMPONENTS_DIR: value },
      encoding: 'utf8', windowsHide: true }).trimEnd();
  assert.equal(where('  ~/自定义 组件  '), path.join(home, '自定义 组件'));
  assert.equal(where('~'), home);
  assert.equal(where('现有 组件'), path.join(base, '现有 组件'));
  assert.equal(where('~', '--target', '~/另一个 目录'), path.join(home, '另一个 目录'));
  assert.equal(where('~/a', '--target', path.join(base, 'b')), path.join(base, 'b'));
  if (process.platform === 'win32') assert.equal(where('~\\中文 路径'), path.join(home, '中文 路径'));
});

// ── 现场造安装包 ─────────────────────────────────────────────────────────────

interface Item { name: string; data?: string | Buffer; mode?: number; link?: string; type?: string }
function tar(items: Item[]): Buffer {
  const blocks: Buffer[] = [];
  for (const item of items) {
    const data = Buffer.from(item.data ?? '');
    const head = Buffer.alloc(512);
    head.write(item.name, 0, 'utf8');
    head.write((item.mode ?? 0o644).toString(8).padStart(7, '0'), 100);
    head.write(data.length.toString(8).padStart(11, '0'), 124);
    head.write(item.type ?? (item.link ? '2' : item.name.endsWith('/') ? '5' : '0'), 156);
    head.write(item.link ?? '', 157, 'utf8');
    head.write('ustar\u000000', 257, 'latin1');
    head.fill(32, 148, 156);
    head.write(head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
    blocks.push(head, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
function zip(items: Item[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const item of items) {
    const raw = Buffer.from(item.link ?? item.data ?? '');
    const body = zlib.deflateRawSync(raw);
    const name = Buffer.from(item.name);
    const mode = item.link ? 0o120777 : 0o100000 | (item.mode ?? 0o644);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const row = Buffer.alloc(46);
    row.writeUInt32LE(0x02014b50, 0);
    row.writeUInt16LE(8, 10);
    row.writeUInt32LE(zlib.crc32(raw), 16);
    row.writeUInt32LE(body.length, 20);
    row.writeUInt32LE(raw.length, 24);
    row.writeUInt16LE(name.length, 28);
    row.writeUInt32LE((mode << 16) >>> 0, 38);
    row.writeUInt32LE(at, 42);
    parts.push(local, name, body);
    central.push(row, name);
    at += 30 + name.length + body.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}

const mode = (file: string): number => fs.statSync(file).mode & 0o777;

test('zip 与 tar.gz：可执行位、包内链接、中文名照原样；去掉外层文件夹', posix, async (t) => {
  const dir = temp(t);
  const items: Item[] = [
    { name: '外层/程序', data: '#!/bin/sh\n', mode: 0o755 },
    { name: '外层/说明.txt', data: '你好' },
    { name: '外层/当前', link: '程序' },
  ];
  fs.writeFileSync(path.join(dir, 'a.zip'), zip(items));
  fs.writeFileSync(path.join(dir, 'a.tar.gz'), zlib.gzipSync(tar(items)));
  const run = async (out: string, go: (writer: Writer) => Promise<void>): Promise<void> => {
    await go(new SafeWriter(path.join(dir, out), { strip: 1 }));
    assert.equal(mode(path.join(dir, out, '程序')), 0o755);
    assert.equal(mode(path.join(dir, out, '说明.txt')), 0o644);
    assert.equal(fs.readFileSync(path.join(dir, out, '说明.txt'), 'utf8'), '你好');
    assert.equal(fs.readlinkSync(path.join(dir, out, '当前')), '程序');
  };
  await run('zip', (writer) => extractZip(path.join(dir, 'a.zip'), writer));
  await run('tar', (writer) => extractTarFile(path.join(dir, 'a.tar.gz'), writer, { kind: 'gz' }));
});

test('deb：不安装到系统，只取正文里要的那个文件夹', posix, async (t) => {
  const dir = temp(t);
  const body = zlib.gzipSync(tar([{ name: './opt/office/program/soffice', data: 'x', mode: 0o755 }, { name: './usr/share/icon', data: 'y' }]));
  const row = (name: string, size: number): string => name.padEnd(16) + '0'.padEnd(12) + '0'.padEnd(6) + '0'.padEnd(6) + '100644'.padEnd(8) + String(size).padEnd(10) + '`\n';
  fs.writeFileSync(path.join(dir, 'a.deb'), Buffer.concat([
    Buffer.from('!<arch>\n' + row('debian-binary', 3) + '2.0\n' + row('data.tar.gz', body.length), 'latin1'), body,
  ]));
  await extractDeb(path.join(dir, 'a.deb'), new SafeWriter(path.join(dir, 'out'), { map: (rel) => (rel.startsWith('opt/office/') ? rel.slice(11) : '') }));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'out')), ['program']);
});

test('越界的路径、指到包外的链接、经链接写出去、重名、设备文件：一律停止，外面不留任何东西', posix, async (t) => {
  const dir = temp(t);
  const bad: Array<[string, Item[]]> = [
    ['上一级', [{ name: '../逃出去', data: 'x' }]],
    ['绝对路径', [{ name: `${dir}/逃出去`, data: 'x' }]],
    ['中间夹着上一级', [{ name: 'a/../../逃出去', data: 'x' }]],
    ['链接指到外面', [{ name: 'a', link: '../../逃出去' }]],
    ['绝对链接', [{ name: 'a', link: '/etc/passwd' }]],
    ['先放链接再经它写', [{ name: 'here', link: '.' }, { name: 'out', link: 'here/..' }, { name: 'out/逃出去', data: 'x' }]],
    ['一模一样的重名', [{ name: 'Readme', data: '1' }, { name: 'Readme', data: '2' }]],
    ['设备文件', [{ name: 'dev', type: '3' }]],
  ];
  for (const [label, items] of bad) {
    const file = path.join(dir, 'bad.tar.gz');
    fs.writeFileSync(file, zlib.gzipSync(tar(items)));
    const out = path.join(dir, 'box', 'inner');
    await assert.rejects(extractTarFile(file, new SafeWriter(out), { kind: 'gz' }), /已停止|不支持的文件类型/, label);
    assert.ok(!fs.existsSync(path.join(dir, '逃出去')) && !fs.existsSync(path.join(dir, 'box', '逃出去')), label);
    fs.rmSync(path.join(dir, 'box'), { recursive: true, force: true });
  }
});

test('只差大小写的两个文件：盘分大小写就都装上，不分就停下，不能让后一个盖掉前一个', posix, async (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'names.tar.gz');
  fs.writeFileSync(file, zlib.gzipSync(tar([{ name: 'x/2621A', data: '大' }, { name: 'x/2621a', data: '小' }])));
  fs.writeFileSync(path.join(dir, 'probe'), '');
  const out = path.join(dir, 'out');
  const done = extractTarFile(file, new SafeWriter(out), { kind: 'gz' });
  if (fs.existsSync(path.join(dir, 'PROBE'))) return assert.rejects(done, /重复的路径/);
  await done;
  assert.deepEqual(fs.readdirSync(path.join(out, 'x')).sort(), ['2621A', '2621a']);
});

test('截断或改过一个字节的安装包认得出来', posix, async (t) => {
  const dir = temp(t);
  const good = zip([{ name: 'a', data: crypto.randomBytes(5000) }]);
  const broken = Buffer.from(good);
  broken.writeUInt8(broken.readUInt8(2000) ^ 0xff, 2000);
  fs.writeFileSync(path.join(dir, 'broken.zip'), broken);
  await assert.rejects(extractZip(path.join(dir, 'broken.zip'), new SafeWriter(path.join(dir, 'o1'))));
  const whole = tar([{ name: 'a', data: crypto.randomBytes(5000) }]);
  fs.writeFileSync(path.join(dir, 'cut.tar'), whole.subarray(0, 3000));
  await assert.rejects(extractTarFile(path.join(dir, 'cut.tar'), new SafeWriter(path.join(dir, 'o2')), { kind: 'none' }), /断了/);
});

// ── 安装 ────────────────────────────────────────────────────────────────────

const KEY = 'linux-x64';
const INFO = { demo: { name: '示例组件' }, other: { name: '另一个', manual: '请放到 {components}/other' } };

/** 一个小组件：一个可执行脚本的压缩包，加一个原样放置的大文件。 */
async function scene(t: TestContext, script = '#!/bin/sh\necho ok\n'): Promise<{
  dir: string; target: string; sources: Record<string, unknown>; model: Buffer; seen: string[];
}> {
  const dir = temp(t);
  const model = crypto.randomBytes(300_000);
  const pack = zlib.gzipSync(tar([{ name: 'demo-1/run', data: script, mode: 0o755 }]));
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.url}${req.headers.range ? ` ${req.headers.range}` : ''}`);
    const body = req.url === '/model' ? model : req.url === '/tampered' ? Buffer.alloc(model.length, 1) : pack;
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    if (!from) return res.writeHead(200, { 'Content-Length': body.length }).end(body);
    if (from >= body.length) return res.writeHead(416).end();
    return res.writeHead(206, { 'Content-Length': body.length - from, 'Content-Range': `bytes ${from}-${body.length - 1}/${body.length}` }).end(body.subarray(from));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const file = (name: string, data: Buffer): object => ({ name, bytes: data.length, sha256: sha(data), digest: '测试', urls: [`${base}/${name}`] });
  return {
    dir, target: path.join(dir, '组件'), model, seen,
    sources: {
      minimum: {}, files: { model: file('model', model), pack: file('pack.tar.gz', pack) }, pip: {},
      modules: { demo: { version: '1', license: '测试', unpackedBytes: 1000, places: ['engines/demo', 'models/demo'], need: ['engines/demo/run', 'models/demo/model'],
        try: [['engines/demo/run']], steps: { [KEY]: [{ file: 'pack', unpack: 'tar.gz', strip: 1, to: 'engines/demo' }, { file: 'model', to: 'models/demo/model' }] } } },
    },
  };
}
const go = (s: { target: string; sources: object }, more: object = {}): Promise<Result[]> =>
  install(['demo'], { target: s.target, sources: s.sources, key: KEY, info: INFO, log: () => {}, ...more });
const leftovers = (target: string): string[] => fs.readdirSync(target).filter((name) => name.startsWith('.')).sort();

test('从头装好：文件到位、能运行、不留暂存；再装一次什么都不下载', posix, async (t) => {
  const s = await scene(t);
  assert.deepEqual((await go(s)).map((r) => r.ok), [true]);
  assert.ok(fs.readFileSync(path.join(s.target, 'models/demo/model')).equals(s.model));
  assert.equal(mode(path.join(s.target, 'engines/demo/run')), 0o755);
  assert.deepEqual(leftovers(s.target), []);
  s.seen.length = 0;
  assert.equal((await go(s))[0]!.message, '已是这一版');
  assert.deepEqual(s.seen, []);
});

test('断线后接着下；服务器不认断点就从头来；接不上（416）也能自己恢复', posix, async (t) => {
  const s = await scene(t);
  const cache = path.join(s.target, '.downloads');
  fs.mkdirSync(cache, { recursive: true });
  const part = path.join(cache, `${sha(s.model).slice(0, 12)}-model.part`);
  fs.writeFileSync(part, s.model.subarray(0, 100_000));
  assert.equal((await go(s))[0]!.ok, true);
  assert.ok(s.seen.includes('/model bytes=100000-'), '要从断开的地方接着下');
  fs.rmSync(path.join(s.target, 'models'), { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(part, Buffer.alloc(100_000)); // 上次留下的部分是坏的：接完校验不过，要丢掉重来
  assert.equal((await go(s, { force: true }))[0]!.ok, true);
  assert.ok(fs.readFileSync(path.join(s.target, 'models/demo/model')).equals(s.model));
});

test('第一个地址给错内容就丢弃，换下一个地址', posix, async (t) => {
  const s = await scene(t);
  const files = s.sources.files as Record<string, { urls: string[] }>;
  const right = files.model!.urls[0]!;
  files.model!.urls = [right.replace('/model', '/tampered'), right];
  const [first] = await go(s);
  assert.equal(first!.ok, true, first!.message);
  assert.deepEqual(s.seen.slice(1), ['/tampered', '/model'], '大小对、内容不对的要靠摘要认出来，而且不能接着它往下续');
  assert.ok(fs.readFileSync(path.join(s.target, 'models/demo/model')).equals(s.model));
});

test('新版装不上时，原来那一份原样保留，下载好的也留着', posix, async (t) => {
  const s = await scene(t);
  await go(s);
  const before = fs.readFileSync(path.join(s.target, 'engines/demo/run'));
  const record = fs.readFileSync(path.join(s.target, 'installed.json'), 'utf8');
  const bad = await scene(t, '#!/bin/sh\necho 缺少某个库 >&2\nexit 3\n');
  const [result] = await go({ target: s.target, sources: bad.sources });
  assert.equal(result!.ok, false);
  assert.match(result!.message, /试运行没有通过.*缺少某个库/s);
  assert.deepEqual([
    fs.readFileSync(path.join(s.target, 'engines/demo/run')),
    fs.readFileSync(path.join(s.target, 'models/demo/model')),
    fs.readFileSync(path.join(s.target, 'installed.json'), 'utf8'),
  ], [before, s.model, record], '程序、模型与安装记录须一起保留');
  assert.deepEqual(leftovers(s.target), ['.downloads']);
  bad.seen.length = 0;
  await go({ target: s.target, sources: bad.sources });
  assert.deepEqual(bad.seen, [], '重试时不该把已经下好的再下一遍');
});

test('换上去的那一步出错或被打断：全部退回', (t) => {
  const dir = temp(t);
  const put = (rel: string, data: string): void => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), data); };
  const read = (rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');
  put('t/a/f', '旧a');
  put('t/b/f', '旧b');
  put('s/a/f', '新a');
  put('s/b/f', '新b');
  assert.throws(() => swapIn(['a', 'b'], path.join(dir, 's'), path.join(dir, 't'), () => { throw new Error('写记录失败'); }), /写记录失败/);
  assert.deepEqual([read('t/a/f'), read('t/b/f')], ['旧a', '旧b']);
  // 断电在换完第一个之后：a 已经是新的、旧的在备份里，b 还没动
  put('t/.old-1-0/f', '旧a');
  put('t/a/f', '新a');
  const place = (rel: string): string => path.join(dir, 't', rel);
  fs.writeFileSync(place('.install-journal.json'), JSON.stringify({ moves: [
    { place: place('a'), staged: place('.staging-1/a'), backup: place('.old-1-0') },
    { place: place('b'), staged: place('.staging-1/b'), backup: place('.old-1-1') }] }));
  recover(path.join(dir, 't'), undefined, { modules: { demo: { places: ['a', 'b'] } } });
  assert.deepEqual([read('t/a/f'), read('t/b/f')], ['旧a', '旧b']);
  assert.deepEqual(leftovers(path.join(dir, 't')), []);
});

// 在子进程的真实改名操作后立即退出，不执行 catch/finally。只操作本用例的临时目录。
function cutInstall(t: TestContext, cut: string, existing: boolean) {
  const target = temp(t);
  const places = ['engines/demo', 'models/demo'];
  const sources = { modules: { demo: { places } } };
  const record = path.join(target, 'installed.json');
  const oldText = '{"demo":{"version":"1"}}';
  const newText = '{"demo":{"version":"2"}}';
  if (existing) {
    for (const rel of places) {
      fs.mkdirSync(path.join(target, rel), { recursive: true });
      fs.writeFileSync(path.join(target, rel, '旧'), '原文件');
    }
    fs.writeFileSync(record, oldText);
  }
  const child = `
    import fs from 'node:fs';
    import path from 'node:path';
    const [target, url, cut, list, text] = process.argv.slice(1);
    const { swapIn } = await import(url);
    const places = JSON.parse(list);
    const stage = path.join(target, '.staging-' + process.pid);
    for (const rel of places) {
      fs.mkdirSync(path.join(stage, rel), { recursive: true });
      fs.writeFileSync(path.join(stage, rel, '新'), '新文件');
    }
    const registration = path.join(stage, 'installed.json');
    fs.writeFileSync(registration, text);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (cut === 'backup' && to === path.join(target, '.old-' + process.pid + '-0')) process.exit(0);
      if (cut === 'first' && from === path.join(stage, places[0])) process.exit(0);
      if (cut === 'last' && from === path.join(stage, places[1])) process.exit(0);
      if (cut === 'record' && from === registration) process.exit(0);
    };
    swapIn(places, stage, target, () => fs.renameSync(registration, path.join(target, 'installed.json')));
    throw new Error('未命中预期断点');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', child, target, new URL('install-optional.mjs', scripts).href,
    cut, JSON.stringify(places), newText], { windowsHide: true, timeout: 30_000 });
  return { target, places, sources, record, oldText, newText };
}

// 不需要运行平台程序的最小离线模型。Windows 也实际执行安装、替换和恢复。
function localModel(t: TestContext) {
  const root = temp(t);
  const from = path.join(root, '本地来源');
  const target = path.join(root, '组件');
  const place = path.join(target, 'models/demo');
  const bytes = crypto.randomBytes(257);
  fs.mkdirSync(from);
  fs.writeFileSync(path.join(from, 'sample.bin'), bytes);
  const sources = {
    minimum: {},
    files: { sample: { name: 'sample.bin', bytes: bytes.length, sha256: sha(bytes), urls: [] } },
    modules: { demo: {
      version: '1', places: ['models/demo'], need: ['models/demo/sample.bin'], unpackedBytes: 1024,
      steps: { [KEY]: [{ file: 'sample', to: 'models/demo/sample.bin' }] },
    } },
  };
  const run = (options: object = {}): Promise<Result[]> => go({ sources, target }, { from, ...options });
  return { root, from, target, place, bytes, run };
}

// 子进程隔离命令行参数和网络替身，确认参数错误在任何下载和写入之前返回。
function rejectActions(t: TestContext, commands: string[][]): void {
  const root = temp(t);
  const child = `
    let requests = 0;
    globalThis.fetch = async () => { requests++; throw new Error('禁止外网'); };
    const commands = JSON.parse(process.argv.pop());
    const { main } = await import(process.argv.pop());
    console.log = console.error = () => {};
    const codes = [];
    for (const args of commands) codes.push(await main(args).catch(() => 1));
    process.stdout.write(JSON.stringify({ requests, codes }));
  `;
  const text = execFileSync(process.execPath, ['--input-type=module', '-e', child, new URL('install-optional.mjs', scripts).href, JSON.stringify(commands)],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.deepEqual(JSON.parse(text), { requests: 0, codes: commands.map(() => 2) });
  assert.deepEqual(fs.readdirSync(root), []);
}

// 每个安装情景独立运行。统一在操作发生后立即核对实物，失败时报告具体文件名。
type VerifyFile = (file: string, expected: string | Buffer) => Promise<void>;
const installChecks: [string, (t: TestContext, verifyFile: VerifyFile) => Promise<void>][] = [
  ['安装预览、列出状态或输出 JSON 时不能执行离线预取', async (t) => {
    rejectActions(t, ['--dry-run', '--list', '--json'].map((option) => ['media', '--platform', 'linux-x64', '--fetch', '资源', option]));
  }],
  ['安装参数互相冲突或平台无效时不创建组件或下载目录', async (t) => {
    rejectActions(t, [
      ['media', '--target', '组件', '--json'],
      ['media', '--from', '.', '--fetch', '资源', '--platform', 'linux-x64'],
      ['all', '--fetch', '资源', '--platform', 'constructor'],
    ]);
  }],
  ['安装来源必须是文件夹，误选文件不会建目录或联网', async (t, verifyFile) => {
    const s = localModel(t);
    const file = path.join(s.from, 'sample.bin');
    await assert.rejects(s.run({ from: file }), /资源目录|资源文件夹/);
    await verifyFile(file, s.bytes);
    assert.equal(fs.existsSync(s.target), false);
  }],
  ['安装来源进入组件目录时，即使通过目录链接也不能替换下载原件', async (t, verifyFile) => {
    const s = localModel(t);
    const inside = path.join(s.target, '自备资源');
    const alias = path.join(s.root, '别名');
    fs.mkdirSync(inside, { recursive: true });
    fs.writeFileSync(path.join(inside, 'sample.bin'), s.bytes);
    fs.symlinkSync(inside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const from of [s.target, inside, alias]) await assert.rejects(s.run({ from }), /组件目录/);
    await verifyFile(path.join(inside, 'sample.bin'), s.bytes);
    assert.deepEqual(fs.readdirSync(s.target), ['自备资源']);
  }],
  ['保留未登记的完整组件及非空目录，强制重装也不能覆盖手工文件', async (t, verifyFile) => {
    for (const name of ['sample.bin', '工作笔记']) {
      const s = localModel(t);
      fs.mkdirSync(s.place, { recursive: true });
      const file = path.join(s.place, name);
      fs.writeFileSync(file, '手工内容');
      for (const force of [false, true]) {
        const [result] = await s.run({ force });
        assert.equal(result!.ok, false);
        assert.match(result!.message, /未登记|手工/);
        await verifyFile(file, '手工内容');
        assert.equal(fs.existsSync(path.join(s.target, 'installed.json')), false);
      }
      fs.unlinkSync(file);
      assert.equal((await s.run())[0]!.ok, true, '自己准备的空目录可安装');
      assert.equal((await s.run({ force: true }))[0]!.ok, true, '已登记组件可重装');
      await verifyFile(path.join(s.place, 'sample.bin'), s.bytes);
    }
  }],
  ['组件登记条目异常时保留原目录和安装记录', async (t, verifyFile) => {
    const s = localModel(t);
    const file = path.join(s.place, '原件');
    const record = path.join(s.target, 'installed.json');
    fs.mkdirSync(s.place, { recursive: true });
    fs.writeFileSync(file, '手工内容');
    for (const invalid of [null, true, '1', [], {}, { signature: 'abc' }]) {
      const text = JSON.stringify({ demo: invalid });
      fs.writeFileSync(record, text);
      const [result] = await s.run({ force: true });
      assert.equal(result!.ok, false);
      assert.match(result!.message, /installed\.json/);
      await verifyFile(record, text);
      await verifyFile(file, '手工内容');
    }
  }],
  ['组件下载时出现手工文件，换入前再次核对并保留现场', async (t, verifyFile) => {
    const s = localModel(t);
    const file = path.join(s.place, '工作笔记');
    const [result] = await s.run({ log: (line: string) => {
      if (!line.includes('试运行')) return;
      fs.mkdirSync(s.place, { recursive: true });
      fs.writeFileSync(file, '刚刚加入');
    } });
    assert.equal(result!.ok, false);
    await verifyFile(file, '刚刚加入');
    assert.equal(fs.existsSync(path.join(s.target, 'installed.json')), false);
    assert.deepEqual(leftovers(s.target), []);
  }],
  ['离线预取不覆盖同名文件，下载完成后可重复预取', async (t, verifyFile) => {
    const s = await scene(t);
    const dir = path.join(s.dir, '资源目录');
    fs.mkdirSync(dir);
    const local = path.join(dir, 'pack.tar.gz');
    const get = (): Promise<void> => fetchOnly(['demo'], { sources: s.sources, dir, key: KEY, info: INFO, log: () => {} });
    const bytes = (s.sources.files as Sources['files']).pack!.bytes;
    for (const original of [Buffer.from('个人文件'), Buffer.alloc(bytes, 7)]) {
      fs.writeFileSync(local, original);
      await assert.rejects(get(), /同名/);
      assert.deepEqual(s.seen, []);
      await verifyFile(local, original);
    }
    fs.unlinkSync(local);
    await get();
    assert.deepEqual(s.seen, ['/pack.tar.gz', '/model']);
    s.seen.length = 0;
    await get();
    assert.deepEqual(s.seen, []);
    await verifyFile(path.join(dir, 'model'), s.model);
  }],
  ['离线预取期间出现同名文件时停止，保留已校验的下载供重试', async (t, verifyFile) => {
    const s = await scene(t);
    const dir = path.join(s.dir, '资源目录');
    const local = path.join(dir, 'pack.tar.gz');
    const options = { sources: s.sources, dir, key: KEY, info: INFO, log: () => {} };
    const progress = (): void => {
      if (!fs.existsSync(local)) fs.writeFileSync(local, '外部文件');
    };
    await assert.rejects(fetchOnly(['demo'], { ...options, progress }), /同名/);
    await verifyFile(local, '外部文件');
    fs.unlinkSync(local);
    await fetchOnly(['demo'], options);
    assert.deepEqual(s.seen, ['/pack.tar.gz', '/model']);
    await verifyFile(path.join(dir, 'model'), s.model);
  }],
  ['离线预取语音依赖时保留用户的同名清单，成功和失败都回收临时清单', async (t, verifyFile) => {
    const dir = temp(t);
    const file = path.join(dir, 'requirements-sample.txt');
    fs.writeFileSync(file, '需要保留');
    const child = `
      import fs from 'node:fs';
      import proc from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      process.env.OWLAGENT_PYTHON = process.execPath;
      let code = 0;
      const lists = [];
      proc.spawnSync = (_bin, args) => {
        if (args.includes('--version')) return { status: 0 };
        const list = args[args.indexOf('-r') + 1];
        if (!args.includes('download') || fs.readFileSync(list, 'utf8') !== 'sample==1\\n') throw new Error('临时清单无效');
        lists.push(list);
        return { status: code, stderr: code ? '模拟断线' : '' };
      };
      syncBuiltinESMExports();
      const { fetchOnly } = await import(process.argv.pop());
      const sources = { modules: { demo: { steps: { 'linux-x64': [{ pip: 'sample' }] } } },
        pip: { sample: { requirements: ['sample==1'], downloadBytes: 0 } } };
      const get = () => fetchOnly(['demo'], { sources, key: 'linux-x64', dir: process.cwd(), info: {}, log() {} });
      await get();
      code = 1;
      const failed = await get().then(() => false, () => true);
      process.stdout.write(JSON.stringify({ lists: lists.length, failed, cleaned: lists.every(file => !fs.existsSync(file)) }));
    `;
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', child, new URL('install-optional.mjs', scripts).href],
      { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.deepEqual(JSON.parse(result), { lists: 2, failed: true, cleaned: true });
    await verifyFile(file, '需要保留');
    assert.deepEqual(fs.readdirSync(dir), ['requirements-sample.txt']);
  }],
  ['下载资源等待响应时，保留突然出现或同尺寸换入的分片，收到416也不删除', async (t, verifyFile) => {
    const data = Buffer.from('0123456789');
    for (const mode of ['new', 'resume', '416']) {
      const cache = temp(t);
      const name = 'data.bin';
      const part = path.join(cache, sha(data).slice(0, 12) + '-' + name + '.part');
      if (mode !== 'new') fs.writeFileSync(part, data.subarray(0, 3));
      let calls = 0;
      const server = http.createServer((_req, res) => {
        if (++calls === 1) {
          if (mode !== 'new') fs.renameSync(part, path.join(cache, '第一份'));
          fs.writeFileSync(part, 'abc');
          if (mode === '416') return res.writeHead(416).end();
          if (mode === 'resume') return res.writeHead(206, { 'Content-Length': 7, 'Content-Range': 'bytes 3-9/10' }).end(data.subarray(3));
        }
        return res.writeHead(200, { 'Content-Length': data.length }).end(data);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => { server.close(); server.closeAllConnections(); });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`;
      const spec = { name, bytes: data.length, sha256: sha(data), urls: [url] };
      await assert.rejects(obtain(spec, { cache }), /分片.*变化/, mode);
      assert.equal(calls, 1);
      await verifyFile(part, 'abc');
      if (mode !== 'new') await verifyFile(path.join(cache, '第一份'), data.subarray(0, 3));
    }
  }],
  ['组件首次安装和替换中途退出时，目录与安装记录一同恢复，可再次恢复', async (t, verifyFile) => {
    for (const existing of [false, true]) {
      for (const cut of existing ? ['backup', 'first', 'last'] : ['first', 'last']) {
        const { target, places, sources, record, oldText } = cutInstall(t, cut, existing);
        assert.equal(inspectRecovery(target, sources).committed, false);
        recover(target, undefined, sources);
        recover(target, undefined, sources);
        for (const rel of places) {
          const dir = path.join(target, rel);
          assert.equal(fs.existsSync(dir), existing, cut);
          if (existing) assert.deepEqual(fs.readdirSync(dir), ['旧']);
        }
        assert.equal(fs.existsSync(record), existing);
        if (existing) await verifyFile(record, oldText);
        assert.deepEqual(leftovers(target), []);
      }
    }
  }],

  ['安装记录已提交而收尾尚未执行时，保留配套的新文件和新记录', async (t, verifyFile) => {
    for (const existing of [false, true]) {
      const { target, places, sources, record, newText } = cutInstall(t, 'record', existing);
      assert.equal(inspectRecovery(target, sources).committed, true);
      recover(target, undefined, sources);
      for (const rel of places) assert.deepEqual(fs.readdirSync(path.join(target, rel)), ['新']);
      await verifyFile(record, newText);
      assert.deepEqual(leftovers(target), []);
    }
  }],

  ['中断后目录被另行替换，恢复须保留新放的目录和原备份', async (t, verifyFile) => {
    const { target, places, sources } = cutInstall(t, 'last', true);
    const dir = path.join(target, places[1]!);
    fs.renameSync(dir, path.join(target, '另存'));
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '人工恢复'), '保留');
    assert.throws(() => recover(target, undefined, sources), /恢复记录/);
    assert.deepEqual(fs.readdirSync(dir), ['人工恢复']);
    assert.deepEqual(fs.readdirSync(path.join(target, places[0]!)), ['新']);
    assert.equal(leftovers(target).filter((n) => n.startsWith('.old-')).length, 2);
  }],

  ['接手上次中断时再退出，下一次只恢复登记过的那一批目录', async (t, verifyFile) => {
    const { target, sources, record, oldText, places } = cutInstall(t, 'first', true);
    const prepared = inspectRecovery(target, sources);
    const lock = path.join(target, '.install.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999999, mark: '上次启动', recovering: prepared.pid }));
    assert.deepEqual(await install([], { target, sources, key: KEY, log: () => {} }), []);
    await verifyFile(record, oldText);
    for (const rel of places) assert.deepEqual(fs.readdirSync(path.join(target, rel)), ['旧']);
    assert.deepEqual(leftovers(target), []);
  }],

  ['损坏的组件清单或混合版本的恢复记录不能让安装器覆盖已有文件', async (t, verifyFile) => {
    const target = temp(t);
    const record = path.join(target, 'installed.json');
    const run = (): Promise<Result[]> => install([], { target, key: KEY, log: () => {} });
    for (const text of ['{', 'null', '[]', '42']) {
      fs.writeFileSync(record, text);
      await assert.rejects(run(), /installed\.json/);
      await verifyFile(record, text);
      assert.deepEqual(leftovers(target), []);
    }
    fs.unlinkSync(record);
    const rel = loadSources().modules.media!.places[0]!;
    const place = path.join(target, rel);
    fs.mkdirSync(place, { recursive: true });
    fs.writeFileSync(path.join(place, '原件'), '保留');
    const move = { place, staged: path.join(target, '.staging-44', rel), backup: path.join(target, '.old-44-0'), original: null };
    const raw = JSON.stringify({ moves: [move] });
    const journal = path.join(target, '.install-journal.json');
    fs.writeFileSync(journal, raw);
    await assert.rejects(run(), /恢复记录/);
    await verifyFile(journal, raw);
    await verifyFile(path.join(place, '原件'), '保留');
  }],
  ['恢复记录不完整或后续条目不匹配时，第一份备份也不能动', async (t, verifyFile) => {
    const target = temp(t);
    const file = (name: string): string => path.join(target, name);
    const journal = file('.install-journal.json');
    const moves = loadSources().modules.voice!.places.map((rel, i) => ({
      place: file(rel), staged: file('.staging-347/' + rel), backup: file('.old-347-' + i),
    }));
    const first = moves[0]!;
    fs.mkdirSync(first.place, { recursive: true });
    fs.mkdirSync(first.backup);
    fs.writeFileSync(path.join(first.place, '当前'), '当前');
    fs.writeFileSync(path.join(first.backup, '备份'), '备份');
    const original = [first.place, first.backup].map((name) => fs.statSync(name, { bigint: true }).ino);
    for (const raw of ['{', '{"moves":[]}', JSON.stringify({ moves: moves.slice(0, 1) }),
      JSON.stringify({ moves: moves.map((m, i) => i ? { ...m, backup: file('.old-348-' + i) } : m) }),
      JSON.stringify({ moves: moves.map((m, i) => i ? { ...m, place: file('另一个目录') } : m) }),
      JSON.stringify({ moves: moves.map((m, i) => i ? { ...m, staged: file('不是本次暂存') } : m) })]) {
      fs.writeFileSync(journal, raw);
      assert.throws(() => recover(target), /恢复记录/);
      assert.deepEqual([first.place, first.backup].map((name) => fs.statSync(name, { bigint: true }).ino), original);
      await verifyFile(journal, raw);
      await verifyFile(path.join(first.place, '当前'), '当前');
      await verifyFile(path.join(first.backup, '备份'), '备份');
    }
  }],
  ['组件路径的上级是目录链接时保留两份内容和恢复记录', async (t, verifyFile) => {
    const target = temp(t);
    const other = temp(t);
    const rel = loadSources().modules.media!.places[0]!;
    const move = { place: path.join(target, rel), staged: path.join(target, '.staging-347', rel), backup: path.join(target, '.old-347-0') };
    fs.symlinkSync(other, path.dirname(move.place), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(move.place);
    fs.mkdirSync(move.backup);
    fs.writeFileSync(path.join(move.place, '保留'), '原文');
    const journal = path.join(target, '.install-journal.json');
    fs.writeFileSync(journal, JSON.stringify({ moves: [move] }));
    assert.throws(() => recover(target), /恢复记录/);
    await verifyFile(path.join(move.place, '保留'), '原文');
    assert.ok(fs.existsSync(move.backup) && fs.existsSync(journal));
  }],
  ['锁和暂存必须匹配，清理中断的暂存时保留无关文件与旧备份', async (t, verifyFile) => {
    const target = temp(t);
    const file = (name: string): string => path.join(target, name);
    const run = (): Promise<Result[]> => install([], { target, key: KEY, log: () => {} });
    for (const name of ['.staging-347', '.staging-999999999', '.old-347-0']) {
      fs.mkdirSync(file(name + '/engines/ffmpeg'), { recursive: true });
      fs.writeFileSync(file(name + '/engines/ffmpeg/文件'), name);
    }
    fs.writeFileSync(file('.old-说明'), '保留');
    fs.writeFileSync(file('.install.lock'), '999999999');
    assert.deepEqual(await run(), []);
    assert.equal(fs.existsSync(file('.staging-999999999')), false);
    for (const name of ['.staging-347', '.old-347-0']) {
      await verifyFile(file(name + '/engines/ffmpeg/文件'), name);
    }
    await verifyFile(file('.old-说明'), '保留');
    fs.writeFileSync(file('.install.lock'), '{');
    await assert.rejects(run(), /安装锁/);
    await verifyFile(file('.install.lock'), '{');
    fs.unlinkSync(file('.install.lock'));
    fs.writeFileSync(file('installed.json.new'), '中断的安装记录');
    await assert.rejects(run(), /installed\.json\.new/);
    await verifyFile(file('installed.json.new'), '中断的安装记录');
  }],
  ['同名安装备份不能在提交时被清掉', async (t, verifyFile) => {
    const target = temp(t);
    const stage = path.join(target, '.staging-' + process.pid);
    const old = path.join(target, `.old-${process.pid}-0`);
    fs.mkdirSync(path.join(stage, 'a'), { recursive: true });
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, '原文件'), '保留');
    assert.throws(() => swapIn(['a'], stage, target), /备份/);
    await verifyFile(path.join(old, '原文件'), '保留');
    assert.equal(fs.existsSync(path.join(target, 'a')), false);
  }],
  ['中断后先核对锁与目录，再恢复并清理这次安装的暂存', async (t, verifyFile) => {
    const target = temp(t);
    const file = (name: string): string => path.join(target, name);
    const run = (): Promise<Result[]> => install([], { target, key: KEY, log: () => {} });
    const rel = loadSources().modules.media!.places[0]!;
    const move = { place: file(rel), staged: file('.staging-999999999/' + rel), backup: file('.old-999999999-0') };
    const lock = file('.install.lock');
    const journal = file('.install-journal.json');
    const manual = file('.staging-999999999/.tmp/自备文件');
    fs.mkdirSync(path.dirname(move.place), { recursive: true });
    fs.mkdirSync(path.dirname(manual), { recursive: true });
    fs.mkdirSync(move.backup);
    fs.writeFileSync(path.join(move.backup, '完整'), '旧版');
    const original = fs.statSync(move.backup, { bigint: true }).ino;
    fs.writeFileSync(journal, JSON.stringify({ moves: [move] }));
    fs.writeFileSync(lock, '999999998');
    await assert.rejects(run(), /恢复记录/);
    await verifyFile(lock, '999999998');
    fs.writeFileSync(lock, '999999999');
    fs.writeFileSync(manual, '核对');
    await assert.rejects(run(), /暂存/);
    await verifyFile(lock, '999999999');
    await verifyFile(manual, '核对');
    assert.ok(fs.existsSync(journal) && fs.existsSync(move.backup));
    fs.unlinkSync(manual);
    fs.writeFileSync(file('.staging-999999999/.tmp/requirements.txt'), '中断的暂存');
    assert.deepEqual(await run(), []);
    assert.equal(fs.statSync(move.place, { bigint: true }).ino, original);
    await verifyFile(path.join(move.place, '完整'), '旧版');
    assert.deepEqual(leftovers(target), []);
  }],
  ['当前进程号与未确认归属的暂存目录重名时不覆盖', async (t, verifyFile) => {
    const target = temp(t);
    const stage = path.join(target, '.staging-' + process.pid);
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, '原文'), '保留');
    const sources = loadSources();
    sources.modules.media!.steps[KEY] = [];
    await assert.rejects(install(['media'], { target, key: KEY, sources, log: () => {} }), /同名暂存/);
    await verifyFile(path.join(stage, '原文'), '保留');
  }],
  ['下载分片与其他文件共用硬链接时，拒绝写入或替换', async (t, verifyFile) => {
    const cache = temp(t);
    const spec = { name: 'demo', bytes: 100, sha256: '0'.repeat(64), urls: [] };
    const original = path.join(cache, '原文件');
    fs.writeFileSync(original, '保留');
    fs.linkSync(original, path.join(cache, '000000000000-demo.part'));
    await assert.rejects(obtain(spec, { cache }), /分片/);
    await verifyFile(original, '保留');
    assert.equal(fs.statSync(original).nlink, 2);
  }],
  ['普通分片能续传，完整的本地缓存不重复请求', async (t, verifyFile) => {
    const s = await scene(t);
    const spec = (s.sources.files as Sources['files']).model!;
    const cache = path.join(s.dir, '下载测试');
    fs.mkdirSync(cache);
    const ready = path.join(cache, spec.sha256.slice(0, 12) + '-model');
    fs.writeFileSync(ready + '.part', s.model.subarray(0, 35));
    await obtain(spec, { cache });
    await verifyFile(ready, s.model);
    assert.equal(fs.existsSync(ready + '.part'), false);
    await obtain(spec, { cache });
    assert.deepEqual(s.seen, ['/model bytes=35-']);
    fs.unlinkSync(ready);
    await obtain(spec, { cache });
    await verifyFile(ready, s.model);
    assert.deepEqual(s.seen, ['/model bytes=35-', '/model']);
  }],
];
for (const [name, run] of installChecks) {
  test(name, async (t) => {
    await run(t, async (file, expected) => {
      assert.equal(await fileSha(file), sha(Buffer.from(expected)), path.basename(file));
    });
  });
}

test('离线：用文件夹里下载好的文件，不联网，也不动用户的文件；内容不对的不用', posix, async (t) => {
  const s = await scene(t);
  const from = path.join(s.dir, '下载好的');
  fs.mkdirSync(from);
  await go(s);
  const files = s.sources.files as Record<string, { urls: string[] }>;
  const pack = Buffer.from(await (await fetch(files.pack!.urls[0]!)).arrayBuffer());
  fs.writeFileSync(path.join(from, 'model'), s.model);
  fs.writeFileSync(path.join(from, 'pack.tar.gz'), pack);
  for (const file of Object.values(files)) file.urls = file.urls.map((url) => url.replace(/:\d+\//, ':9/')); // 连不上的地址
  fs.rmSync(s.target, { recursive: true });
  assert.equal((await go(s, { from }))[0]!.ok, true);
  assert.deepEqual(fs.readdirSync(from).sort(), ['model', 'pack.tar.gz']);
  assert.equal(fs.statSync(path.join(from, 'model')).nlink, 1);
  fs.rmSync(s.target, { recursive: true });
  fs.writeFileSync(path.join(from, 'model'), 'x');
  const [result] = await go(s, { from });
  assert.equal(result!.ok, false);
  assert.match(result!.message, /--from/, '要告诉用户离线怎么办');
});

test('两个安装程序不能同时动一个目录；持锁的已经不在就接管', posix, async (t) => {
  const s = await scene(t);
  fs.mkdirSync(s.target, { recursive: true });
  const { startMark } = await import(new URL('process-mark.mjs', scripts).href) as { startMark: (pid: number) => string };
  const held = (record: object | number): void => fs.writeFileSync(path.join(s.target, '.install.lock'), JSON.stringify(record));
  held({ pid: process.ppid, mark: startMark(process.ppid) });
  await assert.rejects(go(s), /另一个安装程序/);
  held(999999999);
  assert.equal((await go(s))[0]!.ok, true);
  // 断电重启后，锁里那个号码正好被别的程序用着：不能一直等下去
  for (const stale of [{ pid: process.ppid, mark: '上次开机的标记' }, process.ppid]) {
    held(stale);
    assert.equal((await go(s))[0]!.ok, true);
  }
});

test('不支持自动安装的说清楚；一个装不上不耽误别的', posix, async (t) => {
  const s = await scene(t);
  const results = await install(['other', 'demo'], { target: s.target, sources: s.sources, key: KEY, info: INFO, log: () => {} });
  assert.deepEqual(results.map((r) => r.ok), [false, true]);
  assert.doesNotMatch(results[0]!.message, /\{components\}/);
});

test('缺系统库时给一条能照抄的命令，按这台电脑的软件管理工具来；认不出就不瞎给', () => {
  assert.match(libraryCommand((name) => name === 'apt-get'), /^sudo apt-get install .*libnss3/);
  assert.match(libraryCommand((name) => name === 'dnf'), /^sudo dnf install nss /);
  assert.equal(libraryCommand(() => false), '');
});

test('平台判断：musl、过旧的系统、Windows 都如实拒绝', () => {
  assert.match(systemProblem({ glibc: '2.28' }, { platform: 'linux', glibc: undefined }), /musl/);
  assert.match(systemProblem({ glibc: '2.28' }, { platform: 'linux', glibc: '2.17' }), /2\.17/);
  assert.equal(systemProblem({ glibc: '2.28' }, { platform: 'linux', glibc: '2.41' }), '');
  assert.match(systemProblem({ macos: '14.0' }, { platform: 'darwin', macos: '13.6' }), /13\.6/);
  assert.equal(systemProblem({ macos: '14.0' }, { platform: 'darwin', macos: '27.0' }), '');
  assert.throws(() => platformKey({ platform: 'win32', arch: 'x64' }), /OwlAgent-public-windows-dependencies\.zip.*一键安装依赖\.cmd/);
  assert.throws(() => platformKey({ platform: 'linux', arch: 'riscv64' }), /没有适合/);
});

test('来源清单：四个平台齐全，地址是官方 https，每个文件都有大小和摘要', async () => {
  const sources = loadSources();
  for (const [id, file] of Object.entries(sources.files)) {
    assert.match(file.sha256, /^[0-9a-f]{64}$/, id);
    assert.ok(file.bytes > 0 && file.digest && file.urls.length, id);
    for (const url of file.urls) assert.equal(new URL(url).protocol, 'https:', id);
  }
  const used = new Set<string>();
  for (const [id, module] of Object.entries(sources.modules)) {
    for (const [key, steps] of Object.entries(module.steps)) {
      for (const step of steps) {
        assert.ok(module.places.some((place) => step.to === place || step.to.startsWith(`${place}/`)), `${id} ${key}：${step.to} 不在会被整体替换的目录里`);
        if (step.file) { used.add(step.file); assert.ok(sources.files[step.file], `${id} 用了没登记的 ${step.file}`); }
        if (step.program) assert.ok(fs.existsSync(fileURLToPath(new URL(`../${step.program}`, scripts))), step.program);
      }
    }
  }
  assert.deepEqual(Object.keys(sources.files).filter((id) => !used.has(id)), [], '登记了却没人用的文件');
  for (const line of sources.pip.speech!.requirements) assert.match(line, /^[\w.-]+==[\w.]+( --hash=sha256:[0-9a-f]{64})+$/);
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
    for (const id of ['media', 'office', 'browser', 'voice']) assert.equal(planModule(sources, id, key).unsupported, undefined, `${id} ${key}`);
    for (const id of ['animation', 'promo']) assert.ok(planModule(sources, id, key).unsupported);
  }
  assert.match(planModule(sources, 'chat', 'darwin-x64').unsupported!, /OWLAGENT_LLAMA_SERVER/);
  // 官方的 Linux 办公软件要 glibc 2.34：较旧的系统在下载几百兆之前就要说清楚
  assert.match(systemProblem(planModule(sources, 'office', 'linux-x64').minimum!, { platform: 'linux', glibc: '2.31' }), /2\.34/);
  const rows = await list({ target: path.join(os.tmpdir(), '没有这个组件目录'), key: 'linux-x64' });
  assert.equal(rows.find((row) => row.id === 'voice')?.state, 'missing');
});
