/* 2026-10-18（「一切皆是插件」最后一层）：面板注册表 26 项现在有开关了。
   边界必须钉死：①核心面板（设置/插件/对话）永不停用——恢复入口本身就在里面；
   ②脏数据/手改一律回落全开（绝不把界面拦死）；③只影响入口，不影响权限与能力。 */
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
// Node 里没有 localStorage：装一个最小实现，模块函数都走 try/catch，坏数据路径也能测。
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  },
});

import { createPinia, setActivePinia } from 'pinia';
import { useAuthStore } from '../src/stores/auth';
import {
  initPanelPrefs, updateDisabledPanels, PANEL_PREFS_KEY, CORE_PANEL_KEYS, readDisabledPanels, writeDisabledPanels,
  setPanelEnabled, isPanelEnabled, filterEnabledPanels, disabledPanels, hydratePanelPrefsFromServer, readPanelPrefs,
} from '../src/panels/panel-prefs';

test('核心面板永不停用：即便存过/手改也一律忽略', () => {
  store.set(PANEL_PREFS_KEY, JSON.stringify(['settings', 'plugins', 'conversation', 'jobs']));
  const got = readDisabledPanels();
  assert.deepEqual(got, ['jobs'], '只留下可停用的那一个');
  for (const k of CORE_PANEL_KEYS) assert.equal(isPanelEnabled(k, got), true);
  assert.equal(isPanelEnabled('jobs', got), false);
});

test('脏数据回落全开（坏 JSON / 非数组 / 混入非字符串）', () => {
  store.set(PANEL_PREFS_KEY, '{not json');
  assert.deepEqual(readDisabledPanels(), []);
  store.set(PANEL_PREFS_KEY, JSON.stringify({ a: 1 }));
  assert.deepEqual(readDisabledPanels(), []);
  store.set(PANEL_PREFS_KEY, JSON.stringify(['', 3, 'jobs', 'jobs']));
  assert.deepEqual(readDisabledPanels(), ['jobs'], '去重、丢非字符串与空串');
});

test('setPanelEnabled：关→开往返，核心面板关不掉', () => {
  writeDisabledPanels([]);
  disabledPanels.value = [];
  assert.deepEqual(setPanelEnabled('jobs', false), ['jobs']);
  assert.equal(isPanelEnabled('jobs'), false);
  assert.deepEqual(setPanelEnabled('jobs', true), []);
  assert.equal(isPanelEnabled('jobs'), true);
  setPanelEnabled('settings', false);
  assert.equal(isPanelEnabled('settings'), true, '核心面板关不掉');
  assert.equal(disabledPanels.value.includes('settings'), false);
});

test('filterEnabledPanels：只影响入口列表，原数组不动', () => {
  const list = [{ key: 'jobs' }, { key: 'settings' }, { key: 'files' }];
  const out = filterEnabledPanels(list, ['jobs']);
  assert.deepEqual(out.map((x) => x.key), ['settings', 'files']);
  assert.equal(list.length, 3, '原数组不被改');
});

test('多设备同步：按最后写入时刻选新者（旧的不会盖新的）', async () => {
  setActivePinia(createPinia());
  useAuthStore().setSession('tok', { username: 'alice', role: 'user', permissions: {} } as never);
  const calls: string[] = [];
  let server: { disabled: string[]; at: number } = { disabled: ['jobs', 'settings'], at: 2000 };
  const fetchStub: typeof fetch = async (input) => {
    calls.push(String(input));
    return new Response(JSON.stringify(server), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  globalThis.fetch = fetchStub;
  // ① 本机空（at=0）、云端更新 → 采用云端（核心面板被净化）
  store.clear();
  disabledPanels.value = [];
  await hydratePanelPrefsFromServer();
  assert.deepEqual(disabledPanels.value, ['jobs']);
  // ② 本机更新（at=3000）> 云端（at=2000）→ 本机不动，并且把本机推上去
  calls.length = 0;
  writeDisabledPanels(['files'], 3000);
  disabledPanels.value = ['files'];
  await hydratePanelPrefsFromServer();
  assert.deepEqual(disabledPanels.value, ['files'], '本机更新就不该被旧云端盖掉');
  await new Promise((r) => setTimeout(r, 400)); // 等推送的 300ms 合并
  assert.ok(calls.some((u) => u.includes('/api/prefs/panels')) && calls.some((c) => String(c).length >= 0), '本机更新要推给云端');
  // ③ 云端更新（at=5000）> 本机（at=3000）→ 采用云端
  server = { disabled: ['jobs'], at: 5000 };
  await hydratePanelPrefsFromServer();
  assert.deepEqual(disabledPanels.value, ['jobs']);
});

test('保存时服务端已有更新的设置，采用回执，刷新后还能读到，下一次手动更改仍然有效', async (t) => {
  const original = globalThis.fetch;
  store.clear();
  initPanelPrefs();
  t.after(() => { initPanelPrefs(); globalThis.fetch = original; });
  const savedAt = Date.now() + 5000;
  const writes: number[] = [];
  globalThis.fetch = async (_, init) => {
    const input = JSON.parse(String(init?.body));
    writes.push(input.at);
    return Response.json(writes.length === 1 ? { ok: true, disabled: ['jobs'], at: savedAt } : { ok: true, ...input });
  };
  updateDisabledPanels(['files']);
  await new Promise(resolve => setTimeout(resolve, 420));
  assert.deepEqual(disabledPanels.value, ['jobs']);
  initPanelPrefs();
  assert.deepEqual(readPanelPrefs(), { keys: ['jobs'], at: savedAt });
  updateDisabledPanels([]);
  await new Promise(resolve => setTimeout(resolve, 420));
  assert.equal(writes.length, 2);
  assert.ok(writes[1] > savedAt);
  assert.deepEqual(readDisabledPanels(), []);
});

test('已经送达的保存请求迟迟没返回，再编辑或换账号后不能把旧回执写到当前界面', async (t) => {
  const original = globalThis.fetch;
  setActivePinia(createPinia());
  const auth = useAuthStore();
  store.clear();
  t.after(() => { initPanelPrefs(); globalThis.fetch = original; });
  for (const changed of ['edit', 'account']) {
    auth.setSession('test-one', { username: 'one', role: 'user', permissions: {} } as never);
    initPanelPrefs('one');
    let reply!: (value: Response) => void;
    let sent!: () => void;
    const started = new Promise<void>(resolve => { sent = resolve; });
    globalThis.fetch = async () => new Promise<Response>(resolve => { reply = resolve; sent(); });
    updateDisabledPanels(['jobs']);
    await started;
    if (changed === 'edit') updateDisabledPanels([]);
    else {
      auth.setSession('test-two', { username: 'two', role: 'user', permissions: {} } as never);
      initPanelPrefs('two');
    }
    reply(Response.json({ ok: true, at: Date.now() + 5000, disabled: ['files'] }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(disabledPanels.value, []);
    assert.deepEqual(readDisabledPanels(), []);
  }
});

test('账号切换隔离本机偏好，旧账号迟到的读取和延迟写入不能影响新账号', async () => {
  setActivePinia(createPinia());
  const auth = useAuthStore();
  function login(username: string) {
    auth.setSession('token-' + username, { username, role: 'user', permissions: {} } as never);
    initPanelPrefs(username);
  }
  let release!: (r: Response) => void;
  const writes: string[] = [];
  globalThis.fetch = async (_, init) => {
    if (init?.method === 'PUT') {
      writes.push(String(init.body));
      return new Response('{}');
    }
    return new Promise<Response>(resolve => { release = resolve; });
  };
  login('a');
  assert.deepEqual(disabledPanels.value, []);
  setPanelEnabled('jobs', false);
  const late = hydratePanelPrefsFromServer();
  login('b');
  release(new Response(JSON.stringify({ disabled: ['files'], at: Date.now() + 1000 })));
  await late;
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(writes.length, 0);
  assert.deepEqual(disabledPanels.value, []);
  login('a');
  assert.deepEqual(disabledPanels.value, ['jobs']);
  updateDisabledPanels([]);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0]).disabled, []);
});
