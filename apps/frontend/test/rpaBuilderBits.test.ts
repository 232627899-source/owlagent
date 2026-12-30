// 离线回归测试：utils/rpaBuilderBits.ts（2026-09-10 从 RpaPanel.vue 拆出的编排器纯小件）——
// 表单值归一、路径字段判定、参数胶囊、步骤禁用判定、小地图色块、循环缩进、表单必填分区、模块库搜索。
// 这几件都是「同一份判据被好几处共用」，所以逐条真调函数钉住，改坏一处三处一起红。
import { test } from 'node:test';
import assert from 'node:assert';
import {
  coerceVal, isPathField, stepTagTip, isDisabled, mmKindClass, mmBlockClass,
  loopDepthAt, schemaProps, filterModules,
} from '../src/utils/rpaBuilderBits';

test('值归一：数字原样、布尔存串、对象/数组存 JSON 串、空值成空串', () => {
  assert.equal(coerceVal(42), 42);
  assert.equal(coerceVal(0), 0, '0 是有效数字，绝不能被当成空');
  assert.equal(coerceVal(true), 'true');
  assert.equal(coerceVal(false), 'false');
  assert.equal(coerceVal(null), '');
  assert.equal(coerceVal(undefined), '');
  assert.equal(coerceVal({ a: 1 }), '{"a":1}');
  assert.equal(coerceVal(['x', 'y']), '["x","y"]');
  assert.equal(coerceVal('原样'), '原样');
});

test('路径字段：常见英文键整词命中、含路径字样命中、无关键名不命中', () => {
  for (const k of ['path', 'PATH', 'source', 'dest', 'source_path', 'file', 'folder', 'dir', 'output_path']) {
    assert.equal(isPathField(k), true, `${k} 应判为路径字段`);
  }
  assert.equal(isPathField('输出路径'), true);
  assert.equal(isPathField('目标目录'), true);
  assert.equal(isPathField('保存文件夹'), true);
  assert.equal(isPathField('filepath'), true, '整词不中但含 path');
  assert.equal(isPathField('text'), false);
  assert.equal(isPathField('url'), false);
});

test('参数胶囊：最多摘 3 个、每个值截 30 字；没参数就回显 kind', () => {
  const tip = stepTagTip({ kind: 'browser.open', params: { a: '1', b: '2', c: '3', d: '4' } });
  assert.equal(tip.split('　').length, 3);
  assert.match(tip, /^a=1/);
  assert.equal(stepTagTip({ kind: 'wait.for' }), 'wait.for');
  assert.equal(stepTagTip({ kind: 'wait.for', params: {} }), 'wait.for');
  assert.equal(stepTagTip({}), '');
  const long = stepTagTip({ kind: 'x', params: { t: 'あ'.repeat(80) } });
  assert.equal(long, 't=' + 'あ'.repeat(30));
});

test('禁用判定：只有字符串 true 才算禁用（空串/缺键都不算）', () => {
  assert.equal(isDisabled({ values: { __disabled: 'true' } }), true);
  assert.equal(isDisabled({ values: { __disabled: '' } }), false);
  assert.equal(isDisabled({ values: {} }), false);
});

test('小地图分类：六档各自归位，认不出的归 other', () => {
  assert.equal(mmKindClass('browser.click'), 'browser');
  assert.equal(mmKindClass('wait.for'), 'wait');
  assert.equal(mmKindClass('assert.text'), 'wait');
  assert.equal(mmKindClass('loop.forEach'), 'logic');
  assert.equal(mmKindClass('condition.if'), 'logic');
  assert.equal(mmKindClass('subprocess.call'), 'logic');
  assert.equal(mmKindClass('ai.generate'), 'ai');
  assert.equal(mmKindClass('approval.request'), 'human');
  assert.equal(mmKindClass('input.request'), 'human');
  assert.equal(mmKindClass('file.write'), 'other');
});

test('小地图色块：高危描红边、禁用变淡、kind 前缀类名同时在场', () => {
  assert.deepEqual(mmBlockClass({ kind: 'browser.click', risk: 'high', values: {} }),
    { high: true, off: false, 'k-browser': true });
  assert.deepEqual(mmBlockClass({ kind: 'ai.generate', risk: 'irreversible', values: { __disabled: 'true' } }),
    { high: true, off: true, 'k-ai': true });
  assert.deepEqual(mmBlockClass({ kind: 'file.write', risk: 'low', values: {} }),
    { high: false, off: false, 'k-other': true });
});

test('循环缩进：数它前面有几个 loop.forEach（自己那一步不算）', () => {
  const steps = [{ kind: 'loop.forEach' }, { kind: 'browser.click' }, { kind: 'loop.forEach' }, { kind: 'file.write' }];
  assert.equal(loopDepthAt(steps, 0), 0);
  assert.equal(loopDepthAt(steps, 1), 1);
  assert.equal(loopDepthAt(steps, 2), 1, '自己就是循环，但缩进只数它前面的');
  assert.equal(loopDepthAt(steps, 3), 2);
  assert.equal(loopDepthAt([], 0), 0);
});

test('表单分区：必填平铺与「更多参数」互补，两边加起来正好是全部', () => {
  const mod = {
    argsSchema: {
      properties: { title: { type: 'string' }, body: { type: 'string' }, tone: { type: 'string' } },
      required: ['title'],
    },
  };
  assert.deepEqual(schemaProps(mod, true).map(([k]) => k), ['title']);
  assert.deepEqual(schemaProps(mod, false).map(([k]) => k), ['body', 'tone']);
  assert.deepEqual(schemaProps(null, true), []);
  assert.deepEqual(schemaProps({}, false), []);
  const noReq = { argsSchema: { properties: { a: {}, b: {} } } };
  assert.equal(schemaProps(noReq, true).length, 0);
  assert.equal(schemaProps(noReq, false).length, 2, '没声明必填时全部归「更多参数」');
});

test('模块库搜索：名字/说明/工具名/kind 四处任一命中；空词不过滤', () => {
  const g = { modules: [
    { label: '打开网页', desc: '内置浏览器', kind: 'browser.open' },
    { label: '生成文档', desc: '出一份 Word', kind: 'plugin.call', tool: 'make_document' },
    { label: '写文件', desc: '落盘', kind: 'file.write' },
  ] };
  assert.equal(filterModules(g, '').length, 3);
  assert.equal(filterModules(g, '   ').length, 3, '纯空白等同不过滤');
  assert.deepEqual(filterModules(g, '网页').map((m) => m.kind), ['browser.open']);
  assert.deepEqual(filterModules(g, '浏览器').map((m) => m.kind), ['browser.open'], '说明命中也算');
  assert.deepEqual(filterModules(g, 'MAKE_DOC').map((m) => m.label), ['生成文档'], '工具名不区分大小写');
  assert.deepEqual(filterModules(g, 'file.').map((m) => m.label), ['写文件'], 'kind 命中也算');
  assert.equal(filterModules(g, '没有这个').length, 0);
});
