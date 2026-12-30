/* 2026-10-18：面板开关的云端副本——换台电脑「我收起过哪些面板」还在。
   边界：核心三面板服务端也一律拒收（与前端同一道线）；脏数据净化；全开＝不留条目（文件不膨胀）；按工作区隔离。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PanelPrefsStore, CORE_PANEL_KEYS } from '../../src/prefs/panel-prefs.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'owl-panelprefs-'));

test('存取往返；核心面板即使存过也拒收', () => {
  const dir = tmp();
  try {
    const store = new PanelPrefsStore(dir);
    const got = store.set('u', ['jobs', 'settings', 'plugins', 'conversation', 'files']);
    assert.deepEqual(got.disabled, ['jobs', 'files']);
    assert.ok(got.at > 0, '写入必须带时刻（多设备选新者用）');
    assert.deepEqual(store.get('u'), ['jobs', 'files']);
    for (const k of CORE_PANEL_KEYS) assert.equal(store.get('u').includes(k), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('脏数据净化：非数组/非字符串/空串/重复', () => {
  const dir = tmp();
  try {
    const store = new PanelPrefsStore(dir);
    assert.deepEqual(store.set('u', 'not-array').disabled, []);
    assert.deepEqual(store.set('u', ['', '  ', 3, null, 'jobs', 'jobs']).disabled, ['jobs']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('全开＝不留条目（文件不膨胀）；按工作区隔离；新实例读得回', () => {
  const dir = tmp();
  try {
    const store = new PanelPrefsStore(dir);
    store.set('a', ['jobs']);
    store.set('b', ['files']);
    assert.deepEqual(new PanelPrefsStore(dir).get('a'), ['jobs']);
    assert.deepEqual(new PanelPrefsStore(dir).get('b'), ['files']);
    store.set('a', []);
    assert.deepEqual(store.get('a'), []);
    assert.equal(new PanelPrefsStore(dir).get('b').length, 1, '别人的条目一字不动');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('多设备：写入时刻可指定；旧格式（纯数组）按 at=0 读，升级零丢失', () => {
  const dir = tmp();
  try {
    const store = new PanelPrefsStore(dir);
    store.set('u', ['jobs'], 12345);
    assert.deepEqual(store.snapshot('u'), { disabled: ['jobs'], at: 12345 });
    fs.writeFileSync(path.join(dir, 'panel-prefs.json'), JSON.stringify({ users: { u: ['files'] } }), 'utf8');
    assert.deepEqual(store.snapshot('u'), { disabled: ['files'], at: 0 }, '旧格式照样读得出来（at=0 会被云端新值盖掉，符合预期）');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
