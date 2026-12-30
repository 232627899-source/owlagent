// 引擎单测分片并行（2026-09-23 质检提速）：纯函数，供 run-engine-tests.mjs 用，单测在 apps/backend/test/unit/engine-shards.test.ts。
//
// 为什么能并行：引擎 226 个测试模块彼此独立（各自建临时目录、各自起子进程），`python -m unittest discover` 只是
// 逐模块串行跑。按模块分成 N 个解释器进程同时跑，总账（testsRun / failures / errors / skipped 与逐条 skip id）
// 逐份相加后与串行一趟**完全相等**（2026-09-23 真机实测：4 路 115s、串行 361s，6145/6145、跳过 1 条一致）。
//
// 三条纪律：
//   ① 发现规则与 unittest 的 discover 同一把尺（tests/ 下 test*.py；子目录只认带 __init__.py 的包）——多一份或少一份都不行；
//   ② 每个模块恰好落在一个分片里（planShards 自检）；
//   ③ 分片数 = 显式参数 > 环境变量 > 按核数（< 8 核一律 1 路＝原来的串行，CI 小机器行为一字不变）。
import fs from 'node:fs';
import path from 'node:path';

/** 与 unittest discover 默认 pattern（test*.py）同口径地列出 tests/ 下的模块名（tests.test_x）。 */
export function listTestModules(testsDir, pkg = 'tests') {
  const out = [];
  const walk = (dir, prefix) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) {
        if (e.name === '__pycache__') continue;
        if (fs.existsSync(path.join(dir, e.name, '__init__.py'))) walk(path.join(dir, e.name), `${prefix}.${e.name}`);
        continue;
      }
      if (!e.isFile() || !/^test.*\.py$/.test(e.name)) continue;
      let size = 0;
      try { size = fs.statSync(path.join(dir, e.name)).size; } catch { /* 大小只用于均衡，取不到按 0 */ }
      out.push({ mod: `${prefix}.${e.name.replace(/\.py$/, '')}`, weight: size });
    }
  };
  walk(testsDir, pkg);
  return out;
}

/** 按权重（文件大小）贪心均衡成 n 片；每个模块恰好一片，片内按权重降序（重的先跑，尾巴短）。 */
export function planShards(items, n) {
  const count = Math.max(1, Math.min(Math.floor(n) || 1, items.length || 1));
  const shards = Array.from({ length: count }, () => []);
  const loads = new Array(count).fill(0);
  const sorted = [...items].sort((a, b) => (b.weight - a.weight) || a.mod.localeCompare(b.mod));
  for (const it of sorted) {
    let i = 0;
    for (let k = 1; k < count; k++) if (loads[k] < loads[i]) i = k;
    shards[i].push(it.mod);
    loads[i] += it.weight;
  }
  // 自检：一个不多一个不少
  const seen = new Set(shards.flat());
  if (seen.size !== items.length || shards.flat().length !== items.length) throw new Error('planShards：模块分配不是恰好一次（内部错误）');
  return shards.filter((s) => s.length);
}

/** 分片数：显式参数（--shards=N）> 环境变量 OWL_ENGINE_SHARDS > 按核数（≥8 核给 核数/4、封顶 6；否则 1）。 */
export function defaultShardCount({ cores = 1, env = {}, argv = [], moduleCount = Infinity } = {}) {
  const arg = argv.find((a) => /^--shards=\d+$/.test(a));
  let n;
  if (arg) n = Number(arg.split('=')[1]);
  else if (env.OWL_ENGINE_SHARDS && /^\d+$/.test(String(env.OWL_ENGINE_SHARDS))) n = Number(env.OWL_ENGINE_SHARDS);
  else n = cores >= 8 ? Math.min(6, Math.floor(cores / 4)) : 1;
  if (!Number.isFinite(n) || n < 1) n = 1;
  return Math.max(1, Math.min(n, Number.isFinite(moduleCount) ? Math.max(1, moduleCount) : n));
}

/** 用例 id 归一到 discover 口径：按模块名跑出来的 id 带 `tests.` 前缀（tests.test_x.T.m），discover -s tests 跑出来的没有
 *  （test_x.T.m）。跳过棘轮的基线记的是 discover 口径，所以合账前把前缀去掉——否则同一条跳过会被当成「新跳过」误红。 */
export function normalizeCaseId(id) {
  const s = String(id || '');
  return s.startsWith('tests.') ? s.slice('tests.'.length) : s;
}

/** 从一片的 stderr 文本回落解析（与老的单进程口径同一套正则；解析不到跳过数＝未量到 null，不是 0）。 */
export function parseUnittestText(errText) {
  const ran = /Ran (\d+) tests?/.exec(errText || '');
  const total = ran ? Number(ran[1]) : 0;
  let bad = 0;
  const failed = /FAILED \(([^)]*)\)/.exec(errText || '');
  if (failed) for (const m of failed[1].matchAll(/(failures|errors)=(\d+)/g)) bad += Number(m[2]);
  const sk = /\bskipped=(\d+)/.exec(errText || '');
  return { total, bad, skipped: sk ? Number(sk[1]) : null, detail: [] };
}

/**
 * 逐片结果合账。每片 { json?: unittest_json_runner 落的对象 | null, errText: string }。
 * measured：全部片都有 json 才算 'json'，否则 'text'；skipped：任一片未量到就整体 null（未验≠0）。
 */
export function aggregateShards(shardResults) {
  let total = 0;
  let bad = 0;
  let skipped = 0;
  let skippedKnown = true;
  let measured = 'json';
  const detail = [];
  for (const r of shardResults) {
    const j = r && r.json && typeof r.json.testsRun === 'number' ? r.json : null;
    if (j) {
      total += j.testsRun;
      bad += (j.failures || 0) + (j.errors || 0);
      if (typeof j.skipped === 'number') skipped += j.skipped; else skippedKnown = false;
      if (Array.isArray(j.skippedDetail)) detail.push(...j.skippedDetail.map((d) => ({ ...d, id: normalizeCaseId(d && d.id) })));
    } else {
      measured = 'text';
      const t = parseUnittestText(r ? r.errText : '');
      total += t.total;
      bad += t.bad;
      if (t.skipped === null) skippedKnown = false; else skipped += t.skipped;
    }
  }
  return { total, bad, skipped: skippedKnown ? skipped : null, detail, measured };
}
