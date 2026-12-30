// 技能判定「连着慢」与熔断状态跨重启保留（2026-09-27 本机自检 F-04：这两份原先只在内存里，后端一重启就忘了——
//   明知道这个模型判得慢，重启后头几轮照样先干等满 5 秒才重新认出来）。钉死：
//   ① 认定连着慢后落一个小文件；「重启」后读回来，网页对话这一面直接只等 1.5 秒；
//   ② 过了时效的、读坏的一律当没有；熔断读回来也不会比一次熔断更长；
//   ③ 判得快了清零也落盘（重启后不再误以为慢）；文件里只有工作区键、次数、时刻。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  noteJudgeSpeed, effectiveBudgetMs, breakerShouldSkip, breakerNote, persistJudgeStateTo, _resetLlmBreakerForTest,
  SKILL_TURN_BUDGET_MS, SKILL_TURN_BUDGET_SLOW_MS, SKILL_SLOW_MEMORY_MS, SKILL_LLM_BREAKER_COOLDOWN_MS,
} from '../../src/skills/match-cache.js';
import { readJsonSafe } from '../../src/core/safe-store.js';

interface Saved { slow: Record<string, { n: number; at: number }>; breaker: Record<string, { until: number }> }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const tmpFile = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-judge-state-')), 'skill-judge-state.json');

test('认定连着慢后落盘；「重启」读回来直接只等 1.5 秒；判得快了清零也落盘', async () => {
  _resetLlmBreakerForTest();
  const file = tmpFile();
  persistJudgeStateTo(file);
  noteJudgeSpeed('世昌', 6000, false, SKILL_TURN_BUDGET_MS);
  noteJudgeSpeed('世昌', 21000, false, SKILL_TURN_BUDGET_MS);
  await sleep(1300);
  const saved = readJsonSafe<Saved>(file, { slow: {}, breaker: {} });
  assert.deepEqual(Object.keys(saved.slow), ['世昌']);
  assert.equal(saved.slow['世昌'].n, 2);
  assert.deepEqual(Object.keys(saved.slow['世昌']).sort(), ['at', 'n'], '只记次数与时刻');

  _resetLlmBreakerForTest(); // 模拟重启：内存清空
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, '世昌', true), SKILL_TURN_BUDGET_MS, '前提：清空后本该等满');
  persistJudgeStateTo(file);
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, '世昌', true), SKILL_TURN_BUDGET_SLOW_MS, '读回后网页对话直接只等 1.5 秒');
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, '世昌', false), SKILL_TURN_BUDGET_MS, '补不了的那几面照旧等满');

  noteJudgeSpeed('世昌', 800, true, SKILL_TURN_BUDGET_MS); // 这次判得快
  await sleep(1300);
  assert.deepEqual(readJsonSafe<Saved>(file, { slow: {}, breaker: {} }).slow, {}, '清零也落盘：重启后不再误以为慢');
  _resetLlmBreakerForTest();
});

test('过了时效 / 读坏的一律当没有；熔断读回来不会比一次熔断更长', () => {
  _resetLlmBreakerForTest();
  const file = tmpFile();
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    slow: { 旧的: { n: 5, at: now - SKILL_SLOW_MEMORY_MS - 1000 }, 新的: { n: 2, at: now - 60_000 }, 乱的: { n: 'x', at: 'y' } },
    breaker: { 过期: { until: now - 1 }, 熔断中: { until: now + 10 * SKILL_LLM_BREAKER_COOLDOWN_MS } },
  }));
  persistJudgeStateTo(file, now);
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, '旧的', true, now), SKILL_TURN_BUDGET_MS);
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, '新的', true, now), SKILL_TURN_BUDGET_SLOW_MS);
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, '乱的', true, now), SKILL_TURN_BUDGET_MS);
  assert.equal(breakerShouldSkip('过期', now), false);
  assert.equal(breakerShouldSkip('熔断中', now + 1000), true);
  assert.equal(breakerShouldSkip('熔断中', now + SKILL_LLM_BREAKER_COOLDOWN_MS + 1), false, '最多一次熔断的时长，到点照常半开重试');
  _resetLlmBreakerForTest();

  fs.writeFileSync(file, '{坏了');
  assert.doesNotThrow(() => persistJudgeStateTo(file));
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, '新的', true), SKILL_TURN_BUDGET_MS);
  _resetLlmBreakerForTest();
});

test('熔断开闸也落盘；没配文件位置时什么都不写', async () => {
  _resetLlmBreakerForTest();
  const file = tmpFile();
  breakerNote('没配', false);
  breakerNote('没配', false);
  await sleep(1300);
  assert.equal(fs.existsSync(file), false);
  _resetLlmBreakerForTest();
  persistJudgeStateTo(file);
  breakerNote('世昌', false);
  assert.equal(breakerNote('世昌', false).opened, true);
  await sleep(1300);
  const saved = readJsonSafe<Saved>(file, { slow: {}, breaker: {} });
  assert.ok(saved.breaker['世昌'].until > Date.now(), '熔断到期时刻落盘');
  _resetLlmBreakerForTest();
});
