// 输入栏「推理强度」档位（2026-10-17 用户：所有模型都要实际生效）——后端这一侧的门禁。
// 钉五件事：
//   ① 通道档案按「模型原生参数」认（DeepSeek/Kimi/GLM/千问/豆包/MiniMax/OpenAI 系），认不出的兼容通道走通用 reasoning_effort；
//   ② 每个档位生成的**参数片段**正确（各家字段不同）；auto 一律不下发；
//   ③ 跨通道切模型时，存下来的档按当前档位表落成最接近的一档（不假装有 Max）；
//   ④ 存储：设了就落盘、读得回、auto 删键、跨工作区隔离；
//   ⑤ 接线：对话链与编程链都按当前模型挂 reasoningParams，极简模式不挂。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { effectiveReasoningLevel, reasoningParamsFor, reasoningProfileFor } from '../../src/models/reasoning.js';
import { buildCodingProviders, buildProviders, chooseProvidersForTurn } from '../../src/core/engine-run.js';

const DS = { type: 'openai-compatible', baseURL: 'https://api.deepseek.com/v1' };
const RELAY = { type: 'openai-compatible', baseURL: 'https://api.lk888.ai/v1' };
const ARK = { type: 'openai-compatible', baseURL: 'https://ark.cn-beijing.volces.com/api/v3' };
const OL = { type: 'ollama', baseURL: 'http://127.0.0.1:11434/v1' };

test('通道档案：按模型认原生参数，认不出的兼容通道给通用三档，本地/不支持如实 none/fixed', () => {
  assert.equal(reasoningProfileFor(DS, 'deepseek-flash').kind, 'deepseek');
  assert.equal(reasoningProfileFor(RELAY, 'deepseek-v4-pro').kind, 'deepseek', '中转站里的 deepseek 同样按原生参数');
  assert.equal(reasoningProfileFor(RELAY, 'kimi-k3').kind, 'kimi-k3');
  assert.equal(reasoningProfileFor(RELAY, 'kimi-k2.6').kind, 'kimi-thinking');
  assert.equal(reasoningProfileFor(RELAY, 'kimi/kimi-k2.7-code').kind, 'fixed', '始终思考、关不掉的型号＝无可调档');
  assert.equal(reasoningProfileFor(RELAY, 'glm-5.3').kind, 'glm-effort');
  assert.equal(reasoningProfileFor(RELAY, 'glm-4.5').kind, 'glm-toggle');
  assert.equal(reasoningProfileFor(ARK, 'qwen3-32b-20250429').kind, 'qwen-toggle');
  assert.equal(reasoningProfileFor(ARK, 'doubao-seed-1-6-flash-250615').kind, 'doubao-toggle');
  assert.equal(reasoningProfileFor(RELAY, 'MiniMax-M3').kind, 'minimax');
  assert.equal(reasoningProfileFor(RELAY, 'gpt-5.5').kind, 'openai-effort');
  assert.equal(reasoningProfileFor(RELAY, 'gem-3.5-flash').kind, 'generic', '认不出厂商的兼容模型＝通用 reasoning_effort');
  assert.equal(reasoningProfileFor(OL, 'qwen3:8b').kind, 'none', '本地模型不乱发参数');
});

test('参数片段：各家字段不同、档位正确；auto 一个都不带', () => {
  assert.deepEqual(reasoningParamsFor(DS, 'deepseek-flash', 'max'), { reasoning_effort: 'max' });
  assert.deepEqual(reasoningParamsFor(DS, 'deepseek-flash', 'low'), { reasoning_effort: 'low' });
  assert.equal(reasoningParamsFor(DS, 'deepseek-flash', 'auto'), undefined, 'auto＝不下发（不选档的人零变化）');
  assert.deepEqual(reasoningParamsFor(RELAY, 'glm-5.3', 'low'), { thinking: { type: 'enabled' }, reasoning_effort: 'low' }, 'GLM 5.3 不能关思考，低档也是开思考+low');
  assert.deepEqual(reasoningParamsFor(RELAY, 'glm-4.5', 'low'), { thinking: { type: 'disabled' } }, '老 GLM 只有开/关');
  assert.deepEqual(reasoningParamsFor(ARK, 'qwen3-32b-20250429', 'high'), { enable_thinking: true });
  assert.deepEqual(reasoningParamsFor(ARK, 'qwen3-32b-20250429', 'low'), { enable_thinking: false });
  assert.deepEqual(reasoningParamsFor(ARK, 'doubao-seed-1-6-flash-250615', 'low'), { thinking: { type: 'disabled' } });
  assert.deepEqual(reasoningParamsFor(RELAY, 'MiniMax-M3', 'high'), { reasoning_effort: 'high' });
  assert.deepEqual(reasoningParamsFor(RELAY, 'gem-3.5-flash', 'high'), { reasoning_effort: 'high' });
  assert.equal(reasoningParamsFor(RELAY, 'kimi/kimi-k2.7-code', 'max'), undefined, '始终思考的型号没有可下发的档');
});

test('跨通道落档：存的是别的通道的档 → 按当前档位表取最接近的一档，不假装有 Max', () => {
  const qwen = reasoningProfileFor(ARK, 'qwen3-32b-20250429').levels;
  assert.equal(effectiveReasoningLevel(qwen, 'max'), 'high', '千问只有开/关 → Max 落成开思考');
  assert.equal(effectiveReasoningLevel(qwen, 'low'), 'low');
  const ds = reasoningProfileFor(DS, 'deepseek-flash').levels;
  assert.equal(effectiveReasoningLevel(ds, 'xhigh'), 'max');
  assert.equal(effectiveReasoningLevel(ds, 'auto'), 'auto');
  assert.equal(effectiveReasoningLevel([], 'max'), 'auto', '没有档位的型号一律 auto');
  assert.deepEqual(reasoningParamsFor(ARK, 'qwen3-32b', 'max'), { enable_thinking: true }, '存的是 Max、当前是千问 → 下发它认的「开思考」');
});

test('存储：设了就落盘、读得回、auto 删键、跨工作区隔离、新增的 medium/xhigh 也收', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-reasoning-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-flash'], apiKey: 'K' });
    assert.equal(models.getChatReasoning('wang'), 'auto', '没设过＝auto');
    for (const k of ['max', 'medium', 'xhigh', 'low']) {
      assert.equal(models.setChatReasoning('wang', k), k, `档位 ${k} 应被收下`);
      assert.equal(new ModelStore(appRoot, vault).getChatReasoning('wang'), k, `档位 ${k} 应落盘可读回`);
    }
    assert.equal(models.getChatReasoning('other'), 'auto', '别的角色不受影响（按工作区隔离）');
    assert.equal(models.setChatReasoning('wang', 'auto'), 'auto');
    const raw = JSON.parse(fs.readFileSync(path.join(appRoot, 'models.json'), 'utf8')) as { users: Record<string, { chatReasoning?: string }> };
    assert.equal('chatReasoning' in raw.users.wang, false, 'auto＝默认值，不落键（models.json 保持精简）');
    assert.equal(models.setChatReasoning('wang', 'ultra'), 'auto', '非法档位回落 auto');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程链：opts.reasoning 时才挂 reasoningParams，且按各自模型的原生参数挂', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-reasoning-chain-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-flash'], apiKey: 'K1' });
    models.upsertProvider('wang', { type: 'openai-compatible', name: '中转站', baseURL: 'https://api.lk888.ai/v1', models: ['glm-5.3'], apiKey: 'K2' });
    models.setChatReasoning('wang', 'max');
    const byUrl = (list: unknown[]) => new Map((list as Array<Record<string, unknown>>).map((p) => [String(p.baseURL), p]));
    const withReasoning = byUrl(buildCodingProviders(models, 'wang', { reasoning: true }));
    assert.deepEqual(withReasoning.get('https://api.deepseek.com/v1')?.reasoningParams, { reasoning_effort: 'max' });
    assert.deepEqual(withReasoning.get('https://api.lk888.ai/v1')?.reasoningParams, { thinking: { type: 'enabled' }, reasoning_effort: 'max' }, '同一档，不同厂发不同字段');
    const noReasoning = byUrl(buildCodingProviders(models, 'wang'));
    assert.equal('reasoningParams' in (noReasoning.get('https://api.deepseek.com/v1') || {}), false, '缺省不挂（编程自测等探针零影响）');
    models.setChatReasoning('wang', 'auto');
    const autoChain = byUrl(buildCodingProviders(models, 'wang', { reasoning: true }));
    assert.equal('reasoningParams' in (autoChain.get('https://api.deepseek.com/v1') || {}), false, 'auto＝不带参');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('网页对话：极简只压推理，编程只构建命中的链，均保留在用账号', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-selection-'));
  try {
    const store = new ModelStore(root, new Vault(root));
    const add = (name: string) => store.upsertProvider('u', {
      type: 'openai-compatible', name, baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-flash'], apiKey: name,
      contextWindow: name === 'A' ? 64000 : 128000, maxOutputTokens: name === 'A' ? 1024 : 4096,
    });
    const a = add('A'), b = add('B');
    assert.ok(store.setDefault('u', b.id, 'deepseek-flash'));
    store.setChatReasoning('u', 'high');
    const chain = (minimal: boolean) => buildProviders(store, 'u', { reasoning: true, minimal }) as Record<string, unknown>[];
    assert.deepEqual(chain(false).map(p => p.apiKey), ['B', 'A']);
    assert.deepEqual(chain(false)[0].reasoningParams, { reasoning_effort: 'high' });
    assert.deepEqual(chain(true).map(p => [p.providerId, p.effort, p.reasoningParams]), [[b.id, 'low', undefined], [a.id, 'low', undefined]]);
    const coding = chooseProvidersForTurn(store, 'u', '帮我调试这个 Python 函数', () => assert.fail('命中编程时不构建普通对话链'));
    assert.ok(coding.codingMode);
    for (const list of [chain(false), chain(true), coding.providers as Record<string, unknown>[]]) {
      assert.equal(list.length, 2);
      for (const p of list) {
        assert.deepEqual([p.contextWindow, p.maxOutputTokens], p.providerId === a.id ? [64000, 1024] : [128000, 4096]);
      }
    }
    assert.deepEqual((coding.providers[0] as Record<string, unknown>).reasoningParams, { reasoning_effort: 'high' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('★字段名与三家官方口径一致（改错一个字母，界面就成摆设）', () => {
  assert.deepEqual(Object.keys(reasoningParamsFor(DS, 'deepseek-flash', 'high') || {}), ['reasoning_effort']);
  assert.deepEqual(Object.keys(reasoningParamsFor(ARK, 'doubao-seed-1-6', 'high') || {}), ['thinking']);
  assert.deepEqual(Object.keys(reasoningParamsFor(ARK, 'qwen3-32b', 'high') || {}), ['enable_thinking']);
});

test('★跨语言契约：后端挂的字段名与引擎读的字段名一字不差（改一个字母＝整条链悄悄失效）', () => {
  // 后端：reasoningParamsField 产出的键
  const field = reasoningParamsFor({ type: 'openai-compatible', baseURL: 'https://api.deepseek.com/v1' }, 'deepseek-flash', 'max');
  assert.ok(field && Object.keys(field).length > 0);
  assert.match(fs.readFileSync(new URL('../../src/models/reasoning.ts', import.meta.url), 'utf8'), /\{ reasoningParams\?: Record<string, unknown> \}/);
  // 引擎：agent.py 读的键必须是同一个
  const py = fs.readFileSync(new URL('../../../../engine/owlagent_engine/agent.py', import.meta.url), 'utf8')
    + fs.readFileSync(new URL('../../../../engine/owlagent_engine/agent_openai.py', import.meta.url), 'utf8');
  assert.match(py, /provider\.get\("reasoningParams"\)/, '引擎必须读 reasoningParams 这个键');
  assert.match(py, /payload\.update\(extra_params\)/, '引擎必须把片段原样并进请求体');
});

test('只翻译原文时专用协议与通用翻译分开，失效分配不会改用对话服务商', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-translation-'));
  try {
    const store = new ModelStore(root, new Vault(root));
    const spec = { text: '二号车，电量 75%。', target: '英文' };
    const translate = () => buildProviders(store, 'u', { reasoning: true, translation: spec }) as Record<string, unknown>[];
    const ark = store.upsertProvider('u', {
      type: 'openai-compatible', name: '方舟', baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      models: ['doubao-seed-translation-250915'], apiKey: 'ark',
    });
    store.setRole('u', 'translate', ark.id, ark.models[0]);
    assert.deepEqual(buildProviders(store, 'u'), []);
    assert.equal(translate()[0]?.model, ark.models[0]);
    assert.deepEqual(translate()[0].translation, spec);
    const normal = store.upsertProvider('u', {
      type: 'openai-compatible', name: '普通', baseURL: 'https://normal.example.test/v1', models: ['gpt-4o'], apiKey: 'chat',
    });
    const mt = store.upsertProvider('u', {
      type: 'openai-compatible', name: '专用', baseURL: 'https://translate.example.test/v1',
      models: ['hy-mt2-lite', 'hy-mt2-plus', 'hy-mt2-pro', 'qwen-mt-flash'], apiKey: 'translate',
    });
    assert.ok(store.setDefault('u', normal.id, 'gpt-4o'));
    for (const model of mt.models) {
      store.setRole('u', 'translate', mt.id, model);
      assert.deepEqual(translate().map(p => [p.providerId, p.model, p.apiKey, p.translation]), [[mt.id, model, 'translate', spec]]);
    }
    store.setRole('u', 'translate', normal.id, 'gpt-4o');
    assert.deepEqual(translate().map(p => [p.model, p.apiKey, p.translation]), [['gpt-4o', 'chat', undefined]]);
    store.setRole('u', 'translate', 'missing', 'hy-mt2-plus');
    assert.deepEqual(translate(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
