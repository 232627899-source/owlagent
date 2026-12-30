// 文件级退出诊断与正常用例的输出相互独立。只启动自己的临时夹具。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import countReporter from '../../../../scripts/test-count-reporter.mjs';

const reporter = new URL('../../../../scripts/test-count-reporter.mjs', import.meta.url);
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-count-process-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('子进程直接退出只补充文件名和退出结果，断言失败仍由 spec 报告，计数格式保持原样', async (t) => {
  const cwd = temp(t);
  const out = path.join(cwd, 'counts.json');
  const env = { ...process.env, OWL_COUNTS_OUT: out };
  delete env.NODE_TEST_CONTEXT;
  fs.writeFileSync(path.join(cwd, 'exit.test.mjs'), 'process.exit(23);\n');
  fs.writeFileSync(path.join(cwd, 'ordinary.test.mjs'), [
    "import test from 'node:test';",
    "test('ordinary-pass', () => {});",
    "test('ordinary-fail', () => { throw new Error('intentional-error'); });",
  ].join('\n'));
  const r = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=' + reporter.href, '--test-reporter-destination=stdout',
    'exit.test.mjs', 'ordinary.test.mjs',
  ], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /ordinary-pass/);
  assert.match(r.stdout, /intentional-error/);
  const lines = r.stdout.split(/\r?\n/).filter((s) => s.startsWith('[test:process] '));
  assert.deepEqual(lines, ['[test:process] {"file":"exit.test.mjs","exitCode":23,"signal":null}']);
  const { default: { generatedAt, ...counts } } = await import(pathToFileURL(out).href, { with: { type: 'json' } });
  assert.ok(Number.isFinite(Date.parse(generatedAt)));
  assert.deepEqual(counts, { pass: 1, total: 3, failed: 2, skipped: 0, todo: 0, cancelled: 0, passCountsSkipped: false });
});

test('信号退出只显示文件名，不泄漏目录、普通异常原因或非信号文本', async (t) => {
  const previous = process.env.OWL_COUNTS_OUT;
  process.env.OWL_COUNTS_OUT = path.join(temp(t), 'counts.json');
  t.after(() => {
    if (previous === undefined) delete process.env.OWL_COUNTS_OUT;
    else process.env.OWL_COUNTS_OUT = previous;
  });
  const failure = (file, signal, overrides = {}) => ({
    type: 'test:fail',
    data: { file, nesting: 0, line: 1, column: 1, details: { error: {
      code: 'ERR_TEST_FAILURE', failureType: 'testCodeFailure', signal, exitCode: null, cause: 'private',
    } }, ...overrides },
  });
  const events = [
    failure('C:\\private\\one.test.ts', 'SIGTERM'),
    failure('/private/two.test.ts', 'SIGKILL'),
    failure('/private/not-a-signal', 'SIGTERM\n/private'),
    failure('/private/subtest', 'SIGTERM', { nesting: 1 }),
    failure('/private/assertion', 'SIGTERM', { line: 42 }),
    failure('/private/no-exit', null),
    { type: 'test:pass', data: {} },
  ];
  const output = [];
  for await (const line of countReporter(events)) output.push(line);
  assert.deepEqual(output, [
    '[test:process] {"file":"one.test.ts","exitCode":null,"signal":"SIGTERM"}\n',
    '[test:process] {"file":"two.test.ts","exitCode":null,"signal":"SIGKILL"}\n',
  ]);
});
