// 日志别裸打（2026-09-27 本机自检 F-22）：
//   飞书官方组件的日志不再裸打多行到控制台：一行、带模块名、进统一日志；同一句 10 分钟只记一次、合并次数随下一条带出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { sdkLogger } from '../../src/channels/sdk-logger.js';

function captureStderr(body: () => void): string[] {
  const lines: string[] = [];
  const orig = process.stderr.write;
  const origOut = process.stdout.write;
  const grab = (s: string | Uint8Array): boolean => {
    lines.push(String(s));
    return true;
  };
  Object.assign(process.stderr, { write: grab });
  Object.assign(process.stdout, { write: grab });
  try {
    body();
  } finally {
    Object.assign(process.stderr, { write: orig });
    Object.assign(process.stdout, { write: origOut });
  }
  return lines;
}

test('通道组件日志：一行、带模块名；同一句 10 分钟只记一次，合并次数随下一条带出；错误码不同也算同一句', () => {
  let t = 1_000_000;
  const lg = sdkLogger('feishu-sdk', { now: () => t });
  const lines = captureStderr(() => {
    lg.error('[ws]', 'write EPROTO C4750000:error:0A0000C6:SSL routines\n');
    t += 5_000;
    lg.error('[ws]', 'write EPROTO 580E0000:error:0A0000C6:SSL routines\n');
    lg.error('[ws]', 'connect failed');
    t += 11 * 60_000;
    lg.error('[ws]', 'write EPROTO E86A0000:error:0A0000C6:SSL routines\n');
    lg.debug('不记');
    lg.trace('不记');
  });
  assert.equal(lines.length, 3, lines.join(''));
  assert.match(lines[0], /\[WARN\] \(feishu-sdk\) 通道组件：\[ws\] write EPROTO C4750000:error:0A0000C6:SSL routines\n$/);
  assert.match(lines[1], /通道组件：\[ws\] connect failed\n$/);
  assert.match(lines[2], /\[ws\] write EPROTO E86A0000.*（前 10 分钟里同样的又出现 1 次，已合并）\n$/);
});

test('通道组件的一般信息照常记（info 级），对象参数压成一行 JSON', () => {
  const lg = sdkLogger('feishu-sdk', { now: () => 0 });
  const lines = captureStderr(() => lg.info('client ready', { a: 1 }));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[INFO\] \(feishu-sdk\) 通道组件：client ready \{"a":1\}\n$/);
});
