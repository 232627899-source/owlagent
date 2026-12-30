// T154 · 覆盖率门禁单测（2026-09-06）：全目录统计 + 「只涨不降」基线 + 核心目录 90% 硬线。
//   全程走 `--from <桩分片目录>` + `--root <夹具仓库>` 离线口，**绝不真跑 npm test、绝不碰工作树**。
//   反向自检就在这里：每条「该红」的情形都真跑一遍脚本、真看退出码，不是只读源码字面。
import test from 'node:test';
import assert from 'node:assert';
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const GATE = path.join(root, 'scripts', 'coverage-gate.mjs');

/** 夹具仓库：12 个普通目录 + runtime/storage 两个核心目录，各一个源文件（行数可指定）。 */
function buildFixture(lineCounts: Record<string, number> = {}): { fx: string; dirs: string[] } {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-covgate-fx-'));
  const dirs = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'tol', 'runtime', 'storage'];
  for (const d of dirs) {
    const n = lineCounts[d] ?? 10;
    const body = Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n');
    const abs = path.join(fx, 'apps/backend/src', d, 'x.ts');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body + '\n', 'utf8');
  }
  fs.mkdirSync(path.join(fx, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(fx, 'cov'), { recursive: true });
  return { fx, dirs };
}

/** 造一份 V8 分片：每个目录的文件覆盖前 N 行（缺省＝全覆盖）。 */
function writeShard(fx: string, dirs: string[], coverLines: Record<string, number> = {}) {
  const result = dirs.map((d) => {
    const abs = path.join(fx, 'apps/backend/src', d, 'x.ts');
    const source = fs.readFileSync(abs, 'utf8');
    const lines = source.split('\n');
    const n = coverLines[d] ?? lines.length;
    let end = 0;
    for (let i = 0; i < n && i < lines.length; i++) end += lines[i].length + 1;
    end = Math.min(end, source.length);
    return { url: pathToFileURL(abs).href, functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: end, count: 1 }] }] };
  });
  fs.writeFileSync(path.join(fx, 'cov', 'shard.json'), JSON.stringify({ result }), 'utf8');
}

const runGate = (fx: string, args: string[] = []) =>
  spawnSync(process.execPath, [GATE, '--root', fx, '--from', path.join(fx, 'cov'), ...args], { encoding: 'utf8', shell: false });
const readReport = (fx: string) =>
  JSON.parse(fs.readFileSync(path.join(fx, 'scripts', 'coverage-report.json'), 'utf8')) as {
    byDir: Record<string, { covered: number; lines: number; pct: number }>;
    baselineByDir: Record<string, { pct: number }>;
    files: Array<{ file: string; pct: number }>;
    total: { pct: number };
    rules: Record<string, unknown>;
    generatedAt: string;
    measurementVersion?: number;
    coverageShards?: { directory: string; retained: boolean };
    // #9 断案器：仅当本次有目录跌破基线时门禁才写这个字段（正常绿跑没有）
    regressionDetail?: Array<{ dir: string; files: Array<{ file: string; uncovered: number[] }> }>;
  };

test('T154 全目录统计：桩分片跑出 ≥10 个目录的 pct，且每个都是 0~100 的有限数', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    const r = runGate(fx, ['--init-baseline']);
    assert.strictEqual(r.status, 0, '全覆盖的夹具必须绿：\n' + r.stdout + r.stderr);
    const rep = readReport(fx);
    assert.match(r.stdout, /首次基线已显式初始化（measurementVersion=3）/);
    const keys = Object.keys(rep.byDir);
    assert.ok(keys.length >= 10, `按目录统计至少 10 个目录（实测 ${keys.length}）`);
    for (const k of keys) {
      const p = rep.byDir[k].pct;
      assert.ok(Number.isFinite(p) && p >= 0 && p <= 100, `${k} 的 pct 不是合法百分数：${p}`);
    }
    assert.ok(rep.byDir['src/runtime'] && rep.byDir['src/a'], '核心目录与普通目录都要在 byDir 里');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('T154 外部临时线程：按 source map 归回原始文件，转译目录移出 src 也不丢覆盖', () => {
  const { fx, dirs } = buildFixture();
  try {
    const original = path.join(fx, 'apps/backend/src/runtime/x.ts');
    const source = fs.readFileSync(original, 'utf8');
    writeShard(fx, dirs.filter((d) => d !== 'runtime'));
    const generated = path.join(fx, 'tmp', 'worker', 'runtime', 'x.ts');
    fs.mkdirSync(path.dirname(generated), { recursive: true });
    const url = pathToFileURL(generated).href;
    const cache = {
      url,
      lineLengths: [source.length],
      data: { sourceRoot: '', sources: [pathToFileURL(original).href], sourcesContent: [source], names: [], mappings: 'AAAA' },
    };
    const entry = { url, functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] }] };
    fs.writeFileSync(path.join(fx, 'cov', 'worker.json'), JSON.stringify({ result: [entry], 'source-map-cache': { [url]: cache } }), 'utf8');
    const r = runGate(fx, ['--init-baseline']);
    assert.strictEqual(r.status, 0, '临时线程的已覆盖源码必须映射回原文件：\n' + r.stdout + r.stderr);
    const rep = readReport(fx);
    assert.equal(rep.byDir['src/runtime'].pct, 100, '映射成功后按原始文件的真实执行区间计数');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('T154 只涨不降：某目录覆盖率掉下去 → 门禁当场红并报出目录名与两个百分数', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    assert.strictEqual(runGate(fx, ['--init-baseline']).status, 0, '先立基线（必须绿）');
    writeShard(fx, dirs, { a: 9 }); // 100% → 90%
    const r2 = runGate(fx);
    assert.notStrictEqual(r2.status, 0, '目录覆盖率跌破基线必须红');
    assert.ok(/src\/a/.test(r2.stderr), '错误必须点名目录：' + r2.stderr.slice(0, 300));
    assert.ok(/100/.test(r2.stderr) && /90/.test(r2.stderr), '错误必须给出基线与本次两个百分数：' + r2.stderr.slice(0, 300));
    // 劣化跑绝不许把基线洗低（否则「掉一次→红→再跑一次就绿」）
    const rep = readReport(fx);
    assert.strictEqual(rep.baselineByDir['src/a'].pct, 100, '劣化跑不许把基线写低');
    assert.strictEqual(rep.byDir['src/a'].pct, 90, 'byDir 记的是本次实测（如实记录）');
    assert.notStrictEqual(runGate(fx).status, 0, '再跑一次仍必须红（基线没被冲掉）');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('T154 容差 0.5pp 是有意设的：0.25pp 的毫厘抖动不红，0.75pp 的真下降照红', () => {
  const { fx, dirs } = buildFixture({ tol: 400 }); // 400 行 ⇒ 1 行 = 0.25pp，够分辨容差两侧
  try {
    writeShard(fx, dirs);
    assert.strictEqual(runGate(fx, ['--init-baseline']).status, 0, '先立基线');
    writeShard(fx, dirs, { tol: 399 }); // 100% → 99.75%（跌 0.25pp）
    const jitter = runGate(fx);
    assert.strictEqual(jitter.status, 0, 'V8 在并发跑下的毫厘抖动不该天天假红：\n' + jitter.stderr.slice(0, 300));
    writeShard(fx, dirs, { tol: 397 }); // 100% → 99.25%（跌 0.75pp）
    const real = runGate(fx);
    assert.notStrictEqual(real.status, 0, '超出容差的真下降必须红（容差不是免死金牌）');
    assert.ok(/src\/tol/.test(real.stderr), '错误必须点名 src/tol：' + real.stderr.slice(0, 300));
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('known-gaps #9 断案器：目录跌破基线时把「哪几行没盖到」逐文件倒出来（行号合并成段·写进留档）', () => {
  // 间歇赛跑（87 行同签名时有时无）原先只有目录级数字、根因靠猜；跌破即倒行号，下次 flake 自己报家门。
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    assert.strictEqual(runGate(fx, ['--init-baseline']).status, 0, '先立基线（必须绿）');
    writeShard(fx, dirs, { a: 9 }); // src/a 100% → 90%
    const r2 = runGate(fx);
    assert.notStrictEqual(r2.status, 0, '跌破必须红');
    assert.ok(/src\/a[^ ]* 未覆盖 \d+ 行：[\d]/.test(r2.stderr), '必须倒「哪几行没盖到」（文件名+行数+行号段）：' + r2.stderr.slice(0, 400));
    assert.ok(/\d+-\d+|\d+/.test(r2.stderr.split('未覆盖')[1] || ''), '行号段必须带真行号');
    const rep = readReport(fx);
    const detail = rep.regressionDetail;
    assert.ok(detail && detail[0] && detail[0].dir === 'src/a', '留档带 regressionDetail（构件里就能看明细）');
    assert.ok((detail?.[0]?.files?.[0]?.uncovered?.length ?? 0) > 0, '明细里真有未覆盖行号数组');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('T154 核心目录 90% 硬线原样保留、0 容差（全目录统计是另加的一套口径，绝不顶掉它）', () => {
  const { fx, dirs } = buildFixture({ runtime: 1000 });
  try {
    writeShard(fx, dirs);
    assert.strictEqual(runGate(fx, ['--init-baseline']).status, 0, '先立全覆盖基线');
    writeShard(fx, dirs, { runtime: 899 }); // 89.9%
    const r = runGate(fx);
    assert.notStrictEqual(r.status, 0, '核心模块低于 90% 必须红');
    assert.ok(/低于 90%/.test(r.stderr) && /runtime/.test(r.stderr), '错误必须说清是核心模块 90% 硬线：' + r.stderr.slice(0, 300));
    const rep = readReport(fx);
    assert.equal((rep.rules as { coreModules: { linePctMin: number } }).coreModules.linePctMin, 90, '90% 硬线的数字不许被改小');
    assert.ok(rep.files.some((f) => f.file.startsWith('src/runtime/')), '核心目录仍要逐文件列出（老字段一个不删）');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('T154 涨了要把基线写高（棘轮朝好的方向走）', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs, { a: 9 }); // 先立一个 90% 的基线
    assert.strictEqual(runGate(fx, ['--init-baseline']).status, 0, '首跑立基线');
    assert.strictEqual(readReport(fx).baselineByDir['src/a'].pct, 90);
    writeShard(fx, dirs, { a: 10 }); // 涨到 100%
    assert.strictEqual(runGate(fx).status, 0, '涨了当然绿');
    assert.strictEqual(readReport(fx).baselineByDir['src/a'].pct, 100, '涨上去的覆盖率必须成为新基线（下次掉回来就红）');
    writeShard(fx, dirs, { a: 9 }); // 掉回 90%
    assert.notStrictEqual(runGate(fx).status, 0, '掉回旧值必须红——这才叫只涨不降');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

type ShardFunction = {
  functionName: string;
  ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
};

const coverageReportPath = (fx: string) => path.join(fx, 'scripts', 'coverage-report.json');

function initBaseline(fx: string) {
  const r = runGate(fx, ['--init-baseline']);
  assert.strictEqual(r.status, 0, '显式初始化夹具基线必须成功：\n' + r.stdout + r.stderr);
}

function writeFixtureSource(fx: string, dir: string, source: string) {
  const abs = path.join(fx, 'apps/backend/src', dir, 'x.ts');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, source, 'utf8');
  return abs;
}

function writeShardWithAFunctions(fx: string, dirs: string[], functions: ShardFunction[]) {
  writeShard(fx, dirs);
  const file = path.join(fx, 'cov', 'shard.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const aUrl = pathToFileURL(path.join(fx, 'apps/backend/src/a/x.ts')).href;
  const entry = data.result.find((row: { url: string }) => row.url === aUrl);
  if (!entry) throw new Error('夹具必须包含 src/a/x.ts');
  entry.functions = functions;
  fs.writeFileSync(file, JSON.stringify(data), 'utf8');
}

function readRealTsxCoverage(realCov: string, url: string, sourceLength: number) {
  const candidates: Array<{ entry: any; map: any }> = [];
  for (const name of fs.readdirSync(realCov).filter((name) => name.endsWith('.json'))) {
    const data = JSON.parse(fs.readFileSync(path.join(realCov, name), 'utf8'));
    const cache = data['source-map-cache'] || {};
    for (const row of data.result || []) {
      const map = cache[row.url] || (row.url === url ? cache[url] : null);
      if (row.url === url || map?.data?.sources?.includes(url)) candidates.push({ entry: row, map });
    }
  }
  return candidates.find(({ entry, map }) => map?.data?.mappings
    && entry.functions?.some((fn: ShardFunction) => fn.ranges.some((range) => range.endOffset > sourceLength))) || null;
}

function assertPersistentFailure(fx: string, message: RegExp) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = runGate(fx);
    assert.notStrictEqual(r.status, 0, `第 ${attempt + 1} 次也必须红：\n${r.stdout}${r.stderr}`);
    assert.match(`${r.stdout}${r.stderr}`, message);
  }
}

test('coverage-ranges：点映射和空区间只补窄边界，普通区间不扩边，失败不回退 root', async () => {
  const { normalizeCoverageEntry } = await import('../../../../scripts/coverage-ranges.mjs');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const encode = (value: number) => {
    let rest = value < 0 ? -value * 2 + 1 : value * 2;
    let out = '';
    do {
      let digit = rest % 32;
      rest = Math.floor(rest / 32);
      if (rest) digit += 32;
      out += alphabet[digit];
    } while (rest);
    return out;
  };
  const points = [[0, 0], [5, 4], [10, 8], [20, 16], [30, 24], [40, 28]];
  let previousGenerated = 0;
  let previousOriginal = 0;
  const mappings = points.map(([generated, original]) => {
    const segment = [generated - previousGenerated, 0, 0, original - previousOriginal].map(encode).join('');
    previousGenerated = generated;
    previousOriginal = original;
    return segment;
  }).join(',');
  const source = 'x'.repeat(80);
  const cache = {
    lineLengths: [source.length],
    data: { sources: ['file:///fixture.ts'], sourcesContent: [source], names: [], mappings },
  };
  const entry = {
    url: 'file:///generated.js',
    functions: [{ functionName: 'f', ranges: [
      { startOffset: 0, endOffset: 45, count: 1 },
      { startOffset: 5, endOffset: 20, count: 1 },
      { startOffset: 10, endOffset: 20, count: 0 },
      { startOffset: 11, endOffset: 19, count: 0 },
      { startOffset: 40, endOffset: 45, count: 0 },
    ] }],
  };
  assert.deepEqual(normalizeCoverageEntry(entry, cache, source), [{
    functionName: 'f',
    ranges: [
      { startOffset: 0, endOffset: 28, count: 1 },
      { startOffset: 4, endOffset: 8, count: 1 },
      { startOffset: 8, endOffset: 16, count: 0 },
      { startOffset: 8, endOffset: 16, count: 0 },
    ],
  }], '正常 min<max 必须原样返回；点映射用 end 处的下一段补边，空区间用左右邻段补边，无右边界则省略');
});

function writeMappedRuntimeShard(fx: string, dirs: string[], options: {
  sourceRoot?: string;
  sources?: string[];
  sourcesContent?: string[];
  mapUrl?: string;
} = {}) {
  const original = path.join(fx, 'apps/backend/src/runtime/x.ts');
  const source = fs.readFileSync(original, 'utf8');
  writeShard(fx, dirs.filter((d) => d !== 'runtime'));
  const generated = path.join(fx, 'tmp', 'worker', 'generated.js');
  fs.mkdirSync(path.dirname(generated), { recursive: true });
  const url = pathToFileURL(generated).href;
  const cache = {
    url: options.mapUrl ?? null,
    lineLengths: [source.length],
    data: {
      sourceRoot: options.sourceRoot ?? '',
      sources: options.sources ?? [pathToFileURL(original).href],
      ...(options.sourcesContent !== undefined ? { sourcesContent: options.sourcesContent } : {}),
      names: [],
      mappings: 'AAAA',
    },
  };
  const entry = { url, functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] }] };
  fs.writeFileSync(path.join(fx, 'cov', 'worker.json'), JSON.stringify({ result: [entry], 'source-map-cache': { [url]: cache } }), 'utf8');
}

test('coverage-gate：相对 sources 与 sourceRoot 按 source map URL 归回原文件', () => {
  const { fx, dirs } = buildFixture();
  try {
    const original = path.join(fx, 'apps/backend/src/runtime/x.ts');
    writeMappedRuntimeShard(fx, dirs, {
      mapUrl: 'maps/generated.js.map',
      sourceRoot: '../../../apps/backend/src',
      sources: ['runtime/x.ts'],
      sourcesContent: [fs.readFileSync(original, 'utf8')],
    });
    const r = runGate(fx, ['--init-baseline']);
    assert.strictEqual(r.status, 0, '相对路径必须以 maps/generated.js.map 为基准解析，而不是按进程 cwd：\n' + r.stdout + r.stderr);
    assert.equal(readReport(fx).byDir['src/runtime'].pct, 100);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('coverage-gate：无 sourcesContent 时按已解析源码路径选择 source 并映射', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeMappedRuntimeShard(fx, dirs);
    const r = runGate(fx, ['--init-baseline']);
    assert.strictEqual(r.status, 0, '路径已明确归回时，缺少内嵌源码不应把整份映射丢空：\n' + r.stdout + r.stderr);
    assert.equal(readReport(fx).byDir['src/runtime'].pct, 100);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('coverage-gate：有 sourcesContent 时仍校验与当前源码一致', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    const original = path.join(fx, 'apps/backend/src/runtime/x.ts');
    writeMappedRuntimeShard(fx, dirs, { sourcesContent: [fs.readFileSync(original, 'utf8') + '\n// stale'] });
    const r = runGate(fx);
    assert.notStrictEqual(r.status, 0, '内嵌源码不一致时不得靠路径匹配强行映射');
    assert.equal(readReport(fx).byDir['src/runtime'].pct, 0, '不一致的映射必须丢空，不能伪造成已覆盖');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('P1-25-A 反例：外层正区间不能盖住独占源码行的内层零计数分支', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    const source = 'export function branch(flag: boolean) {\n  if (flag) {\n    return 1;\n  }\n  return 0;\n}\n';
    const abs = writeFixtureSource(fx, 'a', source);
    assert.strictEqual(source.split('\n')[2], '    return 1;', '未走分支必须独占一行，排除行级近似对反例的稀释');
    const start = source.indexOf('    return 1;');
    writeShardWithAFunctions(fx, dirs, [
      { functionName: '', ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] },
      { functionName: 'branch', ranges: [
        { startOffset: 0, endOffset: source.length, count: 1 },
        { startOffset: start, endOffset: start + '    return 1;\n'.length, count: 0 },
      ] },
    ]);
    assert.strictEqual(fs.readFileSync(abs, 'utf8').slice(start, start + 12), '    return 1');
    assertPersistentFailure(fx, /src\/a\/x\.ts 未覆盖 1 行：3\r?$/m);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('P1-25-A 反例：顶层正区间不能把整函数未调用记成覆盖', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    const source = 'export function called() {\n  return 1;\n}\n\nexport function uncalled() {\n  return 2;\n}\n';
    writeFixtureSource(fx, 'a', source);
    const calledStart = source.indexOf('export function called');
    const uncalledStart = source.indexOf('export function uncalled');
    writeShardWithAFunctions(fx, dirs, [
      { functionName: '', ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] },
      { functionName: 'called', ranges: [{ startOffset: calledStart, endOffset: source.indexOf('}\n', calledStart) + 2, count: 1 }] },
      { functionName: 'uncalled', ranges: [{ startOffset: uncalledStart, endOffset: source.indexOf('}\n', uncalledStart) + 2, count: 0 }] },
    ]);
    assertPersistentFailure(fx, /src\/a\/x\.ts 未覆盖 3 行：5-7\r?$/m);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('P1-25-A 跨分片按函数身份取真实正计数：零分片不否决正分片，缺失分片也不算零', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    const source = 'export function branch(flag: boolean) {\n  if (flag) {\n    return 1;\n  }\n  return 0;\n}\n';
    writeFixtureSource(fx, 'a', source);
    const start = source.indexOf('    return 1;');
    const functions = (count: number): ShardFunction[] => [
      { functionName: '', ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] },
      { functionName: 'branch', ranges: [
        { startOffset: 0, endOffset: source.length, count: 1 },
        { startOffset: start, endOffset: start + '    return 1;\n'.length, count },
      ] },
    ];
    writeShardWithAFunctions(fx, dirs, functions(0));
    fs.renameSync(path.join(fx, 'cov', 'shard.json'), path.join(fx, 'cov', 'zero.json'));
    assert.notStrictEqual(runGate(fx).status, 0, '只有零计数分支时必须先红');
    writeShardWithAFunctions(fx, dirs, functions(1));
    fs.renameSync(path.join(fx, 'cov', 'shard.json'), path.join(fx, 'cov', 'positive.json'));
    const both = runGate(fx);
    assert.strictEqual(both.status, 0, '另一分片真实执行过分支就必须覆盖：\n' + both.stdout + both.stderr);
    fs.rmSync(path.join(fx, 'cov', 'zero.json'));
    const missing = runGate(fx);
    assert.strictEqual(missing.status, 0, '缺失的零分片不能被补成零而否决正分片：\n' + missing.stdout + missing.stderr);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('覆盖率归并只识别同一声明的两种映射起点，单片不扩边，零计数分支仍保留', async () => {
  const { mergeCoverageFunctions } = await import('../../../../scripts/coverage-ranges.mjs');
  const source = 'export function choose(flag: boolean) {\n  if (flag) return 1;\n  return 2;\n}\n';
  const keyword = source.indexOf('function');
  const name = source.indexOf('choose');
  const end = source.lastIndexOf('}');
  const skipped = source.indexOf('return 1');
  const hit = source.indexOf('return 2');
  const root = (startOffset: number, count: number, functionName = 'choose', endOffset = end) =>
    ({ functionName, ranges: [{ startOffset, endOffset, count }] });
  const seen = (items: ShardFunction[], offset: number, text = source) =>
    mergeCoverageFunctions(items, text).some(r => r.startOffset <= offset && offset < r.endOffset);
  const called = root(keyword, 1);
  called.ranges.push({ startOffset: skipped, endOffset: skipped + 9, count: 0 });
  const idle = root(name, 0);
  for (const pair of [[called, idle], [idle, called]]) {
    assert.equal(seen(pair, hit), true);
    assert.equal(seen(pair, skipped), false);
  }
  assert.equal(seen([root(name, 1)], keyword), false);
  assert.equal(seen([root(0, 1, '', source.length), root(keyword, 0), idle], hit), false);
  assert.equal(seen([called, idle], hit, ''), false);
  assert.equal(seen([called, idle], hit, source.replace('choose', 'change')), false);
  assert.equal(seen([called, root(name, 0, 'other')], hit), false);
  assert.equal(seen([called, root(name, 0, 'choose', end - 1)], hit), false);
  assert.equal(seen([called, root(name + 1, 0)], hit), false);
});

test('外层函数被调用，内部同名函数仍须单独有命中', async () => {
  const { mergeCoverageFunctions } = await import('../../../../scripts/coverage-ranges.mjs');
  const source = 'function walk() {\n  function walk() {\n    return 1;\n  }\n  return 2;\n}';
  const f = (startOffset: number, endOffset: number, count: number) =>
    ({ functionName: 'walk', ranges: [{ startOffset, endOffset, count }] });
  const merged = mergeCoverageFunctions([
    f(0, source.lastIndexOf('}'), 1),
    f(source.indexOf('walk'), source.lastIndexOf('}'), 0),
    f(source.lastIndexOf('function'), source.indexOf('}'), 0),
    f(source.lastIndexOf('walk'), source.indexOf('}'), 0),
  ], source);
  const seen = (offset: number) => merged.some(r => r.startOffset <= offset && offset < r.endOffset);
  assert.equal(seen(source.indexOf('return 1')), false);
  assert.equal(seen(source.indexOf('return 2')), true);
});

test('同一源码的 tsx 和 tsc 真实分片合并，导入但未调用的编译版本不抹掉已走的分支', async () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    writeShard(fx, dirs.filter(dir => dir !== 'a'));
    fs.writeFileSync(path.join(fx, 'package.json'), JSON.stringify({ type: 'module' }));
    const source = 'export function choose(flag: boolean): number {\n  if (flag) {\n    return 1;\n  }\n  return 2;\n}\n';
    const abs = writeFixtureSource(fx, 'a', source);
    const js = path.join(path.dirname(abs), 'x.js');
    const ts = await import('typescript');
    const compiled = ts.transpileModule(source, {
      fileName: abs,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, sourceMap: true },
    });
    assert.ok(compiled.sourceMapText);
    fs.writeFileSync(js, compiled.outputText);
    fs.writeFileSync(js + '.map', compiled.sourceMapText);
    const capture = (file: string, use: string) => {
      const opts = file === abs ? ['--import', 'tsx'] : [];
      const code = 'const mod = await import(' + JSON.stringify(pathToFileURL(file).href) + ');' + use;
      const r = spawnSync(process.execPath, [...opts, '--input-type=module', '--eval', code], {
        cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, NODE_V8_COVERAGE: path.join(fx, 'cov') },
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    };
    capture(js, 'if (typeof mod.choose !== "function") throw Error("missing");');
    // 单独的 tsc 分片要能归回源码并保持整个函数体未命中，不能靠漏读分片通过。
    assertPersistentFailure(fx, /src\/a\/x\.ts 未覆盖 4 行：2-5\r?$/m);
    capture(abs, 'if (mod.choose(false) !== 2) throw Error("false");');
    assertPersistentFailure(fx, /src\/a\/x\.ts 未覆盖 1 行：3\r?$/m);
    capture(abs, 'if (mod.choose(true) !== 1) throw Error("true");');
    const both = runGate(fx);
    assert.equal(both.status, 0, both.stdout + both.stderr);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('P1-25-A 真实 tsx 分片：按 source map 核对 offset，未走分支不得被转译后的正根区间洗绿', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    const source = 'export function choose(flag: boolean): number {\n  if (flag) {\n    return 1;\n  }\n  return 0;\n}\n';
    const abs = writeFixtureSource(fx, 'a', source);
    const runner = path.join(fx, 'run-tsx.mjs');
    fs.writeFileSync(runner, `import { choose } from ${JSON.stringify(pathToFileURL(abs).href)};\nif (choose(false) !== 0) process.exit(2);\n`, 'utf8');
    const realCov = path.join(fx, 'real-cov');
    const run = spawnSync(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), runner], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NODE_V8_COVERAGE: realCov },
      timeout: 120_000,
    });
    assert.strictEqual(run.status, 0, '真实 tsx 夹具必须执行成功：\n' + run.stdout + run.stderr);
    const url = pathToFileURL(abs).href;
    const mapped = readRealTsxCoverage(realCov, url, source.length);
    const realEntry = mapped?.entry || null;
    const realMap = mapped?.map || null;
    assert.ok(realEntry, '必须取得真实 tsx V8 entry，禁止用手造分片顶替');
    assert.ok(realMap?.data?.mappings, '真实 tsx entry 必须带可核对原始 offset 的 source map');
    assert.ok(realEntry.functions.some((fn: ShardFunction) => fn.ranges.some((range) => range.endOffset > source.length)),
      '夹具必须确实覆盖“转译 offset 超出原 TS 长度”的真实形态');
    assert.ok(realEntry.functions.some((fn: ShardFunction) => fn.ranges.some((range) => range.count === 0)),
      '真实未走分支必须有零计数 range');

    writeShard(fx, dirs);
    const syntheticFile = path.join(fx, 'cov', 'shard.json');
    const synthetic = JSON.parse(fs.readFileSync(syntheticFile, 'utf8'));
    synthetic.result = synthetic.result.filter((row: { url: string }) => row.url !== url);
    fs.writeFileSync(syntheticFile, JSON.stringify(synthetic), 'utf8');
    for (const name of fs.readdirSync(realCov).filter((name) => name.endsWith('.json'))) {
      fs.copyFileSync(path.join(realCov, name), path.join(fx, 'cov', `tsx-${name}`));
    }
    assertPersistentFailure(fx, /src\/a\/x\.ts 未覆盖 1 行：3\r?$/m);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('覆盖率跨分片映射各归各：主线程与临时 worker 交换顺序不改变结果', async () => {
  const { fx, dirs } = buildFixture();
  const coreFile = path.join(root, 'apps/backend/src/knowledge/vector-core.ts');
  const source = fs.readFileSync(coreFile, 'utf8');
  const sourceUrl = pathToFileURL(coreFile).href;
  const targetUrl = pathToFileURL(writeFixtureSource(fx, 'runtime', source)).href;
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    const sample = (worker: boolean) => {
      const child = path.join(fx, worker ? 'worker.mts' : 'main.mts');
      const work = path.join(fx, worker ? 'worker-data' : 'main-data');
      const importLine = worker
        ? `import { KnowledgeVectorIndex } from ${JSON.stringify(pathToFileURL(path.join(root, 'apps/backend/src/knowledge/vector-store.ts')).href)};`
        : `import * as core from ${JSON.stringify(sourceUrl)};`;
      const action = worker ? [
        'const idx = new KnowledgeVectorIndex(work);',
        "Reflect.apply(Reflect.get(idx, 'getWorker'), idx, []);",
        "if (!idx.hasWorker()) throw new Error('必须真实启动 worker');",
        'await idx.shutdownWorker();',
      ] : [
        'const state = core.createState(work);',
        "await core.indexEntry(state, 'u', 'e1', '第一条知识', emb);",
        "await core.indexEntry(state, 'u', 'e2', '第二条知识', emb);",
        "if (!core.hasVectors(state, 'u', emb)) throw new Error('主线程建索引失败');",
        "if ((await core.search(state, 'u', '第一条', 3, emb)).length !== 2) throw new Error('主线程检索失败');",
        "core.removeEntry(state, 'u', 'e9');",
        "core.removeEntries(state, 'u', ['e1']);",
        "core.clear(state, 'u');",
        'core.invalidateAll(state);',
        "core.reloadUser(state, 'u');",
      ];
      fs.writeFileSync(child, [
        "import fs from 'node:fs';",
        "import http from 'node:http';",
        importLine,
        `const work = ${JSON.stringify(work)};`,
        'fs.mkdirSync(work, { recursive: true });',
        'const server = http.createServer((req, res) => {',
        '  const chunks = [];',
        "  req.on('data', (chunk) => chunks.push(chunk));",
        "  req.on('end', () => {",
        "    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
        '    const input = Array.isArray(body.input) ? body.input : [body.input];',
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0.5, 0.25] })) }));",
        '  });',
        '});',
        "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));",
        'const address = server.address();',
        "if (!address || typeof address === 'string') throw new Error('替身端口缺失');",
        'const emb = { sig: "fixture-v1", remote: { baseURL: `http://127.0.0.1:${address.port}`, model: "fixture" } };',
        'try {',
        ...action.map((line) => '  ' + line),
        '} finally {',
        '  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));',
        '}',
      ].join('\n'), 'utf8');
      const cov = path.join(fx, worker ? 'worker-cov' : 'main-cov');
      const run = spawnSync(process.execPath, ['--import', 'tsx', child], {
        cwd: root, encoding: 'utf8', env: { ...process.env, NODE_V8_COVERAGE: cov }, timeout: 120_000,
      });
      if (run.status !== 0) throw new Error(`真实覆盖夹具未正常执行：${run.stdout}${run.stderr}`);
      const suffix = worker ? '/knowledge/vector-core.js' : '/knowledge/vector-core.ts';
      for (const name of fs.readdirSync(cov).filter((item) => item.endsWith('.json'))) {
        const shard = JSON.parse(fs.readFileSync(path.join(cov, name), 'utf8'));
        for (const entry of shard.result || []) {
          if (!entry.url.endsWith(suffix)) continue;
          const cache = shard['source-map-cache']?.[entry.url];
          if (!cache?.data?.mappings) throw new Error('真实 entry 缺少 source map');
          const rebased = { ...cache, data: { ...cache.data, sourceRoot: '', sources: [targetUrl], sourcesContent: [source] } };
          const rebasedEntry = { ...entry, url: worker ? entry.url : targetUrl };
          return { result: [rebasedEntry], 'source-map-cache': { [rebasedEntry.url]: rebased } };
        }
      }
      throw new Error(`真实夹具没有产生 ${suffix} 的覆盖记录`);
    };
    const main = sample(false);
    const worker = sample(true);
    const measure = (documents: unknown[]) => {
      for (const name of fs.readdirSync(path.join(fx, 'cov'))) fs.rmSync(path.join(fx, 'cov', name));
      documents.forEach((document, index) => fs.writeFileSync(path.join(fx, 'cov', `${index === 0 ? 'a' : 'z'}-sample.json`), JSON.stringify(document), 'utf8'));
      const result = runGate(fx);
      const match = /src\/runtime\/x\.ts {2}\d+\/\d+ 行 {2}[\d.]+%/.exec(result.stdout)?.[0];
      if (!match) throw new Error(`门禁没有给出真实核心覆盖结果：${result.stdout}${result.stderr}`);
      return match;
    };
    const expected = measure([main]);
    const combined = measure([main, worker]);
    const reversed = measure([worker, main]);
    assert.equal(combined, expected, 'worker 分片不得改变主线程的映射与覆盖结果');
    assert.equal(reversed, expected, '交换分片枚举顺序后结果必须不变');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('P1-25-A 正常模式：缺失、损坏、结构非法和旧算法基线都持续判红，且不改写坏基线', () => {
  const cases = [
    { name: 'missing', content: null, error: /缺.*基线|基线.*不存在/ },
    { name: 'bad-json', content: '{broken', error: /坏基线|基线.*损坏|基线.*JSON/i },
    { name: 'bad-shape', content: JSON.stringify({ measurementVersion: 3, baselineByDir: { 'src/a': { pct: '100' } } }), error: /结构非法|基线.*结构/ },
    { name: 'old-version', content: JSON.stringify({ measurementVersion: 2, baselineByDir: { 'src/a': { pct: 100 } } }), error: /measurementVersion|算法版本/ },
  ];
  for (const item of cases) {
    const { fx, dirs } = buildFixture();
    try {
      writeShard(fx, dirs);
      if (item.content !== null) fs.writeFileSync(coverageReportPath(fx), item.content, 'utf8');
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = runGate(fx);
        assert.notStrictEqual(r.status, 0, `${item.name} 第 ${attempt + 1} 次必须红：\n${r.stdout}${r.stderr}`);
        assert.match(`${r.stdout}${r.stderr}`, item.error);
      }
      if (item.content === null) assert.ok(!fs.existsSync(coverageReportPath(fx)), '缺基线失败不得自动初始化');
      else assert.strictEqual(fs.readFileSync(coverageReportPath(fx), 'utf8'), item.content, `${item.name} 失败不得改写原基线`);
    } finally {
      fs.rmSync(fx, { recursive: true, force: true });
    }
  }
});

test('P1-25-A 核心目录缺失与旧目录消失都不是可忽略的合法重构', () => {
  for (const scenario of ['runtime-missing', 'storage-missing', 'vanished'] as const) {
    const { fx, dirs } = buildFixture();
    try {
      writeShard(fx, dirs);
      initBaseline(fx);
      const removed = scenario === 'runtime-missing' ? 'runtime' : scenario === 'storage-missing' ? 'storage' : 'a';
      fs.rmSync(path.join(fx, 'apps/backend/src', removed), { recursive: true, force: true });
      writeShard(fx, dirs.filter((dir) => dir !== removed));
      assertPersistentFailure(fx, scenario === 'vanished' ? /旧目录|目录.*消失|src\/a/ : /核心目录/);
      assert.ok(readReport(fx).baselineByDir[`src/${removed}`], '失败跑必须保留旧基线，不能让下一次洗绿');
    } finally {
      fs.rmSync(fx, { recursive: true, force: true });
    }
  }
});

test('P1-25-A 没有有效 V8 分片必须明确判红，不能拿空统计当真实零覆盖', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    fs.rmSync(path.join(fx, 'cov', 'shard.json'));
    fs.writeFileSync(path.join(fx, 'cov', 'broken.json'), '{not json', 'utf8');
    const before = fs.readFileSync(coverageReportPath(fx), 'utf8');
    assertPersistentFailure(fx, /无有效.*V8|无有效.*分片/);
    assert.strictEqual(fs.readFileSync(coverageReportPath(fx), 'utf8'), before, '没有测量输入时不得重写报告');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('P1-25-A 新增目录默认 90% 底线：零覆盖持续红，失败不把新目录写进基线', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    writeFixtureSource(fx, 'newdir', Array.from({ length: 10 }, (_, i) => `export const n${i} = ${i};`).join('\n') + '\n');
    writeShard(fx, dirs);
    assertPersistentFailure(fx, /新增目录|src\/newdir/);
    assert.ok(!readReport(fx).baselineByDir['src/newdir'], '失败的新目录不得入基线，否则第二次就会洗绿');
    writeShard(fx, [...dirs, 'newdir'], { newdir: 9 });
    const atFloor = runGate(fx);
    assert.strictEqual(atFloor.status, 0, '新目录达到明确 90% 底线应通过：\n' + atFloor.stdout + atFloor.stderr);
    assert.strictEqual(readReport(fx).baselineByDir['src/newdir'].pct, 90);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('覆盖率分片：显式保留与失败留证，普通通过仍清理', () => {
  const { fx, dirs } = buildFixture({ runtime: 1000 });
  const retained: string[] = [];
  try {
    writeShard(fx, dirs);
    initBaseline(fx);
    fs.writeFileSync(path.join(fx, 'run-suite.cjs'), [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'fs.mkdirSync(process.env.NODE_V8_COVERAGE, { recursive: true });',
      "fs.copyFileSync(path.join(__dirname, 'cov', 'shard.json'), path.join(process.env.NODE_V8_COVERAGE, 'fixture.json'));",
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(fx, 'apps/backend/package.json'), JSON.stringify({ private: true, scripts: { test: 'node ../../run-suite.cjs' } }), 'utf8');
    const runFull = (args: string[] = []) => spawnSync(process.execPath, [GATE, '--root', fx, ...args], {
      encoding: 'utf8',
      env: { ...process.env, OWLAGENT_COVGATE_LOG: path.join(fx, 'suite.log') },
    });
    const retainedDir = (result: { stdout: string }) => {
      const directory = /原始 V8 分片保留：(.+?)（/.exec(result.stdout)?.[1] || '';
      if (directory) retained.push(directory);
      return directory;
    };

    const explicit = runFull(['--keep-coverage']);
    assert.strictEqual(explicit.status, 0, explicit.stdout + explicit.stderr);
    const keptDir = retainedDir(explicit);
    assert.ok(keptDir, '--keep-coverage 必须报告实际保留目录');
    assert.ok(fs.existsSync(keptDir), '--keep-coverage 必须留下能离线复核的真实分片');
    assert.ok(fs.readdirSync(keptDir).includes('fixture.json'));

    writeShard(fx, dirs);
    const ordinary = runFull();
    assert.strictEqual(ordinary.status, 0, ordinary.stdout + ordinary.stderr);
    assert.equal(retainedDir(ordinary), '', '普通通过仍清理临时分片，不输出留证目录');

    writeShard(fx, dirs, { runtime: 899 });
    const failed = runFull();
    assert.notStrictEqual(failed.status, 0, '核心目录 89.9% 必须保持原门槛判红');
    const evidenceDir = retainedDir(failed);
    assert.ok(evidenceDir, '失败必须报告原始分片位置');
    assert.ok(fs.existsSync(evidenceDir), '失败不能只留行号而丢掉原始分片');
    assert.ok(fs.readdirSync(evidenceDir).includes('fixture.json'));
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
    for (const directory of retained) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('P1-25-A init 与 accept 独立：不存在才能 init，显式 accept 才能迁移目录和算法版本', () => {
  const { fx, dirs } = buildFixture();
  try {
    writeShard(fx, dirs);
    const acceptMissing = runGate(fx, ['--accept-baseline']);
    assert.notStrictEqual(acceptMissing.status, 0, 'accept 不能代替不存在时的 init');
    assert.ok(!fs.existsSync(coverageReportPath(fx)));
    assert.strictEqual(runGate(fx, ['--init-baseline']).status, 0);
    const initialized = fs.readFileSync(coverageReportPath(fx), 'utf8');
    assert.notStrictEqual(runGate(fx, ['--init-baseline']).status, 0, '已存在基线禁止重复 init');
    assert.strictEqual(fs.readFileSync(coverageReportPath(fx), 'utf8'), initialized);
    assert.notStrictEqual(runGate(fx, ['--init-baseline', '--accept-baseline']).status, 0, '两个迁移参数互斥');
    const oldAlgorithm = JSON.parse(initialized);
    oldAlgorithm.measurementVersion = 1;
    fs.writeFileSync(coverageReportPath(fx), JSON.stringify(oldAlgorithm), 'utf8');

    fs.rmSync(path.join(fx, 'apps/backend/src/a'), { recursive: true, force: true });
    writeFixtureSource(fx, 'newdir', 'export const n = 1;\n');
    writeShard(fx, dirs.filter((dir) => dir !== 'a'));
    const accepted = runGate(fx, ['--accept-baseline']);
    assert.strictEqual(accepted.status, 0, '人工显式迁移可接受旧算法、旧目录消失和新目录低覆盖：\n' + accepted.stdout + accepted.stderr);
    const report = readReport(fx);
    assert.match(accepted.stdout, /已按人工显式迁移重建基线（measurementVersion=3）/);
    assert.ok(!report.baselineByDir['src/a'], '显式迁移才允许移除旧目录基线');
    assert.strictEqual(report.baselineByDir['src/newdir'].pct, 0, '显式 accept 的新目录按真实数字入基线');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

// ── 构建这一关撞上「干完活之后崩在退出」时重跑一次（2026-09-06）──
//   真实事故：一次必跑门禁红在构建上，日志里 `✓ built in 14.01s` 已经打印，紧接着是
//   `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` 与退出码 0xC0000409——
//   Windows 上 Node 的 libuv 清理阶段偶发断言，活其实干完了。同一份代码紧接着连跑三次构建 3/3 干净。
//   这里钉两件事：判据必须**窄**（少一条证据就不许算），以及它是**重跑**不是放行
//   （`npm run build` ＝ 前端 && 后端，前端崩了就短路、后端压根没构建，放行会留下过期的 dist）。
test('T154 构建撞已知退出崩溃时重跑一次：判据够窄，且是重跑不是放行', () => {
  const src = fs.readFileSync(path.join(root, 'scripts', 'verify.mjs'), 'utf8');
  const m = /const BENIGN_EXIT_CRASH = ([\s\S]*?);\n/.exec(src);
  assert.ok(m, '判据得叫 BENIGN_EXIT_CRASH，且写成一处（改名了就来改这条）');
  // eslint-disable-next-line no-eval
  const benign = eval(`(${m[1]})`) as (out: string, code: number) => boolean;
  const CRASH = 'Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)';
  assert.equal(benign(`x ✓ built in 14.01s\n${CRASH}`, 3221226505), true, '真实那次必须认得出来');
  assert.equal(benign(CRASH, 3221226505), false, '活没干完（没有 built in）就不许算良性——那可能是构建真挂了');
  assert.equal(benign(`✓ built in 1s\n${CRASH}`, 1), false, '别的退出码不算：只认 0xC0000409 这一种');
  assert.equal(benign('src/a.ts(1,1): error TS2304', 2), false, '真编译错误当然不算');
  assert.equal(benign('✓ built in 1s', 3221226505), false, '没有崩溃断言就不算：光看退出码会把别的问题吞掉');
  // 是「重跑」不是「放行」：run() 里必须真的再跑一次，且再挂照旧走判红那条路
  assert.match(src, /retryOnCrash/, 'run() 得有 retryOnCrash 这条口子');
  assert.match(src, /r = once\(\);/, '判良性之后必须真的再跑一次（once() 再调一遍）');
  const after = src.slice(src.indexOf('r = once();', src.indexOf('retryOnCrash(')));
  assert.match(after, /if \(r\.status !== 0\) \{[\s\S]{0,400}?process\.exit/,
    '重跑之后仍非零就得照旧判红退出——绝不能变成无条件放行');
  assert.match(src, /retryOnCrash: BENIGN_EXIT_CRASH/, '只给构建这一关开这条口子');
});

test('T154 报告随提交入库：三份门禁报告不再被 .gitignore 忽略，verify 会提醒超 7 天', () => {
  const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').replace(/\r\n/g, '\n');
  for (const f of ['scripts/coverage-report.json', 'scripts/test-manifest.report.json', 'scripts/perf-baseline.json']) {
    assert.ok(!gi.split('\n').some((l) => l.trim() === f), `${f} 必须随提交入库（它就是「只涨不降」棘轮的基线本身）`);
  }
  const verify = fs.readFileSync(path.join(root, 'scripts', 'verify.mjs'), 'utf8');
  assert.ok(verify.includes('超 7 天'), 'verify 必须打印报告日期并在超 7 天时警告');
  for (const f of ['scripts/test-manifest.report.json', 'scripts/coverage-report.json', 'scripts/perf-baseline.json']) {
    assert.ok(verify.includes(f), `verify 的新鲜度提醒必须覆盖 ${f}`);
  }
});

test('T154 入库的真报告：generatedAt 与最近一次提交相差 ≤7 天（没有 git 的环境如实跳过）', () => {
  const covPath = path.join(root, 'scripts', 'coverage-report.json');
  if (!fs.existsSync(covPath)) {
    console.log('  ⓘ 本环境还没有 coverage-report.json（首次跑门禁前），如实跳过');
    return;
  }
  const gen = Date.parse((JSON.parse(fs.readFileSync(covPath, 'utf8')) as { generatedAt: string }).generatedAt);
  assert.ok(Number.isFinite(gen), 'coverage-report.json 必须有可解析的 generatedAt');
  let commitISO = '';
  try {
    commitISO = execFileSync('git', ['log', '-1', '--format=%cI'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    console.log('  ⓘ 本环境没有可用的 git（打包验证目录/源码导出副本），入库新鲜度这条如实跳过');
    return;
  }
  const days = Math.abs(gen - Date.parse(commitISO)) / 86400000;
  assert.ok(days <= 7, `入库的覆盖率报告与最近提交相差 ${days.toFixed(1)} 天（应 ≤7）——改了代码就把门禁重跑一遍再提交`);
});
