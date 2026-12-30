// 2026-09-24 第四份自检（v2）第二批·后端：
//  N4 告警排队去重——IM 连着几天都送不到时，同一条告警的同一种情况在补发队列里只留一份（实测飞书队列同一句「密钥已失效」叠了 6 份）；
//  N7 对话备用链只挑能聊天的模型——以前每家一律取第一个模型，首个是视频模型的那家（真机 gk-video-3.5）就混进了对话备用链；
//  N5 技能匹配连着慢就少等——同一模型连着两次没在预算内判完，网页对话这一面先只等 1.5 秒（晚到照旧补注），
//     补不了的那几面照旧等满，判定精度一分不让。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SKILL_SLOW_STREAK, SKILL_TURN_BUDGET_MS, SKILL_TURN_BUDGET_SLOW_MS, SKILL_LLM_BREAKER_MAX_AGE_MS, SKILL_SLOW_MEMORY_MS,
  effectiveBudgetMs, judgeWithCacheAndBudget, noteJudgeSpeed,
  _resetLlmBreakerForTest, _resetOverrideCacheForTest,
} from '../../src/skills/match-cache.js';
import { SkillsStore } from '../../src/skills/store.js';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { buildProviders, buildCodingProviders } from '../../src/core/engine-run.js';
import { createJobExecutor } from '../../src/jobs/executor.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ════════════════════════ N4 告警排队去重 ════════════════════════

async function freshAlerts(dir: string) {
  const mod = await import(`../../src/core/alerts.js?t=${Math.random()}`);
  mod.initAlerts(dir);
  return mod as typeof import('../../src/core/alerts.js');
}

/** 把台账里某条告警的「上次触达」往回拨——模拟 24 小时去重窗已过、巡检又报了一次。 */
function rewindNotified(dir: string, key: string, ms: number): void {
  const f = path.join(dir, 'alerts.json');
  const d = JSON.parse(fs.readFileSync(f, 'utf8')) as { issues: Record<string, { notifiedAt?: number }> };
  const it = d.issues[key];
  if (!it || !it.notifiedAt) throw new Error(`台账里没有已触达的 ${key}（夹具没造对）`);
  it.notifiedAt -= ms;
  fs.writeFileSync(f, JSON.stringify(d), 'utf8');
}

test('N4 告警排队去重：IM 连着几天不通，同一情况在补发队列里只留一份；情况变了照排、别的告警各排各的', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-sc4-alerts-'));
  try {
    const alerts = await freshAlerts(dir);
    const { PendingDeliveryStore } = await import('../../src/jobs/pending-delivery.js');
    const pd = new PendingDeliveryStore(dir);
    const down = async (): Promise<{ ok: boolean; error?: string }> => ({ ok: false, error: '不可达' });
    const inboxed: string[] = [];
    alerts.setAlertSink({
      channels: [{ name: '飞书', platform: 'feishu', push: down }, { name: '企业微信', platform: 'wecom', push: down }],
      // 与 bootstrap 接线同形：dedupKey 原样交给补发队列
      queue: (u, platform, text, dedupKey) => pd.enqueue(u, platform, { text, name: '系统告警', kind: 'notify', dedupKey }),
      inbox: (_ws, issue) => { inboxed.push(issue.key); },
      admin: () => 'boss',
    });
    const T = '⚠️ 模型通道「DeepSeek」的密钥已失效（HTTP 401）——到「模型」面板轮换 Key 即可';
    alerts.raise('key:deepseek', 'error', T, { to: 'boss', fp: 'HTTP 401' });
    await sleep(40);
    assert.equal(pd.peek('boss', 'feishu').length, 1, '全通道不通：对首选排一份');

    // 连着五天：每天 24 小时去重窗一过就再扇出一次（IM 还是不通）
    for (let day = 0; day < 5; day++) {
      rewindNotified(dir, 'key:deepseek', 25 * 3600_000);
      alerts.raise('key:deepseek', 'error', T, { to: 'boss', fp: 'HTTP 401' });
      await sleep(40);
    }
    assert.equal(inboxed.filter((k) => k === 'key:deepseek').length, 6, '网页收件箱每次真触达照落（最可靠的一路不受影响）');
    assert.equal(pd.peek('boss', 'feishu').length, 1, '★同一情况在补发队列里只留一份——用户一开口不会连收 6 遍');

    // 情况变了（指纹变了）＝新情况：照排
    alerts.raise('key:deepseek', 'error', T + '（换了个原因）', { to: 'boss', fp: 'HTTP 403' });
    await sleep(40);
    assert.equal(pd.peek('boss', 'feishu').length, 2, '指纹变了照排，绝不把新情况压掉');

    // 别的告警各排各的
    alerts.raise('embed:x', 'warn', '⚠️ 嵌入模型用不了', { to: 'boss', fp: '404' });
    await sleep(40);
    assert.equal(pd.peek('boss', 'feishu').length, 3, '不同告警互不去重');

    // 前一份送达出队后再发作：照排（去重只与队列里现存的比）
    const items = pd.peek('boss', 'feishu');
    pd.ack('boss', 'feishu', items.map((x) => x.id!).filter(Boolean));
    assert.equal(pd.peek('boss', 'feishu').length, 0);
    rewindNotified(dir, 'embed:x', 25 * 3600_000);
    alerts.raise('embed:x', 'warn', '⚠️ 嵌入模型用不了', { to: 'boss', fp: '404' });
    await sleep(40);
    assert.equal(pd.peek('boss', 'feishu').length, 1, '送达出队后再发作照排（绝不做历史去重）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('N4 排队去重键：同告警同指纹恒等（跨重启也一样）、换指纹或换告警就不同', async () => {
  const { alertDedupKey } = await import('../../src/core/alerts.js');
  const a = alertDedupKey({ key: 'keycheck:admin:甲家', fp: 'auth' });
  assert.equal(a, alertDedupKey({ key: 'keycheck:admin:甲家', fp: 'auth' }));
  assert.notEqual(a, alertDedupKey({ key: 'keycheck:admin:甲家', fp: 'network' }));
  assert.notEqual(a, alertDedupKey({ key: 'keycheck:admin:乙家', fp: 'auth' }));
  assert.match(a, /^alert:[0-9a-f]{16}$/, '键里不带告警原文（队列文件里不重复存一遍正文）');
});

// ════════════════════════ N7 对话备用链只挑能聊天的模型 ════════════════════════

/** 三家服务商：默认 DeepSeek；「极客」首个模型是视频模型、后面才是对话模型；「纯视频」只有视频模型。 */
function chainModels(root: string): ModelStore {
  const models = new ModelStore(root, new Vault(root));
  const ds = models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
  models.upsertProvider('wang', { type: 'openai-compatible', name: '极客', baseURL: 'https://gk.example/v1', models: ['gk-video-3.5', 'gk-chat-2'], apiKey: 'KEY-GK' });
  models.upsertProvider('wang', { type: 'openai-compatible', name: '纯视频', baseURL: 'https://vid.example/v1', models: ['seedance-1-pro'], apiKey: 'KEY-VID' });
  models.setDefault('wang', ds.id, 'deepseek-chat');
  return models;
}

test('N7 对话 / 编程备用链：首个模型是视频模型的那家改用它的对话模型；纯视频服务商不进链；顺序与你选的默认模型一个不动', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-sc4-chain-'));
  try {
    const models = chainModels(root);
    const chat = buildProviders(models, 'wang') as Array<{ baseURL: string; model: string }>;
    assert.deepEqual(chat.map((p) => p.model), ['deepseek-chat', 'gk-chat-2'], '备用那家用能聊天的 gk-chat-2，不再是视频模型；纯视频那家不进对话链');
    assert.equal(chat[0]!.baseURL, 'https://api.deepseek.com/v1', '你选的默认服务商照旧排第一');
    const coding = buildCodingProviders(models, 'wang') as Array<{ model: string }>;
    assert.ok(!coding.some((p) => /video|seedance/.test(p.model)), `编程链里也不混视频模型：${coding.map((p) => p.model).join('、')}`);
    assert.ok(coding.some((p) => p.model === 'gk-chat-2'));

    const gk = models.getConfig('wang').providers.find((p) => p.name === '极客')!;
    assert.equal(models.setDefault('wang', gk.id, ''), false);
    assert.equal(models.setDefault('wang', gk.id, 'gk-video-3.5'), false);
    assert.deepEqual(buildProviders(models, 'wang'), chat, '拒绝无效设置后，保留之前的有效对话模型');
    assert.equal(models.setDefault('wang', gk.id, 'gk-chat-2'), true);
    const chat2 = buildProviders(models, 'wang') as Array<{ model: string }>;
    assert.deepEqual(chat2.map(p => p.model), ['gk-chat-2', 'deepseek-chat']);
    const selected = { providerId: gk.id, model: 'gk-video-3.5' };
    models.setRole('wang', 'coding', gk.id, selected.model);
    assert.ok(!(buildCodingProviders(models, 'wang') as Array<{ model: string }>).some(p => p.model === selected.model));
    assert.deepEqual(models.expertCandidates('wang').map(p => p.model), ['gk-chat-2', 'deepseek-chat']);
    const expert = models.setExpert('wang', { moaOn: true, moaModels: [selected], synthModel: selected });
    assert.equal(expert.synthModel, null);
    assert.deepEqual(expert.moaModels, []);
    assert.deepEqual(models.resolveExpert('wang')?.moaProviders.map(p => p.model), ['gk-chat-2', 'deepseek-chat']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N7 自建视频理解对话模型不误当视频生成器，无效配置不能替换当前模型', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-sc4-defid-'));
  try {
    const models = new ModelStore(root, new Vault(root));
    // 自建的 video-chat 用来理解视频并对话。
    models.upsertProvider('wang', { type: 'openai-compatible', name: '自建', baseURL: 'https://self.example/v1', models: ['my-video-chat'], apiKey: 'KEY-SELF' });
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    assert.equal(models.setDefault('wang', 'gone-provider', ''), false);
    const out = buildProviders(models, 'wang') as Array<{ model: string }>;
    assert.deepEqual(out.map((p) => p.model), ['my-video-chat', 'deepseek-chat'], '排第一的那家照旧当默认、用它的第一个模型；其余照新规则挑能聊天的');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N7 定时任务那面同一口径：真发给引擎的备用链里没有视频模型', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-sc4-jobchain-')));
  try {
    const sent: Array<Record<string, unknown>> = [];
    const exec = createJobExecutor(chainModels(root), new MemoryStore(root), {
      runEngine: async (_py, _dir, _env, payload) => {
        sent.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);
        return { summary: '好了', fullText: '好了' };
      },
    });
    const now = Date.now();
    const r = await exec('wang', { id: 'job-chain-1', name: '日报', schedule: '', prompt: '整理今天的新闻', enabled: true, createdAt: now, updatedAt: now, runCount: 0, history: [] }, undefined);
    assert.equal(r.error, undefined, r.error || '');
    const chain = (sent[0]!.providers as Array<{ model: string }>).map((p) => p.model);
    assert.deepEqual(chain, ['deepseek-chat', 'gk-chat-2'], `定时任务的备用链：${chain.join('、')}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ════════════════════════ N5 技能匹配连着慢就少等 ════════════════════════

test('N5 判据：连着两次没在预算内判完才少等；判得快一次即恢复；陈年旧慢不算数；很快就失败不清零', () => {
  _resetLlmBreakerForTest();
  const now = Date.now();
  const B = SKILL_TURN_BUDGET_MS;
  assert.equal(SKILL_SLOW_STREAK, 2);
  assert.ok(SKILL_TURN_BUDGET_SLOW_MS < B);
  // 一次慢不缩
  noteJudgeSpeed('k', B + 800, true, B, now);
  assert.equal(effectiveBudgetMs(B, 'k', true, now + 1), B, '只慢了一次：照旧等满');
  // 两次慢（10 分钟内）→ 网页对话这一面缩短
  noteJudgeSpeed('k', 20_000, false, B, now + 60_000); // 20 秒超时失败也算慢
  assert.equal(effectiveBudgetMs(B, 'k', true, now + 60_001), SKILL_TURN_BUDGET_SLOW_MS, '连着慢：网页对话先只等 1.5 秒');
  assert.equal(effectiveBudgetMs(B, 'k', false, now + 60_001), B, '★补不了的那几面（定时任务 / 通道 / 群聊 / 接口）照旧等满——精度一分不让');
  assert.equal(effectiveBudgetMs(B, undefined, true, now + 60_001), B, '没给模型键＝老行为');
  assert.equal(effectiveBudgetMs(B, 'other', true, now + 60_001), B, '按模型键各算各的');
  // 很快就失败：不清零
  noteJudgeSpeed('k', 300, false, B, now + 61_000);
  assert.equal(effectiveBudgetMs(B, 'k', true, now + 61_001), SKILL_TURN_BUDGET_SLOW_MS, '很快就失败＝没判出来，不能当成「模型恢复了」');
  // 判得快一次：清零
  noteJudgeSpeed('k', 1200, true, B, now + 62_000);
  assert.equal(effectiveBudgetMs(B, 'k', true, now + 62_001), B, '模型一恢复，下一轮就回到等满');
  // 按「连着几次」算、不看隔多久（2026-09-27 第三份本机自检 F-01：真实用法是隔十几分钟到几小时说一句，
  //   原先「两次慢要在 10 分钟内」永远凑不齐）；陈年旧慢（超过 SKILL_SLOW_MEMORY_MS）才不算数
  noteJudgeSpeed('k2', B + 1, true, B, now);
  noteJudgeSpeed('k2', B + 1, true, B, now + SKILL_LLM_BREAKER_MAX_AGE_MS + 1000);
  assert.equal(effectiveBudgetMs(B, 'k2', true, now + SKILL_LLM_BREAKER_MAX_AGE_MS + 1001), SKILL_TURN_BUDGET_SLOW_MS, '两次慢隔了十多分钟：也算连着慢');
  noteJudgeSpeed('k2b', B + 1, true, B, now);
  noteJudgeSpeed('k2b', B + 1, true, B, now + SKILL_SLOW_MEMORY_MS + 1000);
  assert.equal(effectiveBudgetMs(B, 'k2b', true, now + SKILL_SLOW_MEMORY_MS + 1001), B, '上一次慢已过了时效：从头数、只算一次');
  // 缩短状态记得更久（2026-09-26 自检 F-05）：隔半小时再发第一句不再先干等满；但也有时效，过了就恢复等满
  noteJudgeSpeed('k3', B + 1, true, B, now);
  noteJudgeSpeed('k3', B + 1, true, B, now + 1000);
  assert.ok(SKILL_SLOW_MEMORY_MS > SKILL_LLM_BREAKER_MAX_AGE_MS);
  assert.equal(effectiveBudgetMs(B, 'k3', true, now + 1000 + 30 * 60_000), SKILL_TURN_BUDGET_SLOW_MS, '隔半小时：还记得这个模型慢');
  noteJudgeSpeed('k3', B + 1, true, B, now + 1000 + 90 * 60_000); // 一个半小时后又慢一次 → 续上
  assert.equal(effectiveBudgetMs(B, 'k3', true, now + 1000 + 90 * 60_000 + SKILL_SLOW_MEMORY_MS - 1), SKILL_TURN_BUDGET_SLOW_MS, '又慢一次就续上');
  assert.equal(effectiveBudgetMs(B, 'k3', true, now + 1000 + 90 * 60_000 + SKILL_SLOW_MEMORY_MS + 1), B, '慢的记录过了时效就不再作数');
  // 预算本来就不比短预算长：原样
  assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_SLOW_MS, 'k3', true, now + 1001), SKILL_TURN_BUDGET_SLOW_MS);
  _resetLlmBreakerForTest();
});

test('N5 真计时：连着慢之后，网页对话 1.5 秒就起跑且晚到结论照旧交回；不带晚到补注的调用方照旧等到判完', async () => {
  _resetLlmBreakerForTest();
  _resetOverrideCacheForTest();
  try {
    const now = Date.now();
    noteJudgeSpeed('slow-model', SKILL_TURN_BUDGET_MS + 900, true, SKILL_TURN_BUDGET_MS, now - 2000);
    noteJudgeSpeed('slow-model', SKILL_TURN_BUDGET_MS + 900, true, SKILL_TURN_BUDGET_MS, now - 1000);
    const verdict = new Map([['合同审阅', { score: 9, reason: '高' }]]);
    let runs = 0;
    const run = async (): Promise<Map<string, { score: number; reason: string }>> => {
      runs += 1;
      await sleep(2600);
      return verdict;
    };
    // ① 网页对话（带 onLate）：只等 1.5 秒
    let late = 0;
    const t0 = Date.now();
    const r1 = await judgeWithCacheAndBudget('ck-web', run, { budgetMs: SKILL_TURN_BUDGET_MS, slowKey: 'slow-model', onLate: () => { late += 1; } });
    const spent1 = Date.now() - t0;
    assert.equal(r1, null, '先按向量/关键词起跑（与超预算同一条回落链）');
    assert.ok(spent1 >= SKILL_TURN_BUDGET_SLOW_MS - 50 && spent1 < 2300, `只等约 1.5 秒（实测 ${spent1}ms）`);
    await sleep(1400);
    assert.equal(late, 1, '★判定照常跑完、结论晚到照旧交回当轮补注——一条不少');
    assert.equal(runs, 1);
    // 这次 2.6 秒就判完了（没超整份 5 秒预算）→ 连着慢清零：下一轮网页对话又等满
    assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, 'slow-model', true), SKILL_TURN_BUDGET_MS, '判得回来一次就恢复等满');

    // ② 不带 onLate 的调用方（定时任务 / 通道 / 群聊 / 接口）：连着慢也照旧等到判完
    noteJudgeSpeed('slow-model', SKILL_TURN_BUDGET_MS + 900, true, SKILL_TURN_BUDGET_MS);
    noteJudgeSpeed('slow-model', SKILL_TURN_BUDGET_MS + 900, true, SKILL_TURN_BUDGET_MS);
    const t1 = Date.now();
    const r2 = await judgeWithCacheAndBudget('ck-job', run, { budgetMs: SKILL_TURN_BUDGET_MS, slowKey: 'slow-model' });
    const spent2 = Date.now() - t1;
    assert.ok(r2 && r2.get('合同审阅'), '没法晚到补注的那面照旧等到模型结论');
    assert.ok(spent2 >= 2500, `照旧等（实测 ${spent2}ms）`);
  } finally {
    _resetLlmBreakerForTest();
    _resetOverrideCacheForTest();
  }
});

test('N5 接线：技能库的对话模型法按「判定用的模型键」记快慢（store 把 slowKey 交给 match-cache）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-sc4-skill-'));
  _resetLlmBreakerForTest();
  _resetOverrideCacheForTest();
  try {
    const store = new SkillsStore(dir);
    store.setMatchDeps({
      llmComplete: async () => {
        await sleep(400);
        return { text: '[{"i":1,"r":"高"}]' };
      },
    });
    store.setAutoTriggerPolicy('ws', { method: 'llm', minScore: 3 });
    store.create('ws', { name: '合同审阅', description: '看合同', prompt: 'a' });
    // 预算 150ms、模型要 400ms：两次都没在预算内判完
    await store.autoInject('ws', '帮我看看这份合同', { modelKey: 'mk', budgetMs: 150, onLate: () => {} });
    await sleep(400);
    assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, 'mk', true), SKILL_TURN_BUDGET_MS, '慢了一次还不缩');
    await store.autoInject('ws', '这份合同的违约条款', { modelKey: 'mk', budgetMs: 150, onLate: () => {} });
    await sleep(400);
    assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, 'mk', true), SKILL_TURN_BUDGET_SLOW_MS, '按模型键 mk 记上了连着慢');
    assert.equal(effectiveBudgetMs(SKILL_TURN_BUDGET_MS, 'ws', true), SKILL_TURN_BUDGET_MS, '记在判定用的模型键上，不是技能库的键');
  } finally {
    _resetLlmBreakerForTest();
    _resetOverrideCacheForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
