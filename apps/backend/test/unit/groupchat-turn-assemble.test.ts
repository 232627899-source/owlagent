// 群聊补齐三件（2026-09-16 用户拍板）：已启用技能 + 品牌风格 + 按模型窗口的全局预算仲裁——与网页对话 / 外部通道 / 定时任务同口径。
//   全部行为级：真技能库 / 真记忆库装配，generateGroupReplies 的引擎替身截下每位成员真正发出的调用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { GroupMessagesStore } from '../../src/groupchat/messages-store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { SkillsStore } from '../../src/skills/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { generateGroupReplies, type EngineRunOnce } from '../../src/groupchat/run.js';
import { assembleGroupTurn } from '../../src/groupchat/assemble.js';
import { contextBudgetFor, DEFAULT_CONTEXT_BUDGET_CHARS } from '../../src/context/budget.js';
import type { GroupRoom } from '../../src/groupchat/store.js';

function mkRoom(): GroupRoom {
  return {
    id: 'r1',
    name: '报价讨论组',
    inviteCode: 'x',
    aiMembers: [
      { profileId: 'p1', name: '顾问甲' },
      { profileId: 'p2', name: '顾问乙' },
    ],
    humanMembers: [],
    compress: { enabled: false, triggerTokens: 8000, maxHistoryTokens: 4000, keepRecent: 6 },
    createdAt: 1,
    updatedAt: 1,
  };
}

type Sent = Parameters<EngineRunOnce>[0];

test('群聊补齐①：技能块与品牌风格随每位应答成员的引擎调用下发；不给就不带这两个字段（逐字节零回归）', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-gcctx-'));
  try {
    const messages = new GroupMessagesStore(dir);
    const personas = new PersonaStore(dir);
    messages.append('u', 'r1', { id: 'm0', sender: { kind: 'human', name: '我' }, text: '帮我做一份报价单', ts: 1 });
    const sent: Sent[] = [];
    const engineRun: EngineRunOnce = async (p) => {
      sent.push(p);
      return { text: '好的' };
    };
    const brandStyle = { enabled: true, tone: '专业克制' };
    await generateGroupReplies({ username: 'u', room: mkRoom(), messages, personas, providers: [], engineRun, triggerText: '帮我做一份报价单', skillsBlock: '【技能】报价单先确认数量与交期', brandStyle });
    assert.equal(sent.length, 2, '两位成员各调一次');
    for (const p of sent) {
      assert.equal(p.skills, '【技能】报价单先确认数量与交期', '每位成员都带上本轮召回的技能');
      assert.deepEqual(p.brandStyle, brandStyle, '每位成员都带上品牌风格');
    }

    const plain: Sent[] = [];
    await generateGroupReplies({ username: 'u', room: mkRoom(), messages, personas, providers: [], engineRun: async (p) => { plain.push(p); return { text: '好的' }; }, triggerText: '随便聊聊' });
    for (const p of plain) {
      assert.ok(!('skills' in p) && !('brandStyle' in p), '没有技能 / 品牌风格时调用里压根不出现这两个字段');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('群聊补齐②：真技能库按用户这条消息召回技能、真记忆库取品牌风格；没有技能库 / 记忆库就回空，绝不挡回复', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-gcasm-'));
  try {
    const skills = new SkillsStore(dir);
    skills.create('ws', { name: '报价单工作流', prompt: '先确认数量与交期，再给阶梯价。', triggers: '报价单', enabled: true });
    const memory = new MemoryStore(dir);
    memory.setBrandStyle('ws', { enabled: true });

    const got = await assembleGroupTurn({ skills, memory }, { account: 'u', workspaceKey: 'ws' }, '帮我做一份报价单', 0, ['你是顾问'], '【知识库资料】基础版 99 元/月');
    assert.ok(got.skillsBlock.includes('报价单工作流'), '触发词命中的技能进了本轮技能块');
    assert.equal(got.brandStyle?.enabled, true, '品牌风格开着就随调用下发');
    assert.equal(got.knowledgeBlock, '【知识库资料】基础版 99 元/月', '没超预算时知识块原样');

    const none = await assembleGroupTurn({}, { account: 'u', workspaceKey: 'ws' }, '帮我做一份报价单', 0, [], '');
    assert.deepEqual(none, { knowledgeBlock: '', skillsBlock: '', brandStyle: null }, '没有技能库 / 记忆库：技能为空、品牌不下发');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('群聊补齐③：技能 + 知识超出预算时按档让位——知识先被裁并如实标注、技能整段保住；换大窗口模型预算跟着放宽、同一份资料一字不裁', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-gcbudget-'));
  try {
    const skills = new SkillsStore(dir);
    const longPrompt = '先确认数量、规格与交期，再按阶梯价出报价单。'.repeat(150); // 约 3300 字：在单条技能与技能注入的上限之内
    skills.create('ws', { name: '报价单工作流', prompt: longPrompt, triggers: '报价单', enabled: true });
    const persona = '你是报价顾问。'.repeat(20);
    const hugeKnowledge = '【知识库资料】' + '料'.repeat(DEFAULT_CONTEXT_BUDGET_CHARS + 50_000); // 窗口未知时的总预算（地板值）装不下
    const who = { account: 'u', workspaceKey: 'ws' };

    const small = await assembleGroupTurn({ skills }, who, '帮我做一份报价单', 0, [persona], hugeKnowledge);
    assert.ok(small.skillsBlock.includes(longPrompt), '技能排在知识前面：整段原样保住');
    assert.ok(small.knowledgeBlock.length < hugeKnowledge.length, '超预算的知识块被裁短');
    assert.ok(small.knowledgeBlock.endsWith('（内容因上下文预算已截断）'), '裁过的地方如实标注');
    assert.ok(persona.length + small.skillsBlock.length + small.knowledgeBlock.length <= DEFAULT_CONTEXT_BUDGET_CHARS, '人设 + 技能 + 知识合计不超过总预算');

    assert.ok(contextBudgetFor(1_000_000) > persona.length + small.skillsBlock.length + hugeKnowledge.length, '前提：百万窗口模型的预算装得下这份资料');
    const wide = await assembleGroupTurn({ skills }, who, '帮我做一份报价单', 1_000_000, [persona], hugeKnowledge);
    assert.equal(wide.knowledgeBlock, hugeKnowledge, '换成大窗口模型：同一份资料一字不裁');
    assert.equal(wide.skillsBlock, small.skillsBlock, '技能块与窗口大小无关、照旧整段带上');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
