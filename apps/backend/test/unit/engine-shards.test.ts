// 引擎单测分片并行（2026-09-23 质检提速）：钉 scripts/engine-shards.mjs 的四条判据——
//   ① 发现规则与 unittest discover 同一把尺（test*.py；子目录只认带 __init__.py 的包；__pycache__ 不看）；
//   ② 每个模块恰好落在一个分片、重的先跑；③ 分片数：参数 > 环境变量 > 按核数（小机器 1 路）；
//   ④ 合账：全部有 json 才算机器口；任一片跳过数未量到整体记未验（null 不是 0）；数逐片相加。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Mod = {
  listTestModules: (dir: string, pkg?: string) => Array<{ mod: string; weight: number }>;
  planShards: (items: Array<{ mod: string; weight: number }>, n: number) => string[][];
  defaultShardCount: (o: { cores?: number; env?: Record<string, string | undefined>; argv?: string[]; moduleCount?: number }) => number;
  normalizeCaseId: (id: string) => string;
  parseUnittestText: (t: string) => { total: number; bad: number; skipped: number | null; detail: unknown[] };
  aggregateShards: (r: Array<{ json?: Record<string, unknown> | null; errText: string }>) => { total: number; bad: number; skipped: number | null; detail: unknown[]; measured: string };
};
// 动态 import 的路径是运行期算出来的，TS 给的是 any，直接标成 Mod 即可（不用 as unknown as——那是文本闸盯着的类型抑制点）
const load = async (): Promise<Mod> => (await import(new URL('../../../../scripts/engine-shards.mjs', import.meta.url).href)) as Mod;

test('发现规则与 unittest discover 同口径：只认 test*.py、子目录只认包、__pycache__ 不看', async () => {
  const m = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-shards-'));
  try {
    fs.writeFileSync(path.join(dir, '__init__.py'), '');
    fs.writeFileSync(path.join(dir, 'test_b.py'), 'x = 1\n');
    fs.writeFileSync(path.join(dir, 'test_a.py'), 'x = 1\ny = 2\n');
    fs.writeFileSync(path.join(dir, 'testc.py'), '');
    fs.writeFileSync(path.join(dir, 'helper.py'), 'def h(): pass\n');
    fs.writeFileSync(path.join(dir, 'conftest.py'), '');
    fs.mkdirSync(path.join(dir, '__pycache__'));
    fs.writeFileSync(path.join(dir, '__pycache__', 'test_ghost.py'), '');
    fs.mkdirSync(path.join(dir, 'loose'));
    fs.writeFileSync(path.join(dir, 'loose', 'test_z.py'), ''); // 没有 __init__.py ⇒ discover 不进
    fs.mkdirSync(path.join(dir, 'pkg'));
    fs.writeFileSync(path.join(dir, 'pkg', '__init__.py'), '');
    fs.writeFileSync(path.join(dir, 'pkg', 'test_p.py'), '');
    const mods = m.listTestModules(dir, 'tests');
    assert.deepEqual(mods.map((x) => x.mod), ['tests.pkg.test_p', 'tests.test_a', 'tests.test_b', 'tests.testc']);
    const a = mods.find((x) => x.mod === 'tests.test_a')!;
    const b = mods.find((x) => x.mod === 'tests.test_b')!;
    assert.ok(a.weight > b.weight, '权重＝文件大小（用来均衡）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真仓：发现出来的模块数 = engine/tests 下 test*.py 的文件数（一个不多一个不少）', async () => {
  const m = await load();
  const testsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', '..', '..', 'engine', 'tests');
  if (!fs.existsSync(testsDir)) return; // 裁剪环境没有引擎目录：如实跳过（不是假绿，是没有对象）
  const files = fs.readdirSync(testsDir).filter((f) => /^test.*\.py$/.test(f));
  const mods = m.listTestModules(testsDir);
  assert.equal(mods.filter((x) => x.mod.split('.').length === 2).length, files.length);
});

test('分片：每个模块恰好一片、重的先落、n 超过模块数就退成模块数、n<1 视为 1', async () => {
  const m = await load();
  const items = Array.from({ length: 11 }, (_, i) => ({ mod: `tests.m${i}`, weight: (i * 37) % 11 + 1 }));
  const shards = m.planShards(items, 4);
  assert.equal(shards.length, 4);
  const flat = shards.flat().sort();
  assert.deepEqual(flat, items.map((x) => x.mod).sort(), '每个模块恰好一次');
  const loads = shards.map((s) => s.reduce((acc, mod) => acc + items.find((x) => x.mod === mod)!.weight, 0));
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 11, '贪心均衡：片间差不超过一个最大模块');
  for (const s of shards) {
    const w = s.map((mod) => items.find((x) => x.mod === mod)!.weight);
    assert.deepEqual(w, [...w].sort((x, y) => y - x), '片内重的先跑');
  }
  assert.equal(m.planShards(items, 99).length, 11, 'n 超过模块数 ⇒ 每片一个模块');
  assert.equal(m.planShards(items, 0).length, 1, 'n<1 ⇒ 1 片');
  assert.deepEqual(m.planShards([], 3), [], '没有模块 ⇒ 没有分片');
});

test('分片数：参数 > 环境变量 > 按核数；小机器 1 路（CI 行为不变）；封顶 6；不超过模块数', async () => {
  const m = await load();
  assert.equal(m.defaultShardCount({ cores: 2 }), 1);
  assert.equal(m.defaultShardCount({ cores: 7 }), 1);
  assert.equal(m.defaultShardCount({ cores: 8 }), 2);
  assert.equal(m.defaultShardCount({ cores: 24 }), 6);
  assert.equal(m.defaultShardCount({ cores: 64 }), 6, '封顶 6');
  assert.equal(m.defaultShardCount({ cores: 24, env: { OWL_ENGINE_SHARDS: '3' } }), 3);
  assert.equal(m.defaultShardCount({ cores: 24, env: { OWL_ENGINE_SHARDS: '3' }, argv: ['--shards=2'] }), 2, '参数压过环境变量');
  assert.equal(m.defaultShardCount({ cores: 24, env: { OWL_ENGINE_SHARDS: 'abc' } }), 6, '坏的环境变量当没设');
  assert.equal(m.defaultShardCount({ cores: 24, moduleCount: 3 }), 3, '不超过模块数');
  assert.equal(m.defaultShardCount({ cores: 24, argv: ['--shards=0'] }), 1, '0 视为 1');
});

test('合账：json 逐片相加、明细拼接；任一片没 json 整体记文本口径；任一片跳过数未量到整体记未验', async () => {
  const m = await load();
  const j = (testsRun: number, failures: number, errors: number, skipped: number, ids: string[]) => ({
    testsRun, failures, errors, skipped, skippedDetail: ids.map((id) => ({ id, reason: 'r' })), wasSuccessful: failures + errors === 0,
  });
  const all = m.aggregateShards([
    { json: j(100, 1, 0, 2, ['a', 'b']), errText: '' },
    { json: j(50, 0, 1, 0, []), errText: '' },
  ]);
  assert.deepEqual({ total: all.total, bad: all.bad, skipped: all.skipped, measured: all.measured }, { total: 150, bad: 2, skipped: 2, measured: 'json' });
  assert.deepEqual(all.detail.map((d) => (d as { id: string }).id), ['a', 'b']);
  // 按模块名跑出来的 id 带 tests. 前缀，合账后归一到 discover 口径（跳过棘轮的基线格式），否则同一条跳过会被当成新跳过误红
  const pref = m.aggregateShards([{ json: j(3, 0, 0, 1, ['tests.test_x.TestA.test_m']), errText: '' }]);
  assert.deepEqual(pref.detail.map((d) => (d as { id: string }).id), ['test_x.TestA.test_m']);
  assert.equal(m.normalizeCaseId('test_y.T.m'), 'test_y.T.m', '本来就是 discover 口径的不动');
  const mixed = m.aggregateShards([
    { json: j(100, 0, 0, 1, ['a']), errText: '' },
    { json: null, errText: '....\nRan 40 tests in 1.0s\n\nOK (skipped=3)\n' },
  ]);
  assert.deepEqual({ total: mixed.total, bad: mixed.bad, skipped: mixed.skipped, measured: mixed.measured }, { total: 140, bad: 0, skipped: 4, measured: 'text' });
  const unknown = m.aggregateShards([
    { json: j(100, 0, 0, 1, ['a']), errText: '' },
    { json: null, errText: '' }, // 崩在跑之前：什么都没解析到
  ]);
  assert.equal(unknown.total, 100);
  assert.equal(unknown.skipped, null, '未量到 ≠ 0');
  const t = m.parseUnittestText('Ran 7 tests in 0.1s\n\nFAILED (failures=2, errors=1, skipped=4)\n');
  assert.deepEqual({ total: t.total, bad: t.bad, skipped: t.skipped }, { total: 7, bad: 3, skipped: 4 });
});
