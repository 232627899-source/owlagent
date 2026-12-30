/**
 * Windows 上测完 MCP 连接要整棵收：npx 只是启动器，真正的服务是它拉起的子进程。
 * 要趁启动器还在时收，先结束它就找不到归属了。结束进程树的命令换成桩，在哪个系统上都能跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { probeStdioMcp } from '../../src/mcp/stdio-client.js';

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** 会应答握手、但不会随输入关闭而退出的服务（自己开着定时器）。 */
const SERVER = `
setInterval(() => {}, 1000);
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === 1) console.log(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 't' } } }));
  if (m.id === 2) console.log(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'a' }] } }));
});`;

test('Windows：测通了、超时了，都对启动器还活着的那棵树下手，服务不留在后台', async () => {
  const realExec = cp.execFile;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const calls: Array<{ file: string; args: string[]; alive: boolean }> = [];
  Reflect.set(cp, 'execFile', (file: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
    calls.push({ file, args, alive: alive(Number(args.at(-1))) });
    cb(null, '');
  });
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    const good = await probeStdioMcp(process.execPath, ['-e', SERVER], {}, 20_000);
    assert.deepEqual([good.ok, good.tools], [true, ['a']], good.error);
    const slow = await probeStdioMcp(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {}, 300);
    assert.match(slow.error ?? '', /超时/);
    const gone = await probeStdioMcp(process.execPath, ['-e', ''], {}, 20_000);
    assert.match(gone.error ?? '', /提前退出/);
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
    Reflect.set(cp, 'execFile', realExec);
    syncBuiltinESMExports();
  }
  assert.deepEqual(calls.map((c) => [c.file, c.args.slice(0, 3), c.alive]), [
    ['taskkill', ['/T', '/F', '/PID'], true],
    ['taskkill', ['/T', '/F', '/PID'], true],
  ], '已经自己退出的不再去结束，它的进程号可能已经归了别人');
  for (const end = Date.now() + 5_000; calls.some((c) => alive(Number(c.args.at(-1)))) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!calls.some((c) => alive(Number(c.args.at(-1)))), '命令没收干净时，启动器本身也要结束掉');
});
