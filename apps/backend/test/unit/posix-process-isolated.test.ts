// 只在同步夹具内提供伪造的 /proc、系统命令与信号接收端。真实平台的端到端测试另见 posix-process.test.ts。
import assert from 'node:assert/strict';
import cp, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import {
  killPosixTree, ownStartMark, posixListeners, posixLoopbackPorts,
  posixProcessIdentity, posixProcessTable, realPath,
} from '../../src/runtime/posix-process.js';

const SELF = 7101;
type System = 'darwin' | 'linux' | 'win32';
type Command = { file: string; args: string[]; timeout: number; language: string; tz: string };
type Machine = {
  files: Map<string, string>; entries: Map<string, string[]>; links: Map<string, string>;
  programs: Map<string, string | Error>; calls: Command[]; signals: [number, string][];
  rejected: Set<number>; reads: string[];
};

function simulate(platform: System, run: (m: Machine) => void) {
  const m: Machine = {
    files: new Map(), entries: new Map(), links: new Map(), programs: new Map(),
    calls: [], signals: [], rejected: new Set(), reads: [],
  };
  const undo: (() => void)[] = [];
  const replace = (obj: object, name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(obj, name)!;
    Object.defineProperty(obj, name, { configurable: true, value });
    undo.push(() => { Object.defineProperty(obj, name, original); });
  };
  function get<T>(map: Map<string, T>, key: string): T {
    if (!map.has(key)) throw new Error('ENOENT ' + key);
    return map.get(key)!;
  }
  const execute = (file: string, args: string[], options: { timeout: number; env: NodeJS.ProcessEnv }) => {
    m.calls.push({ file, args, timeout: options.timeout, language: options.env.LC_ALL || '', tz: options.env.TZ || '' });
    const answer = get(m.programs, file);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const send = (pid: number, signal: string) => {
    m.signals.push([pid, signal]);
    if (m.rejected.has(pid)) throw new Error('ESRCH');
    return true;
  };
  try {
    replace(process, 'kill', send);
    replace(process, 'pid', SELF);
    replace(process, 'platform', platform);
    replace(cp, 'execFileSync', execute);
    replace(fs, 'existsSync', (p: string) => m.programs.has(p));
    replace(fs, 'readFileSync', (p: string) => { m.reads.push(p); return get(m.files, p); });
    replace(fs, 'readdirSync', (p: string) => get(m.entries, p));
    replace(fs, 'readlinkSync', (p: string) => get(m.links, p));
    replace(fs, 'realpathSync', (p: string) => get(m.links, p));
    syncBuiltinESMExports();
    assert.equal(execFileSync, execute);
    assert.equal(process.kill, send);
    run(m);
  } finally {
    for (const restore of undo.reverse()) restore();
    syncBuiltinESMExports();
  }
}

function procStat(state = 'S', start = 12345) {
  return '111 (中文 ) (node)) ' + state + ' 20 30 30 0 -1 4194304 1 0 0 0 5 6 0 0 20 0 11 0 ' + start + ' 1 2';
}

test('Linux 身份依据开机标识和节拍，主机校时只影响时间戳；拒绝僵尸、缺少启动时刻与消失的进程', () => {
  simulate('linux', ({ files, links, reads, calls }) => {
    const base = '/proc/' + SELF;
    const image = '/安装 目录/runtime/node';
    const entry = '/安装 目录/app/服务.js';
    files.set(base + '/stat', procStat());
    files.set(base + '/cmdline', image + '\0' + entry + '\0\0');
    links.set(base + '/exe', image + ' (deleted)');
    assert.equal(posixProcessIdentity(0), null);
    assert.equal(reads.length, 0);
    assert.equal(posixProcessIdentity(SELF), null);
    files.set('/proc/stat', 'ctxt 421\n');
    assert.equal(posixProcessIdentity(SELF), null);
    files.set('/proc/stat', 'ctxt 421\nbtime 1700000000\n');
    files.set('/proc/sys/kernel/random/boot_id', 'offline-boot\n');
    assert.deepEqual(posixProcessIdentity(SELF), {
      image, createdAt: 1_700_000_123_450, startMark: 'offline-boot:12345',
      commandLine: '"' + image + '" "' + entry + '" ', argv: [image, entry, ''],
    });
    files.set('/proc/stat', 'btime 1700000005\n');
    assert.equal(posixProcessIdentity(SELF)?.createdAt, 1_700_000_128_450);
    assert.equal(ownStartMark(), 'offline-boot:12345');
    assert.equal(reads.filter((p) => p.endsWith('/boot_id')).length, 1);
    files.set(base + '/stat', procStat('Z'));
    assert.equal(posixProcessIdentity(SELF), null);
    files.set(base + '/stat', procStat('R', 333));
    assert.equal(ownStartMark(), 'offline-boot:333');
    links.delete(base + '/exe');
    assert.equal(posixProcessIdentity(SELF), null);
    assert.equal(calls.length, 0);
  });
});

test('macOS 用 ps 的 UTC 时间和 lsof 的文件映射核对带空格的路径，不信任残缺命令行', () => {
  simulate('darwin', ({ programs, links, calls }) => {
    const image = '/应用 文件夹/Node';
    const cmd = image + ' /用户/服务 目录/main.js';
    const row = 'Ss   Wed Dec  3 07:05:09 2025     ' + cmd;
    programs.set('/bin/ps', row);
    programs.set('/usr/sbin/lsof', 'p8123\nftxt\nn' + image + '\nftxt\nn/lib/shared');
    links.set(image, '/实路径/node');
    assert.deepEqual(posixProcessIdentity(8123), {
      image: '/实路径/node', createdAt: Date.UTC(2025, 11, 3, 7, 5, 9), commandLine: cmd,
    });
    assert.deepEqual(calls.map(({ file, args }) => [file, args]), [
      ['/bin/ps', ['-ww', '-o', 'stat=,lstart=,command=', '-p', '8123']],
      ['/usr/sbin/lsof', ['-a', '-p', '8123', '-d', 'txt', '-Fn']],
    ]);
    assert.ok(calls.every((c) => c.language === 'en_US.UTF-8' && c.tz === 'UTC' && c.timeout === 5000));
    links.clear();
    assert.equal(realPath(image), image);
    programs.set('/usr/sbin/lsof', 'p8123\nnnode');
    assert.equal(posixProcessIdentity(8123), null);
    programs.set('/bin/ps', row.replace('Ss', 'Z+'));
    assert.equal(posixProcessIdentity(8123), null);
    assert.equal(calls.at(-1)?.file, '/bin/ps');
    programs.set('/bin/ps', new Error('process exited'));
    assert.equal(posixProcessIdentity(8123), null);
    assert.equal(ownStartMark(), undefined);
  });
});

function tcp(...entries: [string, number, number][]) {
  return ['sl local_address rem_address st', ...entries.map(([addr, port, inode]) =>
    '0: ' + addr + ':' + port.toString(16) + ' 00000000:0000 0A 0:0 00:0 0 1000 0 ' + inode)].join('\n');
}

test('Linux 按 socket inode 对应监听进程，查不到归属保留 0，端口/文件描述符被复用时不得认领', () => {
  simulate('linux', ({ files, entries, links }) => {
    assert.equal(posixListeners(), null);
    assert.equal(posixLoopbackPorts(111), null);
    files.set('/proc/net/tcp', tcp(['0100007F', 61111, 50], ['00000000', 61112, 51],
      ['0101A8C0', 61113, 52], ['0100007F', 61114, 53], ['0100007F', 61115, 54]));
    assert.deepEqual(posixListeners([60000]), new Map());
    assert.deepEqual(posixListeners([61111]), new Map([[61111, 0]]));
    entries.set('/proc', ['net', '111', '222', '333']);
    entries.set('/proc/111/fd', ['1', '2', '3', '4', '5', '6']);
    entries.set('/proc/222/fd', ['1', '2']);
    for (const [fd, inode] of [[1, 50], [2, 51], [3, 52], [4, 53]]) links.set('/proc/111/fd/' + fd, 'socket:[' + inode + ']');
    links.set('/proc/111/fd/5', 'pipe:[51]');
    links.set('/proc/222/fd/1', 'socket:[53]');
    links.set('/proc/222/fd/2', 'socket:[55]');
    assert.deepEqual(posixListeners([61111, 61113, 61115]), new Map([[61111, 111], [61113, 111], [61115, 0]]));
    assert.deepEqual(posixLoopbackPorts(111, 61112), [61112, 61111]);
    assert.deepEqual(posixListeners([61114], true), new Map([[61114, 0]]));
    files.set('/proc/net/tcp6', tcp(['0000000000000000FFFF00000100007F', 61111, 55]));
    assert.deepEqual(posixListeners([61111], true), new Map([[61111, 0]]));
    assert.deepEqual(posixLoopbackPorts(111, 61111), [61112]);
  });
});

test('macOS 只有 lsof 能认进程，netstat 仅补未知占用，查询失败与无人监听要分开', () => {
  simulate('darwin', ({ programs, calls }) => {
    const lsof = '/usr/bin/lsof';
    const netstat = '/usr/sbin/netstat';
    programs.set(lsof, 'p111\nn127.0.0.1:61111\nn*:61112\nn[::1]:61114\np222\nn*:61113\n');
    programs.set(netstat, 'tcp4 0 0 *.61115 *.* LISTEN\ntcp6 0 0 *.61116 *.* LISTEN');
    assert.equal(posixListeners([61111])?.get(61111), 111);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ['-nP', '-iTCP:61111', '-sTCP:LISTEN', '-Fpn']);
    assert.equal(posixListeners([61115])?.get(61115), 0);
    assert.equal(calls.at(-1)?.file, netstat);
    assert.equal(posixListeners()?.get(61116), 0);
    assert.deepEqual(posixListeners([61111, 61114], true), new Map([[61111, 111]]));
    assert.deepEqual(posixLoopbackPorts(111, 61112), [61112, 61111]);
    assert.deepEqual(calls.at(-1)?.args, ['-nP', '-i4TCP', '-sTCP:LISTEN', '-Fpn']);
    programs.set(lsof, Object.assign(new Error('no match'), { status: 1, stdout: '' }));
    assert.deepEqual(posixListeners([61115]), new Map([[61115, 0]]));
    assert.deepEqual(posixListeners(undefined, true), new Map());
    programs.set(netstat, new Error('unavailable'));
    programs.set(lsof, 'p111\nn127.0.0.1:61111\n');
    assert.deepEqual(posixListeners(), new Map([[61111, 111]]));
    programs.set(lsof, Object.assign(new Error('failed'), { status: 2 }));
    assert.equal(posixListeners(), null);
  });
});

test('Linux 进程表忽略查询中退出、损坏、僵尸与非数字目录，保留完整命令行', () => {
  simulate('linux', ({ entries, files }) => {
    assert.equal(posixProcessTable(), null);
    entries.set('/proc', ['net', '1', '111', '112', '113', '114']);
    files.set('/proc/111/stat', procStat());
    files.set('/proc/111/cmdline', '/node\0/中文 路径/入口.js\0');
    files.set('/proc/112/stat', procStat('Z'));
    files.set('/proc/113/stat', 'bad');
    files.set('/proc/114/stat', procStat());
    assert.deepEqual(posixProcessTable(), [{ pid: 111, ppid: 20, pgid: 30, command: '/node /中文 路径/入口.js' }]);
  });
});

test('清理前先取进程表，按组和子孙顺序处理，保护自身、同组、1 号和无关进程', () => {
  simulate('darwin', ({ programs, calls, signals, rejected }) => {
    for (const pid of [0, 1, -100, 1.2, 2 ** 31, SELF]) assert.equal(killPosixTree(pid), false);
    assert.equal(calls.length, 0);
    assert.equal(signals.length, 0);
    const ps = '/bin/ps';
    const tree = '100 1 100 父\n101 100 100 子\n102 101 102 孙\n103 1 103 其他\n';
    programs.set(ps, tree + SELF + ' 1 7100 自己');
    rejected.add(102);
    assert.equal(killPosixTree(100, 'SIGTERM'), true);
    assert.deepEqual(signals.splice(0), [[-100, 'SIGTERM'], [102, 'SIGTERM'], [101, 'SIGTERM'], [100, 'SIGTERM']]);
    assert.deepEqual(calls[0].args, ['-axww', '-o', 'pid=,ppid=,pgid=,command=']);
    programs.set(ps, tree + SELF + ' 100 100 自己');
    assert.equal(killPosixTree(100), true);
    assert.deepEqual(signals.splice(0), [[102, 'SIGKILL'], [101, 'SIGKILL'], [100, 'SIGKILL']]);
    programs.set(ps, '101 1 100 已被收养\n' + SELF + ' 1 7100 自己');
    rejected.add(100);
    assert.equal(killPosixTree(100), true);
    assert.deepEqual(signals.splice(0), [[-100, 'SIGKILL'], [100, 'SIGKILL']]);
    programs.set(ps, new Error('unavailable'));
    assert.equal(posixProcessTable(), null);
    assert.equal(killPosixTree(100), false);
    assert.deepEqual(signals, [[100, 'SIGKILL']]);
  });
});

test('其他平台不把无效进程号或未实现的监听查询当作可用凭据', () => {
  simulate('win32', ({ calls, signals, reads }) => {
    assert.equal(posixProcessIdentity(111), null);
    assert.equal(posixListeners(), null);
    assert.deepEqual(posixLoopbackPorts(-1), []);
    assert.deepEqual([calls, signals, reads], [[], [], []]);
  });
});
