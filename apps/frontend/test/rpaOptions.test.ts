// 离线回归测试：utils/rpaOptions.ts（2026-09-10 从 RpaPanel.vue 拆出的固定表）——
// 四张状态中文表必须把「界面上真会出现的键」全认得（缺一档就在徽标/历史/结果头部裸奔英文，T130 踩过），
// 分类图标要有兜底，两张下拉表的键必须与引擎 success_check / on_error 对得上。
import { test } from 'node:test';
import assert from 'node:assert';
import {
  STATUS_LABEL, RUN_STATUS_LABEL, STEP_STATUS_LABEL, AUDIT_ACTION_LABEL,
  CATEGORY_ICON, catIcon, CHECK_TYPES, ON_ERROR_TYPES, PACING_OPTIONS,
  schedulePresets, NOTIFY_CHANNEL_OPTIONS, FIELD_LABELS,
} from '../src/utils/rpaOptions';
import { ICONS } from '../src/utils/icons';

test('状态表：流程六档全中文', () => {
  for (const k of ['draft', 'testing', 'review', 'published', 'disabled', 'archived']) {
    assert.ok(STATUS_LABEL[k], `流程状态 ${k} 缺中文`);
    assert.ok(!/^[a-z-]+$/.test(STATUS_LABEL[k]), `流程状态 ${k} 还是英文`);
  }
});

test('状态表：运行状态含 T130 的 stopped/timeout，且超时不并进失败', () => {
  for (const k of ['succeeded', 'failed', 'waiting', 'running', 'stopped', 'timeout']) {
    assert.ok(RUN_STATUS_LABEL[k], `运行状态 ${k} 缺中文`);
  }
  assert.equal(RUN_STATUS_LABEL.stopped, '已停止');
  assert.equal(RUN_STATUS_LABEL.timeout, '超时中断');
  assert.notEqual(RUN_STATUS_LABEL.timeout, RUN_STATUS_LABEL.failed, '超时中断不是失败，不许共用一个词');
});

test('状态表：单步八档全中文（含待核对/已核对/已跳过/已停止）', () => {
  for (const k of ['succeeded', 'failed', 'waiting', 'pending_check', 'verified', 'running', 'skipped', 'stopped']) {
    assert.ok(STEP_STATUS_LABEL[k], `步骤状态 ${k} 缺中文`);
  }
  assert.equal(STEP_STATUS_LABEL.pending_check, '待核对');
});

test('审计动作表：面板真会写进账的动作都有中文', () => {
  for (const k of ['create', 'update', 'delete', 'run', 'dry-run', 'import', 'save-template', 'archive', 'unarchive', 'instantiate', 'set-visibility']) {
    assert.ok(AUDIT_ACTION_LABEL[k], `审计动作 ${k} 缺中文`);
  }
});

test('分类图标：登记过的照表取、没登记的兜底拼图、空/undefined 也不空着', () => {
  const drawn = new Set(Object.values(ICONS));
  for (const [cat, icon] of Object.entries(CATEGORY_ICON)) {
    assert.equal(catIcon(cat), icon);
    assert.ok(drawn.has(icon) && icon !== ICONS.plugin, `「${cat}」要有自己的图标`);
  }
  assert.equal(new Set(Object.values(CATEGORY_ICON)).size, Object.keys(CATEGORY_ICON).length, '分类靠图标区分，不许重样');
  assert.equal(catIcon('控制流'), ICONS.branch);
  // 图标要用 v-html 放进页面，分类名只许拿来查表
  for (const cat of ['还没有的新分类', undefined, '', 'constructor', '<img src=x onerror=alert(1)>']) assert.equal(catIcon(cat), ICONS.plugin);
});

test('两张下拉表：键与引擎口径一一对应、文案都是中文', () => {
  assert.deepEqual(CHECK_TYPES.map((x) => x.v), ['not_empty', 'contains', 'equals', 'regex']);
  assert.deepEqual(ON_ERROR_TYPES.map((x) => x.v), ['retry', 'skip', 'abort', 'wait_human']);
  for (const x of [...CHECK_TYPES, ...ON_ERROR_TYPES]) assert.ok(x.label.length > 1 && /[一-龥]/.test(x.label));
});

test('回放节奏：三档且毫秒值恰是 0/300/1000（默认档必须在场）', () => {
  assert.deepEqual(PACING_OPTIONS.map((x) => x.ms), [0, 300, 1000]);
  assert.equal(PACING_OPTIONS.find((x) => x.ms === 300)?.label, '默认');
  for (const x of PACING_OPTIONS) assert.ok(x.desc.length > 4, '每档都要有一句人话说明');
});

test('定时预设：每条都是 5 段 cron，且带中文说明', () => {
  assert.ok(schedulePresets.length >= 4);
  for (const p of schedulePresets) {
    assert.equal(p.cron.trim().split(/\s+/).length, 5, `${p.label} 的 cron 不是 5 段`);
    assert.ok(/[一-龥]/.test(p.label));
  }
});

test('通知渠道与修复对照表：渠道去重、对照字段按表格行序且键不重复', () => {
  assert.equal(new Set(NOTIFY_CHANNEL_OPTIONS).size, NOTIFY_CHANNEL_OPTIONS.length);
  const keys = FIELD_LABELS.map((x) => x.key);
  assert.equal(new Set(keys).size, keys.length, '对照字段键重复了');
  assert.deepEqual(keys.slice(0, 4), ['kind', 'locator', 'params', 'risk'], '前四项顺序＝表格行序，别乱动');
});
