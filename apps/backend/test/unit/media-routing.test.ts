/**
 * 媒体连接：回落要明说、能力总览与真调用同一处解析（2026-09-25 自检 F-01 / F-23）。
 * 报告：能力总览写生图是 gpt-image-2，试运行实际却是 image-01——用户指定的那一路用不上时，执行层悄悄回落到别的模型、谁也没告诉；
 * 外部通道 / 定时任务 / 接口 / 创作台另有一份只看默认服务商的简化解析，与网页对话口径不一。钉的是：
 *  ① 指定的那个用不上（所在服务商已不在）/ 压根没指定 → 回落时带上原因；用上了指定的 → 不带回落标记；都带服务商显示名；
 *  ② 外部通道那几个构造函数与网页对话同一处解析（默认服务商没有生图、别的服务商有 → 通道也能画图）；
 *  ③ 语音钉在本机合成 → 不悄悄改用云端语音（绝不换用户的模型）；
 *  ④ 能力总览显示的就是实际会用的那个：回落时写「当前回落到 X（原因）」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelStore } from '../../src/models/store.js';
import { Vault } from '../../src/core/vault.js';
import { resolveImageGen, resolveSpeechGen, mediaRoutingFor, mediaForTurn } from '../../src/chat/mediaresolve.js';
import { buildSystemModules } from '../../src/plugins/capability-catalog.js';

function fresh(): { models: ModelStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-routing-'));
  return { models: new ModelStore(dir, new Vault(dir)), dir };
}

test('指定的那一路用上了：不带回落标记，带服务商显示名', () => {
  const { models, dir } = fresh();
  try {
    const p = models.upsertProvider('u', { type: 'openai-compatible', name: '中转站', baseURL: 'https://relay.example/v1', models: ['tt-image-2.5'], apiKey: 'K' });
    models.setRole('u', 'image', p.id, 'tt-image-2.5');
    const c = resolveImageGen(models, 'u');
    assert.equal(c?.model, 'tt-image-2.5');
    assert.equal(c?.providerName, '中转站');
    assert.equal(c?.fallback, undefined, '用的就是用户指定的那个，不许标回落');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('指定的那个所在服务商已不在 / 压根没指定：自动回落，并写明为什么', () => {
  const { models, dir } = fresh();
  try {
    models.upsertProvider('u', { type: 'openai-compatible', name: 'MiniMax', baseURL: 'https://api.minimax.example/v1', models: ['abab-chat', 'image-01'], apiKey: 'K' });
    const none = resolveImageGen(models, 'u');
    assert.equal(none?.model, 'image-01');
    assert.match(String(none?.fallback), /「生图」没指定模型/);
    models.setRole('u', 'image', 'ghost-provider', 'gpt-image-2'); // 共享被收回后留下的那种悬空指定
    const gone = resolveImageGen(models, 'u');
    assert.equal(gone?.model, 'image-01', '照旧能画（能力不降）');
    assert.match(String(gone?.fallback), /「生图」指定的「gpt-image-2」所在服务商已不在/);
    assert.equal(gone?.providerName, 'MiniMax');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('外部通道 / 定时任务 / 接口的构造函数与网页对话同一处解析：默认服务商不带生图、别的服务商有 → 也能画图', () => {
  const { models, dir } = fresh();
  try {
    const chat = models.upsertProvider('u', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.example/v1', models: ['deepseek-chat'], apiKey: 'K1' });
    models.upsertProvider('u', { type: 'openai-compatible', name: '中转站', baseURL: 'https://relay.example/v1', models: ['tt-image-2.5'], apiKey: 'K2' });
    assert.equal(models.getConfig('u').providers[0]?.id, chat.id, '前提：默认服务商（排第一的）不带生图模型');
    const web = resolveImageGen(models, 'u');
    const channel = mediaForTurn(models, 'u').generation().imageGen;
    assert.equal(web?.model, 'tt-image-2.5', '网页对话：扫到别的服务商的生图模型');
    assert.deepEqual(channel, web, '外部通道那一份与网页对话逐字段一致（同一处解析）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('语音钉在本机合成：不悄悄改用云端语音（绝不换用户的模型）', () => {
  const { models, dir } = fresh();
  try {
    models.upsertProvider('u', { type: 'openai-compatible', name: 'MiniMax', baseURL: 'https://api.minimax.example/v1', models: ['abab-chat', 'speech-2.6-hd'], apiKey: 'K' });
    models.setRole('u', 'voice', 'local', 'sensevoice-tts');
    assert.equal(resolveSpeechGen(models, 'u'), null);
    assert.equal(mediaForTurn(models, 'u').generation().speechGen, null, '外部通道原先会悄悄用默认服务商的云端语音——现在与网页对话一致');
    const r = mediaRoutingFor(models, 'u');
    assert.equal(r.voice?.provider, '本机', '能力总览如实写本机合成');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('能力总览显示实际会用的那个：回落时写「当前回落到 X（原因）」，没配写未配', () => {
  const { models, dir } = fresh();
  try {
    models.upsertProvider('u', { type: 'openai-compatible', name: 'MiniMax', baseURL: 'https://api.minimax.example/v1', models: ['abab-chat', 'image-01'], apiKey: 'K' });
    models.setRole('u', 'image', 'ghost-provider', 'gpt-image-2');
    const mc = models.getConfig('u');
    const mods = buildSystemModules({
      models: { defaultProviderId: mc.defaultProvider, defaultModel: mc.defaultModel, roles: mc.roles, providers: mc.providers.map((p) => ({ id: p.id, name: p.name })), media: mediaRoutingFor(models, 'u') },
    });
    const state = (id: string) => mods.flatMap((c) => c.modules).find((m) => m.id === id)?.state || '';
    assert.match(state('model.image'), /^当前回落到 MiniMax · image-01（「生图」指定的「gpt-image-2」所在服务商已不在/);
    assert.doesNotMatch(state('model.image'), /当前：.*gpt-image-2/, '绝不再把用不上的那个名字当成「当前」');
    assert.match(state('model.video'), /视频模型未配/);
    const plain = buildSystemModules({ models: { roles: mc.roles, providers: [] } });
    assert.match(plain.flatMap((c) => c.modules).find((m) => m.id === 'model.image')?.state || '', /gpt-image-2/, '老调用（不给 media）照旧按用途配置显示');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一轮六类媒体共用配置，预览不取密钥，用户参数仅跟随本人的模型', () => {
  const { models, dir } = fresh();
  try {
    const roles = ['image', 'video', 'threed', 'voice', 'music', 'asr'] as const;
    const names = ['flux-1', 'seedance-1', 'tripo3d', 'tts-1', 'suno-v4', 'whisper-1'];
    const p = models.upsertProvider('u', { type: 'openai-compatible', name: '自建', baseURL: 'https://relay.example/v1', models: names, apiKey: 'TEST-KEY' });
    for (const name of names) models.setMediaParams('u', p.id, name, { applied: name });
    let reads = 0;
    const original = models.getApiKey.bind(models);
    models.getApiKey = (...args) => { reads++; return original(...args); };
    const preview = mediaRoutingFor(models, 'u');
    assert.equal(reads, 0);
    assert.equal(preview.video?.model, names[1]);
    assert.ok(!JSON.stringify(preview).includes('TEST-KEY'));
    const turn = mediaForTurn(models, 'u');
    assert.equal(turn.connection('asr'), null);
    for (const [i, role] of roles.entries()) {
      if (role === 'asr') continue;
      const conn = turn.connection(role);
      assert.equal(conn?.model, names[i]);
      assert.equal(conn?.apiKey, 'TEST-KEY');
      assert.equal(conn?.providerId, p.id);
      assert.deepEqual(conn?.userParams, { applied: names[i] });
      assert.ok(conn?.fallback);
    }
    assert.equal(reads, 1, '同一回合相同供应商只取一次密钥');
    for (const [i, role] of roles.entries()) models.setRole('u', role, p.id, names[i]!);
    const assigned = mediaForTurn(models, 'u');
    for (const [i, role] of roles.entries()) {
      const conn = assigned.connection(role);
      assert.equal(conn?.model, names[i]);
      assert.equal(conn?.fallback, undefined);
      assert.deepEqual(conn?.userParams, { applied: names[i] });
    }
    const payload = assigned.generation();
    assert.deepEqual(Object.keys(payload).sort(), ['imageGen', 'musicGen', 'speechGen', 'threedGen', 'videoGen']);
    assert.deepEqual([payload.imageGen, payload.videoGen, payload.threedGen, payload.speechGen, payload.musicGen].map(c => c?.model), names.slice(0, 5));
    assert.ok(!JSON.stringify(payload).includes(names[5]!));
    assert.equal(reads, 2);
    assert.equal(mediaForTurn(models, 'other').connection('image'), null);
    models.setRole('u', 'voice', 'local', '离线音色');
    const local = mediaForTurn(models, 'u');
    assert.equal(local.connection('voice'), null);
    assert.equal(local.routing().voice?.provider, '本机');
    assert.equal(reads, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('显式图像型号优先于其他平台的默认猜测，音视频理解模型不会误入生成列表', async () => {
  const { models, dir } = fresh();
  try {
    const { modelFitsRole, pickGenImageModel } = await import('../../src/models/model-kinds.js');
    const ui = await import('../../../frontend/src/utils/modelkinds.js');
    for (const name of ['my-video-chat', 'LMStudio/llm', 'qwen-audio-chat', 'image-understanding-v1', 'video-analysis-7b']) {
      assert.equal(modelFitsRole(name, 'openai-compatible', 'chat'), true, name);
      for (const role of ['video', 'music', 'image'] as const) assert.equal(modelFitsRole(name, 'openai-compatible', role), false, name);
      assert.ok(!ui.IMG_RE.test(name) && !ui.VIDEO_RE.test(name) && !ui.MUSIC_RE.test(name));
    }
    assert.ok(ui.MUSIC_RE.test('udio-v2') && ui.VIDEO_RE.test('gk-video-3.5'));
    assert.equal(pickGenImageModel({ baseURL: 'https://test.invalid/relay/openai.com', models: ['chat'] }), undefined);
    models.upsertProvider('u', { type: 'openai-compatible', name: '文本', baseURL: 'https://api.openai.com/v1', models: ['gpt-4o'], apiKey: 'K' });
    const img = models.upsertProvider('u', { type: 'openai-compatible', name: '图片', baseURL: 'https://self.example/v1', models: ['flux-1'], apiKey: 'L' });
    assert.equal(resolveImageGen(models, 'u')?.providerId, img.id);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('手动新增或拉取的自定义模型 ID 在选择器和实际用途路由中保持一致', async () => {
  const backend = await import('../../src/models/model-kinds.js');
  const ui = await import('../../../frontend/src/utils/modelkinds.js');
  for (const key of ['IMG_RE','VIDEO_RE','THREED_RE','VOICE_RE','ASR_RE','MUSIC_RE','EMBED_RE','RERANK_RE'] as const) {
    assert.equal(backend[key].toString(), ui[key].toString(), key);
  }
  const roles = ['chat','coding','image','video','threed','voice','asr','music','embedding'] as const;
  const expected = {
    '谷歌-Gemini-旗舰':['chat','coding'], '快乐助手':['chat','coding'], '图像生成-1.0':['image'], '图像理解':['chat','coding'],
    '文生视频-2':['video'], '语音转文字':['asr'], 'speech-to-text':['asr'], '文字转语音':['voice'], '三维建模':['threed'],
    '广告配乐':['music'], 'bge-m3':['embedding'], 'bge-reranker-v2-m3':[], 'model-001':['chat','coding'],
  };
  for (const [id, choices] of Object.entries(expected)) {
    assert.deepEqual(roles.filter(r => backend.modelFitsRole(id,'openai-compatible',r)),choices,id);
  }
});
