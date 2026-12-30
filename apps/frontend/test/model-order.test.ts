import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedChatModelForImage } from '../src/utils/modelPairing';
import { modelRanks } from '../src/utils/modelOrder';
import { buildCatalog, modelProviders, orderModels, searchModels } from '../src/components/chat/modelCatalog';

function sorted(...ids: string[]) {
  const ranks = modelRanks(ids);
  return [...ids].sort((a, b) => ranks.get(a)! - ranks.get(b)!);
}

test('版本逐段比较，保留命名空间和原名。版本优先于同系列的档次词', () => {
  const expected = ['org/Agent-5.10-Max', 'Agent-5.10-pro', 'Agent-5.10', 'Agent-5.10-mini', 'Agent-5.9-Pro', 'agent-4o'];
  assert.deepEqual(sorted(...expected.slice().reverse()), expected);
  assert.deepEqual(sorted('claude-3-5-sonnet-20241022', 'claude-opus-4-6', 'claude-4-7-sonnet'),
    ['claude-4-7-sonnet', 'claude-opus-4-6', 'claude-3-5-sonnet-20241022']);
  assert.deepEqual(sorted('GLM-４．５', 'glm-5.1', 'GLM-4.10'), ['glm-5.1', 'GLM-4.10', 'GLM-４．５']);
});

test('日期快照、别名、低延迟版、旧版及没有版本信息的自定义型号', () => {
  assert.deepEqual(sorted('demo-3-latest','demo-4-mini','demo-5-legacy'), ['demo-4-mini','demo-3-latest','demo-5-legacy']);
  assert.deepEqual(sorted('Demo-7-legacy','other-4','Demo-6-Pro'), ['Demo-6-Pro','other-4','Demo-7-legacy']);
  const expected = ['Model-latest', 'Model-3.5-pro', 'Model-3.5-20261208', 'Model-3.5-2026-11-02', 'Model-3.5-260418', 'Model-3.5-1021', 'Model-3.5-0602', 'Model-3.5-Flash', 'Model-4-legacy'];
  assert.deepEqual(sorted(...expected.slice().reverse()), expected);
  assert.deepEqual(sorted('研发自定义', '调试助手', '办公助手'), ['研发自定义', '调试助手', '办公助手']);
  assert.deepEqual(sorted('小助手-3.0', '小助手-3.0-旗舰版', '小助手-3.0-极速版'), ['小助手-3.0-旗舰版', '小助手-3.0', '小助手-3.0-极速版']);
});

test('参数量、量化精度、上下文长度和三维的 3D 都不是版本', () => {
  const expected = ['Qwen3.5-397B-A17B', 'qwen3-8b', 'Qwen2.5-72B'];
  assert.deepEqual(sorted(...expected.slice().reverse()), expected);
  assert.deepEqual(sorted('Foo-3-128k','Foo-3-32k','Foo-3-fp16','Foo-3.1-int8'), ['Foo-3.1-int8','Foo-3-128k','Foo-3-32k','Foo-3-fp16']);
  assert.deepEqual(sorted('hy-3d-3.0', 'hy-3d-3.1'), ['hy-3d-3.1', 'hy-3d-3.0']);
});

test('搜索精确优先，切换名称和来源排序不改原始服务商顺序，跨来源同 ID 保留两项', () => {
  const groups = ['a','b'].map(id=>({id,name:id,type:'ollama',models:['Demo-2','Demo-10','Demo-2-pro']}));
  const source = structuredClone(groups);
  const rows = buildCatalog(modelProviders(groups));
  const search = searchModels(rows, '');
  assert.deepEqual(orderModels(search,[]).slice(0,2).map(r=>r.model), ['Demo-10','Demo-10']);
  assert.equal(orderModels(search,[],'name').at(-1)?.model, 'Demo-10');
  assert.equal(orderModels(search,[rows[0].key],'assigned')[0].model, 'Demo-2');
  assert.deepEqual(orderModels(search,[rows[0].key,rows[1].key],'assigned').slice(0,2).map(r=>r.model),['Demo-10','Demo-2']);
  assert.deepEqual(orderModels(search,[],'source'), rows);
  assert.deepEqual(orderModels(searchModels(rows,'Demo-2'),[]).slice(0,2).map(r=>r.group.id), ['a','b']);
  assert.deepEqual(groups,source);
});

test('视频代际与量化格式、时长分开判断，跨服务商拼写不改变请求 ID', () => {
  for (const expected of [
    ['vidu-video-q4-preview','vidu-video-q3-pro','vidu-video-q3','vidu-video-q2-pro','vidu-video-q2'],
    ['kling-v4-video','kling-video-v3','kling-video-v2.6','kling-video-o1'],
    ['MiniMax-Video-H3','MiniMax-Hailuo-2.3','minimax-video-v2.2','MiniMax-Hailuo-02'],
    ['omni-flash-1.2','omni_flash-10s'],
    ['local-4-Q2_K_M','local-3-Q8_0'],
  ]) assert.deepEqual(sorted(...expected.slice().reverse()), expected);
  const provider = {id:'a',name:'服务商',type:'openai-compatible',models:['viduq4-preview','vidu-video-q2','vidu-image-q2']};
  const rows = buildCatalog(modelProviders([provider]));
  assert.deepEqual(rows.map(r=>r.family), ['vidu','vidu','vidu']);
  assert.deepEqual(rows.map(r=>r.model), provider.models);
});

test('首次配置生图的同服务商联动跳过专用型号，已分配对话不在这里改写', () => {
  const ids = ['gpt-5.6-sol','gpt-6.1-sol','gpt-6.2-codex','gpt-7-audio','gpt-8-image','other-gpt-9'];
  assert.equal(pairedChatModelForImage(ids),'gpt-6.1-sol');
  assert.equal(ids[0], 'gpt-5.6-sol');
  assert.equal(pairedChatModelForImage(['gpt-5.4','gpt-5.50-sonnet','gpt-5.6']), 'gpt-5.50-sonnet');
  assert.equal(pairedChatModelForImage(['gpt-4o','image-01','gpt-6-legacy']),undefined);
});
