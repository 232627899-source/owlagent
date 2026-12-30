import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { resolveThreedGen } from '../../src/chat/mediaresolve.js';
import { resolveTaskOrigin, submittedModel, taskOrigin } from '../../src/media/task-origin.js';

test('后台三维任务绑定提交服务，切换默认后仍使用原来源，换密钥即时生效', (t: TestContext) => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-task-source-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const vault = new Vault(app);
  const models = new ModelStore(app, vault);
  const model = 'hy-3d-3.1';
  const a = 'https://a.example/v1';
  const b = 'https://b.example/v1';
  function save(baseURL: string, apiKey: string, id?: string, names = [model]) {
    return models.upsertProvider('user', { id, type: 'openai-compatible', name: '同名', baseURL, models: names, apiKey }).id;
  }
  const first = save(a, 'test-key-a');
  models.setRole('user', 'threed', first, model);
  const origin = taskOrigin(resolveThreedGen(models, 'user'));
  assert.ok(origin);
  assert.deepEqual(Object.keys(origin).sort(), ['endpointHash', 'model', 'providerId']);
  assert.ok(!JSON.stringify(origin).includes('test-key') && !JSON.stringify(origin).includes('example'));
  assert.deepEqual(resolveTaskOrigin(models, 'user', { model }), { baseURL: a, apiKey: 'test-key-a' });
  const second = save(b, 'test-key-b');
  models.setRole('user', 'threed', second, model);
  assert.equal(resolveThreedGen(models, 'user')?.baseURL, b);
  assert.equal(resolveTaskOrigin(models, 'other', origin), null);
  assert.equal(resolveTaskOrigin(models, 'user', { model }), null);
  assert.equal(resolveTaskOrigin(models, 'user', { providerId: second, model }), null);
  assert.equal(resolveTaskOrigin(models, 'user', { ...origin, providerId: second }), null);
  save(a, 'new-key', first);
  assert.deepEqual(resolveTaskOrigin(new ModelStore(app, vault), 'user', origin), { baseURL: a, apiKey: 'new-key' });
  save(a, 'new-key', first, ['gpt-4.1']);
  assert.equal(resolveTaskOrigin(models, 'user', origin), null);
  save('https://changed.example/v1', 'new-key', first);
  assert.equal(resolveTaskOrigin(models, 'user', origin), null);
  assert.equal(taskOrigin({ baseURL: b, model }), null);
});

test('建模事件只取轮数、用途和文件参数，不能覆盖任务来源', () => {
  const connection = { providerId: 'original', baseURL: 'https://provider.invalid', model: 'agv' };
  const event = { providerId: 'other', model: 'agv', title: '车体', hasImage: true, wheelRig: true, wheelCount: 4 };
  assert.deepEqual(submittedModel(connection, event), {
    ...taskOrigin(connection), title: '车体', format: 'glb', hasImage: true, wheelRig: true, wheelCount: 4,
  });
  assert.equal(submittedModel(connection, { ...event, model: 'other' }), null);
  assert.equal(submittedModel(connection, { ...event, format: 'OBJ' })?.wheelRig, undefined);
  assert.equal(submittedModel(connection, { ...event, wheelCount: 8 })?.wheelCount, undefined);
});
