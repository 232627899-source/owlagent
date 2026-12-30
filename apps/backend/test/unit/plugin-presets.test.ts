/* 2026-10-18（阶段③第一刀）：插件预设＝名字 + 一组「关掉的能力单元」。
   本闸钉住边界：内置两条（全开/精简）不可删改；用户预设按工作区隔离、名字与数量有上限；
   只认 TOOL_CATALOG 里真实存在的单元 id（脏 id 丢掉）；应用＝写进当前角色的减法名单（可随时切回全开）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PresetStore, BUILTIN_PRESETS } from '../../src/plugins/presets.js';
import { TOOL_CATALOG } from '../../src/tools/catalog.js';
import { ToolSettingsStore } from '../../src/tools/store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'owl-presets-'));

test('内置两条：全开＝一个不关；精简＝关掉全部高危单元', () => {
  const dir = tmp();
  try {
    const store = new PresetStore(dir);
    const list = store.list('u');
    assert.deepEqual(list.map((p) => p.id), ['builtin:all', 'builtin:lean']);
    assert.deepEqual(list[0].disabledUnits, []);
    const high = TOOL_CATALOG.filter((u) => u.risk === 'high').map((u) => u.id);
    assert.deepEqual(list[1].disabledUnits.slice().sort(), high.slice().sort(), '精简＝全部高危');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('新建：名字必填、重名拒绝、脏 id 丢弃、去重', () => {
  const dir = tmp();
  try {
    const store = new PresetStore(dir);
    assert.match(store.create('u', { name: '  ' }).error || '', /起个名字/);
    const a = store.create('u', { name: '写作', disabledUnits: ['doc_make', 'not_exist', 'doc_make', 42] });
    assert.ok(a.preset);
    assert.deepEqual(a.preset!.disabledUnits, ['doc_make']);
    assert.match(store.create('u', { name: '写作' }).error || '', /同名/);
    assert.match(store.create('u', { name: '全开（默认）' }).error || '', /同名/, '内置名字也占坑');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('预设重版：模型两段齐全才记；缺一段就不带（只管工具）', () => {
  const dir = tmp();
  try {
    const store = new PresetStore(dir);
    const ok = store.create('u', { name: '带模型', model: { providerId: 'p1', model: 'm1' } });
    assert.deepEqual(ok.preset!.model, { providerId: 'p1', model: 'm1' });
    const half = store.create('u', { name: '半段', model: { providerId: 'p1' } });
    assert.equal(half.preset!.model, undefined, '只有服务商没有模型 → 不带');
    const junk = store.create('u', { name: '脏值', model: { providerId: 3, model: null } });
    assert.equal(junk.preset!.model, undefined);
    assert.equal(BUILTIN_PRESETS.every((b) => !b.model), true, '内置两条只管工具，不绑模型');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('按工作区隔离：别人的预设看不见，也拿不到', () => {
  const dir = tmp();
  try {
    const store = new PresetStore(dir);
    const made = store.create('u-a', { name: 'A 的组合' });
    assert.ok(made.preset);
    assert.equal(store.list('u-b').length, 2, 'B 只看到两条内置');
    assert.equal(store.get('u-b', made.preset!.id), null);
    assert.ok(store.get('u-a', made.preset!.id));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('删除：内置不可删；自己的删得掉；删不存在报错', () => {
  const dir = tmp();
  try {
    const store = new PresetStore(dir);
    assert.match(store.remove('u', 'builtin:lean').error || '', /内置/);
    const made = store.create('u', { name: '可删' });
    assert.equal(store.remove('u', made.preset!.id).removed, true);
    assert.match(store.remove('u', made.preset!.id).error || '', /不存在/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('落盘可复用：新实例读得回同一条预设', () => {
  const dir = tmp();
  try {
    const made = new PresetStore(dir).create('u', { name: '持久化', disabledUnits: ['doc_make'] });
    const again = new PresetStore(dir).get('u', made.preset!.id);
    assert.ok(again);
    assert.deepEqual(again!.disabledUnits, ['doc_make']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('应用预设＝写进当前角色的减法名单（再应用全开即恢复）', () => {
  const dir = tmp();
  try {
    const presets = new PresetStore(dir);
    const tools = new ToolSettingsStore(dir);
    const lean = presets.get('u', 'builtin:lean')!;
    const disabled = tools.setDisabledUnits('u', lean.disabledUnits);
    assert.deepEqual(disabled.slice().sort(), lean.disabledUnits.slice().sort());
    const all = presets.get('u', 'builtin:all')!;
    assert.deepEqual(tools.setDisabledUnits('u', all.disabledUnits), [], '切回全开＝一个不关');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
