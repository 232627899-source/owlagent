/**
 * Windows 选文件夹：窗口没弹成（公司策略限制 PowerShell、安全软件拦了编译、弹窗那步出错）一定带上原因，
 * 前端见到原因才会改用应用内选择框；用户自己点取消的不带。起进程换成桩，不弹真窗口。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import iconv from 'iconv-lite';
import { createKbTaskRouter, pickedResult, PICK_END, PICK_START } from '../../src/kbtask/routes.js';
import { mockRes, runRouteChain } from '../regression-helpers.js';

const none = Buffer.alloc(0);

test('哨兵齐了才算弹过窗口：有路径＝选了，空的＝取消；没有哨兵一定带原因', () => {
  const real = 'D:\\资料 汇总';
  assert.deepEqual(pickedResult(`日志${PICK_START}${real}${PICK_END}日志`, none, 0), { path: real });
  assert.deepEqual(pickedResult(`${PICK_START}${real}${PICK_END}`, Buffer.from('崩了'), 0xc0000005), { path: real }, '路径已经拿到，收尾时崩了不算失败');
  assert.deepEqual(pickedResult(`${PICK_START}${PICK_END}`, none, 0), { path: '' }, '用户取消不报错');
  assert.deepEqual(pickedResult('', none, 1), { path: '', error: '打不开系统选择框：退出码 1' });
  assert.deepEqual(pickedResult(`${PICK_START}半截`, none, null), { path: '', error: '打不开系统选择框：退出码 未知' });
  assert.deepEqual(pickedResult('', Buffer.from('INFO 外壳扩展\r\n没有注册类\r\n'), 3), { path: '', error: '打不开系统选择框：没有注册类' });
  const raw = '无法调用方法。此语言模式仅支持对核心类型进行方法调用。\r\n所在位置 行:1 字符: 1\r\n    + FullyQualifiedErrorId : MethodInvocationNotSupported\r\n';
  if (process.platform === 'win32') assert.match(pickedResult('', iconv.encode(raw, 'gbk'), 1).error ?? '', /：无法调用方法。此语言模式/, '中文 Windows 按 GBK 输出');
  assert.match(pickedResult('', Buffer.from(raw), 1).error ?? '', /：无法调用方法。此语言模式仅支持对核心类型进行方法调用。$/);
});

test('路由（桩）：脚本出错时写原因并以 3 退出，只有「用户取消」不算出错；回包带上 error', async () => {
  const realSpawn = cp.spawn;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const savedPublic = process.env.OWLAGENT_PUBLIC_MODE;
  let args: string[] = [];
  let play: (child: EventEmitter & { stdout: PassThrough; stderr: PassThrough }) => void = () => undefined;
  delete process.env.OWLAGENT_PUBLIC_MODE;
  Reflect.set(cp, 'spawn', (_file: string, a: string[]) => {
    args = a;
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    setImmediate(() => play(child));
    return child;
  });
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const pick = async (code: number, out: string, err: string): Promise<unknown> => {
    play = (child) => { child.stdout.write(out); child.stderr.write(err); setTimeout(() => child.emit('close', code), 20); };
    const res = mockRes({ username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} });
    runRouteChain(createKbTaskRouter({} as never), 'get', '/pick-folder', {}, res);
    for (const end = Date.now() + 5_000; res.body === undefined && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    return res.body;
  };
  try {
    assert.deepEqual(await pick(3, '', '没有注册类\n'), { path: '', error: '打不开系统选择框：没有注册类' });
    assert.deepEqual(await pick(0, `${PICK_START}${PICK_END}`, ''), { path: '' });
    assert.deepEqual(await pick(0, `${PICK_START}D:\\资料${PICK_END}`, ''), { path: 'D:\\资料' });
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
    Reflect.set(cp, 'spawn', realSpawn);
    syncBuiltinESMExports();
    if (savedPublic !== undefined) process.env.OWLAGENT_PUBLIC_MODE = savedPublic;
  }
  assert.equal(args[args.indexOf('-OutputFormat') + 1], 'Text', '不写它，5.1 会把报错打成一大段 XML');
  const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.ok(script.indexOf('try {') < script.indexOf('Add-Type') && script.indexOf('Add-Type') < script.indexOf('} catch {'), '编译那步也要接住');
  assert.match(script, /exit 3 \}/);
  assert.match(script, /if\(hr==unchecked\(\(int\)0x800704C7\)\) return "";\s+Marshal\.ThrowExceptionForHR\(hr\);/, '只有用户取消不算出错');
});
