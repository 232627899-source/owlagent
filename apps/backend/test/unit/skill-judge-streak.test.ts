// 技能判定按「连着几次」算、不看隔多久（2026-09-27 第三份本机自检 F-01）：
//   真实用法是隔十几分钟到几小时说一句——原先「两次慢要在 10 分钟内才算连着」「两次失败要在 10 分钟内才熔断」永远凑不齐，
//   每轮都先干等满 5 秒、再白跑一次注定 20 秒超时的调用。钉死：
//   ① 隔 19 分钟、隔 6 小时的两次慢也算连着 → 网页对话只等 1.5 秒；中间判得快一次就清零；
//   ② 连着 3 次都没判出来（隔多久都算）→ 停用 30 分钟、到点放 1 次探测；探测又失败再停 30 分钟；中间成功一次就清零；
//   ③ 两次失败隔得远照旧不开闸（滑窗那条的「陈年旧败不算数」不变）；
//   ④ 连着失败的次数落盘、重启后接着数；读回的停用时长不超过 30 分钟。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  noteJudgeSpeed, effectiveBudgetMs, breakerShouldSkip, breakerNote, persistJudgeStateTo, _resetLlmBreakerForTest,
  SKILL_TURN_BUDGET_MS, SKILL_TURN_BUDGET_SLOW_MS, SKILL_LLM_STREAK_FAILS, SKILL_LLM_STREAK_COOLDOWN_MS,
  SKILL_LLM_BREAKER_MAX_AGE_MS,
} from '../../src/skills/match-cache.js';
import { readJsonSafe } from '../../src/core/safe-store.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('隔 19 分钟、隔 6 小时的两次慢都算连着：网页对话只等 1.5 秒；判得快一次就清零', () => {
  _resetLlmBreakerForTest();
  const B = SKILL_TURN_BUDGET_MS;
  const t = Date.now();
  noteJudgeSpeed('m', 21_000, false, B, t); // 19:13 那次超时
  noteJudgeSpeed('m', 21_000, false, B, t + 19 * MIN); // 19:32 又超时
  assert.equal(effectiveBudgetMs(B, 'm', true, t + 19 * MIN + 1), SKILL_TURN_BUDGET_SLOW_MS, '隔 19 分钟也算连着');
  assert.equal(effectiveBudgetMs(B, 'm', true, t + 19 * MIN + 6 * HOUR), SKILL_TURN_BUDGET_SLOW_MS, '6 小时后发第一句：还记得它慢，只等 1.5 秒');
  noteJudgeSpeed('m', 1200, true, B, t + 7 * HOUR); // 这次判得快
  assert.equal(effectiveBudgetMs(B, 'm', true, t + 7 * HOUR + 1), B, '判得快一次立刻恢复等满');
  noteJudgeSpeed('n', 21_000, false, B, t);
  noteJudgeSpeed('n', 21_000, false, B, t + 6 * HOUR);
  assert.equal(effectiveBudgetMs(B, 'n', true, t + 6 * HOUR + 1), SKILL_TURN_BUDGET_SLOW_MS, '隔 6 小时的两次慢也算连着');
  assert.equal(effectiveBudgetMs(B, 'n', false, t + 6 * HOUR + 1), B, '补不了的那几面照旧等满（精度一分不让）');
  _resetLlmBreakerForTest();
});

test('连着 3 次没判出来（隔多久都算）→ 停用 30 分钟，到点放 1 次探测；探测又失败再停；成功一次就清零', () => {
  _resetLlmBreakerForTest();
  const t = Date.now();
  assert.equal(SKILL_LLM_STREAK_FAILS, 3);
  assert.equal(breakerNote('k', false, t).opened, false);
  assert.equal(breakerNote('k', false, t + 19 * MIN).opened, false, '两次失败隔得远：照旧不开闸');
  const t3 = t + 19 * MIN + 6 * HOUR;
  assert.equal(breakerNote('k', false, t3).opened, true, '连着第 3 次：停用');
  assert.equal(breakerShouldSkip('k', t3 + 29 * MIN), true, '停用期内直接走向量/关键词，不再白跑那次注定失败的调用');
  assert.equal(breakerShouldSkip('k', t3 + SKILL_LLM_STREAK_COOLDOWN_MS + 1), false, '到点放 1 次探测');
  assert.equal(breakerNote('k', false, t3 + SKILL_LLM_STREAK_COOLDOWN_MS + 2).opened, true, '探测又失败：再停');
  assert.equal(breakerShouldSkip('k', t3 + SKILL_LLM_STREAK_COOLDOWN_MS + 20 * MIN), true, '再停的也是 30 分钟（不是 2 分钟）');
  const t4 = t3 + 2 * SKILL_LLM_STREAK_COOLDOWN_MS + 3;
  assert.equal(breakerShouldSkip('k', t4), false);
  breakerNote('k', true, t4 + 1);
  assert.equal(breakerShouldSkip('k', t4 + 2), false, '判出来一次立刻恢复');
  assert.equal(breakerNote('k', false, t4 + 10 * HOUR).opened, false, '清零后重新从 1 数');
  _resetLlmBreakerForTest();
});

test('中间成功一次就不算连着；两次失败隔得远照旧不开闸（滑窗的陈年旧败不算数不变）', () => {
  _resetLlmBreakerForTest();
  const t = Date.now();
  breakerNote('j', false, t);
  breakerNote('j', false, t + SKILL_LLM_BREAKER_MAX_AGE_MS + 1000);
  breakerNote('j', true, t + 2 * HOUR);
  assert.equal(breakerNote('j', false, t + 3 * HOUR).opened, false, '成功一次清零：失败-失败-成功-失败 不开闸');
  assert.equal(breakerShouldSkip('j', t + 3 * HOUR + 1), false);
  _resetLlmBreakerForTest();
});

test('连着失败的次数落盘、重启后接着数；读回的停用不超过 30 分钟', async () => {
  _resetLlmBreakerForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-judge-streak-'));
  const file = path.join(dir, 'skill-judge-state.json');
  try {
    persistJudgeStateTo(file);
    breakerNote('世昌', false);
    breakerNote('世昌', false, Date.now() + SKILL_LLM_BREAKER_MAX_AGE_MS + 1000); // 隔得远：没开闸，但记着连着两次
    await sleep(1300);
    type Saved = { breaker: Record<string, { until: number; streak?: number }> };
    assert.equal(readJsonSafe<Saved>(file, { breaker: {} }).breaker['世昌']?.streak, 2, '没开闸也记着连着失败了几次');
    _resetLlmBreakerForTest(); // 模拟重启
    persistJudgeStateTo(file);
    assert.equal(breakerNote('世昌', false).opened, true, '重启后接着数：第 3 次就停用');
    _resetLlmBreakerForTest();
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify({ slow: {}, breaker: { 久: { until: now + 10 * HOUR, streak: 5 } } }));
    persistJudgeStateTo(file, now);
    assert.equal(breakerShouldSkip('久', now + SKILL_LLM_STREAK_COOLDOWN_MS - 1000), true);
    assert.equal(breakerShouldSkip('久', now + SKILL_LLM_STREAK_COOLDOWN_MS + 1), false, '读回的停用最多 30 分钟，到点照常探测');
  } finally {
    _resetLlmBreakerForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
