// 日志行里的控制字符换成看得见的 \xNN（2026-09-23 自检 A3）：一条报错把对方回的一段压缩字节原样带进日志，
// 当天日志夹进 NUL 等控制字符，整份被读文件工具当成二进制——AI 读不了、也搜不到自己的日志。
import test from 'node:test';
import assert from 'node:assert/strict';

test('visibleControls：控制字符换成 \\xNN，制表 / 换行 / 回车与中文原样', async () => {
  const { visibleControls } = await import('../../src/core/logger.js');
  assert.equal(visibleControls('a\u0000b\u001f\u008bc'), 'a\\x00b\\x1f\\x8bc');
  assert.equal(visibleControls('中文\t制表\r\n换行'), '中文\t制表\r\n换行');
  assert.equal(visibleControls('\u007f'), '\\x7f');
});

test('visibleControls：终端颜色码整段去掉、内容一字不少；不成形的孤立 ESC 仍换成看得见的写法（2026-09-24 自检 v2·N12）', async () => {
  const { visibleControls } = await import('../../src/core/logger.js');
  // 真机原样：浏览器导航失败的 Call log 续行
  assert.equal(
    visibleControls('\u001b[2m  - navigating to "https://www.baidu.com/", waiting until "domcontentloaded"\u001b[22m'),
    '  - navigating to "https://www.baidu.com/", waiting until "domcontentloaded"',
  );
  assert.equal(visibleControls('\u001b[31m红字\u001b[0m 与 \u001b[1;32m绿字\u001b[m'), '红字 与 绿字');
  assert.equal(visibleControls('\u001b[2K\u001b[1G进度 50%'), '进度 50%', '清行 / 移光标这类也只是格式');
  assert.equal(visibleControls('a\u001bb'), 'a\\x1bb', '不成形的 ESC 不猜，照旧换成 \\x1b（信息不丢）');
  assert.equal(visibleControls('数组下标 a[2m] 与 [31m] 原样'), '数组下标 a[2m] 与 [31m] 原样', '没有 ESC 打头的方括号是正文，一个字不动');
});

test('写出去的日志行里不再有 NUL 等控制字符（运行时实证）', async () => {
  const { createLogger } = await import('../../src/core/logger.js');
  const log = createLogger('test');
  let captured = '';
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: (s: string) => boolean }).write = (s: string) => {
    captured += String(s);
    return true;
  };
  try {
    log.warn('建连失败：Unexpected token \u001f, "\u001f\u008b\u0008\u0000" is not valid JSON');
  } finally {
    (process.stderr as { write: (s: string) => boolean }).write = orig;
  }
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(captured), `日志行不许再带控制字符（实得：${JSON.stringify(captured)}）`);
  assert.ok(captured.includes('\\x1f\\x8b\\x08\\x00'), '换成看得见的写法、信息不丢');
  assert.ok(captured.endsWith('\n'), '行尾换行照旧');
});
