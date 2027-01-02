import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileTemplate, parse } from 'vue/compiler-sfc';
import { computed, toDisplayString } from 'vue';
import { formatUi, normalizeLocale, preferredLocale, setUiLocale, ui, uiLocale, loadingLocale, localeIssue } from '../src/i18n/ui';
import { transformUiTemplate } from '../ui-template';
import { effectiveJobCron, humanSchedule } from '../src/utils/jobSchedule';
import { unsavedNoteText } from '../src/utils/pptEditorNav';
import { conversationLabel } from '../src/utils/conversationHistory';
import { highlightParts } from '../src/utils/highlight';

test('繁体和英文词典可独立下载，快速切换以最后一次选择为准', async () => {
  try {
    const en = setUiLocale('en', false);
    assert.equal(loadingLocale.value, 'en');
    const tw1 = setUiLocale('zh-TW', false);
    const tw2 = setUiLocale('zh-TW', false);
    assert.equal(loadingLocale.value, 'zh-TW');
    assert.equal(uiLocale.value, 'zh-CN');
    await Promise.all([tw1, en, tw2]);
    assert.equal(uiLocale.value, 'zh-TW');
    assert.equal(loadingLocale.value, undefined);
    assert.equal(localeIssue.value, undefined);
    assert.equal(ui('设置'), '設定');
    assert.equal(ui('模型配置'), '模型設定');
    assert.equal(ui('在用模型'), '使用中的模型');
    assert.equal(ui('搜索对话'), '搜尋對話');
    assert.equal(ui('语音识别'), '語音辨識');
    const filename = '用户输入 {0} 设置 $&.docx';
    assert.equal(ui('下载 {0}', [filename]), '下載 ' + filename);
    assert.equal(ui('下载 {0}', [null], 'interpolation'), '下載 ');
    assert.equal(conversationLabel('新对话'), '新对话');
    assert.equal(conversationLabel(''), '新對話');
    assert.equal(ui('unknown key{1}'), 'unknown key{1}');
    await setUiLocale('en', false);
    assert.equal(ui('设置'), 'Settings');
  } finally {
    await setUiLocale('zh-CN', false);
  }
  assert.equal(ui('设置'), '设置');
});

test('繁体与英文固定词条逐项对应，不增减占位符、链接或启动脚本名称', async () => {
  const [en, traditional] = await Promise.all([import('../src/i18n/ui-text'), import('../src/i18n/ui-text-tw')]);
  const labels = traditional.default;
  const tokens = (s: string) => (s.match(/\{[a-zA-Z_$][\w$]*\}|\{\d+\}|https?:\/\/[a-zA-Z0-9_./?#=&%\-]+|(?:启动 OwlAgent|一键升级)\.cmd/g) || []).sort();
  assert.deepEqual(Object.keys(labels).sort(), Object.keys(en.default).sort());
  for (const [key, value] of Object.entries(labels)) {
    assert.ok(value.trim(), key);
    assert.deepEqual(tokens(value), tokens(key), key);
  }
});

test('繁体长任务计划预览保留时区、星期范围、原始不支持的表达式', () => {
  for (const [cron, expected] of [
    ['', '僅手動執行'], ['*/5 * * * *', '每 5 分鐘'], ['0 * * * *', '每小時整點'],
    ['15 * * * *', '每小時第 15 分'], ['5 */3 * * *', '每 3 小時（第 5 分）'],
    ['0 9 * * 1-5', '每個工作日 09:00'], ['0 9 * * 1-4', '每週一至週四 09:00'],
    ['0 9 * * 6,0', '每週末 09:00'], ['5 18 * * 7', '每週日 18:05'],
    ['7 6 15 6 *', '每年 6 月 15 日 06:07'], ['7 6 15 * *', '每月 15 日 06:07'],
    ['0 8 15 3,5 *', '0 8 15 3,5 *'],
  ]) assert.equal(humanSchedule(cron, 'zh-TW'), expected);
});

test('未命名会话的搜索与高亮跟随界面语言，已有标题与用户文本不被翻译', async () => {
  const title = computed(() => conversationLabel(''));
  const query = 'nEw cHaT';
  const matches = computed(() => title.value.toLowerCase().includes(query.toLowerCase()));
  const custom = ['新对话', 'New chat', '设置', '  <b>报价</b> & Q4  '];
  try {
    await setUiLocale('zh-CN', false);
    assert.equal(title.value, '新对话');
    assert.equal(matches.value, false);
    assert.deepEqual(highlightParts(title.value, '新对话'), [{ text: '新对话', hit: true }]);
    await setUiLocale('en', false);
    assert.equal(matches.value, true);
    assert.equal(conversationLabel(null), 'New chat');
    assert.equal(conversationLabel(undefined), 'New chat');
    assert.deepEqual(highlightParts(title.value, query), [{ text: 'New chat', hit: true }]);
    assert.deepEqual(custom.map(conversationLabel), custom);
    await setUiLocale('zh-CN', false);
    assert.equal(matches.value, false);
    assert.deepEqual(custom.map(conversationLabel), custom);
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

test('切换语言只改变计划的显示文字，保留原始频率、时间和编辑前的表达式', () => {
  const cases = [
    ['*/5 * * * *', '每 5 分钟', 'Every 5 minutes'],
    ['0 * * * *', '每小时整点', 'Every hour on the hour'],
    ['15 * * * *', '每小时第 15 分', 'Every hour at minute 15'],
    ['0 */2 * * *', '每 2 小时', 'Every 2 hours'],
    ['5 */3 * * *', '每 3 小时（第 5 分）', 'Every 3 hours at minute 5'],
    ['0 9 */3 * *', '每 3 天 09:00', 'Every 3 days at 09:00'],
    ['7 6 15 6 *', '每年 6 月 15 号 06:07', 'Every June 15 at 06:07'],
    ['7 6 15 * *', '每月 15 号 06:07', 'Day 15 of every month at 06:07'],
    ['0 8 * * *', '每天 08:00', 'Daily at 08:00'],
    ['5 18 * * 7', '每周日 18:05', 'Every Sunday at 18:05'],
    ['0 9 * * 1-5', '每个工作日 09:00', 'Weekdays at 09:00'],
    ['0 9 * * 1-4', '每周一至周四 09:00', 'Monday–Thursday at 09:00'],
    ['0 9 * * 6,0', '每周末 09:00', 'Weekends at 09:00'],
    ['0 9 * * 7,3,1,0', '每周一、周三、周日 09:00', 'Monday, Wednesday, Sunday at 09:00'],
    ['0 8 15 3,5 *', '0 8 15 3,5 *', '0 8 15 3,5 *'],
  ];
  for (const [origSchedule, chinese, english] of cases) {
    const cron = effectiveJobCron({ editing: true, schedTouched: false, origSchedule, builtCron: '0 8 * * *' });
    assert.equal(cron, origSchedule);
    assert.equal(humanSchedule(cron), chinese);
    assert.equal(humanSchedule(cron, 'en'), english);
    assert.equal(humanSchedule(cron, 'zh-CN'), chinese);
  }
  assert.equal(humanSchedule('', 'en'), 'Manual only');
});

test('语言只接受已有选择，未配置或损坏时仍为简体中文', () => {
  assert.equal(normalizeLocale('en'), 'en');
  for (const value of ['zh-TW', 'zh-Hant', 'zh-Hant-TW', 'zh_hant_HK', 'zh-HK', 'zh-MO']) assert.equal(normalizeLocale(value), 'zh-TW');
  for (const value of [undefined, null, '', 'en-US', 'constructor', {}]) assert.equal(normalizeLocale(value), 'zh-CN');
});

test('固定文案可调整参数顺序，动态值不参与翻译、正则替换或二次插值', () => {
  const labels = { '打开 {name}（{0}）': '({0}) Open {name}', 设置: 'Settings' };
  const name = '设置 $& $1 {0} <i>代码</i>';
  assert.equal(formatUi('打开 {name}（{0}）', labels, { name, 0: 8 }), '(8) Open ' + name);
  assert.equal(formatUi('第 {0} 项', labels, [0]), '第 0 项');
  assert.equal(formatUi('设置', undefined), '设置');
  assert.equal(formatUi('constructor', labels), 'constructor');
  assert.equal(formatUi('未配置 {value}', labels, {}), '未配置 {value}');
});

function transform(content: string) {
  const input = '<template>' + content + '</template>';
  const keys: string[] = [];
  const code = transformUiTemplate(input, 'fixture.vue', key => keys.push(key))?.code ?? input;
  const template = parse(code).descriptor.template!;
  const result = compileTemplate({ source: template.content, filename: 'fixture.vue', id: 'fixture' });
  assert.deepEqual(result.errors, []);
  return { code, keys };
}

test('模板只翻译可见文本、辅助属性和条件结果，保留分支、事件与表单数据', () => {
  const { code, keys } = transform(
    '<div><button title="存在 &amp; 继续" aria-label="设置" :value="\'命令\'" @click="run(\'删除\')">' +
    '{{ kind === "删除" ? "确认" : user.name }}</button>' +
    '<input placeholder="文件名" :title="name || \'未命名\'" :data-field="\'字段\'" />' +
    '<option>固定值</option><option value="保留">可见选项</option></div>',
  );
  assert.deepEqual(keys, ['存在 & 继续', '设置', '确认', '文件名', '未命名', '可见选项']);
  assert.ok(code.includes('kind === "删除" ? $ui('));
  assert.ok(code.includes('run(\'删除\')'));
  assert.ok(code.includes(':value="\'命令\'"'));
  assert.ok(code.includes('user.name'));
});

test('动态拼接只提取静态片段，保留数值加法、模板参数及原有空格', () => {
  const { code, keys } = transform(
    '<div :aria-label="' + '`删除 ${count} 个文件`' + '">{{ a + b + " 项" }} {{ "打开 " + file.name }} </div>',
  );
  assert.deepEqual(keys, ['删除 {0} 个文件', '{0} 项', '打开 {0}']);
  assert.ok(code.includes('[a + b]'));
  assert.ok(code.includes('[file.name]'));
});

test('辅助属性拼接的前置条件分支跟随语言，保留条件、名称和动态数据', () => {
  const { code, keys } = transform(
    '<button :title="(kind === \'配置\' ? \'收起\' : \'查看\') + \'模型设置 · \' + row.id" ' +
    ':aria-label="(upload ? \'重新上传 \' : \'重新读取 \') + file.name"></button>',
  );
  assert.deepEqual(keys, ['收起', '查看', '{0}模型设置 · {1}', '重新上传', '重新读取']);
  assert.ok(code.includes("kind === '配置' ? $ui("));
  assert.ok(code.includes(' + file.name'));
  assert.ok(code.includes(', row.id]'));
});

test('相邻汉字与插值整句翻译，保留 Vue 的空值和对象显示规则及动态内容', async () => {
  const { keys, code } = transform(
    '<div>{{ rows.length }}行 · {{ headings.length }}列</div>' +
    '<button>移除{{ allowed ? item.name : "" }}</button>' +
    '<span>{{ user }}<code>代码</code>{{ raw }}</span>',
  );
  assert.deepEqual(keys, ['{0}行 · {1}列', '移除{0}']);
  assert.ok(code.includes('[(rows.length), (headings.length)], "interpolation"'));
  assert.ok(code.includes('allowed ? item.name : ""'));
  assert.ok(code.includes('{{ user }}<code>代码</code>{{ raw }}'));
  const data = { name: '设置 {0} $&', nested: [false, '删除'] };
  assert.equal(ui('{0}与{1}', [null, data], 'interpolation'), '与' + toDisplayString(data));
  assert.equal(ui('{0}与{1}', [undefined, null]), 'undefined与null');
  try {
    await setUiLocale('en', false);
    assert.equal(ui('{0}行 · {1}列', [23, 19], 'interpolation'), '23 rows · 19 columns');
    assert.equal(ui('由{0}共享，型号由来源方管理。', ['设置 $& {0}'], 'interpolation').includes('设置 $& {0}'), true);
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

test('代码、原样展示区域和已有国际化调用不会再次转换', () => {
  const source = '<div><pre>用户代码</pre><code>代码</code><span translate="no">中文</span>' +
    '<span v-pre>{{ 原始 }}</span><span v-html="body"></span>{{ $ui("已有词条") }}{{ userText }}</div>';
  const { code, keys } = transform(source);
  assert.deepEqual(keys, []);
  assert.equal(code, '<template>' + source + '</template>');
});

test('多行输入和代码只翻译提示和辅助名称，正文、选项值及原样展示区保持不变', () => {
  const { code, keys } = transform(
    '<textarea aria-label="群聊消息" placeholder="输入示例">用户原文</textarea>' +
    '<textarea v-model="draft" :placeholder="edited ? \'留空＝不修改\' : hint" />' +
    '<pre title="复制代码" v-text="\'用户代码\'"></pre><option v-text="\'选项值\'"></option>' +
    '<span v-if="count > 0" translate = "no" title="示例">编辑</span>' +
    '<span title="a > b" v-pre>{{ 原始 }}</span>',
  );
  assert.deepEqual(keys, ['群聊消息', '输入示例', '留空＝不修改', '复制代码']);
  assert.ok(code.includes('>用户原文</textarea>'));
  assert.ok(code.includes('v-model="draft"'));
  assert.ok(code.includes('v-text="\'用户代码\'"'));
  assert.ok(code.includes('v-text="\'选项值\'"'));
  assert.ok(code.includes('v-pre>{{ 原始 }}</span>'));
});

test('确认条和快捷键标题的条件分支可翻译，其它组件的同名数据属性不变', () => {
  const title = '`${canSave ? "另存为" : "重新排版并另存为"}（${hotkey}）`';
  const { code, keys } = transform(
    '<CloseGuardBar :text="busy ? \'正在保存…\' : reason" :primary="canSave ? \'保存并关闭\' : \'\'" />' +
    '<Other :text="\'用户原文\'" primary="自定义" /><button :title=\'' + title + '\'></button>',
  );
  assert.deepEqual(keys, ['正在保存…', '保存并关闭', '另存为', '重新排版并另存为']);
  assert.ok(code.includes('hotkey'));
  assert.ok(code.includes(':text="\'用户原文\'" primary="自定义"'));
});

test('关闭演示文稿时区分单数、多处及无法计数的改动', async () => {
  assert.equal(unsavedNoteText(0), '有未另存的改动');
  assert.equal(unsavedNoteText(1), '有 1 处改动未另存');
  assert.equal(unsavedNoteText(7), '有 7 处改动未另存');
  try {
    await setUiLocale('en', false);
    assert.equal(unsavedNoteText(0, ui), 'Some changes have not been saved to a copy');
    assert.equal(unsavedNoteText(1, ui), 'One change has not been saved to a copy');
    assert.equal(unsavedNoteText(7, ui), '7 changes have not been saved to a copy');
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

test('繁体浏览器首访默认显示繁体，页面选择优先于系统区域', () => {
  for (const lang of ['zh-TW', 'zh-Hant', 'zh-HK', 'zh-Hant-MO']) {
    assert.equal(preferredLocale(null, lang), 'zh-TW');
    assert.equal(preferredLocale('zh-CN', lang), 'zh-CN');
    assert.equal(preferredLocale('en', lang), 'en');
  }
  for (const lang of ['zh-Hans', 'zh-CN', 'en', 'en-US', undefined]) {
    assert.equal(preferredLocale(null, lang), 'zh-CN');
    assert.equal(preferredLocale('zh-TW', lang), 'zh-TW');
  }
});
