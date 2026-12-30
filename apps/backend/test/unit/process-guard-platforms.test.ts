// 守卫档案与短锁使用独立临时文件。系统查询、信号、心跳均在同步夹具中接管，拒绝转到真实进程。
import assert from 'node:assert/strict';
import cp, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readJsonStrict } from '../../src/storage/revision-store.js';
import { tryInstanceLock } from '../../../../scripts/instance-lock.mjs';
import { ProcessGuard, readSupervisorLock, supervisorMissing, type GuardRecord } from '../../src/runtime/process-guard.js';

const PID = 9101, SELF = 9102, PORT = 61231;
const created = Date.UTC(2025, 11, 3, 7, 5, 9);
const token = 'a'.repeat(24);

type Scene = {
  dir: string; file: string; lock: string; entry: string; image: string; guard: ProcessGuard;
  save: (values?: Partial<GuardRecord>) => void; readonly record: GuardRecord;
  commands: string[]; signals: [number, number][]; aliases: Map<string, string>;
  commandLine: string; owner: number | 'unknown' | 'error'; failedQuery?: boolean; denied?: boolean;
  beforeQuery?: () => void; beforeRead?: () => void; beforeCreate?: () => void; pulse?: () => void;
};

function fixture(platform: 'win32' | 'darwin' | 'linux', run: (m: Scene) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-guard 中文 '));
  const file = path.join(dir, 'backend-guard.json');
  const lock = path.join(dir, 'supervisor.lock');
  const entry = path.join(dir, '安装 目录', 'index.js');
  const image = platform === 'win32' ? path.join(dir, '运行 目录', 'node.exe') : '/虚拟 运行目录/node';
  const read = fs.readFileSync, write = fs.writeFileSync, exists = fs.existsSync;
  const undo: (() => void)[] = [];
  const replace = (obj: object, name: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(obj, name)!;
    Object.defineProperty(obj, name, { configurable: true, value });
    undo.push(() => { Object.defineProperty(obj, name, descriptor); });
  };
  const m: Scene = {
    dir, file, lock, entry, image, aliases: new Map(), owner: PID, commands: [], signals: [],
    commandLine: platform === 'win32' ? '"' + image + '" "' + entry + '"' : image + ' ' + entry,
    get guard() { return guard; },
    get record() {
      const value = readJsonStrict<GuardRecord | null>(file, null);
      assert.ok(value && typeof value.pid === 'number' && typeof value.token === 'string', '未写入有效的实例档案');
      return value;
    },
    save: (values = {}) => write(file, JSON.stringify({
      pid: PID, token, entry, image, port: PORT, processCreatedAt: created, startedAt: created + 1000,
      heartbeatAt: Date.now() - 120_000, ...values,
    })),
  };
  let guard: ProcessGuard;
  const send = (pid: number, signal: number) => {
    m.signals.push([pid, signal]);
    if (m.denied) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    if (pid !== PID && pid !== SELF) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    return true;
  };
  const execute = (name: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    m.commands.push(name);
    if (name === 'powershell.exe' || name === '/bin/ps') {
      m.beforeQuery?.();
      if (m.failedQuery) throw new Error('query unavailable');
      if (name === '/bin/ps') return 'Ss Wed Dec  3 07:05:09 2025 ' + m.commandLine;
      if (options.env?.OWLAGENT_QUERY_PID !== String(PID)) throw new Error('unexpected PID');
      return JSON.stringify({ executablePath: image, creationAt: new Date(created).toISOString(), commandLine: m.commandLine });
    }
    if (name === '/usr/sbin/lsof' && args.includes('txt')) return 'p' + PID + '\nftxt\nn' + image;
    if (m.owner === 'error') throw new Error('port lookup unavailable');
    if (name === '/usr/sbin/lsof') return m.owner === 'unknown' ? '' : 'p' + m.owner + '\nn127.0.0.1:' + PORT;
    if (name === '/usr/sbin/netstat') return 'tcp4 0 0 *.' + PORT + ' *.* LISTEN';
    if (name === 'netstat') return 'TCP 127.0.0.1:' + (m.owner === SELF ? PORT + 1 : PORT) + ' 0.0.0.0:0 LISTENING ' + m.owner;
    throw new Error('unexpected command: ' + name);
  };
  const proc = new Map([
    ['/proc/stat', 'btime 1700000000\n'], ['/proc/sys/kernel/random/boot_id', 'test-boot'],
    ['/proc/' + PID + '/stat', PID + ' (node) S 77 4242 4242 0 -1 4194304 1 0 0 0 5 6 0 0 20 0 11 0 42 1 2'],
    ['/proc/' + PID + '/cmdline', image + '\0' + entry + '\0'],
  ]);
  try {
    replace(process, 'kill', send);
    replace(process, 'pid', SELF);
    replace(process, 'platform', platform);
    replace(process, 'execPath', image);
    replace(cp, 'execFileSync', execute);
    replace(os, 'uptime', () => 2000);
    replace(globalThis, 'setInterval', (tick: () => void) => { m.pulse = tick; return { unref() {} }; });
    replace(globalThis, 'clearInterval', () => { m.pulse = undefined; });
    replace(fs, 'realpathSync', (p: string) => m.aliases.get(p) ?? p);
    replace(fs, 'readlinkSync', (p: string) => {
      if (p === '/proc/' + PID + '/exe') return image + ' (deleted)';
      throw new Error('unexpected link: ' + p);
    });
    replace(fs, 'existsSync', (p: string) => {
      if (['/bin/ps', '/usr/sbin/lsof', '/usr/sbin/netstat'].includes(p)) return true;
      return p.startsWith(dir + path.sep) && exists(p);
    });
    replace(fs, 'readFileSync', (p: string, encoding: BufferEncoding) => {
      if (p === file) m.beforeRead?.();
      if (p === file || p === lock) return read(p, encoding);
      if (proc.has(p)) return proc.get(p);
      throw new Error('unexpected read: ' + p);
    });
    replace(fs, 'writeFileSync', (p: string | number, data: string, options: fs.WriteFileOptions) => {
      if (p === file) m.beforeCreate?.();
      if (typeof p !== 'number' && !p.startsWith(dir + path.sep)) throw new Error('unexpected write: ' + p);
      return write(p, data, options);
    });
    syncBuiltinESMExports();
    assert.equal(execFileSync, execute);
    assert.equal(process.kill, send);
    guard = new ProcessGuard(dir, { expectedEntry: entry, port: PORT + 1 });
    try { run(m); } finally { guard.release(); }
    assert.ok(m.signals.every(([, sig]) => sig === 0), '核对身份时只允许探测存活');
  } finally {
    for (const restore of undo.reverse()) restore();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function refuses(guard: ProcessGuard, reason: RegExp) {
  const result = guard.verifyStopTarget();
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, reason);
}

test('macOS 搬迁后的中文路径须完整命中，保留的符号链接可核对，其他安装入口和仅子串命中不能停止', () => {
  fixture('darwin', (m) => {
    const old = path.join(m.dir, '原 位置', 'index.js');
    m.save({ entry: old });
    m.commandLine = m.image + ' ' + old;
    refuses(m.guard, /^entry-mismatch/);
    m.aliases.set(old, m.entry);
    m.commandLine = m.image + ' --old=' + old + '.bak ' + old + ' --run';
    assert.equal(m.guard.verifyStopTarget().ok, true);
    m.commandLine = m.image + ' --old=' + old + ' ' + old + '.bak';
    refuses(m.guard, /^entry-mismatch/);
    assert.equal(m.record.entry, old);
    assert.equal(m.record.token, token);
  });
});

test('实例心跳过期时按档案中的原端口核对；仍在监听、其他账号占用或端口查询失败都保留原档案', () => {
  for (const platform of ['darwin', 'win32'] as const) {
    fixture(platform, (m) => {
      m.save();
      const before = m.record;
      for (const owner of platform === 'darwin' ? [PID, 'unknown', 'error'] as const : [PID, 'error'] as const) {
        m.owner = owner;
        assert.equal(m.guard.acquire(), false);
        assert.deepEqual(m.record, before);
      }
      assert.ok(m.commands.includes(platform === 'darwin' ? '/usr/sbin/lsof' : 'netstat'));
      m.failedQuery = true;
      refuses(m.guard, /^image-query-failed/);
      assert.equal(m.guard.acquire(), false);
      assert.deepEqual(m.record, before);
    });
  }
});

test('Linux 校时后仍按启动节拍确认，PID 重用时即使映像、入口相同也拒绝', () => {
  fixture('linux', (m) => {
    m.save({ startMark: 'test-boot:42' });
    assert.equal(m.guard.imageMatches(m.record), true);
    assert.equal(m.guard.verifyStopTarget().ok, true);
    m.save({ startMark: 'test-boot:41' });
    assert.equal(m.guard.imageMatches(m.record), false);
    refuses(m.guard, /^process-start-mismatch/);
  });
});

test('Windows 旧守卫用启动时间核对，核验中途换了令牌也不得拿到其他实例的停止凭据', () => {
  fixture('win32', (m) => {
    m.save({ image: m.image + '.old' });
    refuses(m.guard, /^image-mismatch/);
    m.save({ processCreatedAt: created - 60_000 });
    refuses(m.guard, /^process-start-mismatch/);
    m.save({ processCreatedAt: undefined, startedAt: created - 60_000 });
    refuses(m.guard, /^process-start-mismatch/);
    m.save({ processCreatedAt: undefined });
    assert.equal(m.guard.verifyStopTarget().ok, true);
    m.beforeQuery = () => m.save({ token: 'b'.repeat(24) });
    refuses(m.guard, /^token-mismatch/);
    m.guard.release();
    assert.equal(m.record.token, 'b'.repeat(24));
  });
});

test('进程存在但无权访问时，不能报监督器失联，也不能误认后端退出并接管', () => {
  fixture('win32', (m) => {
    assert.equal(readSupervisorLock(m.dir).exists, false);
    fs.writeFileSync(m.lock, JSON.stringify({ pid: PID, heartbeatAt: created }));
    m.denied = true;
    const state = readSupervisorLock(m.dir, created + 1000);
    assert.equal(state.alive, true);
    assert.equal(supervisorMissing(state), false);
    m.save({ heartbeatAt: Date.now() });
    m.failedQuery = true;
    refuses(m.guard, /^image-query-failed/);
    assert.equal(m.guard.acquire(), false);
    assert.equal(m.record.token, token);
  });
});

test('本进程核验可以不依赖系统查询服务，同 PID 的令牌被替换后也要保护新记录', () => {
  fixture('win32', (m) => {
    m.failedQuery = true;
    assert.equal(m.guard.acquire(), true);
    const target = m.guard.verifyStopTarget();
    assert.equal(target.ok, true);
    assert.equal(m.commands.length, 0);
    const replacement = { ...m.record, token };
    m.save(replacement);
    refuses(m.guard, /^token-mismatch/);
    m.guard.release();
    assert.deepEqual(m.record, replacement);
  });
});

test('独占建档遭遇新实例或磁盘拒绝时不覆盖文件，释放短锁后仍可重新启动', () => {
  fixture('win32', (m) => {
    const release = tryInstanceLock(m.file);
    assert.ok(release);
    try { assert.equal(m.guard.acquire(), false); } finally { release(); }
    m.beforeCreate = () => { m.save(); throw Object.assign(new Error('already held'), { code: 'EEXIST' }); };
    assert.equal(m.guard.acquire(), false);
    assert.equal(m.record.token, token);
    fs.unlinkSync(m.file);
    m.beforeCreate = () => { throw Object.assign(new Error('access denied'), { code: 'EACCES' }); };
    assert.throws(() => m.guard.acquire(), /access denied/);
    assert.deepEqual(fs.readdirSync(m.dir), []);
    m.beforeCreate = undefined;
    assert.equal(m.guard.acquire(), true);
    assert.equal(m.record.pid, SELF);
    m.guard.release();
    assert.deepEqual(fs.readdirSync(m.dir), []);
  });
});

test('心跳遇到短暂读错不改守卫，连续丢失须重新确认监听者，新实例接手后不补写也不删除', () => {
  fixture('win32', (m) => {
    assert.equal(m.guard.acquire(), true);
    const own = m.record;
    let reads = 0;
    m.beforeRead = () => {
      if (++reads === 2) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    };
    m.pulse!();
    assert.equal(reads, 2);
    m.beforeRead = undefined;
    assert.deepEqual(m.record, own);
    fs.unlinkSync(m.file);
    m.pulse!();
    assert.equal(m.commands.length, 0);
    m.pulse!();
    assert.equal(fs.existsSync(m.file), false);
    m.owner = SELF;
    m.pulse!();
    assert.equal(m.record.token, own.token);
    m.save();
    m.pulse!();
    assert.equal(m.pulse, undefined);
    m.guard.release();
    assert.equal(m.record.token, token);
  });
});

test('监督器锁内容损坏时健康检查只报告未知，不按空记录认定失联或授权停止；旧锁只检查存活', () => {
  fixture('win32', (m) => {
    for (const value of ['{', 'null', '[]', 'false', '42', '"invalid"', '{}']) {
      fs.writeFileSync(m.lock, value);
      fs.writeFileSync(m.file, value);
      const state = readSupervisorLock(m.dir);
      assert.deepEqual(state, { exists: true, pid: null, heartbeatAt: null, alive: false, stale: false, ageMs: -1, launcher: '' });
      assert.equal(supervisorMissing(state), false);
      refuses(m.guard, /^no-guard-file/);
    }
    assert.equal(m.signals.length, 0);
    fs.writeFileSync(m.lock, JSON.stringify({ pid: PID, startedAt: created, launcher: 'script' }));
    const old = readSupervisorLock(m.dir, created + 10 * 3600_000);
    assert.equal(old.ageMs, -1);
    assert.equal(old.alive, true);
    assert.equal(supervisorMissing(old), false);
    assert.deepEqual(m.signals, [[PID, 0]]);
  });
});
