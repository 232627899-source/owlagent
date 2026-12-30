// 离线回归测试：utils/rpaTplVars.ts（2026-09-10 从 RpaPanel.vue 拆出的模板预览与变量校验）——
// kind → 模块目录中文名（含 plugin.call 按 tool 认）、预览顶部风险摘要、list 型变量拆项、
// 网址清单逐项校验（语法/协议/重复/疑似内网，一律点名第几项）。这一关只提醒不拦，所以更要逐条钉住。
import { test } from 'node:test';
import assert from 'node:assert';
import {
  kindLabelIn, tplRiskSummaryOf, tplListItems, tplListIsUrls, isIntranetHost, tplListIssues,
} from '../src/utils/rpaTplVars';

const GROUPS = [
  { modules: [{ kind: 'browser.open', label: '打开网页', desc: '在内置浏览器里打开一个网址' }] },
  { modules: [
    { kind: 'plugin.call', label: '生成文档', desc: '出一份 Word', tool: 'make_document' },
    { kind: 'plugin.call', label: '发消息', desc: '发到外部通道', tool: 'send_message' },
  ] },
];

test('kind 查中文名：普通 kind 直接命中', () => {
  assert.deepEqual(kindLabelIn(GROUPS, 'browser.open'), { label: '打开网页', desc: '在内置浏览器里打开一个网址' });
});

test('kind 查中文名：plugin.call 必须按 tool 认，认错工具就是认错能力', () => {
  assert.equal(kindLabelIn(GROUPS, 'plugin.call', 'send_message').label, '发消息');
  assert.equal(kindLabelIn(GROUPS, 'plugin.call', 'make_document').label, '生成文档');
  assert.equal(kindLabelIn(GROUPS, 'plugin.call').label, 'plugin.call', '不给 tool 就认不出，如实回退原文');
});

test('kind 查中文名：查不到如实回退原文，绝不空着', () => {
  assert.deepEqual(kindLabelIn(GROUPS, '未来.新能力'), { label: '未来.新能力', desc: '' });
  assert.deepEqual(kindLabelIn([], 'browser.open'), { label: 'browser.open', desc: '' });
});

test('风险摘要：三段都在场；没有就正面说「不访问/不生成/不调用」', () => {
  assert.equal(tplRiskSummaryOf(null), '');
  assert.equal(tplRiskSummaryOf(undefined), '');
  assert.equal(
    tplRiskSummaryOf({ steps: [], domains: [], artifacts: [], uses_model: false }),
    '不访问外部站点 · 不生成文件产物 · 不调用 AI 模型',
  );
  const s = tplRiskSummaryOf({ steps: [], domains: ['a.com', 'b.cn'], artifacts: ['Word 文档'], uses_model: true });
  assert.match(s, /将访问站点：a\.com、b\.cn/);
  assert.match(s, /会生成：Word 文档/);
  assert.match(s, /会调用 AI 模型/);
});

test('list 拆项：换行/中英文逗号都算分隔，空项与首尾空格一律去掉', () => {
  assert.deepEqual(tplListItems(' a , b\nc，d '), ['a', 'b', 'c', 'd']);
  assert.deepEqual(tplListItems(''), []);
  assert.deepEqual(tplListItems('  ,  \n , '), []);
});

test('是不是网址型变量：名字或说明命中就算（不区分大小写）', () => {
  assert.equal(tplListIsUrls('urls'), true);
  assert.equal(tplListIsUrls('URL_LIST'), true);
  assert.equal(tplListIsUrls('目标网址'), true);
  assert.equal(tplListIsUrls('清单', { desc: '每行一个链接' }), true);
  assert.equal(tplListIsUrls('关键词'), false);
});

test('疑似内网：回环/私网三段/链路本地/没有点的裸主机名/.local 全算', () => {
  for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.1.1', '172.16.0.1', '172.31.255.1', '169.254.1.1', 'nas.local', 'intranet']) {
    assert.equal(isIntranetHost(h), true, `${h} 应判为疑似内网`);
  }
  for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '11.0.0.1']) {
    assert.equal(isIntranetHost(h), false, `${h} 不该判为内网`);
  }
});

test('网址清单校验：非网址型变量与空清单一律不报', () => {
  assert.deepEqual(tplListIssues('关键词', 'a,b'), []);
  assert.deepEqual(tplListIssues('urls', ''), []);
});

test('网址清单校验：坏语法/坏协议/重复/内网各自点名第几项', () => {
  const issues = tplListIssues('urls', [
    'https://ok.com',
    '不是网址',
    'ftp://x.com',
    'https://ok.com',
    'http://192.168.0.9/a',
  ].join('\n'));
  assert.ok(issues.some((s) => /第 2 项不是合法网址/.test(s)));
  assert.ok(issues.some((s) => /第 3 项协议必须是 http\/https（现在是 ftp）/.test(s)));
  assert.ok(issues.some((s) => /第 4 项与第 1 项重复/.test(s)));
  assert.ok(issues.some((s) => /第 5 项疑似内网地址（192\.168\.0\.9）/.test(s)));
  // 只看「以第 N 项开头」的那条——「第 4 项与第 1 项重复」是指回来的，不算第 1 项自己有问题
  assert.equal(issues.filter((s) => s.startsWith('第 1 项')).length, 0, '第一项本身干净，不该被牵连');
});

test('网址清单校验：全干净就一条都不报（只提醒不拦，别乱刷红字）', () => {
  assert.deepEqual(tplListIssues('urls', 'https://a.com\nhttps://b.com/x?y=1'), []);
});
