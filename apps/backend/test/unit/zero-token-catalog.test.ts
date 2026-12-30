import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ZERO_TOKEN_BASE_URL,
  ZERO_TOKEN_MODELS,
  isZeroTokenBase,
  zeroTokenFitsRole,
  zeroTokenGroupFromModels,
  zeroTokenModelGroup,
  zeroTokenModelIds,
  zeroTokenProviderName,
  zeroTokenScope,
} from '../../src/models/zero-token-catalog.js';
import { canRouteModel, modelFitsRole, modelRouteIssue, pickGenImageModel, pickRoleModel } from '../../src/models/model-kinds.js';
import { ModelStore } from '../../src/models/store.js';

const BASE = ZERO_TOKEN_BASE_URL;
const provider = { type: 'openai-compatible', baseURL: BASE, models: zeroTokenModelIds() };

// 独立核对 https://zzq.si/models 及其公开数据 /api/v1/catalog/models，2026-12-30 19:25 UTC。
// 按平台及输出模态列出 ID。语音识别的 text 输出归 asr，audio 输出区分音乐与人声。
// 不依赖线上站点或账号。更新快照时应先对照公开 ID、平台、输入输出和引擎的实际协议。
const publicCatalog = [
  ['claude', 'chat', `
    claude-fable-5 claude-fable-5-1 claude-fable-5-2 claude-haiku-4-5-20251001 claude-haiku-5-5
    claude-mythos-5-2 claude-opus-4-5-20251101 claude-opus-4-6 claude-opus-4-7 claude-opus-4-8
    claude-opus-5 claude-opus-5-5 claude-opus-5-6 claude-sonnet-4-5-20250929 claude-sonnet-4-6
    claude-sonnet-5 claude-sonnet-5-5 claude-sonnet-5-6
  `],
  ['cn', 'asr', `
    hy-asr-3.0-preview wand-asr-v1
  `],
  ['cn', 'chat', `
    deepseek-v4-flash deepseek-v4-flash-0731 deepseek-v4-pro deepseek-v4-pro-0813 deepseek-v4.1-flash
    deepseek-v4.1-flash-1017 deepseek/deepseek-flash deepseek/deepseek-v4-flash-vision-exp glm-5
    glm-5-turbo glm-5.1 glm-5.2 glm-5.3 glm-5.3-flash glm-5.3-flashx glm-5v-turbo hunyuan-role-latest
    hunyuan-t1-vision-20250916 hunyuan-turbos-vision-video-20250728 hy-mt2-lite hy-mt2-plus hy-mt2-pro
    hy-role hy-vision-2.0-instruct hy3 hy4-preview kimi-k2.6 kimi-k2.7-code kimi-k2.7-code-highspeed
    kimi-k2.8-preview kimi-k3 mimo-v2.5-pro mimo-v2.6-flash mimo-v2.6-pro minimax-m2.7 minimax-m3
    minimax-m3.1-flash step-5-preview wand-dubbing-clone-v1 wand-dubbing-clone-v2 wand-dubbing-sts-v1
    youtu-vita
  `],
  ['cn', 'embedding', `
    kinfra-text-embedding-0.6b kinfra-text-embedding-4b kinfra-vl-embedding-2b kinfra-vl-embedding-8b
  `],
  ['cn', 'image', `
    hy-image-v3 hy-image-v3.5-preview hy-world2-panorama kling-image-o1 kling-image-v3
    kling-image-v3-omni seedream-image-v5.0-flash seedream-image-v5.0-lite seedream-image-v5.0-pro
    vidu-image-q2 wand-vega-image-1.5-pro wand-vega-image-flash wand-vega-image-lite
    wand-vega-image-pro
  `],
  ['cn', 'music', `
    minimax-music-v2.6 minimax-music-v3.0 mureka-music-v9
  `],
  ['cn', 'threed', `
    hy-3d-3.0 hy-3d-3.1 hy-3d-component hy-3d-express hy-3d-format hy-3d-motion hy-3d-retopology
    hy-3d-rigging hy-3d-texture hy-3d-uv hy-world2-scene tripo-3d-3.1 tripo-3d-animation
    tripo-3d-format tripo-3d-p1 tripo-3d-rigging tripo-3d-rigging-check
  `],
  ['cn', 'video', `
    hy-video-v1.5 kling-video-motion-control-v2.6 kling-video-motion-control-v3.0 kling-video-o1
    kling-video-v2.5-turbo kling-video-v2.6 kling-video-v3 kling-video-v3-omni kling-video-v3-turbo
    kling-video-v4 minimax-video-h3 minimax-video-h3-max minimax-video-v2.3 minimax-video-v2.3-fast
    pixverse-video-c1 pixverse-video-v5.6 pixverse-video-v6.0 vidu-video-q2 vidu-video-q2-pro
    vidu-video-q2-turbo vidu-video-q3 vidu-video-q3-pro vidu-video-q3-turbo vidu-video-q4-preview
    wand-vega-video-1.0-lite yt-video-humanactor
  `],
  ['cn', 'voice', `
    indextts-2 minimax-speech-02-hd minimax-speech-02-turbo minimax-speech-2.6-hd
    minimax-speech-2.6-turbo minimax-speech-2.8-hd minimax-speech-2.8-turbo minimax-voice-clone
    minimax-voice-design wand-dubbing-clone-v1 wand-dubbing-clone-v2 wand-dubbing-sts-v1
  `],
  ['openai', 'chat', `
    codex-auto-review gpt-4o-audio-preview gpt-4o-realtime-preview gpt-5.2 gpt-5.2-chat-latest
    gpt-5.2-pro gpt-5.3-codex-spark gpt-5.4 gpt-5.4-mini gpt-5.6 gpt-5.6-luna gpt-5.6-sol
    gpt-5.6-terra gpt-6 gpt-6-astra gpt-6-luna gpt-6-sol gpt-6.1-sol gpt-6.1-terra gpt-6.2-astra
    gpt-6.2-sol gpt-6.3-astra
  `],
  ['openai', 'image', `
    gpt-5.2 gpt-image-1 gpt-image-1.5 gpt-image-2 gpt-image-2.5-flare gpt-image-2.5-sunburst
    gpt-image-2.6-flare gpt-image-2.6-sunburst
  `],
] as const;

test('零词元公开目录逐项覆盖各平台与输出用途，跨类别型号不重复保存', () => {
  const ids = zeroTokenModelIds();
  const expected = publicCatalog.flatMap(([group, role, names]) =>
    names.trim().split(/\s+/).map(id => [group, role, id].join(' ')));
  const actual = ZERO_TOKEN_MODELS.flatMap(m => m.roles.map(role => [zeroTokenModelGroup(m.id), role, m.id].join(' ')));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, new Set(expected.map(row => row.split(' ')[2])).size);
  assert.deepEqual(actual.sort(), expected.sort());
  assert.deepEqual(ZERO_TOKEN_MODELS.filter((m) => m.roles.length > 1).map((m) => m.id), [
    'gpt-5.2', 'wand-dubbing-clone-v1', 'wand-dubbing-clone-v2', 'wand-dubbing-sts-v1',
  ]);
});

test('零词元域名：只认官方主机，不把相似或欺骗性域名接入目录', () => {
  assert.equal(isZeroTokenBase(BASE), true);
  assert.equal(isZeroTokenBase('https://api.zzq.si/v1'), true);
  assert.equal(isZeroTokenBase('https://zzq.si.evil.example/v1'), false);
  assert.equal(isZeroTokenBase('https://zzq.si@evil.example/v1'), false);
  assert.equal(isZeroTokenBase('https://api.lk888.ai/v1'), false);
});

test('零词元分类：对话、媒体、3D、语音识别和向量各归其位', () => {
  assert.equal(modelFitsRole('claude-opus-5-5', 'openai-compatible', 'chat', BASE), true);
  assert.equal(modelFitsRole('claude-opus-5-5', 'openai-compatible', 'coding', BASE), true);
  assert.equal(modelFitsRole('gpt-5.2', 'openai-compatible', 'chat', BASE), true);
  assert.equal(modelFitsRole('gpt-5.2', 'openai-compatible', 'image', BASE), true);
  assert.equal(modelFitsRole('gpt-5.2', 'openai-compatible', 'video', BASE), false);
  assert.equal(modelFitsRole('kling-video-v4', 'openai-compatible', 'video', BASE), true);
  assert.equal(modelFitsRole('kling-video-v4', 'openai-compatible', 'chat', BASE), false);
  assert.equal(modelFitsRole('hy-world2-scene', 'openai-compatible', 'threed', BASE), true);
  assert.equal(modelFitsRole('hy-world2-scene', 'openai-compatible', 'chat', BASE), false);
  assert.equal(modelFitsRole('hy-asr-3.0-preview', 'openai-compatible', 'asr', BASE), true);
  assert.equal(modelFitsRole('hy-asr-3.0-preview', 'openai-compatible', 'voice', BASE), false);
  for (const id of ['wand-dubbing-clone-v1', 'wand-dubbing-clone-v2', 'wand-dubbing-sts-v1']) {
    assert.equal(modelFitsRole(id, 'openai-compatible', 'chat', BASE), false);
    assert.equal(modelFitsRole(id, 'openai-compatible', 'coding', BASE), false);
    assert.equal(modelFitsRole(id, 'openai-compatible', 'translate', BASE), false);
    assert.equal(modelFitsRole(id, 'openai-compatible', 'voice', BASE), true);
  }
  assert.equal(modelFitsRole('wand-dubbing-clone-v1', 'openai-compatible', 'voice', BASE), true);
  assert.equal(modelFitsRole('kinfra-text-embedding-0.6b', 'openai-compatible', 'embedding', BASE), true);
  assert.equal(modelFitsRole('kinfra-text-embedding-0.6b', 'openai-compatible', 'chat', BASE), false);
  assert.equal(modelFitsRole('gpt-image-2', 'openai-compatible', 'image', 'https://api.lk888.ai/v1'), true, '其他服务商仍走原有目录');
});

test('零词元自动选择：同系列选新版，专用操作和未接入的音频协议不作为通用生成默认值', () => {
  assert.equal(pickRoleModel(provider, 'chat'), 'claude-opus-5-6');
  assert.equal(pickRoleModel(provider, 'image'), 'gpt-image-2.6-sunburst');
  assert.equal(pickGenImageModel(provider), 'gpt-image-2.6-sunburst');
  const previous = { ...provider, models: ['claude-opus-5-5', 'gpt-image-2.5-sunburst', 'gpt-image-2'] };
  assert.equal(pickRoleModel(previous, 'chat'), 'claude-opus-5-5');
  assert.equal(pickGenImageModel(previous), 'gpt-image-2.5-sunburst');
  assert.equal(pickGenImageModel({ ...provider, models: ['gpt-image-2.5-sunburst', 'openai/gpt-image-2.6-flare'] }), 'openai/gpt-image-2.6-flare');
  assert.equal(pickRoleModel(provider, 'video'), 'minimax-video-h3-max');
  assert.equal(pickRoleModel(provider, 'threed'), 'hy-3d-3.1');
  assert.equal(pickRoleModel(provider, 'voice'), 'minimax-speech-2.8-hd');
  assert.equal(pickRoleModel(provider, 'music'), 'minimax-music-v3.0');
  assert.equal(pickRoleModel(provider, 'asr'), 'wand-asr-v1');
  for (const [role, model] of [['asr', 'hy-asr-3.0-preview'], ['voice', 'wand-dubbing-clone-v1']] as const) {
    assert.ok(modelFitsRole(model, provider.type, role, BASE));
    assert.equal(pickRoleModel({ ...provider, models: [model] }, role), undefined);
  }
  assert.equal(pickRoleModel(provider, 'embedding'), 'kinfra-text-embedding-0.6b');
});

test('零词元目录外的别名只按所支持的用途识别，保留模型标识和复合分组', () => {
  const cases = {
    auto: ['auto', 'AUTO-Economy', 'auto-quality', 'auto-reasoning'],
    claude: ['anthropic/claude-sonnet-5-6', 'models/claude-opus-5-6'],
    openai: ['models/gpt-6.3-astra', 'openai/gpt-6.1-terra'],
    google: ['google/gemini-2.5-pro', 'models/gemini-2.5-flash'],
    grok: ['xai/grok-4', 'grok-3-mini'],
    cn: [
      'qwen-max', 'qwen-plus', 'qwen-turbo', 'moonshot-v1-8k', 'MiniMax-M2', 'deepseek-chat',
      'deepseek-reasoner', 'deepseek/deepseek-v4-flash', 'doubao-seed-2-0-pro', 'kimi-k2-0905-preview',
      'glm-4.6', 'hunyuan-t1', 'ernie-4.5', 'Baichuan4', 'yi-large', 'step-3', 'spark-4', 'SenseChat',
    ],
  };
  for (const [group, models] of Object.entries(cases)) {
    assert.equal(zeroTokenScope(models), group);
    for (const id of models) {
      assert.equal(pickRoleModel({ ...provider, models: [id] }, 'chat'), id);
      assert.equal(pickRoleModel({ ...provider, models: [id] }, 'coding'), id);
      assert.equal(zeroTokenFitsRole(id, 'image', BASE), false);
    }
  }
  assert.equal(zeroTokenScope(Object.values(cases).flat()), 'all');
  assert.equal(zeroTokenScope(['qwen-plus'], true), 'all');
  assert.equal(zeroTokenScope([]), undefined);
  assert.equal(zeroTokenModelGroup('unlisted/model'), 'other');
  for (const id of ['auto-unknown', 'unlisted/model', 'gpt-4o-realtime-preview', 'gpt-4o-transcribe',
    'grok-imagine-image', 'grok-imagine-video', 'gemini-2.5-flash-image', 'qwen-image', 'qwen3-rerank',
    'qwen-mt-turbo', 'hy-mt2-lite', 'hunyuan-mt-7b', 'hy-3d-motion', 'hunyuan-video']) {
    assert.equal(pickRoleModel({ ...provider, models: [id] }, 'chat'), undefined, id);
  }
  assert.equal(zeroTokenFitsRole('qwen-mt-turbo', 'translate', BASE), true);
  assert.equal(zeroTokenFitsRole('grok-imagine-image', 'image', BASE), true);
  assert.equal(zeroTokenFitsRole('grok-imagine-video', 'video', BASE), true);
});

test('零词元音频与专用输入遵循实际路由规则，不能靠命名空间绕过输入限制', () => {
  for (const id of ['yt-video-humanactor', 'hunyuan/YT-VIDEO-HUMANACTOR']) {
    assert.equal(canRouteModel(id, provider.type, 'video', BASE), false);
  }
  for (const id of ['hy-world2-scene', 'hunyuan/HY-WORLD2-SCENE', 'tripo/tripo-3d-format']) {
    assert.equal(canRouteModel(id, provider.type, 'threed', BASE), false);
  }
  assert.equal(canRouteModel('WAND-ASR-V1', provider.type, 'asr', BASE), true);
  assert.equal(canRouteModel('vendor/wand-asr-v1', provider.type, 'asr', BASE), false);
  assert.equal(canRouteModel('MINIMAX-SPEECH-2.8-HD', provider.type, 'voice', BASE), true);
  assert.equal(canRouteModel('MiniMax-Music-V3.0', provider.type, 'music', BASE), true);
  assert.equal(canRouteModel('hy-asr-3.0-preview', provider.type, 'asr', BASE), false);
});

test('旧灵刻服务商统一显示新品牌名，自定义名称不覆盖', () => {
  const store = new ModelStore('', null as never);
  const legacy = store.publicProvider({ id: 'relay', type: 'openai-compatible', name: '中转站', baseURL: 'https://api.lk888.ai/v1', models: [] });
  const custom = store.publicProvider({ id: 'custom', type: 'openai-compatible', name: '我的中转', baseURL: 'https://api.lk888.ai/v1', models: [] });
  const zero = store.publicProvider({ id: 'zero', type: 'openai-compatible', name: '中转站', baseURL: 'https://zzq.si/v1', models: [] });
  assert.equal(legacy.name, '灵刻大模型');
  assert.equal(custom.name, '我的中转');
  assert.equal(zero.name, '中转站');
});

test('零词元旧名称按实际模型分组显示，三组名称独立', () => {
  assert.equal(zeroTokenProviderName('claude'), '零词元大模型-claude');
  assert.equal(zeroTokenProviderName('openai'), '零词元大模型-openai');
  assert.equal(zeroTokenProviderName('cn'), '零词元大模型-国产模型');
  assert.equal(zeroTokenGroupFromModels(['claude-opus-5-5', 'claude-haiku-5-5']), 'claude');
  assert.equal(zeroTokenGroupFromModels(['gpt-6.1-sol', 'gpt-image-2.5-sunburst']), 'openai');
  assert.equal(zeroTokenGroupFromModels(['deepseek-v4-pro', 'kling-video-v4']), 'cn');
  assert.equal(zeroTokenGroupFromModels(['claude-opus-5-5', 'gpt-6.1-sol']), undefined);
  assert.equal(zeroTokenGroupFromModels([]), undefined);
  const store = new ModelStore('', null as never);
  for (const [id, name, models, expected] of [
    ['old-claude', '零词元大模型', ['claude-opus-5-5'], '零词元大模型-claude'],
    ['old-openai', '零词元大模型', ['gpt-6.1-sol'], '零词元大模型-openai'],
    ['old-cn', '零词元大模型', ['deepseek-v4-pro'], '零词元大模型-国产模型'],
    ['old-mixed', '零词元大模型', ['claude-opus-5-5', 'gpt-6.1-sol'], '零词元大模型'],
    ['custom', '我的模型', ['claude-opus-5-5'], '我的模型'],
    ['custom-prefix', '零词元大模型 · 设计团队 · 主账号', ['deepseek-v4-pro'], '零词元大模型 · 设计团队 · 主账号'],
  ] as const) {
    const actual = store.publicProvider({ id, type: 'openai-compatible', name, baseURL: BASE, models: [...models] });
    assert.equal(actual.name, expected);
  }
});

test('零词元分组名称在专家模式候选列表中保持一致', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-zero-expert-names-'));
  try {
    const store = new ModelStore(root, null as never);
    for (const models of [['claude-opus-5-5'], ['gpt-6.1-sol'], ['deepseek-v4-pro']]) {
      store.upsertProvider('wang', { type: 'openai-compatible', name: '零词元大模型', baseURL: BASE, models });
    }
    const names = [...new Set(store.expertCandidates('wang').map((candidate) => candidate.name))];
    assert.deepEqual(names, ['零词元大模型-claude', '零词元大模型-openai', '零词元大模型-国产模型']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('零词元 OpenAI 其他模型族不误归国产，且进入正确用途', () => {
  const cases = [
    ['chatgpt-4o-latest', 'chat'], ['o3', 'chat'], ['o4-mini', 'chat'],
    ['dall-e-3', 'image'], ['gpt-image-3', 'image'], ['sora-2', 'video'],
    ['tts-1-hd', 'voice'], ['whisper-1', 'asr'], ['text-embedding-3-large', 'embedding'],
  ] as const;
  for (const [id, role] of cases) {
    assert.equal(zeroTokenModelGroup(id), 'openai', id);
    assert.equal(zeroTokenFitsRole(id, role, BASE), true, `${id} → ${role}`);
  }
  assert.equal(zeroTokenGroupFromModels(cases.map(([id]) => id)), 'openai');
  assert.equal(zeroTokenModelGroup('openai/gpt-5.2'), 'openai');
  assert.equal(zeroTokenModelGroup('anthropic/claude-opus-5-5'), 'claude');
  assert.equal(zeroTokenModelGroup('deepseek-v4-pro'), 'cn');
});

test('只在对应官方地址拦截已下线版本，兼容网关的同名型号和独立媒体接口保留', () => {
  const ark = 'https://ark.cn-beijing.volces.com/api/v3/';
  const old = 'doubao-1-5-lite-32k-250115';
  const type = 'openai-compatible';
  assert.match(modelRouteIssue(old, 'chat', ark) || '', /下线/);
  assert.equal(canRouteModel(old, type, 'chat', ark), false);
  for (const url of ['https://ark.cn-beijing.volces.com.example.org/api/v3','https://api.example.org/v1',undefined]) {
    assert.equal(canRouteModel(old, type, 'chat', url), true);
  }
  assert.equal(canRouteModel('doubao-seed-2-0-mini-260428', type, 'chat', ark), true);
  const mini = 'https://api.minimaxi.com/v1';
  assert.equal(canRouteModel('music-1.5', type, 'music', mini), false);
  assert.equal(canRouteModel('music-1.5', type, 'music', 'https://example.org/v1'), true);
  assert.equal(canRouteModel('gpt-image-1', type, 'image', mini), false);
  assert.equal(canRouteModel('gpt-image-1', type, 'image', 'https://api.minimaxi.com.example.org/v1'), true);
  assert.equal(canRouteModel('speech-2.6-hd', type, 'voice', mini), true);
  assert.equal(canRouteModel('MiniMax-Hailuo-2.3', type, 'video', mini), true);
});
