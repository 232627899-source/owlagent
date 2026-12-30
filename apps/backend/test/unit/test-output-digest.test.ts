// 门禁失败摘要（2026-09-11）：覆盖率门禁把后端全量套件的输出落盘，失败时摘出「哪几条挂了」打印出来。
//   起因：远端 CI 第二次跑两路都红在后端全量套件，日志里只剩一句「测试套件本身未通过」——红了看不见红在哪。
//   这里两层：① 摘要函数本身（各种输出形态）；② 门禁接线：造一个必挂的假套件真跑门禁，失败用例名必须出现在输出里。
import test from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyFailures, digestTestFailures } from '../../../../scripts/test-output-digest.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const GATE = path.join(root, 'scripts', 'coverage-gate.mjs');

// 与 node v24 spec 报告器的真实收尾同形（2026-09-11 本机用一支故意失败的测试实测过）
const SPEC_TAIL = [
  '✔ 一条会过的 (1.2ms)',
  '✖ 一条会挂的中文名 (0.6ms)',
  'ℹ tests 2',
  'ℹ suites 0',
  'ℹ pass 1',
  'ℹ fail 1',
  'ℹ duration_ms 134.2',
  '',
  '✖ failing tests:',
  '',
  'test at C:\\x\\a.test.mjs:3:1',
  '✖ 一条会挂的中文名 (0.6ms)',
  '  AssertionError [ERR_ASSERTION]: 故意失败',
  '      at TestContext.<anonymous> (file:///C:/x/a.test.mjs:3:33)',
  '',
];

test('摘要：有收尾汇总就取汇总那一段（失败用例名 + 报错都在），并带上计数', () => {
  const d = digestTestFailures(['✔ 前面很多条', ...SPEC_TAIL].join('\n'));
  assert.equal(d.kind, 'failing-section');
  assert.equal(d.lines[0].trim(), '✖ failing tests:');
  assert.ok(d.lines.includes('✖ 一条会挂的中文名 (0.6ms)'), '失败用例名必须在摘要里');
  assert.ok(d.lines.some((l) => l.includes('故意失败')), '报错信息必须在摘要里');
  assert.ok(!d.lines.includes('✔ 前面很多条'), '汇总之前通过的行不该混进来');
  assert.ok(d.summary.some((l) => l.trim() === 'ℹ fail 1'), '计数行要带上');
  assert.equal(d.omitted, 0);
  assert.equal(d.lines[d.lines.length - 1].trim() !== '', true, '末尾空行要去掉');
});

test('摘要：Windows 换行也认得出汇总段', () => {
  const d = digestTestFailures(SPEC_TAIL.join('\r\n'));
  assert.equal(d.kind, 'failing-section');
  assert.ok(d.lines.includes('✖ 一条会挂的中文名 (0.6ms)'));
});

test('摘要：带颜色控制码的输出（强制着色）也认得出汇总段，且摘出来的行不带控制码', () => {
  const colored = SPEC_TAIL.map((l) => (l.startsWith('✖') ? `\x1b[31m${l}\x1b[39m` : l)).join('\n');
  const d = digestTestFailures(colored);
  assert.equal(d.kind, 'failing-section');
  assert.ok(d.lines.includes('✖ 一条会挂的中文名 (0.6ms)'));
  assert.ok(!d.lines.some((l) => l.includes('\x1b')), '摘要里不该残留控制码');
});

test('摘要：出现多段汇总时取最后一段', () => {
  const first = ['✖ failing tests:', '', '✖ 旧的那条 (1ms)'];
  const d = digestTestFailures([...first, '✔ 中间', ...SPEC_TAIL].join('\n'));
  assert.equal(d.kind, 'failing-section');
  assert.ok(!d.lines.includes('✖ 旧的那条 (1ms)'), '不该取到前一段');
  assert.ok(d.lines.includes('✖ 一条会挂的中文名 (0.6ms)'));
});

test('摘要：套件半路崩了（没有收尾汇总）→ 收所有 ✖ 行 + 输出末尾', () => {
  const lines = ['✔ a (1ms)', '✖ 半路挂的那条 (2ms)', ...Array.from({ length: 60 }, (_, i) => `噪声 ${i}`), 'Error: 进程崩了', '    at 某处'];
  const d = digestTestFailures(lines.join('\n'));
  assert.equal(d.kind, 'marks-and-tail');
  assert.ok(d.lines.includes('✖ 半路挂的那条 (2ms)'), '标了 ✖ 的行必须收进来');
  assert.ok(d.lines.includes('Error: 进程崩了'), '崩溃栈（输出末尾）必须收进来');
  assert.ok(!d.lines.includes('噪声 0'), '末尾 40 行之外的噪声不收');
});

test('摘要：没有任何输出就如实说空，不编内容', () => {
  for (const t of ['', '\n\n', '   ']) {
    const d = digestTestFailures(t);
    assert.equal(d.kind, 'empty');
    assert.deepEqual(d.lines, []);
  }
});

test('摘要：超长时封顶，并如实报出还剩多少行没打', () => {
  const body = ['✖ failing tests:', ...Array.from({ length: 30 }, (_, i) => `✖ 第 ${i} 条 (1ms)`)];
  const d = digestTestFailures(body.join('\n'), { maxLines: 10 });
  assert.equal(d.lines.length, 10);
  assert.equal(d.omitted, 21, '31 行只打 10 行，剩 21 行必须如实报');
});

test('门禁接线：后端套件失败时，失败用例名真的打印出来（不再只剩一句「未通过」）', { timeout: 120_000 }, () => {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-covgate-digest-'));
  try {
    const be = path.join(fx, 'apps', 'backend');
    for (const dir of ['runtime', 'storage']) {
      fs.mkdirSync(path.join(be, 'src', dir), { recursive: true });
      fs.writeFileSync(path.join(be, 'src', dir, 'answer.ts'), 'export const answer = 42;\n', 'utf8');
    }
    fs.mkdirSync(path.join(fx, 'scripts'), { recursive: true });
    const loader = pathToFileURL(path.join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    fs.writeFileSync(path.join(be, 'fake-suite.mjs'), "import './src/runtime/answer.ts';\nimport './src/storage/answer.ts';\n", 'utf8');
    fs.writeFileSync(path.join(be, 'package.json'),
      JSON.stringify({ name: 'fx-backend', private: true, scripts: { test: `node --import ${loader} fake-suite.mjs` } }), 'utf8');
    const init = spawnSync(process.execPath, [GATE, '--root', fx, '--init-baseline'], {
      cwd: fx,
      encoding: 'utf8',
      // 子门禁初始化也会以写模式打开输出。继承父门禁路径会截断整套结果，留下大量空字节。
      env: { ...process.env, OWLAGENT_COVGATE_LOG: path.join(fx, 'out', 'init.log'), OWLAGENT_COVGATE_TIMEOUT_MS: '90000' },
    });
    assert.equal(init.status, 0, `显式初始化必须真实跑过：${init.stderr}`);
    // 再让同一夹具的套件失败，继续验证摘要接线，而不是绕过新的基线规则。
    fs.writeFileSync(path.join(be, 'fake-suite.mjs'),
      `process.stdout.write(${JSON.stringify(SPEC_TAIL.join('\n'))});\nprocess.exit(1);\n`, 'utf8');
    const log = path.join(fx, 'out', 'suite.log');
    const r = spawnSync(process.execPath, [GATE, '--root', fx], {
      cwd: fx,
      encoding: 'utf8',
      env: { ...process.env, OWLAGENT_COVGATE_LOG: log, OWLAGENT_COVGATE_TIMEOUT_MS: '90000' },
    });
    assert.equal(r.status, 1, '套件挂了门禁必须红');
    assert.match(r.stderr, /测试套件本身未通过/);
    assert.match(r.stderr, /一条会挂的中文名/, '失败用例名必须出现在门禁输出里');
    assert.match(r.stderr, /故意失败/, '报错信息必须出现在门禁输出里');
    assert.match(r.stderr, /ℹ fail 1/, '计数要带上');
    assert.ok(fs.existsSync(log) && fs.statSync(log).size > 0, '测试输出全文必须真落在指定的日志文件里');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

// ── 进程崩溃复验（2026-09-23）：只认「进程崩了」的两种形状；任何真断言失败都不重跑 ──
const CRASH_FILE = ['ℹ tests 3', 'ℹ pass 2', 'ℹ fail 1', 'ℹ cancelled 0', '', '✖ failing tests:', '',
  'test at test\\unit\\knowledge-recovery.test.ts:1:1', '✖ test\\unit\\knowledge-recovery.test.ts (1072.2995ms)', "  'test failed'", ''];
const CRASH_CODE = ['ℹ fail 1', 'ℹ cancelled 0', '', '✖ failing tests:', '',
  'test at test\\unit\\iso-wrapper-evidence.test.ts:54:1', '✖ ISO-EV-2 隔离后端没起来 (992.7708ms)',
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:', '  ', '  3221226505 !== 2', ''];
const REAL_FAIL = ['ℹ fail 1', 'ℹ cancelled 0', '', '✖ failing tests:', '',
  'test at test\\unit\\a.test.ts:3:1', '✖ 一条真挂的 (0.6ms)', '  AssertionError [ERR_ASSERTION]: 3 !== 4', ''];
const IMPORT_FAIL = ['ℹ fail 1', '', '✖ failing tests:', '',
  'test at test\\unit\\b.test.ts:1:1', '✖ test\\unit\\b.test.ts (12ms)', "  'test failed'", "  Error: Cannot find module '../../src/gone.js'", ''];

test('崩溃分类：整个文件没报出用例就退出、或子进程退出码 0xC0000409 → 算「进程崩了」', () => {
  const a = classifyFailures(CRASH_FILE.join('\n'));
  assert.equal(a.allCrash, true);
  assert.equal(a.items[0].title, 'test\\unit\\knowledge-recovery.test.ts');
  const b = classifyFailures(CRASH_CODE.join('\r\n'));
  assert.equal(b.allCrash, true, '退出码 3221226505 同样认');
  assert.equal(b.items[0].crash, true);
});

test('崩溃分类：真断言失败 / 导入报错 / 有取消 / 混着一条真失败 → 一律不算（不许靠重跑洗掉真回归）', () => {
  assert.equal(classifyFailures(REAL_FAIL.join('\n')).allCrash, false);
  assert.equal(classifyFailures(IMPORT_FAIL.join('\n')).allCrash, false, '文件级失败但带着报错栈＝真失败');
  const mixed = [...CRASH_FILE, ...REAL_FAIL.slice(REAL_FAIL.indexOf('✖ failing tests:') + 2)];
  assert.equal(classifyFailures(mixed.join('\n')).allCrash, false, '混着一条真失败就不重跑');
  const cancelled = CRASH_FILE.map((l) => (l === 'ℹ cancelled 0' ? 'ℹ cancelled 2' : l));
  assert.equal(classifyFailures(cancelled.join('\n')).allCrash, false, '有取消的不算');
  assert.deepEqual(classifyFailures('ℹ pass 3\nℹ fail 0').items, [], '没有失败汇总就没有可分类的');
});

/** 夹具：假套件按 FAKE_MODE 决定这一趟崩 / 真挂 / 通过（通过时往插桩目录写一份覆盖全文件的分片），并记被调了几次。 */
function crashFixture(): { fx: string; be: string } {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-covgate-crash-'));
  const be = path.join(fx, 'apps', 'backend');
  for (const dir of ['a', 'runtime', 'storage']) {
    fs.mkdirSync(path.join(be, 'src', dir), { recursive: true });
    fs.writeFileSync(path.join(be, 'src', dir, 'x.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
  }
  fs.mkdirSync(path.join(fx, 'scripts'), { recursive: true });
  const suite = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "const st = path.join(process.cwd(), 'runs.txt');",
    "const n = (fs.existsSync(st) ? Number(fs.readFileSync(st, 'utf8')) : 0) + 1;",
    "fs.writeFileSync(st, String(n));",
    "const mode = process.env.FAKE_MODE;",
    `const CRASH = ${JSON.stringify(CRASH_FILE.join('\n'))};`,
    `const REAL = ${JSON.stringify(REAL_FAIL.join('\n'))};`,
    "if ((mode === 'crash-then-pass' && n === 1) || mode === 'crash-twice') { process.stdout.write(CRASH); process.exit(1); }",
    "if (mode === 'real') { process.stdout.write(REAL); process.exit(1); }",
    "const result = ['a', 'runtime', 'storage'].map((dir) => {",
    "  const src = path.join(process.cwd(), 'src', dir, 'x.ts');",
    "  const len = fs.readFileSync(src, 'utf8').length;",
    "  return { url: pathToFileURL(src).href, functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: len, count: 1 }] }] };",
    "});",
    "fs.writeFileSync(path.join(process.env.NODE_V8_COVERAGE, 'fake-shard.json'), JSON.stringify({ result }));",
    "process.stdout.write('ℹ tests 3\\nℹ pass 3\\nℹ fail 0\\n');",
  ].join('\n');
  fs.writeFileSync(path.join(be, 'fake-suite.mjs'), suite + '\n', 'utf8');
  fs.writeFileSync(path.join(be, 'package.json'), JSON.stringify({ name: 'fx-backend', private: true, scripts: { test: 'node fake-suite.mjs' } }), 'utf8');
  return { fx, be };
}
const runCrashGate = (fx: string, mode: string) => spawnSync(process.execPath, [GATE, '--root', fx, '--init-baseline'], {
  cwd: fx,
  encoding: 'utf8',
  env: { ...process.env, FAKE_MODE: mode, OWLAGENT_COVGATE_LOG: path.join(fx, 'out', 'suite.log'), OWLAGENT_COVGATE_TIMEOUT_MS: '90000' },
});
const runsOf = (be: string) => Number(fs.readFileSync(path.join(be, 'runs.txt'), 'utf8'));

test('崩溃复验·门禁接线：第一趟只是进程崩了 → 整套重跑一趟、绿了就过，终端点名、台账记 crashRecheck', { timeout: 120_000 }, () => {
  const { fx, be } = crashFixture();
  try {
    const r = runCrashGate(fx, 'crash-then-pass');
    assert.equal(r.status, 0, '重跑绿就过：\n' + r.stdout + r.stderr);
    assert.equal(runsOf(be), 2, '恰好重跑一趟');
    assert.ok(/knowledge-recovery\.test\.ts/.test(r.stderr) && /进程崩了/.test(r.stderr), '第一趟崩在哪要点名：' + r.stderr.slice(0, 600));
    const rep = JSON.parse(fs.readFileSync(path.join(fx, 'scripts', 'coverage-report.json'), 'utf8')) as { crashRecheck?: { firstRun: Array<{ title: string }>; rerun: string } };
    assert.equal(rep.crashRecheck?.rerun, 'passed');
    assert.equal(rep.crashRecheck?.firstRun[0].title, 'test\\unit\\knowledge-recovery.test.ts', '台账里记着第一趟崩在哪');
    assert.ok(fs.existsSync(path.join(fx, 'out', 'suite.first.log')), '第一趟输出另存留底');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('崩溃复验·门禁接线：真断言失败 → 不重跑、当场红；崩了两趟 → 红', { timeout: 120_000 }, () => {
  const a = crashFixture();
  try {
    const r = runCrashGate(a.fx, 'real');
    assert.equal(r.status, 1, '真失败必须红');
    assert.equal(runsOf(a.be), 1, '真失败绝不靠重跑洗掉');
  } finally {
    fs.rmSync(a.fx, { recursive: true, force: true });
  }
  const b = crashFixture();
  try {
    const r = runCrashGate(b.fx, 'crash-twice');
    assert.equal(r.status, 1, '重跑还崩就红');
    assert.equal(runsOf(b.be), 2, '只重跑一趟，不无限重试');
    const rep = path.join(b.fx, 'scripts', 'coverage-report.json');
    assert.ok(!fs.existsSync(rep) || !/crashRecheck/.test(fs.readFileSync(rep, 'utf8')), '红了不写「复验通过」');
  } finally {
    fs.rmSync(b.fx, { recursive: true, force: true });
  }
});
