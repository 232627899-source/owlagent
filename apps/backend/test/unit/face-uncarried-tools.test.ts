// 各面「接不住结果的工具」不再开给 AI（2026-09-18·假回执清理）：好些工具的结果要靠后端那一面去落实（存记忆、加待办、
//   存知识库、停整理任务、把方案卡推到界面、把文件交到人手里、把模型登记进列表），哪一面不落实，工具却照样开给模型，
//   模型就回「已记住 / 已加进待办 / 方案卡已发给你 / 文档已生成」而什么都没发生。名单收在 tools/face-tools.ts 一处。钉死：
//   ① 名单里每个名字都是引擎真有的工具（对着插件目录核——插件目录又由回归测试逐个对着引擎真身核；写错名字＝没关上）；
//   ② 各面名单只关「这一面接不住的」：接得住的一件不许多关（多关＝砍了本来能用的能力）；
//   ③ 定时任务、④ 群聊：真发给引擎的那份参数里带上了减法名单（群聊顺带补上插件页按角色关掉的工具——此前不认）。
//   （对外接口、外部通道两面的真发参数由 e2e-face-tools.mjs 起真引擎按面核：模型收到的工具清单里确实没有这些。）
//   2026-09-18 用户「你决定」+「外部通道也都是用户自己链接的外部通道」之后：外部通道一件不关（中止整理任务真去停）；
//   群聊的文档 / 图片 / 本地模型登记改成真交付（groupchat/deliver.ts），群聊名单只剩写回与方案卡。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allCatalogToolIds } from '../../src/tools/catalog.js';
import {
  MEMORY_TODO_TOOLS,
  KNOWLEDGE_WRITE_TOOLS,
  KB_TASK_CANCEL_TOOLS,
  PLAN_CARD_TOOLS,
  API_UNCARRIED_TOOLS,
  CHANNEL_UNCARRIED_TOOLS,
  JOB_UNCARRIED_TOOLS,
  GROUPCHAT_UNCARRIED_TOOLS,
  withUncarried,
} from '../../src/tools/face-tools.js';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { createJobExecutor, JOB_WRITE_BACK_TOOLS } from '../../src/jobs/executor.js';
import type { Job } from '../../src/jobs/store.js';
import { GroupMessagesStore } from '../../src/groupchat/messages-store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { generateGroupReplies, type EngineRunOnce } from '../../src/groupchat/run.js';
import type { GroupRoom } from '../../src/groupchat/store.js';

const tmpRoot = (tag: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `owl-face-tools-${tag}-`)));

test('减法名单①：名单里每个名字都是引擎真有的工具（写错名字＝那件工具根本没关上）', () => {
  const known = new Set(allCatalogToolIds());
  const all: Record<string, readonly string[]> = {
    MEMORY_TODO_TOOLS, KNOWLEDGE_WRITE_TOOLS, KB_TASK_CANCEL_TOOLS, PLAN_CARD_TOOLS,
    API_UNCARRIED_TOOLS, CHANNEL_UNCARRIED_TOOLS, JOB_UNCARRIED_TOOLS, GROUPCHAT_UNCARRIED_TOOLS,
  };
  for (const [name, list] of Object.entries(all)) {
    // 外部通道名单是空的（一件不关）；其余每份都得真有内容——空了就是整类工具悄悄放了回来
    if (name !== 'CHANNEL_UNCARRIED_TOOLS') assert.ok(list.length > 0, `${name} 不该是空名单`);
    for (const t of list) assert.ok(known.has(t), `${name} 里的「${t}」不是引擎工具（插件目录里没有它）`);
  }
});

test('减法名单②：各面只关这一面接不住的——接得住的一件不许多关', () => {
  const has = (list: readonly string[], t: string): boolean => list.includes(t);
  // 出文件 / 抠图 / 部署本地模型：对话、通道、定时任务、接口、群聊（2026-09-18 起）都真交付——哪一面都不许关
  const DELIVERED = ['make_document', 'transform_document', 'merge_documents', 'split_document', 'translate_pdf_keep_layout', 'send_file', 'cutout_image', 'deploy_local_model'];
  // 对外接口：写记忆 / 待办 / 知识、中止整理、方案卡接不住（不给）；文件回传与本地模型登记接得住（照给）
  for (const t of [...MEMORY_TODO_TOOLS, ...KNOWLEDGE_WRITE_TOOLS, ...KB_TASK_CANCEL_TOOLS, ...PLAN_CARD_TOOLS]) assert.ok(has(API_UNCARRIED_TOOLS, t), `对外接口不给「${t}」`);
  for (const t of DELIVERED) assert.ok(!has(API_UNCARRIED_TOOLS, t), `对外接口接得住「${t}」，不许关`);
  // 外部通道：一件不关——通道都是用户自己接的（用户 2026-09-18），网页对话里能做的这里都真做
  assert.deepEqual([...CHANNEL_UNCARRIED_TOOLS], [], '外部通道一件不关（中止整理任务也真去停）');
  // 定时任务：写记忆 / 待办四件（用户 2026-09-16 拍板只读）+ 中止整理；存知识库（2026-09-16 拍板真入库）、部署、出文件、编号方案都照给
  assert.deepEqual([...JOB_WRITE_BACK_TOOLS], [...MEMORY_TODO_TOOLS], '定时任务的写回四件与共用名单是同一份');
  assert.deepEqual([...JOB_UNCARRIED_TOOLS], [...KB_TASK_CANCEL_TOOLS], '定时任务再关的只有中止整理任务');
  for (const t of [...KNOWLEDGE_WRITE_TOOLS, ...DELIVERED, ...PLAN_CARD_TOOLS]) {
    assert.ok(!has(JOB_UNCARRIED_TOOLS, t) && !has(JOB_WRITE_BACK_TOOLS, t), `定时任务接得住「${t}」，不许关`);
  }
  // 群聊：写回（记忆 / 待办 / 知识 / 中止整理）与方案卡接不住；文件 / 图片 / 部署真交付、联网查资料照给
  for (const t of [...MEMORY_TODO_TOOLS, ...KNOWLEDGE_WRITE_TOOLS, ...KB_TASK_CANCEL_TOOLS, ...PLAN_CARD_TOOLS]) {
    assert.ok(has(GROUPCHAT_UNCARRIED_TOOLS, t), `群聊不给「${t}」`);
  }
  for (const t of [...DELIVERED, 'web_search', 'web_fetch', 'consult_models']) assert.ok(!has(GROUPCHAT_UNCARRIED_TOOLS, t), `群聊照样给「${t}」`);
  // 叠加：本角色关掉的在前、这一面接不住的在后，去重
  assert.deepEqual(withUncarried(['web_fetch', 'propose_plans'], PLAN_CARD_TOOLS), ['web_fetch', 'propose_plans'], '去重、保持先后');
  assert.deepEqual(withUncarried(undefined, KB_TASK_CANCEL_TOOLS), ['cancel_knowledge_task'], '角色没关任何工具时只剩这一面的');
});

test('减法名单③：定时任务真发给引擎的参数里带上了中止整理任务与写回四件，存知识库 / 部署 / 出文件照给', async () => {
  const root = tmpRoot('job');
  try {
    const models = new ModelStore(root, new Vault(root));
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    const sent: Array<Record<string, unknown>> = [];
    const exec = createJobExecutor(models, new MemoryStore(root), {
      runEngine: async (_py, _dir, _env, payload) => {
        sent.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);
        return { summary: '好了', fullText: '好了' };
      },
    });
    const now = Date.now();
    const job: Job = { id: 'job-face-1', name: '每日整理', schedule: '', prompt: '整理今天的资料', enabled: true, createdAt: now, updatedAt: now, runCount: 0, history: [] };
    const r = await exec('wang', job, undefined);
    assert.equal(r.error, undefined, r.error);
    const disabled = new Set((sent[0]?.disabled_tools as string[] | undefined) || []);
    for (const t of [...JOB_WRITE_BACK_TOOLS, ...JOB_UNCARRIED_TOOLS]) assert.ok(disabled.has(t), `定时任务不给「${t}」`);
    for (const t of ['add_to_knowledge', 'deploy_local_model', 'make_document', 'propose_plans']) assert.ok(!disabled.has(t), `定时任务接得住「${t}」，照给`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('减法名单④：群聊每位成员的引擎调用都带上减法名单，本角色在插件页关掉的也一并不给（此前群聊不认插件页开关）', async () => {
  const root = tmpRoot('group');
  try {
    const messages = new GroupMessagesStore(root);
    const personas = new PersonaStore(root);
    messages.append('u', 'r1', { id: 'm0', sender: { kind: 'human', name: '我' }, text: '把刚才讨论的整理成一份文档', ts: 1 });
    const room: GroupRoom = {
      id: 'r1', name: '讨论组', inviteCode: 'x', humanMembers: [], createdAt: 1, updatedAt: 1,
      aiMembers: [{ profileId: 'p1', name: '顾问甲' }, { profileId: 'p2', name: '顾问乙' }],
      compress: { enabled: false, triggerTokens: 8000, maxHistoryTokens: 4000, keepRecent: 6 },
    };
    const sent: Array<Parameters<EngineRunOnce>[0]> = [];
    await generateGroupReplies({
      username: 'u', room, messages, personas, providers: [], triggerText: '把刚才讨论的整理成一份文档',
      roleDisabledTools: ['web_fetch'],
      engineRun: async (p) => {
        sent.push(p);
        return { text: '好的' };
      },
    });
    assert.equal(sent.length, 2, '两位成员各调一次');
    for (const p of sent) {
      const disabled = new Set(p.disabled_tools || []);
      for (const t of GROUPCHAT_UNCARRIED_TOOLS) assert.ok(disabled.has(t), `群聊成员不给「${t}」`);
      assert.ok(disabled.has('web_fetch'), '本角色在插件页关掉的工具群聊里也不给');
      assert.ok(!disabled.has('web_search'), '联网查资料照给');
      assert.ok(!disabled.has('make_document') && !disabled.has('deploy_local_model'), '出文档 / 部署本地模型在群聊里真交付，照给');
      assert.ok(!p.plainText, '成员回复不走后台纯文字加工（它们要能出文件 / 部署）——只有摘要那次带');
      assert.equal(p.rpa_ws, 'u', '成员回复里的 RPA 工具只看房主自己工作区的流程（2026-09-23·缺省会落到本机管理员那份）');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('群聊快通道（2026-09-18）：路由判为轻讨论时每位成员的引擎调用都带 fastLane；缺省不带（完整功能）', async () => {
  const root = tmpRoot('group-fast');
  try {
    const messages = new GroupMessagesStore(root);
    const personas = new PersonaStore(root);
    messages.append('u', 'r1', { id: 'm0', sender: { kind: 'human', name: '我' }, text: '大家怎么看？', ts: 1 });
    const room: GroupRoom = {
      id: 'r1', name: '讨论组', inviteCode: 'x', humanMembers: [], createdAt: 1, updatedAt: 1,
      aiMembers: [{ profileId: 'p1', name: '顾问甲' }, { profileId: 'p2', name: '顾问乙' }],
      compress: { enabled: false, triggerTokens: 8000, maxHistoryTokens: 4000, keepRecent: 6 },
    };
    const run = async (fastLane?: boolean): Promise<Array<Parameters<EngineRunOnce>[0]>> => {
      const sent: Array<Parameters<EngineRunOnce>[0]> = [];
      await generateGroupReplies({
        username: 'u', room, messages, personas, providers: [], triggerText: '大家怎么看？',
        ...(fastLane === undefined ? {} : { fastLane }),
        engineRun: async (p) => {
          sent.push(p);
          return { text: '好的' };
        },
      });
      return sent;
    };
    const fast = await run(true);
    assert.equal(fast.length, 2, '两位成员各调一次');
    assert.ok(fast.every((p) => p.fastLane === true), '两位成员都走快通道');
    assert.ok(fast.every((p) => (p.disabled_tools || []).length > 0), '减法名单照带（快通道之外的那层防线不变）');
    const full = await run();
    assert.ok(full.length === 2 && full.every((p) => !p.fastLane), '缺省＝完整功能（不带标志）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
