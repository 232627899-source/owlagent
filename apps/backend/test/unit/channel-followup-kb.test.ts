/**
 * 外部通道 / 协作群聊·短句追问带上一句查知识库（2026-09-25）。
 * 网页对话 2026-09-21 起就把「那 PT 呢」「总部在哪」这类短追问连同上一句一起去查知识库；外部通道（企微 / 钉钉 / 飞书 / 个人微信 / 网页代发）
 * 与协作群聊此前只拿当轮这一句去查——通道里追问比网页还常见。通道这边真跑公共回复核心 generateGatewayReply（真通道记录 + 真知识库 + 真模型配置），
 * 在「查完知识库、还没调模型」那一步叫停，看知识库实际收到的问题、实际拿回的条目；群聊这边直接喂房间记录给 groupKbQuery。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateGatewayReply, type GatewayReplyStores } from '../../src/channels/gateway-reply.js';
import { groupKbQuery } from '../../src/groupchat/assemble.js';
import type { GroupMessage } from '../../src/groupchat/messages-store.js';
import { ChannelMessagesStore } from '../../src/channels/messages-store.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { Vault } from '../../src/core/vault.js';

const STOP = '测试到此为止（查完知识库，不调模型）';

type Seen = { query: string; titles: string[] };

/** 知识库查完之后的第一步就是取角色设定——在这里叫停，绝不真调模型。 */
class StopAfterKnowledge extends PersonaStore {
  override activePrompt(): string {
    throw new Error(STOP);
  }
}

function rig(): { stores: GatewayReplyStores; messages: ChannelMessagesStore; seen: Seen[]; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-chan-followup-'));
  const kb = new KnowledgeStore(dir);
  kb.create('wk', { title: '星槐集团简介', content: '星槐集团成立于 1998 年，总部位于示例市。主营学习用品和教材。这里的名称与地址均为虚构。' });
  kb.create('wk', { title: '云帆公司简介', content: '云帆公司成立于 2001 年，总部地址在样例市文具街。主营办公文具与图书。这里的名称与地址均为虚构。' });
  const seen: Seen[] = [];
  // 只旁听「按问题找资料」那一处：记下问题与拿回的条目标题，其余方法原样转给真知识库
  const knowledge = new Proxy(kb, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (k !== 'retrieveForChat' || typeof v !== 'function') return typeof v === 'function' ? v.bind(t) : v;
      return (user: string, query: string, limit?: number) => {
        const out = (v as KnowledgeStore['retrieveForChat']).call(t, user, query, limit);
        seen.push({ query, titles: out.results.map((x) => x.title) });
        return out;
      };
    },
  });
  const models = new ModelStore(dir, new Vault(dir));
  models.upsertProvider('wk', { type: 'openai-compatible', name: '测试服务商', baseURL: 'https://llm.invalid/v1', models: ['test-chat'], apiKey: 'KEY-TEST' });
  const messages = new ChannelMessagesStore(dir);
  const stores: GatewayReplyStores = { modelStore: models, memory: new MemoryStore(dir), knowledge, personas: new StopAfterKnowledge(dir), messages };
  return { stores, messages, seen, dir };
}

function said(messages: ChannelMessagesStore, direction: 'in' | 'out', text: string, fromName?: string): void {
  messages.append('wk', 'ch', { id: `${direction}-${text}-${fromName || ''}`, direction, text, ts: Date.now(), ...(fromName ? { fromName } : {}) });
}

test('通道·同一个人的短追问：「总部在哪」连同这位客户的上一句「星槐集团哪一年成立」一起查，拿回的第一条就是星槐', async () => {
  const { stores, messages, seen, dir } = rig();
  try {
    said(messages, 'in', '星槐集团哪一年成立', '客户甲');
    said(messages, 'out', '1998 年成立。');
    said(messages, 'in', '总部在哪', '客户甲'); // 各网关都是先落当轮这条、再生成回复
    const r = await generateGatewayReply(stores, 'wk', 'ch', '总部在哪', '场景');
    assert.match(r.error || '', new RegExp(STOP), '在查完知识库那一步叫停（没有调模型）');
    assert.equal(seen.length, 1, '知识库只查了一次');
    assert.equal(seen[0]!.query, '星槐集团哪一年成立 总部在哪', '查知识库用的是「上一句 + 这一句」');
    assert.equal(seen[0]!.titles[0], '星槐集团简介', '拿回的第一条是星槐（光凭「总部在哪」四个字，这个库一条都找不到）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('通道·自带主语的新问题不拼上一句：「云帆总部地址」原样去查，拿回的第一条是云帆', async () => {
  const { stores, messages, seen, dir } = rig();
  try {
    said(messages, 'in', '星槐集团哪一年成立', '客户甲');
    said(messages, 'out', '1998 年成立。');
    said(messages, 'in', '云帆总部地址', '客户甲');
    await generateGatewayReply(stores, 'wk', 'ch', '云帆总部地址', '场景');
    assert.equal(seen[0]?.query, '云帆总部地址', '换了话题、自己说清了主语：原样检索');
    assert.equal(seen[0]?.titles[0], '云帆公司简介');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('通道·多人共用一个机器人：乙的短追问绝不拼上甲说过的话（不串台、不泄露）', async () => {
  const { stores, messages, seen, dir } = rig();
  try {
    said(messages, 'in', '星槐集团哪一年成立', '客户甲');
    said(messages, 'out', '1998 年成立。');
    said(messages, 'in', '总部在哪', '客户乙');
    await generateGatewayReply(stores, 'wk', 'ch', '总部在哪', '场景');
    assert.equal(seen[0]?.query, '总部在哪', '乙此前什么都没问过：原样检索，甲的话一个字都不带');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('通道·当轮带了多张图（后面跟着「[图片]」卡）：仍按原话找到当轮那条，拼的是真正的上一句', async () => {
  const { stores, messages, seen, dir } = rig();
  try {
    said(messages, 'in', '星槐集团哪一年成立', '客户甲');
    said(messages, 'out', '1998 年成立。');
    said(messages, 'in', '总部在哪', '客户甲');
    said(messages, 'in', '[图片]', '客户甲'); // 多图消息第 2 张起各落一张图片卡
    said(messages, 'in', '[图片]', '客户甲');
    await generateGatewayReply(stores, 'wk', 'ch', '总部在哪', '场景');
    assert.equal(seen[0]?.query, '星槐集团哪一年成立 总部在哪');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('群聊·短追问只带这位发言人自己的上一句：别人（其他人、AI 成员）说的一句都不拼；自带主语的新问题原样', () => {
  const line = (kind: 'human' | 'ai', name: string, text: string): Pick<GroupMessage, 'sender' | 'text'> => ({ sender: { kind, name }, text });
  const room = [
    line('human', '用户', '星槐集团哪一年成立'),
    line('ai', '销售助理', '1998 年成立。'),
    line('human', '小李', '云帆的灭火药剂怎么起作用'),
    line('ai', '技术顾问', '靠全氟己酮吸热。'),
  ];
  assert.equal(groupKbQuery([...room, line('human', '用户', '总部在哪')], '用户', '总部在哪'), '星槐集团哪一年成立 总部在哪', '用户的上一句是问星槐（中间小李插了一句也不影响）');
  assert.equal(groupKbQuery([...room, line('human', '小李', '总部在哪')], '小李', '总部在哪'), '云帆的灭火药剂怎么起作用 总部在哪', '小李的上一句是问云帆');
  assert.equal(groupKbQuery([...room, line('human', '小张', '总部在哪')], '小张', '总部在哪'), '总部在哪', '小张此前没说过话：谁的话都不拼');
  assert.equal(groupKbQuery([...room, line('human', '用户', '云帆总部地址')], '用户', '云帆总部地址'), '云帆总部地址', '自己说清了主语：原样');
  assert.equal(groupKbQuery([line('ai', '用户', '我是同名的 AI 成员说的'), line('human', '用户', '总部在哪')], '用户', '总部在哪'), '总部在哪', '同名的 AI 成员说的不算这个人说的');
});
