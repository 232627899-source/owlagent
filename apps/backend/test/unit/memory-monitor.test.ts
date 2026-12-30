/**
 * T97 · 内存档位（memTier / memFacts / decideRssWarn）单测。
 * 全是纯函数，不起服务、不碰真实进程内存——边界一律取等号钉死。
 * 既有的 buildSample/decide 回归在 regression-misc.test.ts，本文件一个字都不碰它们。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSample, memTier, memFacts, decideRssWarn } from '../../src/core/memory-monitor.js';

const L = 4096 * 1024 * 1024; // 堆上限 4GB
const T = 16 * 1024 * 1024 * 1024; // 整机 16GB

test('T97 memTier 四档边界（含等号）：84.9% 不算 high、85% 算、95% 算 critical、RSS 恰好 60% 算 rss-high', () => {
  assert.equal(memTier(buildSample(0, 0.849 * L, L), T), 'normal');
  assert.equal(memTier(buildSample(0, 0.85 * L, L), T), 'high');
  assert.equal(memTier(buildSample(0, 0.9499 * L, L), T), 'high');
  assert.equal(memTier(buildSample(0, 0.95 * L, L), T), 'critical');
  // RSS 恰好整机 60%、堆很闲 → rss-high
  assert.equal(memTier(buildSample(0.6 * T, 0.1 * L, L), T), 'rss-high');
  assert.equal(memTier(buildSample(0.59 * T, 0.1 * L, L), T), 'normal');
});

test('T97 memTier 优先级：堆 96% 且 RSS 70% 报 critical，但 memFacts 里 rssHigh 一条信息都不丢', () => {
  const s = buildSample(0.7 * T, 0.96 * L, L);
  assert.equal(memTier(s, T), 'critical');
  const f = memFacts(s, T);
  assert.equal(f.tier, 'critical');
  assert.equal(f.rssHigh, true, '单枚举绝不许把另一路信号吃掉——健康接口与换血判据都读 memFacts');
  assert.equal(f.heapCritical, true);
  assert.equal(f.heapHigh, true);
  assert.equal(f.heapPct, 96);
  assert.equal(f.rssPct, 70);
});

test('T97 memTier 除零安全：取不到整机内存（0 / 负数 / NaN）时只判堆档，绝不谎报 rss-high、绝不出 NaN', () => {
  const s = buildSample(8 * 1024 * 1024 * 1024, 0.1 * L, L);
  for (const total of [0, -1, Number.NaN]) {
    assert.equal(memTier(s, total), 'normal');
    const f = memFacts(s, total);
    assert.equal(f.rssHigh, false);
    assert.ok(Number.isFinite(f.rssPct), 'rssPct 绝不能是 NaN');
    assert.equal(f.rssPct, 0);
  }
});

test('T97 decideRssWarn：够门槛才出、60 秒限流（与堆档告警同一把尺）', () => {
  const s = buildSample(0.7 * T, 0.1 * L, L);
  const t0 = 1_000_000;
  const a = decideRssWarn(s, T, 0, t0, 0);
  assert.ok(a.warn, '常驻吃掉整机 70% 必须 WARN 一次');
  assert.equal(a.at, t0, '出过一次要把时刻推进（限流靠它）');
  const b = decideRssWarn(s, T, a.at, t0 + 30_000, 0);
  assert.equal(b.warn, undefined, '30 秒内不许再刷屏');
  assert.equal(b.at, t0, '被限流时时刻原样回传');
  const c = decideRssWarn(s, T, a.at, t0 + 61_000, 0);
  assert.ok(c.warn, '过了 60 秒冷却可以再报一次');
  // 不够门槛的一律不出
  const d = decideRssWarn(buildSample(0.1 * T, 0.1 * L, L), T, 0, t0, 0);
  assert.equal(d.warn, undefined);
});

test('T97 decideRssWarn 文案三要素：常驻 / 百分比 / 在跑几个活（能判断是任务在吃还是泄漏在涨）', () => {
  const s = buildSample(0.7 * T, 0.1 * L, L);
  const busy = decideRssWarn(s, T, 0, 1_000_000, 3).warn!;
  assert.ok(busy.includes('常驻'), '必须点名「常驻内存」');
  assert.ok(busy.includes('70%'), '必须给出占整机的百分比');
  assert.ok(busy.includes('在跑 3 个活'), '必须注明此刻在跑几个活');
  const idle = decideRssWarn(s, T, 0, 1_000_000, 0).warn!;
  assert.ok(idle.includes('在跑 0 个活'));
  assert.ok(idle.includes('泄漏'), '一个活都没跑还占这么多，要如实提示怀疑泄漏');
});

test('T97 换血四条件被冻结在 memory-monitor.ts 注释里（谁悄悄改条件这里当场红）', () => {
  const src = fs.readFileSync(new URL('../../src/core/memory-monitor.ts', import.meta.url), 'utf8');
  for (const k of ["memTier(sample, os.totalmem()) === 'critical'", 'busy === 0', '连续运行 ≥7 天', '02:00–05:00', '绝不动']) {
    assert.ok(src.includes(k), `换血触发条件必须逐字冻结：${k}`);
  }
});
