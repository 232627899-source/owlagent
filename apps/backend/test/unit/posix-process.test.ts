// macOS / Linux 进程事实查询（runtime/posix-process.ts）：解析函数用真实输出样本逐条钉；
// 能真跑的（身份、端口归属、整树终止）在当前系统上真起进程验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  addOtherUsers, descendantsOf, isSinglePid, killPosixTree, parseDarwinPs, parseLsofListeners, parseNetstatPorts, parseProcNetTcp, parseProcStat, parsePsTable,
  posixListeners, posixLoopbackPorts, posixProcessIdentity, posixProcessTable,
} from '../../src/runtime/posix-process.js';

const POSIX = process.platform === 'darwin' || process.platform === 'linux';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('进程号：0、负数、小数、超范围都不算（它们在 kill 里代表整组或全部进程）', () => {
  for (const bad of [0, -1, -4321, 1.5, NaN, 2 ** 31, '12', null]) assert.equal(isSinglePid(bad), false, String(bad));
  assert.equal(isSinglePid(1234), true);
});

test('Linux /proc/<pid>/stat：进程名里有空格和括号也能取对父进程、进程组和启动节拍', () => {
  const tail = 'S 77 4242 4242 0 -1 4194304 1 0 0 0 5 6 0 0 20 0 11 0 987654 1 2 3';
  assert.deepEqual(parseProcStat(`4242 (node) ${tail}`), { state: 'S', ppid: 77, pgid: 4242, startTicks: 987654 });
  assert.deepEqual(parseProcStat(`4242 (a) b (c)) ${tail}`), { state: 'S', ppid: 77, pgid: 4242, startTicks: 987654 });
  assert.equal(parseProcStat('garbage'), null);
});

test('Linux /proc/net/tcp：只取监听状态，IPv6 行同样认', () => {
  const raw = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:2253 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51234 1 0000000000000000 100 0 0 10 0
   1: 0100007F:2253 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 51240 1 0000000000000000 20 4 30 10 -1
   2: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 60000 1 0000000000000000 100 0 0 10 0
`;
  assert.deepEqual(parseProcNetTcp(raw), [{ port: 8787, inode: '51234' }, { port: 8080, inode: '60000' }]);
});

test('macOS lsof 逐字段输出：同一进程多个端口、IPv6 地址', () => {
  const map = parseLsofListeners('p120\nf20\nn127.0.0.1:8787\nf21\nn[::1]:8788\np300\nf9\nn*:22\n');
  assert.deepEqual([...map], [[8787, 120], [8788, 120], [22, 300]]);
});

test('发给 127.0.0.1 的关停请求只认回环和通配地址，跳过网卡和 ::1 上同号的端口', () => {
  const raw = ['0100007F', '00000000', '0200007F', '0101A8C0', '00000000000000000000000001000000', '0000000000000000FFFF00000100007F']
    .map((addr, i) => '0: ' + addr + ':2253 00000000:0000 0A 0:0 00:0 0 1000 0 ' + i).join('\n');
  assert.deepEqual(parseProcNetTcp('header\n' + raw, true).map(r => r.inode), ['0', '1', '5']);
  const lsof = 'p120\nn127.0.0.1:8787\nn[::1]:8788\nn*:8789\nn127.0.0.2:8790\nn0.0.0.0:8791\np123\nn127.0.0.1:8789\n';
  assert.deepEqual([...parseLsofListeners(lsof, true)], [[8787, 120], [8789, 0], [8791, 120]]);
  assert.deepEqual(posixLoopbackPorts(0), []);
});

test('macOS ps：单位数日期、命令行含空格、僵尸进程', () => {
  const row = parseDarwinPs('Ss   Wed Dec  3 07:05:09 2026     /a b/node /中 文/index.js\n');
  assert.deepEqual(row, { zombie: false, createdAt: Date.UTC(2026, 11, 3, 7, 5, 9), commandLine: '/a b/node /中 文/index.js' });
  assert.equal(parseDarwinPs('Z+   Wed Dec 23 07:05:09 2026     <defunct>')?.zombie, true);
  assert.equal(parseDarwinPs(''), null);
});

test('进程表与后代：三代都在内、父在前，不把兄弟进程算进来', () => {
  const rows = parsePsTable('  1 0 1 /sbin/init\n 10 1 10 a\n 11 10 10 b c\n 12 11 12 d\n 20 1 20 e\n');
  assert.equal(rows[2].command, 'b c');
  assert.deepEqual(descendantsOf(rows, 10), [10, 11, 12]);
  assert.deepEqual(descendantsOf(rows, 20), [20]);
});

test('真跑：含空格、括号和中文的路径，映像、命令行、创建时间都对得上', { skip: !POSIX }, async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'owl 进程 (真跑) '));
  const script = path.join(dir, '睡 觉.js');
  fs.writeFileSync(script, "console.log('up'); setInterval(() => {}, 1000);");
  const before = Date.now();
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((r) => child.stdout!.once('data', r));
    const who = posixProcessIdentity(child.pid!);
    assert.ok(who, '自己起的进程必须查得到');
    assert.equal(who.image, fs.realpathSync(process.execPath));
    assert.ok(who.commandLine.includes(script), who.commandLine);
    assert.ok(Math.abs(who.createdAt - before) < 5_000, `创建时间差 ${who.createdAt - before} 毫秒`);
    assert.equal(posixProcessIdentity(0), null);
    assert.equal(posixProcessIdentity(99_999_991), null);
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真跑：端口归属认得出是谁，没人听时是空表而不是查询失败', { skip: !POSIX }, async () => {
  const server = net.createServer();
  const port: number = await new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
  assert.equal(posixListeners([port])?.get(port), process.pid);
  assert.equal(posixLoopbackPorts(process.pid, port)?.[0], port);
  assert.ok(!posixLoopbackPorts(99_999_991, port)?.includes(port));
  await new Promise((r) => server.close(r));
  const after = posixListeners([port]);
  assert.ok(after, '没人听不等于查不到');
  assert.equal(after.has(port), false);
});

test('macOS：netstat 的监听行认得出端口（IPv4、IPv6、任意地址），别的状态不算', () => {
  const raw = [
    'Active Internet connections (including servers)',
    'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
    'tcp4       0      0  127.0.0.1.8787         *.*                    LISTEN     ',
    'tcp46      0      0  *.443                  *.*                    LISTEN     ',
    'tcp6       0      0  fe80::1%lo0.99         *.*                    LISTEN     ',
    'tcp4       0      0  127.0.0.1.50001        127.0.0.1.8788         ESTABLISHED',
    '',
  ].join('\n');
  assert.deepEqual(parseNetstatPorts(raw), [8787, 443, 99]);
  // lsof 只列得出自己名下的：别的用户在听的端口补成 0（有人占用、不知道是谁），自己的进程号不能被盖掉。
  assert.deepEqual([...addOtherUsers(new Map([[443, 77]]), raw, new Set([8787, 443, 1234]))], [[443, 77], [8787, 0]]);
  assert.deepEqual([...addOtherUsers(new Map(), raw).keys()], [8787, 443, 99]);
});

test('真跑：父进程已先退出，仍能按进程组收掉留下的子孙；别的进程不受影响', { skip: !POSIX }, async () => {
  // 组长起一个子进程后立刻退出，子进程改挂到 1 号进程名下——只有「整组结束」找得回来。
  const leader = spawn(process.execPath, ['-e', "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setTimeout(()=>process.exit(),150)"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  try {
    const orphan = Number(await new Promise((r) => leader.stdout!.once('data', (d) => r(String(d)))));
    await new Promise((r) => leader.once('exit', r));
    assert.ok(posixProcessTable()!.some((row) => row.pid === orphan), '子进程此刻还活着');
    assert.equal(killPosixTree(leader.pid!), true);
    await sleep(300);
    assert.equal(posixProcessTable()!.some((row) => row.pid === orphan), false, '同组的子孙必须一起收掉');
    assert.equal(bystander.exitCode, null);
    assert.equal(bystander.signalCode, null);
    assert.equal(killPosixTree(process.pid), false, '绝不对自己动手');
    assert.equal(killPosixTree(1), false);
    assert.equal(killPosixTree(-1), false);
  } finally {
    bystander.kill('SIGKILL');
  }
});
