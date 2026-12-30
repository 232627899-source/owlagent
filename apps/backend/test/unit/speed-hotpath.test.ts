// 首响加速①②（《智能体系统首响加速升级优化方案》主张③⑧属实·2026-08-24 评审落地）行为测试：
// ① 会话库「内存先行、落盘合并防抖」：写后读立刻见新值（不等盘）、防抖窗内合并落盘、flushNow 强落、数据完好；
// ② 技能库 mtime+size 缓存：文件没变不重解析（同一对象引用）、外部改文件立刻感知、写后读免重解析。
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ConversationStore, type StoredConversation } from '../../src/chat/conversations.js';
import { SkillsStore } from '../../src/skills/store.js';

const mk = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-speed-'));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
};

test('会话写盘合并延后：写后读立即可见（内存先行），flushNow 后盘上一字不差', () => {
  const { dir, done } = mk();
  try {
    const st = new ConversationStore(dir);
    const conv: StoredConversation = { id: 'c1', title: '首条', updatedAt: Date.now(), messages: [{ role: 'user', content: '你好', at: 1 }] };
    st.upsert('u', conv);
    // ① 写后读立刻见（内存先行·绝不因防抖丢读）
    assert.equal(st.list('u')[0]?.title, '首条', '写后读立刻可见（缓存即真值）');
    assert.equal(st.titleOf('u', 'c1'), '首条');
    // ② 防抖窗内可能尚未落盘，但 flushNow 必须强落且内容完好
    st.flushNow();
    // 「盘上一字不差」按重启后的真实读法验：新开一个实例从盘上读回（X-04 起对话库按会话分片，不再是单文件）
    assert.equal(new ConversationStore(dir).titleOf('u', 'c1'), '首条', 'flushNow 后盘上一字不差（新开实例读回）');
    // ③ 连续写合并：三次 upsert 只留最新（窗口合并·数据不丢不重）
    st.upsert('u', { ...conv, title: '第二版' });
    st.upsert('u', { ...conv, title: '第三版' });
    assert.equal(st.titleOf('u', 'c1'), '第三版', '窗口内最新值立即可读');
    st.flushNow();
    const back = new ConversationStore(dir);
    assert.equal(back.titleOf('u', 'c1'), '第三版', '合并落盘留下最新版');
    assert.equal(back.list('u').length, 1, '绝不因合并重复落条');
  } finally {
    done();
  }
});

test('会话防抖落盘：窗口后自动落（不等手动 flush）', async () => {
  const { dir, done } = mk();
  try {
    const st = new ConversationStore(dir);
    st.upsert('u', { id: 'c9', title: '自动落盘验证', updatedAt: Date.now(), messages: [] } as never);
    await new Promise((r) => setTimeout(r, 700)); // 过防抖窗（400ms）
    assert.equal(new ConversationStore(dir).titleOf('u', 'c9'), '自动落盘验证', '防抖窗后自动落盘（无需手动 flush·新开实例读回）');
  } finally {
    done();
  }
});

test('技能库 mtime+size 缓存：文件没变不重解析（缓存对象同一）、外部改动立刻感知、写后免重解析', () => {
  const { dir, done } = mk();
  try {
    const st = new SkillsStore(dir);
    st.create('u', { name: '技能甲', prompt: '做事方法甲。' } as never);
    const cacheOf = () => (st as unknown as { cache: { data: unknown; mtimeMs: number; size: number } | null }).cache;
    const d1 = cacheOf()?.data;
    assert.ok(d1, '首次写后缓存已建立');
    st.list('u'); // 第二次读
    assert.equal(cacheOf()?.data, d1, '文件没变 → 缓存命中（同一数据对象·零重复解析）');
    // 外部改文件（mtime/size 变）→ 立刻感知、绝不拿旧缓存
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'skills.json'), 'utf8')) as { users: Record<string, { list: unknown[] }> };
    raw.users.u.list.push({ id: 'x', name: '外部加的', prompt: '外部写入。', enabled: true });
    fs.writeFileSync(path.join(dir, 'skills.json'), JSON.stringify(raw), 'utf8');
    const c = st.list('u');
    assert.ok(c.skills.some((s) => s.name === '外部加的'), '外部改动立刻感知（缓存不失真）');
    assert.notEqual(cacheOf()?.data, d1, '外部改动后缓存已换（不是旧对象）');
  } finally {
    done();
  }
});
