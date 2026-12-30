// 后台自动提取的记忆不再张冠李戴（2026-09-27 本机自检 F-02：提取模型没填时效时被当成长期，从别的对话里「推断」出的
//   「用户称呼为测试昵称甲（从偏好文档文件名推断）」灌进了每个角色的每一轮）。钉死（真记忆库、临时目录）：
//   ① 没标时效的、正文是推断口吻的 → 按一事一议记，只在记下它的那次对话里生效；推断出来的不标重要；
//   ② 模型标明长期的 → 照旧跨对话（能力不减）；
//   ③ 别的对话里再提到那件事（话题）照样想得起来——一事一议不是删掉；
//   ④ 没有会话键（绑不到那次对话）的调用原样不动。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../../src/memory/store.js';
import { applyExtractedCandidates, conservativeCandidate } from '../../src/chat/delivery.js';

test('推断口吻 / 没标时效 → 一事一议且推断的不标重要；标明长期的照旧', () => {
  const inferred = conservativeCandidate({ kind: 'fact', text: '用户称呼为测试昵称甲（从偏好文档文件名推断）', important: true, category: 'project' }, true);
  assert.equal(inferred.validity, 'situational');
  assert.equal(inferred.important, false);
  const bare = conservativeCandidate({ kind: 'preference', text: '汇报喜欢简洁的一页纸', important: true }, true);
  assert.equal(bare.validity, 'situational', '没标时效＝分不清 → 一事一议');
  assert.equal(bare.important, true, '不是推断的，重要度照旧');
  const durable = conservativeCandidate({ kind: 'fact', text: '用户的公司主营水产饲料', validity: 'durable' }, true);
  assert.equal(durable.validity, 'durable', '模型标明长期的照旧');
  const guessedDurable = conservativeCandidate({ kind: 'fact', text: '用户应该是公司老板', validity: 'durable', important: true }, true);
  assert.equal(guessedDurable.validity, 'situational', '推断出来的就算标了长期也只在那次对话里');
  assert.deepEqual(conservativeCandidate({ kind: 'fact', text: '用户可能是测试昵称甲' }, false), { kind: 'fact', text: '用户可能是测试昵称甲', important: false }, '没有会话键：只去掉重要，不绑时效');
});

test('真落库：别的对话里放不进推断 / 没标时效的；本对话里照用；标明长期的到处都在；提到那件事照样想得起来', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-auto-mem-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'u';
    const added = await applyExtractedCandidates(store, ws, [
      { kind: 'fact', text: '用户称呼为测试昵称甲（从偏好文档文件名推断）', important: true, category: 'project' },
      { kind: 'fact', text: '用户的公司主营水产饲料', validity: 'durable' },
      { kind: 'fact', text: '示例客户这单报价按含税价', topic: '示例报价单' },
    ], 'conv:A');
    assert.equal(added, 3);
    const inA = store.renderBlock(ws, '随便聊聊', { scopeId: 'conv:A' });
    assert.match(inA, /测试昵称甲/, '记下它的那次对话里照用');
    assert.match(inA, /主营水产饲料/);
    const inB = store.renderBlock(ws, '随便聊聊', { scopeId: 'conv:B' });
    assert.doesNotMatch(inB, /测试昵称甲/, '别的对话里不灌推断出来的「事实」');
    assert.doesNotMatch(inB, /含税价/, '一事一议不跨事');
    assert.match(inB, /主营水产饲料/, '标明长期的照旧跨对话');
    const mentioned = store.renderBlock(ws, '示例报价单那边怎么样了', { scopeId: 'conv:B' });
    assert.match(mentioned, /含税价/, '别的对话里再提到那件事照样想得起来');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
