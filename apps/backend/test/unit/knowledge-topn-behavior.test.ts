/**
 * C16 · 知识注入条数随窗口自适应——**行为级**（真 KnowledgeStore、真检索、真数注入块里的条目）。
 *
 * 光有 knowledgeTopN 的纯函数断言证明不了这条链真的通了：条数是由三个地方共同决定的——
 * 单库那个 LIMIT、聚合那个 TOP、以及**聚合时每库先取几条**。少放开最后一个，
 * 候选池上限就是「每库 4 条 ×(库数+1)」，TOP 放到 24 也只能拿回 8 条，
 * 多库/共享库用户（最需要放开的那批）拿不到任何增益。这里逐条数出来。
 *
 * 零回归也在这里钉死：不传窗口 ＝ 与改动前逐字节一致（单库 4 条 / 聚合 6 条）。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeStore, SHARED_KB_KEY } from '../../src/knowledge/store.js';
import { pickKnowledgeForChat, sharedKeyFor } from '../../src/knowledge/assemble.js';
import { gatewayAssemble, gatewayDiagnose } from '../../src/knowledge/gateway.js';

const QUERY = '退换货政策是怎样的';

/** 注入块里真正列了几条（每条一行、以「n. 标题…」起头·与 fmtKnowledgeItem 同形；本文件的语料不含换行）。 */
function countItems(block: string): number {
  return (block.match(/^\d+\. /gm) || []).length;
}

function withStore(fn: (kb: KnowledgeStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-kbtopn-'));
  return fn(new KnowledgeStore(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** 往某个库里塞 n 条都能被 QUERY 命中的条目（标题各异，避免指纹去重把它们合并掉）。 */
function seed(kb: KnowledgeStore, key: string, n: number, tag: string): void {
  for (let i = 0; i < n; i++) {
    kb.create(key, {
      title: `${tag}退换货条目${i}`,
      content: `退换货政策第 ${i} 条（${tag}）：七天无理由退换货，运费与时效各有约定，编号 ${tag}-${i}。`,
    } as never);
  }
}

test('先按全库得分选取摘要，同分保持原顺序，长文保留分散的命中段落', async () => {
  await withStore(async (kb) => {
    const query = '售后政策';
    // 最早写入的高分文档排在原始列表末尾，提前截取列表就会漏掉它。
    const [manual, ...others] = kb.createBatch('alice', [
      {
        title: query, tags: [query], source: '售后手册',
        content: ['受理凭证', '上门时间', '保修期限', '配件范围']
          .map(part => '甲'.repeat(600) + '\n售后政策：' + part + '。').join('\n'),
      },
      ...Array.from({ length: 22 }, (_, i) => ({ title: '说明' + i, content: '售后政策条款' + i })),
    ]);
    const ties = others.reverse();
    const all = kb.retrieveForChat('alice', query, 99).results;
    assert.deepStrictEqual(all.map(r => r.id), [manual.id, ...ties.slice(0, 19).map(e => e.id)]);
    const first = all[0];
    assert.ok(first.score > all[1].score);
    assert.equal(first.source, manual.source);
    assert.match(first.snippet, /受理凭证/);
    assert.deepStrictEqual(first.extra?.map(s => s.match(/政策：([^。]+)/)?.[1]), ['上门时间', '保修期限', '配件范围']);
    assert.equal(all[1].snippet, ties[0].content);
    for (const limit of [0, 1, 4, 20]) {
      assert.deepStrictEqual(kb.retrieveForChat('alice', query, limit).results, all.slice(0, Math.max(1, limit)));
    }
    kb.setEnabled('alice', manual.id, false);
    assert.deepStrictEqual(kb.retrieveForChat('alice', query, 2).results, all.slice(1, 3));
  });
});

test('C16 单库：不传窗口＝现状 4 条（逐字节零回归）；1M 窗口 → 16 条', async () => {
  await withStore(async (kb) => {
    seed(kb, 'alice', 30, 'A');
    const now = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY);
    assert.equal(countItems(now.block), 4, '不传窗口必须与改动前一模一样（4 条）');
    assert.equal(now.items.length, 4, '来源清单与注入块同一次结果——数块里的行与数清单必须一致（否则说明这个数法本身不准）');
    assert.equal(now.truncated, true, '库里还有更多相关条目 → 如实标截断');

    const small = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], undefined, undefined, 128000);
    assert.equal(countItems(small.block), 4, '128k 小窗：绝不比现状召回更少（地板不许破）');

    const big = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], undefined, undefined, 1000000);
    assert.equal(countItems(big.block), 16, '1M 大窗：放到 16 条');
    assert.equal(big.items.length, 16, '来源清单与注入块同一次结果、条数一致');
    // 大窗那份必须**包含**小窗那份（排序稳定 → 只多不换），否则「放开」就变成了「换一批」。
    for (const it of now.items) {
      assert.ok(big.items.some((b) => b.ref === it.ref), `放开后不许把原本会注入的「${it.ref}」挤掉`);
    }
  });
});

test('C16 聚合（多库/共享库）：不传窗口＝现状 6 条；1M 窗口 → 24 条', async () => {
  await withStore(async (kb) => {
    seed(kb, 'alice', 30, 'A');
    seed(kb, SHARED_KB_KEY, 30, 'S');
    const shared = sharedKeyFor(kb, 'alice');
    assert.ok(shared, '共享库非空且默认订阅 → 走聚合路径（不是单库快速路径）');

    const now = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], shared);
    assert.equal(countItems(now.block), 6, '聚合路径不传窗口＝现状 6 条');

    const small = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], shared, undefined, 200000);
    assert.equal(countItems(small.block), 6, '200k：现值（多数模型走这一档，零回归）');

    const big = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], shared, undefined, 1000000);
    assert.equal(countItems(big.block), 24, '1M 聚合：24 条——只放开 TOP 不放开「每库先取几条」的话，这里只会拿回 8 条');
  });
});

test('C16 网关透传：scope.ctxWindow 一路走到装配（不传＝零回归）', async () => {
  await withStore(async (kb) => {
    seed(kb, 'alice', 30, 'A');
    kb.setSharedSubscribed('alice', false);
    const base = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
    assert.equal(countItems(base.block), 4, '入口不传窗口 → 逐字节现状');
    const big = await gatewayAssemble({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web', ctxWindow: 1000000 }, QUERY);
    assert.equal(countItems(big.block), 16, '窗口经 KnowledgeScope 透到装配');
    // 直调与经网关必须给出同一结果（网关只收口、不改行为——这条契约在加了参数之后仍然成立）。
    const direct = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], undefined, undefined, 1000000);
    assert.equal(big.block, direct.block, '网关 == 直调，逐字节一致');
  });
});

test('C16 诊断面跟着真注入走：窗口放开后，诊断收集的条数不少于真注入的条数', async () => {
  // gateway.ts 的契约写着「诊断所见＝真注入所经（绝不另算一份）」。真注入放到 16 条、
  // 诊断还按 6 条收集的话，诊断面就开始说假话——可信诊断本身也是一项既有能力，不许被这次放开削掉。
  await withStore(async (kb) => {
    seed(kb, 'alice', 30, 'A');
    kb.setSharedSubscribed('alice', false);
    const diag = await gatewayDiagnose({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web', ctxWindow: 1000000 }, QUERY);
    assert.equal(diag.injected.length, 16, '1M 窗口下真注入 16 条');
    assert.ok(
      diag.keywordHits.length >= diag.injected.length,
      `诊断只收集到 ${diag.keywordHits.length} 条、真注入却有 ${diag.injected.length} 条——诊断面在说假话`,
    );
    // 不传窗口时两边都回到现值（零回归）。
    const base = await gatewayDiagnose({ knowledge: kb }, { account: 'alice', workspaceKey: 'alice', channel: 'web' }, QUERY);
    assert.equal(base.injected.length, 4);
    assert.ok(base.keywordHits.length >= base.injected.length);
  });
});

test('C16 truncated 口径跟着条数走：放开后能装下了就不再报「还有更多」', async () => {
  await withStore(async (kb) => {
    seed(kb, 'alice', 10, 'A'); // 10 条：4 条装不下（truncated）、16 条装得下（不 truncated）
    const now = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY);
    assert.equal(countItems(now.block), 4);
    assert.equal(now.truncated, true, '现状条数下确有相关条目没进这轮');
    const big = await pickKnowledgeForChat(kb, undefined, 'alice', QUERY, [], undefined, undefined, 1000000);
    assert.equal(countItems(big.block), 10, '库里只有 10 条相关的，就注入 10 条（不凑数）');
    assert.equal(big.truncated, false, '全都注入了 → 绝不误报「还有更多」（那信号一上面板就是对用户说假话）');
  });
});
