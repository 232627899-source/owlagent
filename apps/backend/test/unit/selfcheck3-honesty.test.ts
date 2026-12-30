// 第三份自检方案（2026-09-24）·模型看到的说明只说真话（后端半）：
//   ① 知识库中途检索：语义路试了却失败、悄悄退成纯关键词时，检索汇总如实记下（引擎回执据此写一句），召回照常；
//   ② 能力总览：向量模型没指定＝用内置本地向量模型（原先写「未指定」，模型以为只有关键词检索）。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { type KnowledgeRetrievalNote } from '../../src/knowledge/assemble.js';
import { gatewayAssemble } from '../../src/knowledge/gateway.js';
import { buildSystemModules } from '../../src/plugins/capability-catalog.js';

const QUERY = '退换货政策是怎样的';

function withStore(fn: (kb: KnowledgeStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-sc3-'));
  return fn(new KnowledgeStore(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('语义检索抛错 → 检索汇总记「试了、失败、没用上」，关键词照常召回', async () => {
  await withStore(async (kb) => {
    kb.create('alice', { title: '退换货标准', content: '退换货政策：七天无理由退换货，运费卖家承担。' } as never);
    kb.setVectorEnabled('alice', true);
    const failing = {
      hasVectors: async () => true,
      search: async () => {
        throw new Error('embedding 404 model not found');
      },
    };
    const note: KnowledgeRetrievalNote = { tried: false, used: false };
    const r = await gatewayAssemble({ knowledge: kb, vectorIndex: failing as never }, { account: 'alice', workspaceKey: 'alice', channel: 'job' }, QUERY, note);
    assert.ok(r.block.includes('七天无理由'), '关键词路照常召回（降级不丢资料）');
    assert.equal(note.tried, true, '开了向量、真去试了语义路');
    assert.equal(note.used, false);
    assert.ok(note.error && /404/.test(note.error), '失败原因记下（只在后端，回给引擎的只有 failed 一个布尔）');
  });
});

test('没开向量 / 不传汇总：一字不变', async () => {
  await withStore(async (kb) => {
    kb.create('alice', { title: '退换货标准', content: '退换货政策：七天无理由退换货，运费卖家承担。' } as never);
    const note: KnowledgeRetrievalNote = { tried: false, used: false };
    const a = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'job' }, QUERY, note);
    const b = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'job' }, QUERY);
    assert.equal(a.block, b.block, '传不传汇总，注入块逐字节一致');
    assert.deepEqual(note, { tried: false, used: false }, '没开向量：没试语义路、也没有失败');
  });
});

test('能力总览：向量模型没指定＝内置本地向量模型；指定了照旧写型号', () => {
  const find = (mods: ReturnType<typeof buildSystemModules>) =>
    mods.flatMap((c) => c.modules).find((m) => m.id === 'model.embedding');
  const none = find(buildSystemModules({ models: { roles: {} } }));
  assert.ok(none?.state?.includes('内置本地向量模型'), `没指定时如实说用内置本地的：${none?.state}`);
  assert.ok(!none?.state?.includes('未指定'), '不再说「未指定」');
  const set = find(buildSystemModules({ models: { roles: { embedding: { providerId: 'p1', model: 'text-embedding-v3' } }, providers: [{ id: 'p1', name: '某云' }] } }));
  assert.equal(set?.state, '当前：某云 · text-embedding-v3');
});
