/**
 * 2026-09-24 自检 P07：出厂给角色定的做事原则（【怎么想】【怎么做】【怎么说】【长期记住】【不做】开头的重要记忆）
 * 不再混在「已知事实」里——单列「角色工作原则」一段、写明不是用户的事实资料；条目原文一字不动、一条不少。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../../src/memory/store.js';
import { PRINCIPLES_HEADING, isRolePrinciple, splitPrinciples } from '../../src/memory/principles.js';

function freshStore(): { store: MemoryStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-mem-principles-'));
  return { store: new MemoryStore(dir), dir };
}

test('认法：只认种子统一加的五种前缀；普通事实不算', () => {
  assert.equal(isRolePrinciple('【怎么想】永远交付能直接用的成品'), true);
  assert.equal(isRolePrinciple('【不做】不写空泛建议'), true);
  assert.equal(isRolePrinciple('老板姓王'), false);
  assert.equal(isRolePrinciple('【注意】这是用户自己写的'), false, '别的括号标签不是出厂原则');
  const same = [{ text: 'a' }, { text: 'b' }];
  assert.equal(splitPrinciples(same).facts, same, '没有原则：原样返回同一个数组');
});

test('注入块：原则单列一段排在事实前，原文一字不动；事实照旧在「已知事实」下', () => {
  const { store, dir } = freshStore();
  try {
    const ws = 'admin';
    store.add(ws, 'fact', '【怎么想】永远交付能直接用的成品和专家级判断，不做空泛建议。', true);
    store.add(ws, 'fact', '【怎么做】接到任务先判断方向对不对。', true);
    store.add(ws, 'fact', '老板姓王');
    const blk = store.renderBlock(ws, '做个方案');
    assert.ok(blk.includes(PRINCIPLES_HEADING), '原则单列一段');
    assert.ok(blk.includes('- 【怎么想】永远交付能直接用的成品和专家级判断，不做空泛建议。'), '原文一字不动');
    const iP = blk.indexOf(PRINCIPLES_HEADING);
    const iF = blk.indexOf('已知事实：');
    assert.ok(iP >= 0 && iF > iP, '原则在前、事实在后');
    assert.ok(blk.slice(iF).includes('- 老板姓王'), '真正的事实照旧在「已知事实」下');
    assert.ok(!blk.slice(iF).includes('【怎么想】'), '原则不再混进「已知事实」');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('只有原则、没有别的事实时：不出一个空的「已知事实」标题', () => {
  const { store, dir } = freshStore();
  try {
    store.add('admin', 'fact', '【不做】不写空泛建议。', true);
    const blk = store.renderBlock('admin', '随便');
    assert.ok(blk.includes(PRINCIPLES_HEADING));
    assert.ok(!blk.includes('已知事实：'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('用户照这个格式亲手写的规矩也在这一段：标题不说「出厂」（说成出厂，模型会当成可让路的默认）', () => {
  const { store, dir } = freshStore();
  try {
    store.add('admin', 'fact', '【不做】文档只保留目录与正文，不出现“根据资料显示”这类说辞。', true);
    const blk = store.renderBlock('admin', '做一份方案文档');
    assert.ok(blk.includes(PRINCIPLES_HEADING + '\n- 【不做】文档只保留目录与正文'), '在原则段里、原文一字不动');
    assert.ok(!PRINCIPLES_HEADING.includes('出厂'));
    assert.ok(PRINCIPLES_HEADING.startsWith('角色工作原则'), '和引擎先后表里的叫法一致（④ 长期记忆里的偏好与角色工作原则）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
