import assert from 'node:assert/strict';
import test from 'node:test';
import { replyModelFor, routingRevision, selectionConflict } from '../../src/models/selection.js';
import { pickRoleModel, resolveChatDefault } from '../../src/models/model-kinds.js';
import type { ModelsConfig } from '../../src/models/types.js';

const cfg: ModelsConfig = {
  defaultProvider: 'a', defaultModel: 'gpt-4o',
  providers: ['a', 'b'].map(id => ({
    id, name: '同名服务商', type: 'openai-compatible', models: ['gpt-4o', 'gpt-4o-mini'],
    apiKeyEncrypted: 'key-' + id, baseURL: 'https://' + id + '.example.test',
  })),
};
const routing = routingRevision('w', cfg);
const expected = { workspace: 'w', providerId: 'a', model: 'gpt-4o', routing };

test('不同工作区、同名不同账号、默认型号变化均拦截，兼容没有选择信息的旧客户端', () => {
  const head = resolveChatDefault(cfg);
  assert.equal(selectionConflict(expected, 'w', head, routing), undefined);
  assert.equal(selectionConflict(undefined, 'w', head, routing), undefined);
  assert.equal(selectionConflict(expected, 'other', head, routing), 'MODEL_SCOPE_CHANGED');
  assert.equal(selectionConflict(null, 'w', head, routing), 'MODEL_SCOPE_CHANGED');
  for (const current of [null, { provider: cfg.providers[1], model: 'gpt-4o' },
    { provider: cfg.providers[0], model: 'gpt-4o-mini' }]) {
    assert.equal(selectionConflict(expected, 'w', current, routing), 'MODEL_CHANGED');
  }
});

test('显示名称不改变路由，改密钥、地址、分配、推理或工作区均产生新版本', () => {
  assert.notEqual(routingRevision('other', cfg), routing);
  const named = structuredClone(cfg);
  named.providers[0].name = '新名称';
  named.providers[0].userNamed = true;
  assert.equal(routingRevision('w', named), routing);
  const changes: ((c: ModelsConfig) => void)[] = [
    c => { c.providers[0].apiKeyEncrypted = 'new-key'; },
    c => { c.providers[1].baseURL += '/new'; },
    c => { c.providers[0].models.pop(); },
    c => { c.roles = { coding: { providerId: 'b', model: 'gpt-4o' } }; },
    c => { c.chatReasoning = 'high'; },
  ];
  for (const mutate of changes) {
    const fresh = structuredClone(cfg);
    mutate(fresh);
    const next = routingRevision('w', fresh);
    assert.match(next, /^[a-f0-9]{64}$/);
    assert.equal(selectionConflict(expected, 'w', resolveChatDefault(fresh), next), 'MODEL_CHANGED');
  }
});

test('回执只匹配引擎记录的顺序和型号，缺少证据不猜测服务商', () => {
  const primary = { provider: 'A', model: 'same' };
  const other = { provider: 'B', model: 'same' };
  const choices = [primary, other];
  assert.deepEqual(replyModelFor(choices, { model: 'same', hop: 0 }), primary);
  assert.deepEqual(replyModelFor(choices, { model: 'same', hop: 1 }), { ...other, fallback: true });
  for (const answer of [undefined, { model: 'unknown', hop: 0 }, { model: 'same', hop: -1 }, { model: 'same', hop: 2 }]) {
    assert.equal(replyModelFor(choices, answer), undefined);
  }
});

test('候选缓存跟随用途、协议、地址、原地增删和替换，不保留上一次的账号', () => {
  const p = { type: 'openai-compatible', baseURL: 'https://gateway.example.test', models: ['music-1.5'] };
  assert.equal(pickRoleModel(p, 'music'), 'music-1.5');
  assert.equal(pickRoleModel(p, 'chat'), undefined);
  p.baseURL = 'https://api.minimaxi.com/v1';
  assert.equal(pickRoleModel(p, 'music'), undefined);
  p.models[0] = 'text-embedding-3-large';
  assert.equal(pickRoleModel(p, 'embedding'), 'text-embedding-3-large');
  assert.equal(pickRoleModel({ ...p, type: 'anthropic' }, 'embedding'), undefined);
  p.models.push('gpt-4o');
  assert.equal(pickRoleModel(p, 'chat'), 'gpt-4o');
  p.models[1] = 'gpt-4o-mini';
  assert.equal(pickRoleModel(p, 'chat'), 'gpt-4o-mini');
  p.models.pop();
  assert.equal(pickRoleModel(p, 'chat'), undefined);
  assert.equal(pickRoleModel({ ...p, models: ['gpt-4o'] }, 'chat'), 'gpt-4o');
});

test('只可对话的用户不拿型号与服务商，也要校验路由版本和角色，变更权限后不得沿用', () => {
  const hidden = { workspace: 'w', providerId: '', model: '', routing };
  const head = resolveChatDefault(cfg);
  assert.equal(selectionConflict(hidden, 'w', head, routing, false), undefined);
  assert.equal(selectionConflict(hidden, 'w', head, 'changed', false), 'MODEL_CHANGED');
  assert.equal(selectionConflict(hidden, 'other', head, routing, false), 'MODEL_SCOPE_CHANGED');
  assert.equal(selectionConflict(expected, 'w', head, routing, false), 'MODEL_CHANGED');
  assert.equal(selectionConflict(hidden, 'w', head, routing, true), 'MODEL_CHANGED');
});
