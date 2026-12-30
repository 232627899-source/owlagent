/* 技能提示词的「不变式 / 领域」切分（Harness² 借鉴·2026-10-19）：写了标记才切，没写逐字节照旧。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitSkillPrompt, renderSplitSkillBody } from '../../src/skills/split.js';

test('没有两段标记 → 不切（老样子，零影响）', () => {
  assert.equal(splitSkillPrompt('就是一段普通做法：先看需求再动手'), null);
  assert.equal(splitSkillPrompt('## 不变式\n- 必须给文件'), null, '只写一段也不切');
  assert.equal(splitSkillPrompt(''), null);
});

test('两段都有 → 切成不变式与领域，顺序无关', () => {
  const a = splitSkillPrompt('# 标题\n## 不变式\n- 必须出 docx\n- 不许编数据\n## 领域\n- 这单客户是制造业');
  assert.deepEqual(a, { invariants: '- 必须出 docx\n- 不许编数据', domain: '- 这单客户是制造业' });
  const b = splitSkillPrompt('## 领域\n- 本题重点\n## 不变式\n- 永远先跑验证');
  assert.deepEqual(b, { invariants: '- 永远先跑验证', domain: '- 本题重点' });
});

test('英文标记也认；某段为空 → 不切（不造空标题）', () => {
  assert.deepEqual(splitSkillPrompt('## Invariants\n- keep format\n## Domain\n- this client'), { invariants: '- keep format', domain: '- this client' });
  assert.equal(splitSkillPrompt('## 不变式\n\n## 领域\n- 有内容'), null);
});

test('渲染成分栏行：两段各带标题、逐行缩进', () => {
  const rows = renderSplitSkillBody({ invariants: '- a\n- b', domain: '- c' });
  assert.ok(rows[0].includes('不变式'));
  assert.ok(rows.some((r) => r.includes('领域')));
  assert.ok(rows.includes('    - a') && rows.includes('    - c'));
});
