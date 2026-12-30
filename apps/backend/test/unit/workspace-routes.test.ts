import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { HarnessLessonStore } from '../../src/harness/lessons.js';
import { createHarnessRouter } from '../../src/harness/routes.js';
import { PanelPrefsStore } from '../../src/prefs/panel-prefs.js';
import { createPrefsRouter } from '../../src/prefs/routes.js';
import { PresetStore, BUILTIN_PRESETS } from '../../src/plugins/presets.js';
import { PluginsStore } from '../../src/plugins/store.js';
import { createPluginsRouter } from '../../src/plugins/routes.js';
import { ToolSettingsStore } from '../../src/tools/store.js';
import { createFolderUploadRouter } from '../../src/uploads/routes.js';
import { UploadStagingStore } from '../../src/uploads/staging.js';

// 只替换会话来源。实际路由、权限、工作区选择和落盘全部走产品代码。
async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-workspace-'));
  const app = express();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const lessons = new HarnessLessonStore(root);
  const tools = new ToolSettingsStore(root);
  const plugins = new PluginsStore(root);
  app.use(express.json());
  app.use((req, res, next) => {
    const key = req.get('x-test-role');
    if (key && ['one', 'two', 'restricted'].includes(key)) {
      const allowed = key !== 'restricted';
      res.locals.auth = {
        username: 'same-user', profileDir: 'profile-' + key, workspaceKey: key,
        via: 'session', role: 'user', permissions: { memory: allowed, plugins: allowed },
      };
    }
    next();
  });
  app.use('/history', createHarnessRouter(lessons));
  app.use('/prefs', createPrefsRouter(new PanelPrefsStore(root)));
  app.use('/plugins', createPluginsRouter(plugins, { presets: new PresetStore(root), toolSettings: tools }));
  app.use('/basic', createPluginsRouter(plugins));
  app.use('/uploads', createFolderUploadRouter(new UploadStagingStore(root)));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  async function call(route: string, method = 'GET', data?: object, key = 'one', status = 200) {
    const bytes = Buffer.isBuffer(data) ? new Uint8Array(data) : undefined;
    const response = await fetch(origin + route, {
      method,
      headers: { 'x-test-role': key, 'content-type': bytes ? 'application/octet-stream' : 'application/json' },
      body: bytes ?? JSON.stringify(data),
      signal: AbortSignal.timeout(8000),
    });
    const body = await response.json();
    assert.equal(response.status, status, [method, route, JSON.stringify(body)].join(' '));
    return body;
  }
  return { root, lessons, tools, call };
}

test('面板设置按工作区保存，较早的请求晚到也不能撤销后来的全部开启', async (t) => {
  const { call, root } = await fixture(t);
  await call('/prefs/panels', 'GET', undefined, '', 401);
  const first = await call('/prefs/panels', 'PUT', { disabled: ['jobs', 'jobs', 'settings'], at: 100 });
  assert.deepEqual(first, { ok: true, disabled: ['jobs'], at: 100 });
  assert.deepEqual(await call('/prefs/panels', 'GET', undefined, 'two'), { disabled: [], at: 0 });
  const latest = await call('/prefs/panels', 'PUT', { disabled: [], at: 300 });
  assert.deepEqual(latest, { ok: true, disabled: [], at: 300 });
  const stale = await call('/prefs/panels', 'PUT', { disabled: ['files'], at: 200 });
  assert.deepEqual(stale, latest);
  assert.deepEqual(new PanelPrefsStore(root).snapshot('one'), { disabled: [], at: 300 });
});

test('经验记录按新旧排序，清空某个角色的记录不会改变停用选择或其他角色的内容', async (t) => {
  const { call, lessons, root } = await fixture(t);
  for (const [key, text, at] of [['one', '第一条', 1], ['one', '第二条', 2], ['two', '另一角色', 3]] as const) {
    assert.ok(lessons.record(key, { text, evidence: '测试记录' }, at));
  }
  await call('/history/lessons', 'GET', undefined, '', 401);
  await call('/history/lessons', 'DELETE', undefined, 'restricted', 403);
  const list = await call('/history/lessons');
  assert.equal(list.total, 2);
  assert.equal(list.lessons[0].text, '第二条');
  const url = '/history/lessons/' + list.lessons[0].id;
  await call(url, 'DELETE', undefined, 'two', 404);
  assert.deepEqual(await call(url, 'DELETE'), { ok: true });
  await call(url, 'DELETE', undefined, 'one', 404);
  assert.deepEqual(await call('/history/lessons/enabled', 'POST', { enabled: false }), { ok: true, enabled: false });
  assert.deepEqual(await call('/history/lessons', 'DELETE'), { ok: true, removed: 1 });
  assert.deepEqual(await call('/history/lessons'), { lessons: [], total: 0, enabled: false });
  assert.equal(new HarnessLessonStore(root).isEnabled('one'), false);
  assert.equal((await call('/history/lessons', 'GET', undefined, 'two')).lessons[0].text, '另一角色');
});

test('插件预设仅引用当前角色的模型，无默认模型时只保存工具开关', async (t) => {
  const { call, tools } = await fixture(t);
  const url = '/plugins/presets';
  const unit = BUILTIN_PRESETS.find(p => p.id === 'builtin:lean')!.disabledUnits[0];
  assert.ok(unit);
  await call(url, 'GET', undefined, 'restricted', 403);
  assert.deepEqual(await call('/basic/presets'), { presets: [] });
  await call('/basic/presets', 'POST', { name: '新预设' }, 'one', 503);
  await call(url, 'POST', { name: ' ' }, 'one', 400);
  const payload = { name: '演示', disabledUnits: [unit, unit, 'unknown'], model: { providerId: 'old', model: 'outdated' } };
  const { preset } = await call(url, 'POST', payload);
  assert.deepEqual(preset.disabledUnits, [unit]);
  assert.equal(preset.model, undefined);
  await call(url, 'POST', payload, 'one', 400);
  const endpoint = url + '/' + preset.id;
  await call(endpoint + '/apply', 'POST', {}, 'two', 404);
  assert.deepEqual(await call(endpoint + '/apply', 'POST', {}), {
    ok: true, applied: preset.id, disabled: [unit], modelApplied: false,
  });
  assert.deepEqual(tools.getDisabledUnits('one'), [unit]);
  assert.deepEqual(tools.getDisabledUnits('two'), []);
  await call(endpoint, 'DELETE', undefined, 'two', 400);
  await call(endpoint, 'DELETE');
  assert.deepEqual((await call(url)).presets, BUILTIN_PRESETS);
});

test('插件登记、改名、启停和移除只影响当前角色', async (t) => {
  const { call } = await fixture(t);
  await call('/plugins', 'POST', {}, 'one', 400);
  const created = await call('/plugins', 'POST', { name: '本地试用', version: '1.2.3' });
  const endpoint = '/plugins/' + created.plugin.id;
  assert.equal(created.plugins.length, 1);
  assert.deepEqual((await call('/plugins', 'GET', undefined, 'two')).plugins, []);
  await call(endpoint, 'PUT', { name: '其他' }, 'two', 404);
  assert.equal((await call(endpoint, 'PUT', { name: '归档工具' })).plugin.name, '归档工具');
  assert.equal((await call(endpoint + '/enabled', 'POST', { enabled: true })).plugin.enabled, true);
  await call(endpoint, 'DELETE', undefined, 'restricted', 403);
  assert.equal((await call(endpoint + '/enabled', 'POST', { enabled: false })).plugin.enabled, false);
  assert.deepEqual(await call(endpoint, 'DELETE'), { ok: true, plugins: [] });
  await call(endpoint, 'DELETE', undefined, 'one', 404);
});

test('桌面模式不接收文件夹上传，公开模式按角色暂存和清理中文文件', async (t) => {
  const old = process.env.OWLAGENT_PUBLIC_MODE;
  t.after(() => {
    if (old === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = old;
  });
  const { call } = await fixture(t);
  process.env.OWLAGENT_PUBLIC_MODE = '0';
  await call('/uploads/begin', 'POST', {}, 'one', 404);
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  await call('/uploads/begin', 'POST', {}, 'restricted', 403);
  const { stagingId } = await call('/uploads/begin', 'POST', {});
  assert.ok(stagingId);
  const url = '/uploads/' + stagingId;
  await call(url, 'GET', undefined, 'two', 404);
  const body = Buffer.from('用来验证暂存的本地内容');
  await call(url + '/file', 'POST', body, 'one', 400);
  const upload = await call(url + '/file?rel=' + encodeURIComponent('说明/内容.txt'), 'POST', body);
  assert.deepEqual(upload, { ok: true, bytes: body.length });
  assert.deepEqual(await call(url + '/file?rel=second.txt', 'POST', Buffer.from('abc')), { ok: true, bytes: 3 });
  await call(url, 'DELETE', undefined, 'two');
  assert.deepEqual(await call(url), { ok: true, files: 2, bytes: body.length + 3 });
  assert.deepEqual(await call(url, 'DELETE'), { ok: true });
  await call(url, 'GET', undefined, 'one', 404);
});
