import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ZERO_TOKEN_BASE_URL,
  ZERO_TOKEN_DOCS_URL,
  ZERO_TOKEN_REGISTER_URL,
  ZERO_TOKEN_GROUP_DEFAULTS,
  ZERO_TOKEN_MODELS as FRONTEND_MODELS,
  isZeroTokenBase,
  zeroTokenFitsRole,
  zeroTokenGroupFromModels,
  zeroTokenGroupModels,
  zeroTokenModelGroup,
  zeroTokenModelIds,
  zeroTokenPreferredChat,
  zeroTokenPreferredRole,
  zeroTokenProviderName,
  zeroTokenDefaults,
  zeroTokenScopes,
} from '../src/data/zeroTokenCatalog';
import { ZERO_TOKEN_MODELS as BACKEND_MODELS } from '../../backend/src/models/zero-token-catalog';

test('零词元注册链接保留推荐参数，模型请求使用独立的无参数 API 地址', () => {
  assert.equal(ZERO_TOKEN_REGISTER_URL, 'https://zzq.si/register?aff=A9JTN6229HCG');
  assert.equal(ZERO_TOKEN_DOCS_URL, 'https://zzq.si/docs');
  assert.equal(new URL(ZERO_TOKEN_DOCS_URL).search, '');
  assert.equal(ZERO_TOKEN_BASE_URL, 'https://zzq.si/v1');
  assert.equal(new URL(ZERO_TOKEN_BASE_URL).search, '');
});

test('零词元前后端目录逐条一致，模型 ID 不重复', () => {
  assert.deepEqual(FRONTEND_MODELS, BACKEND_MODELS);
  const ids = zeroTokenModelIds();
  assert.deepEqual(ids, BACKEND_MODELS.map(m => m.id));
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-mythos-5-2',
    'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']) {
    assert.ok(ids.includes(id), id);
  }
});

test('零词元前端分类执行：跨类别保留，媒体不误进对话，欺骗性域名不命中', () => {
  const base = ZERO_TOKEN_BASE_URL;
  assert.equal(zeroTokenFitsRole('gpt-5.2', 'chat', base), true);
  assert.equal(zeroTokenFitsRole('gpt-5.2', 'image', base), true);
  assert.equal(zeroTokenFitsRole('kling-video-v4', 'video', base), true);
  assert.equal(zeroTokenFitsRole('kling-video-v4', 'chat', base), false);
  assert.equal(zeroTokenFitsRole('hy-world2-scene', 'threed', base), true);
  assert.equal(zeroTokenFitsRole('kinfra-text-embedding-0.6b', 'embedding', base), true);
  assert.equal(isZeroTokenBase('https://zzq.si.evil.example/v1'), false);
  assert.equal(isZeroTokenBase('https://zzq.si@evil.example/v1'), false);
});

test('零词元分组默认对话：优先当前密钥实际可用型号，无对话权限不伪造默认', () => {
  assert.equal(zeroTokenPreferredChat(['gpt-image-2.5-sunburst', 'gpt-6.1-sol']), 'gpt-6.1-sol');
  assert.equal(zeroTokenPreferredChat(['claude-haiku-5-5']), 'claude-haiku-5-5');
  assert.equal(zeroTokenPreferredChat(['gpt-5.2']), 'gpt-5.2');
  assert.equal(zeroTokenPreferredChat(['deepseek/deepseek-flash']), 'deepseek/deepseek-flash');
  assert.equal(zeroTokenPreferredChat(['o3']), 'o3');
  assert.equal(zeroTokenPreferredChat(['chatgpt-4o-latest']), 'chatgpt-4o-latest');
  assert.equal(zeroTokenPreferredChat(['deepseek-v4-pro-202606']), 'deepseek-v4-pro-202606');
  assert.equal(zeroTokenPreferredChat(['gpt-image-2.5-sunburst', 'kling-video-v4']), undefined);
});

test('零词元分组媒体默认：有 Sunburst 权限才选它，未开放媒体不指定', () => {
  assert.equal(zeroTokenPreferredRole(['gpt-image-2.5-sunburst'], 'image', 'gpt-image-2.5-sunburst'), 'gpt-image-2.5-sunburst');
  assert.equal(zeroTokenPreferredRole(['gpt-image-2', 'gpt-image-2.5-sunburst'], 'image', 'gpt-image-2.5-sunburst'), 'gpt-image-2.5-sunburst');
  assert.equal(zeroTokenPreferredRole(['gpt-image-2'], 'image', 'gpt-image-2.5-sunburst'), 'gpt-image-2');
  assert.equal(zeroTokenPreferredRole(['claude-opus-5-5'], 'image', 'gpt-image-2.5-sunburst'), undefined);
});

test('零词元三类分组：Claude/OpenAI/国产模型互不混入，默认用途正确', () => {
  const ids = zeroTokenModelIds();
  const claude = ids.filter(id => id.startsWith('claude-'));
  const openai = ids.filter(id => /^(?:gpt-|codex-)/.test(id));
  assert.deepEqual(zeroTokenGroupModels(ids, 'claude'), claude);
  assert.deepEqual(zeroTokenGroupModels(ids, 'openai'), openai);
  assert.deepEqual(zeroTokenGroupModels(ids, 'cn'), ids.filter(id => !claude.includes(id) && !openai.includes(id)));
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.claude.chat, 'claude-opus-5-6');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.openai.chat, 'gpt-6.3-astra');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.openai.coding, 'gpt-6.3-astra');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.openai.image, 'gpt-image-2.6-sunburst');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.cn.chat, 'deepseek-v4-pro');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.cn.image, 'seedream-image-v5.0-pro');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.cn.video, 'kling-video-v4');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.cn.threed, 'hy-3d-3.1');
  assert.equal(ZERO_TOKEN_GROUP_DEFAULTS.cn.asr, 'wand-asr-v1');
});

test('零词元组合、单一新运营商、路由别名和未知 ID 均按返回内容展示，显示名称不影响原 ID', () => {
  const ids = ['google/gemini-2.5-flash', 'qwen-plus', 'xai/grok-4', 'auto-quality', 'unlisted/model', 'moonshot-v1-8k'];
  assert.deepEqual(zeroTokenScopes([]), []);
  assert.deepEqual(zeroTokenScopes(ids), ['all', 'google', 'cn', 'grok', 'auto', 'other']);
  assert.deepEqual(zeroTokenGroupModels(ids, 'all'), ids);
  assert.deepEqual(zeroTokenGroupModels(ids, 'cn'), ['qwen-plus', 'moonshot-v1-8k']);
  for (const id of ids) {
    const group = zeroTokenModelGroup(id);
    assert.deepEqual(zeroTokenScopes([id]), [group]);
    assert.ok(zeroTokenGroupModels(ids, group).includes(id));
    assert.deepEqual(zeroTokenDefaults([id], group), group === 'other' ? {} : { chat: id, coding: id });
  }
  assert.equal(zeroTokenProviderName('all'), '零词元大模型-组合分组');
  assert.equal(zeroTokenProviderName('google'), '零词元大模型-Google');
  assert.equal(zeroTokenProviderName('grok'), '零词元大模型-Grok');
});

test('零词元媒体默认须同时满足密钥返回和实际接口支持，专用操作及向量不用作首次自动分配', () => {
  const hidden = ['wand-dubbing-sts-v1', 'hy-world2-scene', 'hy-asr-3.0-preview', 'yt-video-humanactor',
    'kinfra-text-embedding-0.6b', 'gpt-4o-realtime-preview', 'hy-3d-rigging', 'minimax-voice-clone'];
  assert.deepEqual(zeroTokenDefaults(hidden, 'all'), {});
  assert.equal(zeroTokenPreferredRole(hidden, 'asr', 'hy-asr-3.0-preview'), undefined);
  assert.equal(zeroTokenPreferredRole([...hidden, 'wand-asr-v1'], 'asr', 'hy-asr-3.0-preview'), 'wand-asr-v1');
  assert.equal(zeroTokenPreferredRole(hidden, 'voice', 'wand-dubbing-sts-v1'), undefined);
  assert.equal(zeroTokenPreferredRole(['gpt-image-2.6-sunburst', 'gpt-image-2'], 'image', 'gpt-image-2'), 'gpt-image-2');
  assert.deepEqual(zeroTokenDefaults(['gpt-image-2', 'gpt-6.1-sol'], 'openai'), {
    chat: 'gpt-6.1-sol', coding: 'gpt-6.1-sol', image: 'gpt-image-2',
  });
  assert.deepEqual(zeroTokenDefaults(['claude-haiku-5-5', 'kling-video-v4', 'wand-asr-v1'], 'all'), {
    chat: 'claude-haiku-5-5', coding: 'claude-haiku-5-5', video: 'kling-video-v4', asr: 'wand-asr-v1',
  });
});

test('零词元实际快照与厂商别名也按对话模型识别', () => {
  for (const id of ['gpt-5.2-2025-12-11', 'gpt-5.2-pro-2025-12-11', 'gpt-5.4-2026-03-05', 'deepseek-v4-pro-202606', 'deepseek-v4-flash-202605', 'deepseek/deepseek-v4-flash']) {
    assert.equal(zeroTokenFitsRole(id, 'chat', ZERO_TOKEN_BASE_URL), true, id);
    assert.equal(zeroTokenFitsRole(id, 'image', ZERO_TOKEN_BASE_URL), false, id);
  }
});

test('零词元服务商按分组命名，混合或空清单不错误归组', () => {
  assert.equal(zeroTokenProviderName('claude'), '零词元大模型-claude');
  assert.equal(zeroTokenProviderName('openai'), '零词元大模型-openai');
  assert.equal(zeroTokenProviderName('cn'), '零词元大模型-国产模型');
  assert.equal(zeroTokenGroupFromModels(['claude-opus-5-5', 'claude-haiku-5-5']), 'claude');
  assert.equal(zeroTokenGroupFromModels(['gpt-6.1-sol', 'gpt-image-2.5-sunburst', 'codex-auto-review']), 'openai');
  assert.equal(zeroTokenGroupFromModels(['deepseek-v4-pro', 'kling-video-v4']), 'cn');
  assert.equal(zeroTokenGroupFromModels(['claude-opus-5-5', 'gpt-6.1-sol']), undefined);
  assert.equal(zeroTokenGroupFromModels([]), undefined);
});

test('零词元 OpenAI 其他模型族不误归国产，且进入正确用途', () => {
  const cases = [
    ['chatgpt-4o-latest', 'chat'], ['o3', 'chat'], ['o4-mini', 'chat'],
    ['dall-e-3', 'image'], ['gpt-image-3', 'image'], ['sora-2', 'video'],
    ['tts-1-hd', 'voice'], ['whisper-1', 'asr'], ['text-embedding-3-large', 'embedding'],
  ] as const;
  for (const [id, role] of cases) {
    assert.equal(zeroTokenModelGroup(id), 'openai', id);
    assert.equal(zeroTokenFitsRole(id, role, ZERO_TOKEN_BASE_URL), true, `${id} → ${role}`);
  }
  assert.deepEqual(zeroTokenGroupModels([...cases.map(([id]) => id), 'deepseek-v4-pro'], 'openai'), cases.map(([id]) => id));
  assert.equal(zeroTokenGroupFromModels(cases.map(([id]) => id)), 'openai');
  assert.equal(zeroTokenModelGroup('openai/gpt-5.2'), 'openai');
  assert.equal(zeroTokenModelGroup('anthropic/claude-opus-5-5'), 'claude');
  assert.equal(zeroTokenModelGroup('deepseek-v4-pro'), 'cn');
});
