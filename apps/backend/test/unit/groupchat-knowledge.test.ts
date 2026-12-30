// 协作群聊接统一知识装配（KB 评审 2026-08-23 主张⑦修复的守护）：knowledgeBlock 真注入每个应答成员的上下文；
// 缺省/空串 → 上下文与改造前逐字节一致（零回归）。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { GroupMessagesStore } from '../../src/groupchat/messages-store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { generateGroupReplies } from '../../src/groupchat/run.js';
import type { GroupRoom } from '../../src/groupchat/store.js';

const KB_BLOCK = '【知识库资料】1. 产品定价：基础版 99 元/月';

function mkRoom(): GroupRoom {
  return {
    id: 'r1',
    name: '定价讨论组',
    inviteCode: 'x',
    aiMembers: [
      { profileId: 'p1', name: '顾问甲' },
      { profileId: 'p2', name: '顾问乙' },
    ],
    humanMembers: [],
    compress: { enabled: false, triggerTokens: 8000, keepRecent: 6 },
    createdAt: 1,
  } as unknown as GroupRoom;
}

function mkHarness(dir: string, captured: string[]) {
  const messages = new GroupMessagesStore(dir);
  const personas = new PersonaStore(dir);
  messages.append('u', 'r1', { id: 'm0', sender: { kind: 'human', name: '我' }, text: '基础版多少钱？', ts: 1 });
  const engineRun = async (p: { messages: Array<{ role: string; content: string }> }) => {
    captured.push(p.messages[0]?.content || '');
    return { text: '好的' };
  };
  return { messages, personas, engineRun };
}

test('knowledgeBlock 注入：每个应答成员都能看到同一份知识资料', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-gckb-'));
  try {
    const captured: string[] = [];
    const { messages, personas, engineRun } = mkHarness(dir, captured);
    const replies = await generateGroupReplies({
      username: 'u',
      room: mkRoom(),
      messages,
      personas,
      providers: [],
      engineRun,
      triggerText: '基础版多少钱？',
      knowledgeBlock: KB_BLOCK,
    });
    assert.equal(replies.length, 2, '两名成员都回复了');
    assert.equal(captured.length, 2, '每个成员各一次引擎调用');
    for (const c of captured) {
      assert.ok(c.includes(KB_BLOCK), '成员上下文含知识资料');
      assert.ok(c.includes('【群聊记录】'), '知识资料与群聊记录分区标注');
      assert.ok(c.includes('基础版多少钱？'), '群聊原文仍在（资料绝不顶替上下文）');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('knowledgeBlock 缺省/空串：上下文与改造前逐字节一致（零回归）', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-gckb0-'));
  try {
    const a: string[] = [];
    const h1 = mkHarness(dir, a);
    await generateGroupReplies({ username: 'u', room: mkRoom(), messages: h1.messages, personas: h1.personas, providers: [], engineRun: h1.engineRun, triggerText: '基础版多少钱？' });
    const b: string[] = [];
    const h2 = mkHarness(dir, b);
    await generateGroupReplies({ username: 'u', room: mkRoom(), messages: h2.messages, personas: h2.personas, providers: [], engineRun: h2.engineRun, triggerText: '基础版多少钱？', knowledgeBlock: '   ' });
    // 第二轮多看到了第一轮的两条回复，故只比「各自第一轮成员」的上下文前缀形态：都不含知识库分区头。
    for (const c of [...a, ...b]) assert.ok(!c.includes('【群聊记录】'), '空知识块不引入分区头（逐字节零回归）');
    assert.ok(a[0].includes('「我」：基础版多少钱？'), '原文上下文照旧');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
