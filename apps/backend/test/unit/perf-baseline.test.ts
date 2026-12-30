// T154 · 性能基线判定单测（2026-09-06）：全部走导出的纯函数，**绝不起服务、绝不真量**。
//   门禁本体（scripts/perf-baseline.mjs）真量的那一半在 verify required 里跑；这里只钉判定规则，
//   保证「劣化会红、噪声不假红、劣化不被写进基线、换台机器不假红」这四条不被日后重构悄悄改掉。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPT = path.join(root, 'scripts', 'perf-baseline.mjs');
type Mod = {
  scrollFrameP95: (data: { gaps: number[]; offsets: number[]; end: number }) => number | null;
  completeFlowSample: (result: unknown, expected: Map<string, string>) => boolean;
  METRIC_KEYS: string[];
  DETERMINISTIC_KEYS: Set<string>;
  judgeMetric: (base: number, cur: number, tol?: number) => { verdict: string; deltaPct: number };
  volatilityOk: (samples: number[], tol?: number) => boolean;
  median: (samples: number[]) => number;
  machineFingerprint: (info?: Record<string, unknown>) => string;
  decide: (
    doc: unknown, fp: string, measured: Record<string, { value: number; samples?: number[] }>,
    opts?: Record<string, unknown>,
  ) => { exitCode: number; mode: string; lines: string[]; doc: { machines: Record<string, { softUntil: string; metrics: Record<string, { value: number; history: number[] }> }> } };
};
const load = async (): Promise<Mod> => (await import(pathToUrl(SCRIPT))) as unknown as Mod;

test('滚动帧时长要有真实位移和连续帧，静止、没到底或没采到都不能报零分', async () => {
  const { scrollFrameP95 } = await load();
  const sample = { gaps: [4, 4.3, 5.2], offsets: [0, 30, 60], end: 60 };
  assert.equal(scrollFrameP95(sample), 5.2);
  for (const bad of [{ gaps: [] }, { gaps: [NaN, -1, 0] }, { end: 0, offsets: [0, 0, 0] },
    { offsets: [0, 0, 0] }, { offsets: [30, 45, 60] }, { offsets: [0, 30, 50] }, { offsets: [0, NaN, 60] }]) {
    assert.equal(scrollFrameP95({ ...sample, ...bad }), null);
  }
});

test('流程列表性能样本必须读回同一批流程，少项、重复、错误或同数不同内容都不算', async () => {
  const { completeFlowSample } = await load();
  const a = { id: 'a', name: '样本一' }, b = { id: 'b', name: '样本二' };
  const expected = new Map([[a.id, a.name], [b.id, b.name]]);
  assert.ok(completeFlowSample({ flows: [b, a] }, expected));
  for (const flows of [[], [a], [a, a], [a, null], [a, { ...b, name: '名称已变' }], [a, { ...b, id: 'c' }]]) {
    assert.equal(completeFlowSample({ flows }, expected), false);
  }
  assert.equal(completeFlowSample({ error: '读取失败', flows: [a, b] }, expected), false);
});
const pathToUrl = (p: string) => new URL('file:///' + p.split(path.sep).join('/')).href;

test('T154 五项指标键齐全（八个键·卡面五项里体积/渲染各含子项）', async () => {
  const m = await load();
  for (const k of ['healthReadyMs', 'distBytes', 'firstPaintCount', 'ttftMs', 'render300Ms', 'rpaFlows200Ms']) {
    assert.ok(m.METRIC_KEYS.includes(k), `指标键缺 ${k}`);
  }
  assert.ok(m.METRIC_KEYS.length >= 5, `指标不得少于 5 项（实测 ${m.METRIC_KEYS.length}）`);
});

test('T154 劣化判定：25% 判 worse、20% 边界不判、20.1% 判 worse、改善判 better、无基线判 new', async () => {
  const m = await load();
  assert.equal(m.judgeMetric(1000, 1250).verdict, 'worse');
  assert.equal(m.judgeMetric(1000, 1250).deltaPct, 25);
  assert.equal(m.judgeMetric(1000, 1200).verdict, 'same', '恰好 20% 不算劣化（> 容差才算）');
  assert.equal(m.judgeMetric(1000, 1201).verdict, 'worse');
  assert.equal(m.judgeMetric(1000, 800).verdict, 'better');
  assert.equal(m.judgeMetric(0, 800).verdict, 'new');
});

test('T154 波动容差 10%：三采样贴近中位数算稳，跳出去算不稳', async () => {
  const m = await load();
  assert.equal(m.volatilityOk([100, 105, 95]), true);
  assert.equal(m.volatilityOk([100, 130, 95]), false);
  assert.equal(m.median([3, 1, 2]), 2);
});

test('T154 换台机器不假红：没见过的指纹＝首次立基线、只记不拦（CI 与新同事的机器都走这条路）', async () => {
  const m = await load();
  const r = m.decide({ schema: 1, machines: {} }, 'newfp', { healthReadyMs: { value: 1000, samples: [1000, 1010, 990] } });
  assert.equal(r.exitCode, 0);
  assert.equal(r.mode, 'first-run');
  assert.equal(r.doc.machines.newfp.metrics.healthReadyMs.value, 1000);
  assert.ok(Date.parse(r.doc.machines.newfp.softUntil) > Date.now(), '首次立基线要给两周软窗口');
});

test('T154 软窗口内只报不拦，过了软窗口硬拦；两种情形都绝不把劣化写进基线', async () => {
  const m = await load();
  const base = {
    schema: 1,
    machines: {
      fp: {
        label: 'x', updatedAt: '2026-01-01T00:00:00.000Z',
        softUntil: new Date(Date.now() + 86400_000).toISOString(),
        metrics: { rpaFlows200Ms: { value: 800, samples: [800, 801, 799], history: [800, 801, 799] } },
      },
    },
  };
  const worse = { rpaFlows200Ms: { value: 1000, samples: [1000, 1001, 999] } }; // +25%
  const soft = m.decide(base, 'fp', worse);
  assert.equal(soft.exitCode, 0, '两周软窗口内只报不拦');
  assert.equal(soft.mode, 'soft-warn');
  assert.equal(soft.doc.machines.fp.metrics.rpaFlows200Ms.value, 800, '劣化绝不许被写进基线（写了就是自己给自己洗白）');

  const expired = JSON.parse(JSON.stringify(base));
  expired.machines.fp.softUntil = '2020-01-01T00:00:00.000Z';
  const hard = m.decide(expired, 'fp', worse);
  assert.equal(hard.exitCode, 1, '过了软窗口的劣化必须硬拦');
  assert.equal(hard.mode, 'hard-fail');
  assert.equal(hard.doc.machines.fp.metrics.rpaFlows200Ms.value, 800, '硬拦跑同样不许写低基线');
});

test('T154 噪声不假红、但噪声也不是免死金牌：最快一发仍超容差就照红', async () => {
  const m = await load();
  const mk = (history: number[]) => ({
    schema: 1,
    machines: { fp: { label: 'x', updatedAt: '', softUntil: '2020-01-01T00:00:00.000Z', metrics: { healthReadyMs: { value: 1000, samples: [], history } } } },
  });
  // ① 抖得厉害但最快一发（1100）还在 1000×1.2 容差内 ⇒ 噪声可解释，只记不拦
  const noisy = m.decide(mk([1000, 1000, 1000]), 'fp', { healthReadyMs: { value: 1400, samples: [1100, 1400, 1900] } });
  assert.equal(noisy.exitCode, 0);
  assert.equal(noisy.mode, 'noisy');
  // ② 一样抖，但最快一发（1500）都已超容差 ⇒ 真变慢了，必须红
  //    （这条是本轮实测踩出来的：只要「一抖就免判」，+106% 的人造劣化也能溜过去＝一道永远红不了的门禁）
  const real = m.decide(mk([1000, 1000, 1000]), 'fp', { healthReadyMs: { value: 1900, samples: [1500, 1900, 2400] } });
  assert.equal(real.exitCode, 1, '最快一发都超容差＝不是抖动，是真慢了');
});

test('T154 本机历史区间：出现过更慢的数就不当新劣化，跑出历史区间才红', async () => {
  const m = await load();
  const doc = {
    schema: 1,
    machines: { fp: { label: 'x', updatedAt: '', softUntil: '2020-01-01T00:00:00.000Z', metrics: { healthReadyMs: { value: 1000, samples: [], history: [1000, 2400, 1200] } } } },
  };
  const inside = m.decide(doc, 'fp', { healthReadyMs: { value: 2000, samples: [2000, 2005, 1995] } });
  assert.equal(inside.exitCode, 0, '2000 比历史上界 2400 还快＝这台机器已知的波动区间');
  const outside = m.decide(doc, 'fp', { healthReadyMs: { value: 3000, samples: [3000, 3005, 2995] } });
  assert.equal(outside.exitCode, 1, '跑出历史区间就是真劣化，照红');
});

test('本机历史区间的证据窗留 20 次：双峰噪声里慢态样本被 5 次窗挤出去过（2026-09-21 实录·10 次窗留住），10 次窗又把 363/339 挤出去让 285 假红（2026-09-23·放到 20）', async () => {
  const m = await load();
  // 实录：基线 705；此前 8 趟依次量到 …1974（慢态）… 1164, 1208, 835, 975；这一趟 1908（慢态·三采样稳）。
  //   5 次窗只剩 [1164, 1208, 835, 975]，上界 1208 < 1908 → 判成「新出现的慢」（假红）；10 次窗里 1974 还在 → 已知波动。
  const hist10 = [720, 1974, 760, 880, 1164, 1208, 835, 975];
  const doc = {
    schema: 1,
    machines: { fp: { label: 'x', updatedAt: '', softUntil: '2020-01-01T00:00:00.000Z', metrics: { healthReadyMs: { value: 705, samples: [], history: hist10 } } } },
  };
  const r = m.decide(doc, 'fp', { healthReadyMs: { value: 1908, samples: [1900, 1908, 1915] } });
  assert.equal(r.exitCode, 0, '1908 没跑出这台机器 10 趟里的区间（上界 1974）＝已知波动，不判劣化');
  assert.equal(r.mode, 'noisy');
  assert.equal(r.doc.machines.fp.metrics.healthReadyMs.value, 705, '基线一字不动（劣化 / 噪声都不许把基线抬高）');
  // 窗真的留 20 次：喂 25 条历史，追加本次后只留最近 20 条，最老的几条被挤掉
  const long = Array.from({ length: 25 }, (_, i) => 900 + i);
  const doc2 = {
    schema: 1,
    machines: { fp: { label: 'x', updatedAt: '', softUntil: '2020-01-01T00:00:00.000Z', metrics: { healthReadyMs: { value: 705, samples: [], history: long } } } },
  };
  const r2 = m.decide(doc2, 'fp', { healthReadyMs: { value: 800, samples: [800, 801, 799] } });
  assert.deepEqual(r2.doc.machines.fp.metrics.healthReadyMs.history, [...long.slice(-19), 800], '历史窗＝最近 20 次（含本次）');
  // 真劣化照红：跑出 10 趟区间（上界 1974）就是新出现的慢
  const real = m.decide(doc, 'fp', { healthReadyMs: { value: 2600, samples: [2590, 2600, 2610] } });
  assert.equal(real.exitCode, 1, '跑出历史区间＝真劣化，照红（证据窗放长不是放宽）');
});

test('确定性指标（体积/首屏文件数/首屏字节）不吃噪声豁免：红档进过历史窗也照红、三采样抖动也照红（2026-09-23）', async () => {
  const m = await load();
  // 实录：升 Vite 8 后首屏文件数 5→8 判红；那趟红档把 8 记进了历史窗，下一趟 8 就被「本机历史区间上界 8」放过了。
  const doc = {
    schema: 1,
    machines: { fp: { label: 'x', updatedAt: '', softUntil: '2020-01-01T00:00:00.000Z', metrics: {
      firstPaintCount: { value: 5, samples: [], history: [5, 5, 5, 8] },
      healthReadyMs: { value: 1000, samples: [], history: [1000, 2400, 1200] },
    } } },
  };
  const r = m.decide(doc, 'fp', { firstPaintCount: { value: 8, samples: [8, 8, 8] } });
  assert.equal(r.exitCode, 1, '首屏文件数是构建产物算出来的确定数，历史里出现过 8 也不能当「已知波动」');
  assert.equal(r.doc.machines.fp.metrics.firstPaintCount.value, 5, '基线一字不动');
  const jitter = m.decide(doc, 'fp', { distBytes: { value: 100, samples: [] } });
  assert.equal(jitter.exitCode, 0, '该项无基线＝首次立基线，不拦');
  const shaky = m.decide({ ...doc, machines: { fp: { ...doc.machines.fp, metrics: { distBytes: { value: 100, samples: [], history: [100, 100, 100] } } } } },
    'fp', { distBytes: { value: 130, samples: [100, 130, 160] } });
  assert.equal(shaky.exitCode, 1, '确定性指标不存在「三采样抖动」这回事：+30% 照红');
  // 起停耗时这类真会抖的指标：历史区间豁免照旧（判据一个字没放松）
  const noisy = m.decide(doc, 'fp', { healthReadyMs: { value: 2000, samples: [2000, 2005, 1995] } });
  assert.equal(noisy.exitCode, 0, '起停耗时 2000 仍在历史上界 2400 内＝已知波动，照旧不判');
  assert.ok(m.DETERMINISTIC_KEYS.has('firstPaintCount') && m.DETERMINISTIC_KEYS.has('distBytes') && m.DETERMINISTIC_KEYS.has('firstPaintBytes'));
});

test('T154 缺项如实留白：量不到的指标既不当通过也不当失败', async () => {
  const m = await load();
  const doc = {
    schema: 1,
    machines: { fp: { label: 'x', updatedAt: '', softUntil: '2020-01-01T00:00:00.000Z', metrics: { ttftMs: { value: 300, samples: [], history: [300] } } } },
  };
  const r = m.decide(doc, 'fp', {});
  assert.equal(r.exitCode, 0);
  assert.ok(r.lines.some((l) => l.includes('本次未量到')), '缺项必须如实说一句，不许悄悄当通过');
  assert.equal(r.doc.machines.fp.metrics.ttftMs.value, 300, '没量到的项不许把基线改掉');
});

test('T154 源码闸：被 import 时绝不 main()（防有人回头加个顶层 await main() 把单测变成真跑门禁）', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!/^await main\(\)/m.test(src), '顶层 await main() 不许出现——必须由入口判定包住');
  assert.ok(/if \(process\.argv\[1\][\s\S]{0,120}import\.meta\.url\) \{/.test(src), '必须用「入口就是本文件」判定包住 main()');
  // 隔离纪律：绝不许打真机 8787 / 真实数据根
  assert.ok(!/127\.0\.0\.1:8787/.test(src), '性能基线绝不许碰 8787');
  assert.ok(src.includes('OWLAGENT_APP_DATA') && src.includes('mkdtempSync'), '必须用临时数据根起隔离实例');
});
