import express from 'express';
import { once } from 'node:events';
import { createModelsRouter } from '../../src/models/routes.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { ZERO_TOKEN_BASE_URL } from '../../src/models/zero-token-catalog.js';
import { ModelStore } from '../../src/models/store.js';

function setup(t: TestContext) {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-model-list-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const vault = new Vault(app);
  const state = new ModelStore(app, vault);
  const create = (models: string[], user = 'a') => state.upsertProvider(user, {
    name: '相同名称', type: 'openai-compatible', baseURL: 'https://test.invalid/v1',
    apiKey: 'preserve-credential', models, maxOutputTokens: 4096, contextWindow: 128000,
  }).id;
  const a = create(['gpt-4.1', 'qwen-max', 'gpt-image-2', 'kimi-k3']);
  const b = create(['gpt-4.1', 'kimi-k3', 'veo-3']);
  const fresh = () => new ModelStore(app, vault);
  const snap = (key = 'a') => state.getInventory(key);
  const act = (request: Record<string, unknown>) => state.changeInventory('a', { ...snap(), ...request });
  return { state, vault, create, fresh, snap, act, a, b };
}
const group = (providerId: string, ...models: string[]) => ({ providerId, models });
const ref = (providerId: string, model: string) => ({ providerId, model });

test('批量移除按服务商和 ID 定位，跨来源一次写入，保留连接数据', t => {
  const { state, fresh, a, b, act } = setup(t);
  state.setMediaParams('a', a, 'gpt-image-2', { size: '1024' });
  const before = JSON.stringify(state.getConfig('a'));
  const op = (last: string) => act({ action: 'remove', groups: [group(a, 'gpt-image-2', 'kimi-k3'), group(b, last)] });
  assert.throws(() => op('missing'), /清单/);
  assert.equal(JSON.stringify(state.getConfig('a')), before);
  assert.equal(JSON.stringify(fresh().getConfig('a')), before);
  assert.equal(op('gpt-4.1'), 3);
  assert.deepEqual(fresh().listProviders('a').map(p => p.models), [['gpt-4.1', 'qwen-max'], ['kimi-k3', 'veo-3']]);
  assert.equal(fresh().getMediaParams('a', a, 'gpt-image-2'), undefined);
  assert.equal(fresh().getApiKey('a', a), 'preserve-credential');
  assert.equal(fresh().listProviders('a')[0].contextWindow, 128000);
  assert.equal(fresh().listProviders('a')[1].maxOutputTokens, 4096);
});

test('默认、用途、会诊和共享接收方正在用的模型不可被批量移除', t => {
  const { state, snap, a, b, act } = setup(t);
  state.setRole('a', 'image', a, 'gpt-image-2');
  state.setExpert('a', { moaModels: [ref(a, 'qwen-max')], synthModel: ref(a, 'kimi-k3') });
  state.shareModels('a', ['PRIVATE_USER'], [b]);
  state.setRole('PRIVATE_USER', 'video', b, 'veo-3');
  const info = snap();
  assert.equal(JSON.stringify(info).includes('PRIVATE_USER'), false);
  assert.equal(JSON.stringify(info).includes('preserve-credential'), false);
  assert.deepEqual(info.shared, [b]);
  assert.equal(info.inUseElsewhere.length, 2);
  for (const source of [group(a, 'gpt-4.1'), group(a, 'gpt-image-2'), group(a, 'qwen-max'), group(a, 'kimi-k3'), group(b, 'veo-3'), group(b, 'gpt-4.1')]) {
    assert.throws(() => act({ action: 'remove', groups: [source] }), /正在使用/);
  }
  assert.throws(() => state.changeInventory('PRIVATE_USER', { ...snap('PRIVATE_USER'), action: 'remove', groups: [group(b, 'kimi-k3')] }), /自己/);
  assert.throws(() => act({ action: 'rename', ...ref(b, 'veo-3'), next: 'veo-4' }), /其他用户/);
});

test('请求时间差内的角色切换和清单更新均不能覆盖新数据', t => {
  const { state, snap, a, b, fresh, act } = setup(t);
  const stale = snap();
  assert.throws(() => state.changeInventory('r:2', { ...stale, action: 'append', ...group(a, 'model-x') }), /角色/);
  assert.equal(act({ action: 'settings', providerId: b, maxOutputTokens: 12288 }), 1);
  assert.throws(() => state.changeInventory('a', { ...stale, action: 'remove', groups: [group(b, 'veo-3')] }), /别处/);
  assert.equal(fresh().listProviders('a')[1].maxOutputTokens, 12288);
  assert.throws(() => act({ action: 'settings', providerId: b, maxOutputTokens: 0.5 }), /整数/);
  assert.throws(() => act({ action: 'settings', providerId: b, maxOutputTokens: 1000001 }), /整数/);
  assert.equal(act({ action: 'settings', providerId: b, maxOutputTokens: 0 }), 1);
  assert.equal(fresh().listProviders('a')[1].maxOutputTokens, undefined);
  assert.ok(fresh().listProviders('a')[1].models.includes('veo-3'));
});

test('修改 ID 原子迁移默认、用途、专家选择和媒体参数，拒绝改成不支持的用途', t => {
  const { state, fresh, a, act } = setup(t);
  state.setRole('a', 'coding', a, 'gpt-4.1');
  state.setExpert('a', { moaModels: [ref(a, 'gpt-4.1')], synthModel: ref(a, 'gpt-4.1') });
  state.setMediaParams('a', a, 'gpt-image-2', { ratio: '2:3' });
  const rename = (model: string, next: string) => act({ action: 'rename', ...ref(a, model), next });
  assert.throws(() => rename('gpt-4.1', 'veo-4'), /对话/);
  assert.throws(() => rename('gpt-4.1', 'qwen-max'), /已存在/);
  assert.equal(rename('gpt-4.1', 'gpt-4.2'), 1);
  assert.equal(rename('gpt-image-2', 'gpt-image-3'), 1);
  const current = fresh().getOwnConfig('a');
  assert.equal(current.defaultModel, 'gpt-4.2');
  assert.equal(current.roles?.coding?.model, 'gpt-4.2');
  assert.equal(current.expert?.moaModels?.[0].model, 'gpt-4.2');
  assert.equal(current.expert?.synthModel?.model, 'gpt-4.2');
  assert.deepEqual(current.mediaParams?.[a], { 'gpt-image-3': { ratio: '2:3' } });
});

test('上千项追加去重、重复提交、保留服务商与恶意输入校验', t => {
  const { state, fresh, a, b, act } = setup(t);
  const keys = Array.from({ length: 1500 }, (_, n) => 'qwen-' + n);
  const append = (values: unknown) => act({ action: 'append', providerId: a, models: values });
  assert.equal(append([...keys, 'qwen-4 ', 'qwen-max']), keys.length);
  assert.equal(append(keys), 0);
  assert.throws(() => append(['one', '\n']), /有效/);
  assert.throws(() => append(['__proto__']), /有效/);
  assert.throws(() => append([{}]), /有效/);
  assert.throws(() => act({ action: 'remove', groups: [group(a, 'qwen-5'), group(a, 'qwen-6')] }), /重复/);
  assert.equal(act({ action: 'remove', groups: [group(a, ...keys), group(b, ...state.listProviders('a')[1].models)] }), keys.length + 3);
  assert.equal(fresh().listProviders('a')[1].models.length, 0);
  assert.equal(fresh().getApiKey('a', b), 'preserve-credential');
});

test('同名服务商可单独更名，名称和上限要么一起生效，要么都不变', t => {
  const {a,b,act,fresh,state}=setup(t);
  const update = (name:string,n=8000) => act({ action:'settings',providerId:b,name,maxOutputTokens:n });
  assert.throws(()=>update('新名称',-1),/整数/);
  assert.throws(()=>update('   '),/名称/);
  assert.equal(fresh().listProviders('a')[1].name,'相同名称');
  assert.equal(update(' 编辑组 '),1);
  const [first, second]=fresh().listProviders('a');
  assert.equal(first.name,'相同名称');
  assert.equal(first.id,a);
  assert.equal(second.id,b);
  assert.equal(second.name,'编辑组');
  assert.equal(second.maxOutputTokens,8000);
  assert.equal(second.contextWindow,128000);
  assert.equal(state.getApiKey('a',b),'preserve-credential');
});

test('会诊启用但未自选型号时，默认参与者也受保护，关闭后释放', t => {
  const {a,b,act,state,snap}=setup(t);
  const stale=snap();
  state.setExpert('a',{moaOn:true,moaModels:[]});
  assert.deepEqual(snap().expert,[ref(a,'gpt-4.1'),ref(b,'gpt-4.1')]);
  assert.throws(()=>act({...stale,action:'append',providerId:b,models:['new']}),/别处/);
  const remove = () => act({action:'remove',groups:[group(b,'gpt-4.1')]});
  assert.throws(remove,/使用|指定/);
  state.setExpert('a',{moaOn:false,moaModels:[]});
  assert.equal(remove(),1);
});

test('自定义名称保留同一前缀后的团队名和账号名，专家与共享列表读取同一名称', t => {
  const { state, act, fresh } = setup(t);
  const provider = state.upsertProvider('a', {
    type: 'openai-compatible', name: '零词元大模型', baseURL: ZERO_TOKEN_BASE_URL, models: ['deepseek-v4-pro'],
  });
  assert.equal(provider.name, '零词元大模型-国产模型');
  state.shareModels('a', ['b'], [provider.id]);
  for (const name of ['零词元大模型', '零词元大模型 · 设计团队 · 主账号', '零词元大模型 · 设计团队 · 备用账号']) {
    assert.equal(act({ action: 'settings', name, providerId:provider.id, maxOutputTokens:0 }), 1);
    const check = fresh();
    assert.equal(check.listProviders('a').find(p=>p.id===provider.id)?.name,name);
    assert.equal(check.expertCandidates('a').find(p=>p.providerId===provider.id)?.name,name);
    assert.equal(check.sharedWithMe('b')[0]?.providers[0]?.name,name);
  }
});

test('零词元组合清单缩减、编辑和重新加载后仍可补充其他平台，单平台分组继续隔离', t => {
  const { state, fresh, act, a } = setup(t);
  const common = { type: 'openai-compatible' as const, baseURL: ZERO_TOKEN_BASE_URL, apiKey: 'local-only' };
  const mixed = state.upsertProvider('a', {
    ...common, name: '零词元大模型-组合分组', models: ['qwen-plus', 'google/gemini-2.5-flash'],
  });
  const google = state.upsertProvider('a', { ...common, name: '零词元大模型-Google', models: ['google/gemini-2.5-flash'] });
  const append = (providerId: string) => act({ action: 'append', providerId, models: ['auto-quality'] });
  assert.throws(() => append(google.id), /分组/);
  assert.equal(act({ action: 'remove', groups: [group(mixed.id, 'qwen-plus')] }), 1);
  assert.equal(append(mixed.id), 1);
  assert.equal(act({ action: 'settings', providerId: mixed.id, name: '项目组合', maxOutputTokens: 4096 }), 1);
  assert.equal(act({ action: 'rename', providerId: mixed.id, model: 'auto-quality', next: 'AUTO-REASONING' }), 1);
  const disk = fresh();
  const provider = disk.listProviders('a').find(p => p.id === mixed.id)!;
  assert.equal(provider.name, '项目组合');
  assert.deepEqual(provider.models, ['google/gemini-2.5-flash', 'AUTO-REASONING']);
  assert.equal(provider.maxOutputTokens, 4096);
  assert.equal(disk.getApiKey('a', mixed.id), common.apiKey);
  assert.equal(disk.getConfig('a').defaultProvider, a);
  assert.ok(!JSON.stringify(provider).includes(common.apiKey));
});

test('保存服务商出错时内存与磁盘都不能暴露半份修改', t => {
  const { state, vault, fresh, a, b } = setup(t);
  const before = structuredClone(state.getConfig('a'));
  const next = {
    id: a, type: 'openai-compatible' as const, name: '新服务', baseURL: 'https://new.invalid/v1',
    apiKey: 'replacement', models: ['k3.1-pro', 'gpt-image-2'],
    assignments: { chat: 'k3.1-pro', image: 'gpt-image-2' },
  };
  const failure = t.mock.method(vault, 'encrypt', () => { throw new Error('模拟存储错误'); });
  assert.throws(() => state.upsertProvider('a', next), /模拟存储错误/);
  assert.deepEqual(state.getConfig('a'), before);
  assert.deepEqual(fresh().getConfig('a'), before);
  failure.mock.restore();
  state.setRole('a', 'video', b, 'veo-3');
  state.upsertProvider('a', next);
  const loaded = fresh().getConfig('a');
  assert.equal(loaded.defaultProvider, a);
  assert.equal(loaded.defaultModel, next.assignments.chat);
  assert.deepEqual(loaded.roles?.image, ref(a, next.assignments.image));
  assert.deepEqual(loaded.roles?.video, ref(b, 'veo-3'));
  assert.equal(fresh().getApiKey('a', a), next.apiKey);
});

test('重新导入按账号合并，旧删除接口与清单接口均尊重共享分配', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-import-'));
  const models = new ModelStore(dir, new Vault(dir));
  const app = express();
  app.use(express.json());
  app.use((_req,res,next) => { res.locals.auth = { username: 'qa', workspaceKey: 'qa', role: 'admin' }; next(); });
  app.use('/models', createModelsRouter(models));
  let catalog: unknown;
  app.get('/v1/models', (_req,res) => { res.json({ data: catalog }); });
  const server = app.listen(0,'127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  async function request(body: Record<string, unknown> | undefined, suffix = '', status = 200) {
    const res = await fetch(url + '/models/providers' + suffix, {
      method: body ? 'POST' : 'DELETE', headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(process.env.OWLAGENT_TEST_SLOW === '1' ? 60_000 : 5000),
    });
    const raw = await res.text();
    assert.equal(res.status, status, raw);
    assert.doesNotMatch(raw, /fake-token-/);
    return JSON.parse(raw) as { provider: { id: string; models: string[] }; modelCount: number; addedCount: number };
  }
  const account = { type:'openai-compatible', name:'独立服务', baseURL:ZERO_TOKEN_BASE_URL, apiKey:'fake-token-a' };
  const a = (await request({ ...account, models:['deepseek-v4-pro'] })).provider;
  const second = (await request({ ...account, models:['deepseek-v4-flash'] })).provider;
  assert.equal(a.id, second.id);
  assert.deepEqual(second.models, ['deepseek-v4-pro','deepseek-v4-flash']);
  const b = (await request({ ...account, apiKey:'fake-token-b', models:['deepseek-v4-flash'] })).provider;
  assert.notEqual(a.id,b.id);
  assert.equal(models.getApiKey('qa',a.id),account.apiKey);
  assert.equal(models.getApiKey('qa',b.id),'fake-token-b');
  models.shareModels('qa',['viewer'],[b.id]);
  models.setDefault('viewer',b.id,'deepseek-v4-flash');
  await request(undefined, '/'+b.id, 409);
  await request({ ...account,id:b.id,models:['deepseek-v4-pro'] },'',409);
  assert.equal(models.getApiKey('viewer', b.id), 'fake-token-b');
  assert.equal(models.getConfig('viewer').defaultModel,'deepseek-v4-flash');

  // 同一密钥的组合分组、单组和别的密钥分别保存。组合只勾选一家也不会覆盖原来的单组。
  const combined = { ...account, name: '零词元大模型-组合分组', zeroTokenCombined: true };
  const mixed = (await request({ ...combined, models: ['deepseek-v4-pro'] })).provider;
  assert.notEqual(mixed.id, a.id);
  const next = (await request({ ...combined, models: ['google/gemini-2.5-flash', 'auto-quality'] })).provider;
  assert.equal(next.id, mixed.id);
  assert.deepEqual(next.models, ['deepseek-v4-pro', 'google/gemini-2.5-flash', 'auto-quality']);
  const separate = (await request({ ...combined, apiKey: 'fake-token-other', models: next.models })).provider;
  assert.notEqual(separate.id, mixed.id);
  assert.equal((await request({ ...account, models: ['moonshot-v1-8k'] })).provider.id, a.id);
  assert.equal((await request({ ...account, models: ['qwen-plus', 'gpt-6.3-astra'] })).provider.id, mixed.id);
  models.changeInventory('qa', { ...models.getInventory('qa'), action: 'settings', name: '我的组合',
    providerId: mixed.id, maxOutputTokens: 2048 });
  const beforeReject = models.getInventory('qa').revision;
  await request({ ...combined, models: ['gpt-image-2.6-flare'], assignments: { coding: 'gpt-6.3-astra' } }, '', 400);
  await request({ ...combined, models: ['gpt-image-2.6-flare'], assignments: { coding: 'gpt-image-2.6-flare' } }, '', 400);
  await request({ ...combined, models: ['hy-asr-3.0-preview'], assignments: { asr: 'hy-asr-3.0-preview' } }, '', 400);
  assert.equal(models.getInventory('qa').revision, beforeReject);
  const CODING = 'google/gemini-2.5-flash';
  await request({ ...combined, models: [CODING], assignments: { coding: CODING } });
  const reread = new ModelStore(dir, new Vault(dir));
  const refreshedMixed = reread.listProviders('qa').find(p => p.id === mixed.id)!;
  assert.equal(refreshedMixed.name, '我的组合');
  assert.equal(refreshedMixed.maxOutputTokens, 2048);
  assert.deepEqual(reread.getRoles('qa').coding, { providerId: mixed.id, model: CODING });
  assert.equal(reread.getConfig('qa').defaultProvider, a.id);
  assert.equal(reread.getConfig('qa').defaultModel, 'deepseek-v4-pro');
  assert.equal(reread.getApiKey('qa', mixed.id), account.apiKey);
  assert.deepEqual(reread.listProviders('qa').find(p => p.id === b.id)?.models, ['deepseek-v4-flash']);

  const ark = { baseURL:url+'/v1', apiKey:'fake-token-c' };
  const setup = '/ark-autosetup';
  catalog = [null,{id:12},{id:'stale',status:'shutdown'},{id:'__proto__'},
    {id:'first-1'}, {id:' first-1 '}, {id:'manual-image-1'}];
  const first = await request(ark, setup);
  assert.equal(first.modelCount,2);
  assert.equal(first.addedCount,2);
  const id = first.provider.id;
  models.changeInventory('qa', { ...models.getInventory('qa'), action:'append',providerId:id,models:['my-custom-model'] });
  catalog = [{id:'first-2'}, {id:'first-1'}];
  const refreshed = await request(ark,setup);
  assert.equal(refreshed.provider.id,id);
  assert.equal(refreshed.addedCount,1);
  assert.equal((await request(ark,setup)).addedCount,0);
  assert.notEqual((await request({...ark,apiKey:'fake-token-d'},setup)).provider.id,id);
  assert.equal(models.getApiKey('qa', id), ark.apiKey);
  assert.deepEqual(models.getOwnConfig('qa').providers.find(p => p.id === id)?.models,
    ['first-1','manual-image-1','my-custom-model','first-2']);
  assert.equal(models.getOwnConfig('qa').defaultProvider, a.id);
  assert.deepEqual(models.getRoles('qa').image, {providerId:id,model:'manual-image-1'});
  const revision = models.getInventory('qa').revision;
  catalog = { malformed: true };
  await request(ark,setup,502);
  await request({ ...ark, apiKey: 123 }, setup,400);
  assert.equal(models.getInventory('qa').revision, revision);
});
