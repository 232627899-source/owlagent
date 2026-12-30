// 统一知识网关（《知识库能力升级与优化方案》阶段1·2026-08-23 开工）行为测试：
// ① 与直调 assemble 同参结果逐字节一致（收口不改行为·七路迁移零回归的命门）；
// ② 作用域分离：共享订阅按 account（人）、知识归属按 workspaceKey（角色空间）；
// ③ 无知识库/异常 → 空结果（检索绝不成单点故障）；④ channel 不参与召回（同身份同问题任何通道同候选）。
// 注：检索语料沿用模块H 门禁验证过的召回对（「退换货政策是怎样的」⇄ 退换货条目），确保真命中、不空对空。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeStore, SHARED_KB_KEY } from '../../src/knowledge/store.js';
import { pickKnowledgeForChat, sharedKeyFor } from '../../src/knowledge/assemble.js';
import { gatewayAssemble, gatewayCreateEntries, gatewayCreateEntry, gatewayReplaceEntries, gatewayWrittenOf, type GatewayWritten, type KnowledgeChannel } from '../../src/knowledge/gateway.js';
import { joinChunkDetails } from '../../src/core/strbits.js';
import { indexTextOf } from '../../src/knowledge/chunk-core.js'; // 索引正文＝标题前缀 + 正文（2026-09-21）
import { backgroundWorkCount } from '../../src/runtime/inflight.js';
import { setLocalEmbedVia } from '../../src/knowledge/embedder.js';
import { createKnowledgeRouter } from '../../src/knowledge/routes.js';
import { VEC_FILE_UNREADABLE } from '../../src/knowledge/vector-core.js';
import { KnowledgeVectorIndex } from '../../src/knowledge/vector-store.js';
import { fillDisk } from './fixtures/full-disk.js';

const QUERY = '退换货政策是怎样的';
const OWN = { title: '我的退换货备注', content: '退换货政策方面客户更在意时效与上门取件。' };
const SHARED = { title: '退换货标准', content: '退换货政策：七天无理由退换货，运费卖家承担。' };

function withStore(fn: (kb: KnowledgeStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-kbgw-'));
  return fn(new KnowledgeStore(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('网关 == 直调 assemble：同参结果逐字节一致（收口不改行为）', async () => {
  await withStore(async (kb) => {
    kb.create('alice', OWN as never);
    kb.create(SHARED_KB_KEY, SHARED as never);
    const direct = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], sharedKeyFor(kb, 'alice'));
    const viaGw = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
    assert.equal(viaGw.block, direct.block, '注入块逐字节一致');
    assert.deepEqual(viaGw.items, direct.items, '来源清单一致');
    assert.equal(viaGw.truncated, direct.truncated, '截断标记一致');
    assert.ok(viaGw.block.includes('七天无理由'), '真召回（不是空对空一致）');
  });
});

test('作用域分离：共享订阅跟 account 走、知识归属跟 workspaceKey 走', async () => {
  await withStore(async (kb) => {
    kb.create('role-sales', { title: '销售话术要点', content: '销售话术方面：第一通电话先问预算再介绍。' } as never);
    kb.create(SHARED_KB_KEY, SHARED as never);
    // account=alice（订阅共享）+ workspaceKey=role-sales（角色库）→ 共享库命中经网关并入
    const r = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'role-sales', channel: 'web' }, QUERY);
    assert.ok(r.block.includes('七天无理由'), '账号订阅的共享库经网关并入');
    // alice 退订 → 共享库即不入（订阅跟人走·与角色空间解耦）
    kb.setSharedSubscribed('alice', false);
    const r2 = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'role-sales', channel: 'web' }, QUERY);
    assert.ok(!r2.block.includes('七天无理由'), 'account 退订后共享库即不入（订阅跟人走·与角色空间解耦）');
    // 别的账号 bob 仍订阅 → 照常并入（互不影响）
    const r3 = await gatewayAssemble({ knowledge: kb }, { account: 'bob', workspaceKey: 'role-sales', channel: 'job' }, QUERY);
    assert.ok(r3.block.includes('七天无理由'), '其他账号订阅状态不受 alice 退订影响');
  });
});

test('无知识库/未命中 → 空结果（绝不成单点故障）；channel 不参与召回', async () => {
  await withStore(async (kb) => {
    kb.create('alice', OWN as never);
    const noDeps = await gatewayAssemble({}, { account: 'a', workspaceKey: 'a', channel: 'web' }, QUERY);
    assert.deepEqual(noDeps, { block: '', items: [], truncated: false }, '无知识库→空结果');
    const miss = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, '今天天气如何');
    assert.equal(miss.block, '', '未命中→空块');
    // 同身份同问题、七个通道 → 同一候选（channel 只作审计口径）
    const channels: KnowledgeChannel[] = ['web', 'api', 'groupchat', 'wechat', 'channels', 'job', 'studio'];
    const blocks = await Promise.all(
      channels.map(async (c) => (await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: c }, QUERY)).block),
    );
    for (const b of blocks) assert.equal(b, blocks[0], '任何通道同一候选集（跨入口一致性）');
    assert.ok(blocks[0].includes('上门取件'), '真命中下的跨通道一致');
  });
});

test('写入契约：按 workspaceKey 落库 + 开了向量检索自动索引（索引内容==实际落库正文）', async () => {
  await withStore(async (kb) => {
    const calls: Array<[string, string, string]> = [];
    const fakeVec = { indexEntry: async (wk: string, id: string, content: string) => { calls.push([wk, id, content]); } };
    // 未开向量检索 → 只落库、不索引
    const e1 = gatewayCreateEntry(
      { knowledge: kb, vectorIndex: fakeVec as never },
      { account: 'alice', workspaceKey: 'role-sales', channel: 'kbtask' },
      { title: '价目', content: '标准价 88 元。', tags: ['报价'], source: '测试' },
    );
    assert.ok(e1, '落库成功');
    assert.equal(e1!.title, '价目');
    assert.ok(kb.list('role-sales').entries.some((e) => e.id === e1!.id), '条目落在角色空间（workspaceKey）');
    assert.ok(!kb.list('alice').entries.some((e) => e.id === e1!.id), '不落账号键（两键分离）');
    assert.equal(calls.length, 0, '未开向量检索→不索引');
    // 开了向量检索 → 自动索引、且索引的就是实际落库正文
    kb.setVectorEnabled('role-sales', true);
    const e2 = gatewayCreateEntry(
      { knowledge: kb, vectorIndex: fakeVec as never },
      { account: 'alice', workspaceKey: 'role-sales', channel: 'chatlog' },
      { title: '售后', content: '保修三年。' },
    );
    assert.ok(e2, '第二条落库成功');
    assert.equal(calls.length, 1, '开了向量检索→自动索引一次');
    assert.equal(calls[0][0], 'role-sales', '索引按角色空间');
    assert.equal(calls[0][1], e2!.id, '索引条目 id 正确');
    // 2026-09-21 起索引正文＝【标题】\n 正文（indexTextOf·上下文化切块）：仍然只来自**已落库**的标题与正文（绝不索引没存进去的内容）
    assert.equal(calls[0][2], indexTextOf(e2!.title, e2!.content), '索引内容==实际落库的标题前缀 + 正文（绝不索引没存进去的内容）');
  });
});

test('同一任务重做后换掉自己上次写的：沿用条目号，条数多了补、少了删，索引跟着走；动过任何一条就全都不动', async () => {
  await withStore(async (kb) => {
    const vec: string[] = [];
    const fakeVec = {
      indexEntry: async (_wk: string, id: string, text: string) => { vec.push(`建 ${id} ${text}`); },
      removeEntries: async (_wk: string, ids: string[]) => { vec.push(`删 ${ids.join()}`); },
    };
    const deps = { knowledge: kb, vectorIndex: fakeVec as never };
    const scope = { account: 'alice', workspaceKey: 'role-a', channel: 'kbtask' } as const;
    const options = { batchId: '任务一', maxChars: 4 };
    const write = (content: string, written: GatewayWritten[]) => gatewayReplaceEntries(deps, scope, { title: '手册', content, tags: ['新'], source: '整理' }, written, options);
    const now = () => kb.list('role-a').entries.map((e) => [e.id, e.title, e.content]);

    kb.create('role-a', { title: '别的资料', content: '不许碰' });
    const other = now();
    const made = gatewayCreateEntries(deps, scope, { title: '手册', content: '一一一\n二二二', tags: ['旧'] }, options);
    const [a, b] = made.entries.map((e) => e.id);
    kb.setEnabled('role-a', b, false);
    kb.setVectorEnabled('role-a', true);

    const more = write('壹壹壹\n贰贰贰\n叁叁叁', gatewayWrittenOf(made.entries));
    assert.deepEqual([more.complete, more.created, more.total], [true, 1, 3]);
    assert.deepEqual(more.entries.map((e) => [e.title, e.content, e.enabled, e.tags]), [
      ['手册（第 1/3 部分）', '壹壹壹', true, ['旧']],
      ['手册（第 2/3 部分）', '贰贰贰', false, ['旧']],
      ['手册（第 3/3 部分）', '叁叁叁', true, ['新']],
    ]);
    assert.deepEqual(more.entries.slice(0, 2).map((e) => e.id), [a, b]);
    assert.equal(kb.list('role-a').entries.length, 4);
    assert.equal(joinChunkDetails(more.entries.map((e) => ({ content: e.content, separatorBefore: e.chunk!.separatorBefore }))), '壹壹壹\n贰贰贰\n叁叁叁');
    assert.equal(vec.length, 3);

    vec.length = 0;
    const c = more.entries[2].id;
    const less = write('只剩一', gatewayWrittenOf(more.entries));
    assert.deepEqual(now(), [[a, '手册', '只剩一'], ...other]);
    const indexed = [`建 ${a} ${indexTextOf('手册', '只剩一')}`, `删 ${b},${c}`];
    assert.deepEqual(vec, indexed);

    // 换完没记账、索引也没建就退出：拿着更早的指纹再来一次，认得出已经换好了，把索引补上
    vec.length = 0;
    assert.equal(write('只剩一', gatewayWrittenOf(more.entries)).complete, true);
    assert.deepEqual(now(), [[a, '手册', '只剩一'], ...other]);
    assert.deepEqual(vec, indexed);

    const written = gatewayWrittenOf(less.entries);
    kb.update('role-a', a, { title: '我改的标题' });
    const mine = now();
    assert.equal(write('又一版', written).reason, 'edited');
    assert.deepEqual(now(), mine);
    kb.remove('role-a', a);
    assert.equal(write('又一版', written).reason, 'removed');
    assert.deepEqual(now(), other);
  });
});

test('换内容时没写成盘 → 内存里也还是旧的，和盘上一致，重来一次照样能换', async () => {
  await withStore(async (kb) => {
    const deps = { knowledge: kb };
    const scope = { account: 'alice', workspaceKey: 'role-a', channel: 'kbtask' } as const;
    const { entries } = gatewayCreateEntries(deps, scope, { title: '手册', content: '旧稿' }, { batchId: '任务一' });
    const replace = () => gatewayReplaceEntries(deps, scope, { title: '手册', content: '新稿' }, gatewayWrittenOf(entries), { batchId: '任务一' });
    const real: unknown = Reflect.get(kb, 'save');
    Reflect.set(kb, 'save', () => { throw new Error('磁盘满了'); });
    assert.throws(replace, /磁盘满了/);
    assert.deepEqual(kb.list('role-a').entries.map((e) => e.content), ['旧稿']);
    Reflect.set(kb, 'save', real);
    assert.equal(replace().complete, true);
    assert.deepEqual(kb.list('role-a').entries.map((e) => [e.id, e.content]), [[entries[0].id, '新稿']]);
  });
});

test('磁盘写满时增、改、删、导入都没存成 → 内存退回和盘上一样；腾出空间后再来一次是真存，不会当成已经存过', async (t) => {
  await withStore(async (kb) => {
    const old = kb.create('alice', { title: '旧的', content: '旧正文' })!;
    const now = () => kb.list('alice').entries.map((e) => [e.title, e.content, e.supersededBy, e.enabled]);
    const before = now();
    const pack = [{ title: '导入的', content: '导入正文' }];
    const freeUp = fillDisk(t);
    for (const change of [
      () => kb.create('alice', { title: '新的', content: '新正文' }, { supersedes: old.id }),
      () => kb.update('alice', old.id, { content: '改过', enabled: false }),
      () => kb.remove('alice', old.id),
      () => kb.removeMany('alice', [old.id]),
      () => kb.importWithResolution('alice', pack),
      () => kb.setVectorEnabled('alice', true),
      () => kb.create('bob', { title: '新的', content: '新正文' }),
    ]) assert.throws(change, /ENOSPC/);
    assert.deepEqual([now(), kb.isVectorEnabled('alice'), kb.list('bob').entries.length], [before, false, 0]);
    freeUp();
    assert.deepEqual([kb.importWithResolution('alice', pack).added, kb.remove('alice', old.id)], [1, true]);
  });
});

test('写入契约：无知识库 → null（调用方按既有口径如实回报）', () => {
  const r = gatewayCreateEntry({}, { account: 'a', workspaceKey: 'a', channel: 'web' }, { title: 't', content: 'c' });
  assert.equal(r, null, '没配知识库→null');
});

test('精确引用锚点（阶段2·§10.2）：接事实仓库后来源清单带 entryId+revSeq「条目#第几版」；解绑回老形状', async () => {
  await withStore(async (kb) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-kbgw-facts-'));
    try {
      const { KnowledgeFactStore } = await import('../../src/knowledge/fact-store.js');
      const { setKnowledgeFactStore } = await import('../../src/knowledge/gateway.js');
      const facts = new KnowledgeFactStore(dir);
      kb.onFactEvent((ev) => facts.handle(ev));
      const e = kb.create('alice', OWN as never)!;
      setKnowledgeFactStore(facts);
      const r = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
      const hit = r.items.find((i) => i.ref === OWN.title);
      assert.ok(hit, '召回在');
      assert.equal(hit!.entryId, e.id, '来源带条目 id（禁止只引用标题·§6.1 规则4）');
      assert.equal(hit!.revSeq, 1, '带最新修订号（首版=1）');
      kb.update('alice', e.id, { content: '退换货政策方面：时效三天、上门取件免费。' } as never);
      const r2 = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
      assert.equal(r2.items.find((i) => i.ref === OWN.title)!.revSeq, 2, '正文改版后锚点跟到第 2 版');
      setKnowledgeFactStore(undefined); // 解绑 → 老形状（零回归）
      const r3 = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
      const hit3 = r3.items.find((i) => i.ref === OWN.title)!;
      assert.ok(hit3.entryId, '条目 id 仍在（锚点不依赖事实仓库）');
      assert.equal(hit3.revSeq, undefined, '未接事实仓库→无修订号·老形状零回归');
    } finally {
      const { setKnowledgeFactStore } = await import('../../src/knowledge/gateway.js');
      setKnowledgeFactStore(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('检索诊断（§15.1）：两路命中/最终注入/覆盖率一次带回；诊断所见==真注入所经', async () => {
  await withStore(async (kb) => {
    kb.setVectorEnabled('alice', true);
    const e = kb.create('alice', OWN as never)!;
    const { gatewayDiagnose } = await import('../../src/knowledge/gateway.js');
    const fakeVec = {
      hasVectors: async () => true,
      search: async () => [{ entryId: e.id, text: '退换货政策方面客户更在意时效（语义片段）', score: 0.9 }],
      indexedEntryIds: async () => new Set([e.id]),
    };
    const d = await gatewayDiagnose({ knowledge: kb, vectorIndex: fakeVec as never }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
    assert.equal(d.path, 'fused', '两路并行融合路径');
    assert.equal(d.semanticHits.length, 1, '语义路命中可见');
    assert.equal(d.semanticHits[0].entryId, e.id);
    assert.ok(d.keywordHits.length >= 1, '关键词路命中可见');
    assert.ok(d.injected.some((i) => i.entryId === e.id), '最终注入清单带条目锚点');
    assert.deepEqual(d.coverage, { enabledEntries: 1, indexedEntries: 1 }, '覆盖率可见（§9.2）');
    // 诊断与真注入同一条装配：injected 与 gatewayAssemble 的 items 一致
    const asm = await gatewayAssemble({ knowledge: kb, vectorIndex: fakeVec as never }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
    assert.deepEqual(d.injected.map((i) => i.ref), asm.items.map((i) => i.ref), '诊断所见==真注入所经（绝不另算一份）');
    // 无向量：keyword-only；无库：empty 报告
    const d2 = await gatewayDiagnose({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
    assert.equal(d2.path, 'keyword-only', '未接向量→关键词路');
    const d3 = await gatewayDiagnose({}, { account: 'a', workspaceKey: 'a', channel: 'web' }, 'q');
    assert.equal(d3.path, 'empty', '无知识库→空报告（不成故障点）');
  });
});

/** 存几条启动以前的知识，开着智能检索。返回的 ask 问一句，再等后台把漏建的补完。 */
function savedBeforeBoot(t: TestContext, kb: KnowledgeStore, titles: string[]) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const entries = titles.map((title) => kb.create('alice', { title, content: `${title}正文` })!);
  kb.setVectorEnabled('alice', true);
  t.mock.timers.reset();
  const ask = async (vectorIndex: unknown): Promise<void> => {
    await gatewayAssemble({ knowledge: kb, vectorIndex: vectorIndex as KnowledgeVectorIndex }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
    for (let i = 0; i < 200 && backgroundWorkCount(); i += 1) await new Promise((r) => setTimeout(r, 10));
  };
  return { entries, ask };
}

test('补建索引时向量文件被占着读不出来：一条都不重建；放开后再查，只补真正漏的那条', async (t) => {
  await withStore(async (kb) => {
    const embedded: string[] = [];
    setLocalEmbedVia(async (texts) => { embedded.push(...texts); return texts.map(() => new Float32Array([1, 0])); });
    t.after(() => setLocalEmbedVia(null));
    const { entries: [a, b], ask } = savedBeforeBoot(t, kb, ['甲', '乙', '漏的']);
    const root = path.dirname(Reflect.get(kb, 'file') as string);
    /** 不起工作线程，直接在这里算：每开一份等于重启一次。 */
    const open = (): KnowledgeVectorIndex => { const index = new KnowledgeVectorIndex(root); Reflect.set(index, 'workerBroken', true); return index; };
    for (const e of [a, b]) await open().indexEntry('alice', e.id, indexTextOf(e.title, e.content));
    embedded.length = 0;

    const index = open();
    const real = fs.readFileSync;
    const held = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).includes('knowledge-vectors')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return real(...args);
    });
    await ask(index);
    assert.deepEqual(embedded, [], '读不出来不等于没建过，不能整库重算');
    held.mock.restore();
    await ask(index);
    assert.deepEqual(embedded.filter((text) => text !== QUERY), [indexTextOf('漏的', '漏的正文')]);
  });
});

test('补建途中向量文件读不出来 → 整轮停下，下次再补；每条开建前重新看：删掉、停用、刚改过的跳过，关了智能检索就停', async (t) => {
  await withStore(async (kb) => {
    const { entries, ask } = savedBeforeBoot(t, kb, ['戊', '丁', '丙', '乙', '甲']);
    const id = Object.fromEntries(entries.map((e) => [e.title, e.id]));
    const built: string[] = [];
    let during = (_title: string): void => {};
    const vec = {
      hasVectors: async () => false,
      indexedEntryIds: async () => new Set<string>(),
      indexEntry: async (_ws: string, _id: string, text: string) => { const title = text[1]; built.push(title); during(title); },
    };
    during = () => { throw new Error(`${VEC_FILE_UNREADABLE}（正被占用）`); };
    await ask(vec);
    assert.deepEqual(built.splice(0), ['甲'], '不是这一条的毛病，别挨个去撞');

    during = (title) => {
      if (title !== '甲') return;
      kb.remove('alice', id['乙']);
      kb.setEnabled('alice', id['丙'], false);
      kb.update('alice', id['丁'], { content: '刚改的' }); // 改的时候已经在建了
    };
    await ask(vec);
    assert.deepEqual(built.splice(0), ['甲', '戊']);

    during = () => { kb.setVectorEnabled('alice', false); };
    await ask({ ...vec });
    assert.deepEqual(built, ['甲'], '关了还接着建，会把清空的索引又建出来，云端模型还在计费');
  });
});

test('整库建索引时关掉智能检索 → 后面的不再建，也不记成「算不出向量」', async () => {
  await withStore(async (kb) => {
    for (const title of ['乙', '甲']) kb.create('alice', { title, content: '正文' });
    const built: string[] = [];
    let asked = false;
    const vec = {
      embeddingInfo: () => ({ mode: 'remote', model: 'm' }),
      indexEntry: async (_ws: string, _id: string, text: string) => { built.push(text[1]); kb.setVectorEnabled('alice', false); },
      chunkCount: async () => { asked = true; return 0; },
    };
    const stack = Reflect.get(createKnowledgeRouter(kb, vec as never), 'stack') as Array<{ route?: { path: string; stack: Array<{ handle: (req: unknown, res: unknown) => void }> } }>;
    stack.find((layer) => layer.route?.path === '/vector/enable')!.route!.stack.at(-1)!.handle({}, { locals: { auth: { username: 'alice', workspaceKey: 'alice' } }, json() {} });
    for (let i = 0; i < 200 && backgroundWorkCount(); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([built, asked, backgroundWorkCount()], [['甲'], false, 0]);
  });
});

test('上次没建完索引就退出的条目：启动后第一次查这个库时补上，只查一次；停用的、启动后才存的不碰', async (t) => {
  await withStore(async (kb) => {
    const { entries: [done, missed, off], ask } = savedBeforeBoot(t, kb, ['建好的', '没建完的', '停用的']);
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
    kb.setEnabled('alice', off.id, false);
    t.mock.timers.reset();
    const fresh = kb.create('alice', { title: '刚存的', content: '刚存的正文' } as never)!;
    const built: string[] = [];
    const vec = {
      hasVectors: async () => false,
      indexedEntryIds: async () => new Set([done.id]),
      indexEntry: async (_ws: string, id: string, text: string) => { built.push(id, text); },
    };
    await ask(vec);
    assert.deepEqual(built, [missed.id, indexTextOf('没建完的', '没建完的正文')], `不该碰刚存的 ${fresh.id}：它存的时候就在建了`);
    await ask(vec);
    assert.equal(built.length, 2, '每个库每次启动只查一次');
    assert.equal(backgroundWorkCount(), 0, '补完就不算在跑');
  });
});
