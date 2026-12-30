import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCatalog, modelFamilies, modelKey, modelProviders, orderModels, parseModelPrefs, searchModels } from '../src/components/chat/modelCatalog';

const groups = [
  { id: 'src/a', name: '第一组', type: 'openai-compatible', models: ['tt-6.1-terra', 'tt-6.2-astra', 'gem-3.8-flash', 'tt-6.2-astra'] },
  { id: 'src', name: '第二组', type: 'ollama', models: ['a/tt-6.1-terra', 'tt-6.2-astra', 'org/Gem-4-carbon', 'Gem-4'] },
];
const entries = buildCatalog(modelProviders(groups));
const search = (q: string, priority: string[] = []) => orderModels(searchModels(entries, q), priority);

test('相同服务商和型号只列一次，不同服务商、带斜杠的标识互不串选', () => {
  assert.equal(entries.length, 7);
  assert.notEqual(modelKey('src/a', 'tt-6.1-terra'), modelKey('src', 'a/tt-6.1-terra'));
  assert.deepEqual(search('tt 6.2').map(r => r.group.id), ['src/a', 'src']);
  const duplicateNames = modelProviders([groups[0], { ...groups[1], name: groups[0].name }]);
  assert.equal(new Set(duplicateNames.map(p => p.label)).size, 2);
});

test('服务商与型号可以交叉输入，兼容全角字母、大小写、空格和连字符', () => {
  for (const term of ['ＴＴ６．２  第二组', '第二组 tt-6_2', 'astra 本地', '6.2 tt 第二组']) {
    assert.deepEqual(search(term).map(r => r.key), [modelKey('src', 'tt-6.2-astra')]);
  }
  assert.equal(search('不存在').length, 0);
  assert.equal(search(' ').length, entries.length);
  assert.equal(search('４　carbon')[0].model, 'org/Gem-4-carbon');
});

test('精确型号优先，指定优先级有效，同系列新版靠前并能切回原始顺序', () => {
  const fav = modelKey('src', 'org/Gem-4-carbon');
  assert.equal(search('gem-4', [fav])[0].model, 'Gem-4');
  assert.equal(search('', [fav])[0].key, fav);
  const sorted = search('').map(r => r.model);
  assert.ok(sorted.indexOf('tt-6.2-astra') < sorted.indexOf('tt-6.1-terra'));
  assert.ok(sorted.indexOf('Gem-4') < sorted.indexOf('gem-3.8-flash'));
  assert.deepEqual(orderModels(searchModels(entries, ''), [], 'source').map(r => r.key), entries.map(r => r.key));
  assert.deepEqual(modelFamilies(entries).map(f => [f.key, f.count]), [['tt', 4], ['gem', 3]]);
});

test('异常的本地偏好不阻塞选择，历史去重且只保留最近 12 项', () => {
  for (const raw of [null, '', 'null', '[', '{}', '{"stars":true,"recent":{}}']) {
    assert.deepEqual(parseModelPrefs(raw), { stars: [], recent: [] });
  }
  const { stars, recent } = parseModelPrefs(JSON.stringify({
    stars: ['a', null, 1, '', 'a', 'b'], recent: Array.from({ length: 40 }, (_,i) => String(i)),
  }));
  assert.deepEqual(stars, ['a', 'b']);
  assert.equal(recent.length, 12);
  assert.equal(recent[11], '11');
});

test('重复提供的同一型号不挤占系列入口，超长同名服务商的序号放在前面', () => {
  const shared = { name: '名称相同而且很长的服务商', type: 'openai-compatible', models: ['org/Long-v1', 'tt-1'] };
  const data = modelProviders([{ ...shared, id: 'x' }, { ...shared, id: 'y', models: [...shared.models, 'TT-2'] }]);
  assert.match(data[0].label, /^1 · /);
  assert.match(data[1].label, /^2 · /);
  assert.deepEqual(modelFamilies(buildCatalog(data)).map(row => row.key), ['tt']);
});
