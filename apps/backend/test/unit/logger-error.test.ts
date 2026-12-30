// 日志 Error 序列化（2026-08-22 真机「后端启动失败 {}」）：Error 实例必须拆成可读文本，绝不再落空壳。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('logger：Error 实例序列化为可读文本（带 errno code），不再是 {}', () => {
  const src = fs.readFileSync(new URL('../../src/core/logger.ts', import.meta.url), 'utf8');
  assert.ok(/v instanceof Error/.test(src), 'safeStringify 必须特判 Error 实例');
  assert.ok(/v\.name.*v\.message/.test(src), 'Error 必须拆出 name+message');
  assert.ok(/ErrnoException\)\.code/.test(src), '系统错误必须带 errno code（EADDRINUSE 这类排障命门）');
});

test('logger：Error 真序列化行为（运行时实证）', async () => {
  const { createLogger } = await import('../../src/core/logger.js');
  const log = createLogger('test');
  const err = Object.assign(new Error('listen EADDRINUSE: address in use'), { code: 'EADDRINUSE' });
  // 借 emit 的 stderr 路径抓一行：覆盖 process.stderr.write 一次
  let captured = '';
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: (s: string) => boolean }).write = (s: string) => { captured += String(s); return true; };
  try {
    log.error('后端启动失败', err);
  } finally {
    (process.stderr as { write: (s: string) => boolean }).write = orig;
  }
  assert.ok(captured.includes('listen EADDRINUSE'), `错误正文必须落日志（实得：${captured.slice(0, 120)}）`);
  assert.ok(captured.includes('code=EADDRINUSE'), 'errno code 必须落日志');
  assert.ok(!captured.includes('{}'), '绝不再落空壳 {}');
});
