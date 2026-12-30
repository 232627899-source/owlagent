/* MEM-01（2026-09-23·自检方案）门禁：自动召回命中很多技能时，排在后面的弱命中技能先只列名字。
   钉死五条：
   ① 默认（onDemand 不开）逐字节照旧：命中的全量注入、不回 onDemand——群聊 / 创作台 / 晚到补注这些路一个字不变；
   ② 开了以后：置顶、强命中、以及排在最前的 SKILL_FULL_TOP_N 条中档命中照旧全量；其余只列名字 + 怎么取全文；
   ③ 只列名字的那几条，全文随返回值 onDemand 交给调用方，且与原来注入的逐字一致（含专属知识库全量）——「用到才触发、触发就全量」不变；
   ④ 命中少（≤ SKILL_FULL_TOP_N 条中档）时开不开都一样——日常对话零变化；
   ⑤ 可见标识 applied 一条不少，只列名字的那几条写明「本轮只列了名字」（display==injection）；
   ⑥ 强命中泛滥（超过 SKILL_HIGH_FLOOD 条·2026-09-25 自检 F-09）：「强」已分不出主次，只按名次放前 SKILL_FULL_TOP_N 条全量（置顶照旧），其余只列名字。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SkillsStore, renderSkillLines, _resetOverrideCacheForTest } from '../../src/skills/store.js';
import { SKILL_FULL_TOP_N, SKILL_HIGH_FLOOD, splitOnDemand } from '../../src/skills/match-core.js';

const Q = '帮我写一份年终总结';

function withStore(n: number, fn: (store: SkillsStore, ids: string[]) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skill-ondemand-'));
    _resetOverrideCacheForTest();
    try {
      const store = new SkillsStore(dir);
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const s = store.create('ws', { name: `技能${'甲乙丙丁戊己庚辛'[i]}`, prompt: `照做第 ${i} 条`, triggers: '年终总结', knowledge: `KNOW_${i}_专属知识` } as never);
        ids.push(s!.id);
      }
      // 六条触发词相同＝分数相同：把灵敏度门槛设成这个分数，全部落在「中档」（≥门槛、<两倍门槛）
      store.setAutoTriggerPolicy('ws', { method: 'keyword', minScore: 1 });
      const score = store.recall('ws', Q, { onlyMatched: true })[0].score;
      store.setAutoTriggerPolicy('ws', { method: 'keyword', minScore: score });
      await fn(store, ids);
    } finally {
      _resetOverrideCacheForTest();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('MEM-01 ① 默认不开：命中的全量注入、不回 onDemand（与改前逐字一致）', withStore(6, async (store) => {
  const r = await store.autoInject('ws', Q);
  for (let i = 0; i < 6; i++) assert.ok(r.block.includes(`KNOW_${i}_专属知识`), `第 ${i} 条的专属知识库照旧全量`);
  assert.equal(r.onDemand, undefined);
  assert.equal(r.block, store.renderBlock('ws', Q), '与 renderBlock 旧口径逐字一致');
}));

test('MEM-01 ②③⑤ 开了：前几条全量，其余只列名字；全文随返回值带走且逐字一致；可见标识一条不少', withStore(6, async (store) => {
  const r = await store.autoInject('ws', Q, { onDemand: true });
  const conf = store.recall('ws', Q, { onlyMatched: true }).map((m) => m.confidence);
  assert.ok(conf.every((c) => c === 'medium'), `夹具要六条都是中档（实得 ${conf.join(',')}）`);
  const inBlock = [0, 1, 2, 3, 4, 5].filter((i) => r.block.includes(`KNOW_${i}_专属知识`));
  assert.equal(inBlock.length, SKILL_FULL_TOP_N, `排在最前的 ${SKILL_FULL_TOP_N} 条全量（实得 ${inBlock.join(',')}）`);
  assert.equal((r.block.match(/本轮只列了名字/g) || []).length, 6 - SKILL_FULL_TOP_N, '其余只列名字');
  assert.ok(/load_rules（name 填「技能：技能/.test(r.block), '告诉模型怎么取全文');
  assert.equal(r.onDemand?.length, 6 - SKILL_FULL_TOP_N);
  for (const od of r.onDemand || []) {
    const i = '甲乙丙丁戊己庚辛'.indexOf(od.name.replace('技能', ''));
    assert.ok(od.text.includes(`KNOW_${i}_专属知识`), `${od.name} 的全文带着专属知识库全量`);
    assert.ok(!r.block.includes(`KNOW_${i}_专属知识`), `${od.name} 的知识库这轮不在技能块里`);
    const full = store.list('ws').skills.find((s) => s.name === od.name)!;
    assert.equal(od.text, renderSkillLines(full, Number.NEGATIVE_INFINITY).lines.join('\n'), '取回的全文与原来注入的同一个渲染器、逐字一致');
  }
  assert.equal(r.applied.length, 6, '可见标识一条不少');
  assert.equal(r.applied.filter((a) => a.reason.includes('本轮只列了名字')).length, 6 - SKILL_FULL_TOP_N);
  // 2026-09-24 自检 P05/U05：只列名字的那几条带结构化标记（界面据此写「3 条全文 + 3 条只列名字」、调暗药丸）；全量那几条不带
  const flagged = (r.applied as Array<{ name: string; nameOnly?: boolean }>).filter((a) => a.nameOnly).map((a) => a.name);
  assert.deepEqual(flagged.sort(), r.onDemand!.map((o) => o.name).sort(), '带 nameOnly 的恰好就是只列名字、按需取全文的那几条');
}));

test('MEM-01 ② 置顶常驻不管排第几都全量', withStore(6, async (store, ids) => {
  store.setPinned('ws', ids[5], true);
  const r = await store.autoInject('ws', Q, { onDemand: true });
  assert.ok(r.block.includes('KNOW_5_专属知识'), '置顶那条全量');
  assert.ok(!(r.onDemand || []).some((x) => x.name === '技能己'));
}));

test('MEM-01 ④ 命中不多时开不开都一样（日常对话零变化）', withStore(SKILL_FULL_TOP_N, async (store) => {
  const on = await store.autoInject('ws', Q, { onDemand: true });
  const off = await store.autoInject('ws', Q);
  assert.equal(on.block, off.block);
  assert.equal(on.onDemand, undefined);
}));

test('MEM-01 纯函数：强命中一律全量，中档按名次只放前几条', () => {
  const mk = (score: number, pinned = false) => ({ s: { pinned } as never, score });
  const ranked = [mk(20), mk(8), mk(7), mk(7), mk(6), mk(6), mk(21)];
  const { full, onDemand } = splitOnDemand(ranked, 6);
  assert.deepEqual(full.map((x) => x.score), [20, 8, 7, 7, 21], '两条 high 全量 + 前三条中档');
  assert.deepEqual(onDemand.map((x) => x.score), [6, 6]);
});

test('F-09 纯函数：强命中泛滥时只按名次放前几条全量，置顶照旧；不泛滥时逐字照旧', () => {
  const mk = (score: number, pinned = false) => ({ s: { pinned } as never, score });
  const highs = Array.from({ length: SKILL_HIGH_FLOOD + 1 }, (_, i) => mk(40 - i));
  const flood = splitOnDemand([mk(1, true), ...highs, mk(8)], 6);
  assert.deepEqual(flood.full.map((x) => x.score), [1, 40, 39, 38], '置顶 + 前三名全量（强命中泛滥时不再一律全量）');
  assert.equal(flood.onDemand.length, SKILL_HIGH_FLOOD + 1 - SKILL_FULL_TOP_N + 1, '其余只列名字（全文随返回值带走）');
  const calm = splitOnDemand([...highs.slice(0, SKILL_HIGH_FLOOD), mk(8), mk(7), mk(7), mk(6)], 6);
  assert.deepEqual(calm.full.map((x) => x.score), [40, 39, 38, 37, 36, 8, 7, 7], '强命中不超过门槛：一律全量 + 前三条中档（与改前一致）');
  assert.deepEqual(calm.onDemand.map((x) => x.score), [6]);
});
