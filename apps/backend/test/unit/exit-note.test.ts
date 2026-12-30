// e2e 并行门禁失败说明（2026-09-16）：没有任何输出就红的那种，至少要把「怎么退出的」如实带出来——
//   进程崩溃（Windows NTSTATUS）、被信号杀、脚本自己非零退出，三种要一眼分得开；成功时一个字都不加。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeFailedExit } from '../_exit-note.mjs';

test('e2e 失败说明：成功不加字；脚本自己判失败只报退出码；有输出就不说「没有任何输出」', () => {
  assert.equal(describeFailedExit({ code: 0, output: '' }), '', '成功时一个字都不加（尾巴原样）');
  assert.equal(describeFailedExit({ code: 1, output: '  FAIL 某条断言' }), '［退出码 1］');
  assert.equal(describeFailedExit({ code: 2, output: '' }), '［退出码 2·没有任何输出］');
});

test('e2e 失败说明：Windows 进程崩溃按 NTSTATUS 报十六进制 + 认得出的名字；认不出的也照报十六进制', () => {
  const s = describeFailedExit({ code: 3221226505, output: '' });
  assert.equal(s, '［退出码 3221226505＝0xC0000409·进程崩溃（栈缓冲区溢出检测）·没有任何输出］', '今天撞上的那种崩溃一眼可辨');
  assert.equal(describeFailedExit({ code: 0xc0000005, output: 'x' }), '［退出码 3221225477＝0xC0000005·进程崩溃（访问越界）］');
  assert.equal(describeFailedExit({ code: 0xc0000135, output: '' }), '［退出码 3221225781＝0xC0000135·进程崩溃·没有任何输出］', '不在名单里的崩溃码照样报十六进制，不装认识');
});

test('e2e 失败说明：被信号杀（无退出码）如实报信号', () => {
  assert.equal(describeFailedExit({ code: null, signal: 'SIGTERM', output: '' }), '［退出码 无·信号 SIGTERM·没有任何输出］');
  assert.equal(describeFailedExit({ code: null, signal: 'SIGKILL', output: '半截输出' }), '［退出码 无·信号 SIGKILL］');
});
