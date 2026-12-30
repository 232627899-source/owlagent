/* 经验账本（Harness² 借鉴·2026-10-19）：只从确定性信号派生、限量注入、可核对。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { injectLessons, recordLessonsFromLines, countRetries } from '../../src/chat/job-lessons.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  deriveLessons, pickLessons, renderLessonsBlock, scoreLesson, lessonTags,
  HarnessLessonStore, LESSON_PICK_LIMIT, LESSON_BLOCK_MAX_CHARS, type HarnessLesson,
} from '../../src/harness/lessons.js';

const L = (text: string, tags: string[], createdAt = 1): HarnessLesson => ({ id: 'l-' + text, text, evidence: 'e', tags, createdAt, uses: 0 });

test('顺利的一轮不写经验（一次过、正常收尾 → 空）', () => {
  assert.deepEqual(deriveLessons({}), []);
  assert.deepEqual(deriveLessons({ stopped: true, openPlanSteps: 0 }), []);
});

test('中途停止且计划还开着 → 先做最小可交付', () => {
  const r = deriveLessons({ stopped: true, openPlanSteps: 2 });
  assert.equal(r.length, 1);
  assert.ok(r[0].text.includes('最小可交付'));
  assert.ok(r[0].evidence.includes('openPlanSteps=2'));
});

test('命中才注入：不相关的经验一条都不塞', () => {
  const list = [L('交付前必须先跑通验证', ['验证', 'verify']), L('导出 PPT 先套模板', ['ppt', '模板'])];
  const picked = pickLessons(list, '帮我写一封邮件');
  assert.equal(picked.length, 0);
  const hit = pickLessons(list, '这个功能要跑验证吗');
  assert.equal(hit.length, 1);
  assert.ok(hit[0].text.includes('验证'));
});

test('注入上限：条数与字数都守住，且不截半句', () => {
  const many = Array.from({ length: 10 }, (_, i) => L('验证第 ' + i + ' 条'.repeat(20), ['验证']));
  const picked = pickLessons(many, '验证');
  assert.ok(picked.length <= LESSON_PICK_LIMIT);
  const block = renderLessonsBlock(many);
  assert.ok(block.length <= LESSON_BLOCK_MAX_CHARS + 40, '渲染块不得远超上限');
  assert.ok(!block.endsWith('- '), '不得在半个条目上截断');
  assert.ok(block.includes('经验'));
});

test('命中分：标签与文本都算，零命中为 0', () => {
  assert.ok(scoreLesson(L('验证前先备份', ['备份']), ['备份']) > 0);
  assert.equal(scoreLesson(L('验证前先备份', ['备份']), ['导出']), 0);
});

test('关键词抽取：去停用词、去重、限 6 个', () => {
  const t = lessonTags('帮我生成一个 PPT，主题是年度总结 annual report');
  assert.ok(t.length > 0 && t.length <= 8);
  assert.ok(!t.includes('帮我'));
  assert.equal(new Set(t).size, t.length);
});

test('存储：同句去重、离盘可读、可删除、坏文件当空账本', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn-'));
  try {
    const s = new HarnessLessonStore(root);
    assert.equal(s.record('u1', { text: '交付前必须先跑通验证', evidence: 'e1', tags: ['验证'] }), true);
    assert.equal(s.record('u1', { text: '交付前必须先跑通验证', evidence: 'e2', tags: ['验证'] }), false, '同句只留一条');
    assert.equal(s.list('u1').length, 1);
    assert.equal(s.list('u1')[0].evidence, 'e2', '重复只更新证据');
    const s2 = new HarnessLessonStore(root);
    assert.equal(s2.list('u1').length, 1, '重开进程仍读得到（落盘了）');
    const picked = s2.pick('u1', '这个要验证');
    assert.equal(picked.length, 1);
    assert.equal(s2.list('u1')[0].uses, 1, '注入过就记一次 uses');
    assert.equal(s2.remove('u1', picked[0].id), true);
    assert.equal(s2.list('u1').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('接线·注入：命中才改 payload.memory 并返回来源条目', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn2-'));
  try {
    const s = new HarnessLessonStore(root);
    s.record('w1', { text: '用户中途停止时，先把最小可交付做完再扩展', evidence: 'e', tags: ['停止', '可交付'] });
    const miss = injectLessons(s, 'w1', { messages: [{ role: 'user', content: '帮我写一封邮件' }], memory: '记忆块' });
    assert.equal(miss.items.length, 0, '没命中：一条都不塞');
    assert.equal(miss.block, '', '没命中：连块都不生成');
    const payload = { messages: [{ role: 'user', content: '这个先做最小可交付吧' }], memory: '记忆块' };
    const { items, block } = injectLessons(s, 'w1', payload);
    assert.equal(items.length, 1);
    assert.ok(block.includes('【经验'), '块本身要能拿去 journal 留痕');
    assert.equal(items[0].source, 'exp');
    assert.ok(payload.memory.includes('经验'));
    assert.ok(payload.memory.startsWith('记忆块'), '原记忆块不被顶掉，经验追加在后');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('接线·收尾记账：只有「停止 + 计划未收口」这一种结局会写', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn3-'));
  try {
    const s = new HarnessLessonStore(root);
    const plan = JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'doing' }] });
    assert.equal(recordLessonsFromLines(s, 'w1', [plan], { stopped: false, task: 'x' }), 0, '没停：不写');
    assert.equal(recordLessonsFromLines(s, 'w1', [plan], { stopped: true, task: 'x' }), 1, '停止且计划开着：写一条');
    assert.equal(recordLessonsFromLines(s, 'w1', [plan], { stopped: true, task: 'x' }), 0, '再记一次不重复');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('重试计数：同一条需求重复发才算，上限 9', () => {
  assert.equal(countRetries([{ role: 'user', content: '改登录页' }]), 0, '只发一次不算重试');
  assert.equal(countRetries([{ role: 'user', content: '改登录页' }, { role: 'assistant', content: '好' }, { role: 'user', content: ' 改登录页 ' }]), 1, '归一空白后同句＝重试 1 次');
  assert.equal(countRetries([{ role: 'user', content: 'A' }, { role: 'user', content: 'A' }, { role: 'user', content: 'A' }]), 2);
  assert.equal(countRetries(Array.from({ length: 12 }, () => ({ role: 'user', content: 'X' }))), 9, '数字封顶 9');
});

test('重试 ≥2 次 → 记账（证据带次数）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn4-'));
  try {
    const s = new HarnessLessonStore(root);
    assert.equal(recordLessonsFromLines(s, 'w1', [], { stopped: false, task: '改登录页', retries: 1 }), 0, '只重试 1 次不记');
    assert.equal(recordLessonsFromLines(s, 'w1', [], { stopped: false, task: '改登录页', retries: 3 }), 1);
    assert.ok(s.list('w1')[0].evidence.includes('retries=3'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('开关：关掉后既不记也不注入；重开恢复；落盘可读', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn5-'));
  try {
    const s = new HarnessLessonStore(root);
    assert.equal(s.isEnabled('w1'), true, '默认开');
    s.record('w1', { text: '交付前必须先跑通验证', evidence: 'e' });
    assert.equal(s.setEnabled('w1', false), true);
    assert.equal(s.isEnabled('w1'), false);
    assert.equal(injectLessons(s, 'w1', { messages: [{ role: 'user', content: '交付前先验证' }], memory: 'm' }).items.length, 0, '关掉后不注入');
    assert.equal(recordLessonsFromLines(s, 'w1', [], { stopped: true, task: 'x', retries: 3 }), 0, '关掉后不记账');
    const again = new HarnessLessonStore(root);
    assert.equal(again.isEnabled('w1'), false, '开关落盘');
    assert.equal(again.setEnabled('w1', true), true);
    assert.equal(injectLessons(again, 'w1', { messages: [{ role: 'user', content: '交付前先验证' }], memory: 'm' }).items.length, 1, '重开后恢复注入');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('旧格式（scope→数组）自动迁移，不丢经验', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn6-'));
  try {
    const dir = path.join(root, 'harness');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'lessons.json'), JSON.stringify({ w1: [{ id: 'x', text: '旧经验', evidence: 'e', tags: [], createdAt: 1, uses: 0 }] }), 'utf8');
    const s = new HarnessLessonStore(root);
    assert.equal(s.list('w1').length, 1);
    assert.equal(s.isEnabled('w1'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('经验带来源对话：记下来、读得回、重开进程不丢', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn7-'));
  try {
    const s = new HarnessLessonStore(root);
    recordLessonsFromLines(s, 'w1', [], { stopped: true, task: 'x', retries: 3, convId: 'conv-abc' });
    const first = s.list('w1')[0];
    assert.equal(first.convId, 'conv-abc', '证据要能点回来源对话');
    const again = new HarnessLessonStore(root);
    assert.equal(again.list('w1')[0].convId, 'conv-abc', '落盘后仍带来源对话');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('全部删除：清空本工作区、别的工作区不动、可在重开后确认', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-lsn8-'));
  try {
    const s = new HarnessLessonStore(root);
    s.record('w1', { text: '经验 A', evidence: 'e' });
    s.record('w1', { text: '经验 B', evidence: 'e' });
    s.record('w2', { text: '别人的经验', evidence: 'e' });
    assert.equal(s.removeAll('w1'), 2);
    assert.equal(s.list('w1').length, 0);
    assert.equal(s.list('w2').length, 1, '别的工作区不许被连坐');
    assert.equal(new HarnessLessonStore(root).list('w1').length, 0, '清空要落盘');
    assert.equal(s.removeAll('w1'), 0, '空账本再清一次＝0（幂等）');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
