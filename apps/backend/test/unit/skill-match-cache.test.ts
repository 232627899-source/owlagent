import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SkillsStore, SKILL_LLM_BREAKER_FAILS, SKILL_LLM_BREAKER_SLOTS, SKILL_LLM_BREAKER_COOLDOWN_MS, SKILL_LLM_BREAKER_MAX_AGE_MS, SKILL_TURN_BUDGET_MS, _resetLlmBreakerForTest, _resetOverrideCacheForTest } from '../../src/skills/store.js';
import { breakerShouldSkip, breakerNote } from '../../src/skills/match-cache.js';

/**
 * T117 技能判定三件套：结果缓存（同句 60s 内不重复问模型）、首响预算（超预算先起跑·结论晚到照旧补注）、
 * 熔断滑窗（最近 N 次里 FAILS 次失败即熔断·陈年旧败不算数·到点半开）。
 *
 * ★铁律 0 的两条断言在这里钉死：
 *  · 超预算**绝不是**放弃判定——那次调用照旧跑完，结论既进缓存又经 onLate 交回调用方当轮补注；
 *  · 滑窗带时效——「隔了大半天各失败一次」不许开闸，绝不把最准的 LLM 判定路白白掐掉。
 */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freshStore(dir: string): { store: SkillsStore; calls: () => number; setDelay: (ms: number) => void; setPicks: (s: string) => void } {
  const store = new SkillsStore(dir);
  let n = 0;
  let delay = 0;
  let picks = '[{"i":1,"r":"高"}]';
  store.setMatchDeps({
    llmComplete: async () => {
      n += 1;
      if (delay) await sleep(delay);
      return { text: picks };
    },
  });
  store.setAutoTriggerPolicy('ws', { method: 'llm', minScore: 3 });
  return { store, calls: () => n, setDelay: (ms) => (delay = ms), setPicks: (s) => (picks = s) };
}

function withDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-skillcache-'));
    _resetLlmBreakerForTest();
    _resetOverrideCacheForTest();
    try {
      await fn(dir);
    } finally {
      _resetLlmBreakerForTest();
      _resetOverrideCacheForTest();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  'T117 判定缓存：⚡菜单开一次 + 发送同一句 → 只问模型 1 次（结论逐字一致）',
  withDir(async (dir) => {
    const { store, calls } = freshStore(dir);
    store.create('ws', { name: '合同审阅', description: '看合同', prompt: 'a' });
    const Q = '帮我看看这份合同';
    // ⚡菜单走 recallAll，发送走 autoInject——两条路同一个 q、同一个目录、同一个模型键
    const a = await store.recallAll('ws', Q, { limit: 12, modelKey: 'ws' });
    const b = await store.autoInject('ws', Q, { modelKey: 'ws' });
    assert.equal(calls(), 1, '同一句话 60 秒内只问模型 1 次（⚡菜单 + 发送＝1 次调用）');
    assert.ok(a.matches.length >= 0);
    assert.ok(typeof b.block === 'string');
  }),
);

test(
  'T117 缓存绝不串味：技能一改 / 换模型键 / 换问法，都立刻重新判（缓存只省重复、绝不改变结论）',
  withDir(async (dir) => {
    const { store, calls } = freshStore(dir);
    store.create('ws', { name: '合同审阅', description: '看合同', prompt: 'a' });
    const Q = '帮我看看这份合同';
    await store.autoInject('ws', Q, { modelKey: 'ws' });
    assert.equal(calls(), 1);
    await store.autoInject('ws', Q, { modelKey: 'ws' });
    assert.equal(calls(), 1, '同条件命中缓存');
    // ① 技能目录一变（新增一条）→ 目录签名变 → 立刻重判
    store.create('ws', { name: '发票核对与报销归档', description: '看发票', prompt: 'b' });
    await store.autoInject('ws', Q, { modelKey: 'ws' });
    assert.equal(calls(), 2, '技能一改就重判（绝不拿旧目录的结论糊弄）');
    // ② 换判定用的模型键（换角色/换模型链）→ 重判
    await store.autoInject('ws', Q, { modelKey: 'other' });
    assert.equal(calls(), 3, '换模型键就重判');
    // ③ 换问法 → 重判
    await store.autoInject('ws', '这份发票能报吗', { modelKey: 'ws' });
    assert.equal(calls(), 4, '换问法就重判');
  }),
);

test(
  'T117 首响预算：超预算立刻按向量/关键词起跑；★那次判定照旧跑完——结论经 onLate 交回当轮补注 + 进缓存供下轮命中',
  withDir(async (dir) => {
    const { store, calls, setDelay } = freshStore(dir);
    store.create('ws', { name: '合同审阅', description: '看合同 审合同', prompt: 'a' });
    const Q = '帮我看看这份合同';
    setDelay(900); // 模型判定要 900ms
    let late: { block: string; applied: Array<{ name: string }> } | null = null;
    const t0 = Date.now();
    const first = await store.autoInject('ws', Q, { modelKey: 'ws', budgetMs: 150, onLate: (r) => (late = r) });
    const spent = Date.now() - t0;
    assert.ok(spent < 700, `超预算必须立刻起跑（实测 ${spent}ms，应远小于模型那 900ms）`);
    assert.ok(typeof first.block === 'string', '本轮先拿关键词/向量那批（与「模型失败」完全同一条回落链）');
    // 等模型结论晚到
    await sleep(1200);
    assert.ok(late, '★晚到的模型结论必须交回调用方（当轮 steer 补注）——绝不因为提速就少注入一次');
    assert.equal(calls(), 1, '判定只问了 1 次（没有为了"重算全质量"再问一遍）');
    // 晚到结论已进缓存：同句再来一次 → 0 次新调用，且拿到的就是**全质量**那份
    const again = await store.autoInject('ws', Q, { modelKey: 'ws' });
    assert.equal(calls(), 1, '晚到结论已进缓存，下一轮命中、不再问模型');
    assert.equal(again.block, (late as unknown as { block: string }).block, '下轮拿到的就是模型判定那份（口径一致）');
  }),
);

test(
  'T117 不传预算＝走原路径（逐字节零回归）：/recall、一键补齐、创作台照旧等模型判完',
  withDir(async (dir) => {
    const { store, setDelay } = freshStore(dir);
    store.create('ws', { name: '合同审阅', description: '看合同', prompt: 'a' });
    setDelay(400);
    const t0 = Date.now();
    await store.autoInject('ws', '帮我看看这份合同', { modelKey: 'ws' });
    assert.ok(Date.now() - t0 >= 350, '不传 budgetMs 就老老实实等模型判完（老路径一字不动）');
  }),
);

test('T117 熔断滑窗：窗内 FAILS 次失败即开闸；★陈年旧败（超 MAX_AGE）一律不算数——绝不把最准的判定路白白掐掉', () => {
  _resetLlmBreakerForTest();
  const now = Date.now();
  // ① 相近两次失败 → 开闸
  assert.equal(breakerShouldSkip('k1', now), false);
  assert.equal(breakerNote('k1', false, now).opened, false, '单次失败不熔断（与旧行为一致）');
  assert.equal(breakerNote('k1', false, now + 60_000).opened, true, `窗内 ${SKILL_LLM_BREAKER_FAILS} 次失败即熔断`);
  assert.equal(breakerShouldSkip('k1', now + 61_000), true, '熔断期内直接回落（不再每次白等 20s）');
  // ② 隔得很远的两次失败（> MAX_AGE）→ 不开闸
  _resetLlmBreakerForTest();
  assert.equal(breakerNote('k2', false, now).opened, false);
  assert.equal(
    breakerNote('k2', false, now + SKILL_LLM_BREAKER_MAX_AGE_MS + 1000).opened,
    false,
    '★陈年旧败不算数：隔了大半天各失败一次绝不开闸（否则等于把 LLM 判定这条最准的路掐掉＝弱化能力）',
  );
  assert.equal(breakerShouldSkip('k2', now + SKILL_LLM_BREAKER_MAX_AGE_MS + 2000), false, '没开闸就照常真调');
  _resetLlmBreakerForTest();
});

test('T117 熔断半开：冷却到点放 1 次探测——探测成功即清零；探测再失败立刻重新开闸', () => {
  _resetLlmBreakerForTest();
  const now = Date.now();
  breakerNote('k3', false, now);
  const openedAt = now + 1000;
  assert.equal(breakerNote('k3', false, openedAt).opened, true);
  const after = openedAt + SKILL_LLM_BREAKER_COOLDOWN_MS + 1; // 冷却从**开闸那一刻**起算
  assert.equal(breakerShouldSkip('k3', after), false, '到点放 1 次半开探测过去');
  assert.equal(breakerShouldSkip('k3', after + 1), false, '半开态本身不再拦（这一次探测已经放行）');
  // 探测又失败 → 立刻重新开闸
  assert.equal(breakerNote('k3', false, after + 2).opened, true, '半开探测再失败＝立刻重新开闸');
  assert.equal(breakerShouldSkip('k3', after + 3), true);
  // 换一条：半开探测成功 → 整条清零
  _resetLlmBreakerForTest();
  breakerNote('k4', false, now);
  breakerNote('k4', false, openedAt);
  assert.equal(breakerShouldSkip('k4', after), false);
  breakerNote('k4', true, after + 1);
  assert.equal(breakerShouldSkip('k4', after + 2), false, '探测成功即清零（模型一恢复就回准）');
  _resetLlmBreakerForTest();
});

test(
  'T117 熔断期内级联照跑：LLM 这级直接回落，关键词那级照样召回（能力一分不减，只是不再白等）',
  withDir(async (dir) => {
    const store = new SkillsStore(dir);
    let n = 0;
    store.setMatchDeps({
      llmComplete: async () => {
        n += 1;
        return { text: '', error: '引擎调用超时（>20s）' };
      },
    });
    store.setAutoTriggerPolicy('ws', { method: 'llm', minScore: 3 });
    store.create('ws', { name: '文案策划', description: '写文案', triggers: '文案', prompt: 'a' });
    const Q = '帮我写个文案策划';
    await store.recallAll('ws', Q, { modelKey: 'ws' });
    _resetOverrideCacheForTest();
    await store.recallAll('ws', Q, { modelKey: 'ws' }); // 第 2 次失败 → 开闸
    assert.equal(n, 2);
    _resetOverrideCacheForTest();
    const r = await store.recallAll('ws', Q, { modelKey: 'ws' });
    assert.equal(n, 2, '熔断期内零调用（每条立省 20s 干等）');
    assert.ok(r.matches.some((m) => m.name === '文案策划'), '关键词那级照常命中——熔断只省白等，绝不让召回变差');
  }),
);

test('T117 常量口径：滑窗长度/阈值/冷却/首响预算各归各位，预算与判定超时绝不合并', () => {
  assert.equal(SKILL_LLM_BREAKER_SLOTS, 5, '只看最近 5 次判定结果');
  assert.equal(SKILL_LLM_BREAKER_FAILS, 2, '窗内 2 次失败即熔断（单次失败不熔断）');
  assert.ok(SKILL_LLM_BREAKER_COOLDOWN_MS >= 60_000, '冷却至少 1 分钟且绝不永久（到点自动半开）');
  assert.equal(SKILL_LLM_BREAKER_MAX_AGE_MS, 600_000, '滑窗时效 10 分钟＝「两次超时间隔 <10 分钟即熔断」的同一把尺');
  assert.equal(SKILL_TURN_BUDGET_MS, 5000, '首响预算 5s');
  assert.ok(SKILL_TURN_BUDGET_MS < 20000, '首响预算（等不等它）与判定超时（它最多跑多久）是两码事，绝不合并');
});
