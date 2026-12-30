/**
 * C16 · 用量台账展示口径（utils/usagefmt.ts）的离线行为测试——真调生产函数、真看它吐什么。
 *
 * 要钉的是一条**正向前提**的规矩：只有三条前提都拿得出证据，才允许出「缓存命中率」这个比值。
 * 反过来写（「凡我想得到的假情形就特判」）永远会漏——上一轮就漏了：
 * 当时只特判了「分母为 0」与「这行含估算调用」两种，漏掉的第三种（两家协议对同一件事的记法不同、
 * 混进同一个分母）照样渲染出一个看着像事实的百分比（实测 80% 的真命中显示成 44.4%）。
 * 所以下面既钉「满足前提时给真数」，也钉「少一条前提就 —」，尤其钉「**证据那一列压根没送来**时也必须 —」：
 * 少送一列就悄悄恢复出比值，等于把闸的输入集改小了，这是这一轮点名要防的那类假绿。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { cacheHitRate, cacheCaliberKnown, isEstimatedRow, tokenScopeNote, totalInputTok, rowFromCacheHit } from '../src/utils/usagefmt';

/** 一行「三条前提都满足」的台账（各条用例只改自己要改的那一项）。 */
const OK_ROW = { cachedTok: 3000, inTok: 1000, modelCalls: 2, tokRealCalls: 2, cacheUnknownCalls: 0 };

// ── C16 第二轮复核：分母漏了「建缓存多付的输入量」那一项 ──────────────────────────────────────
// 上一轮这里的样本一条 cacheWriteTok 都没有，所以「分母少一项」这件事在两本账里都量不到。
// 下面这组用的是**同一件真事**（本次总输入 10,000、其中 8,000 从缓存读回＝真命中 80%）在
// 三种记法下的样子——旧分母（命中 + 未走缓存）会分别算出 97.6% / 80% / 87.9%，三个数互不相同，
// 而它们描述的是同一件事，所以「三种记法必须给出同一个数」本身就是一条能咬住分母的行为断言。
const HIT_8000_OF_10000 = {
  // anthropic 记法：input＝没走缓存的、cache_read＝命中、cache_creation＝为建缓存多付的（三者并列，和＝总输入）
  anthropic: { cachedTok: 8000, inTok: 200, cacheWriteTok: 1800, modelCalls: 1, tokRealCalls: 1, cacheUnknownCalls: 0 },
  // openai 兼容记法：prompt 是总输入、cached 是其中命中的那一部分，引擎出口已折成「并列」＝ in 2000 / cached 8000
  openai: { cachedTok: 8000, inTok: 2000, modelCalls: 1, tokRealCalls: 1, cacheUnknownCalls: 0 },
  // 两家混进同一个合计行（报表的合计行、客户行天天在这么合）
  mixed: { cachedTok: 16000, inTok: 2200, cacheWriteTok: 1800, modelCalls: 2, tokRealCalls: 2, cacheUnknownCalls: 0 },
};

test('C16 命中率：三条前提都满足 → 给真百分比', () => {
  assert.equal(cacheHitRate(OK_ROW), '75%');
  assert.equal(cacheHitRate({ ...OK_ROW, cachedTok: 1, inTok: 2, modelCalls: 1, tokRealCalls: 1 }), '33.3%', '保留一位小数');
  assert.equal(cacheHitRate({ ...OK_ROW, cachedTok: 0, inTok: 500 }), '0%', '真的一次没命中就如实报 0%（这不是编造，是真数）');
  assert.equal(cacheHitRate({ ...OK_ROW, cachedTok: 800, inTok: 0 }), '100%');
});

test('C16 命中率的分母＝总输入（命中 + 未走缓存 + 建缓存多付）：同一件真事，三种记法必须给出同一个数', () => {
  // ★这条是「分母漏一项」的正面咬合点：旧分母下这三行分别是 97.6% / 80% / 87.9%。
  assert.equal(cacheHitRate(HIT_8000_OF_10000.anthropic), '80%',
    'anthropic 记法：建缓存多付的 1800 同样是这次真发上去、按输入价计费、没走缓存的量，必须进分母');
  assert.equal(cacheHitRate(HIT_8000_OF_10000.openai), '80%', 'openai 记法：这一路本来就对，改分母不许把它改坏');
  assert.equal(cacheHitRate(HIT_8000_OF_10000.mixed), '80%', '两家混进同一个合计行，仍然只能是这一个数');
  // 分母这件事只有一处真源：totalInputTok 与引擎归一契约（三项互不重叠、和＝总输入）逐项对齐。
  assert.equal(totalInputTok(HIT_8000_OF_10000.anthropic), 10000);
  assert.equal(totalInputTok(HIT_8000_OF_10000.openai), 10000);
  assert.equal(totalInputTok(HIT_8000_OF_10000.mixed), 20000);
  // 缺列一律按 0 参与（老账没有 cacheWriteTok 这一列，不能因此算不出数）。
  assert.equal(totalInputTok({ cachedTok: 3000, inTok: 1000 }), 4000);
  assert.equal(totalInputTok({}), 0);
  // 极端：这一轮**全是**建缓存（第一次打断点那一轮的真实形态）→ 命中率如实报 0%，不是 —、更不是 100%。
  assert.equal(cacheHitRate({ cachedTok: 0, inTok: 200, cacheWriteTok: 4800, modelCalls: 1, tokRealCalls: 1, cacheUnknownCalls: 0 }), '0%');
  // 反过来：命中 4800、这一轮没再建缓存 → 100% 照旧成立（补一项分母绝不能把真 100% 压下去）。
  assert.equal(cacheHitRate({ cachedTok: 4800, inTok: 0, cacheWriteTok: 0, modelCalls: 1, tokRealCalls: 1, cacheUnknownCalls: 0 }), '100%');
});

test('C16 月报「缓存账」页：后端 cacheHit 三个桶折成台账行只此一份，一桶都不允许漏', () => {
  // 这一页上同时列着命中 / 建缓存多付 / 未走缓存三个数，上一轮却只拿其中两个算比值（自己跟自己打架）。
  // 后端 /report 真吐的形状就是下面这个（read/write/in/unknownCalls）。
  // ★三桶的数**必须互不相同**：上一版三桶里有两桶都写成 4800，于是把「命中」和「建缓存多付」
  //   对调之后这条断言照样通过——闸立了却咬不住。用带缓存通道的典型一笔（命中 8000 / 建缓存 1800 /
  //   未走缓存 200，总输入 10000、真命中 80%），三桶各自可分辨，对调当场红。
  const payload = { read: 8000, write: 1800, in: 200, unknownCalls: 0 };
  const row = rowFromCacheHit(payload, false);
  assert.equal(row.cachedTok, 8000, '命中量这一桶不许和别的桶串位');
  assert.equal(row.cacheWriteTok, 1800, 'write 那一桶必须被带进来且不许与命中量对调');
  assert.equal(row.inTok, 200);
  assert.equal(totalInputTok(row), 10000);
  assert.equal(cacheHitRate(row), '80%', '旧分母（漏 write）会算成 97.6%；read/write 对调会算成 18%');
  // 口径那一列后端没报 → 照旧不出比值（折法换了一处，“证明不了就不显示”这条不许被带坏）。
  assert.equal(cacheHitRate(rowFromCacheHit({ read: 8000, write: 1800, in: 200 }, false)), '—');
  // 含估算行时同样不出数。
  assert.equal(cacheHitRate(rowFromCacheHit(payload, true)), '—');
  // 后端整段没送来：不报错、不凭空造数，回 —。
  assert.equal(cacheHitRate(rowFromCacheHit(undefined, false)), '—');
  assert.equal(totalInputTok(rowFromCacheHit(undefined, false)), 0);
});

test('C16 命中率：分母为 0 → —（绝不写 0% 冒充）', () => {
  assert.equal(cacheHitRate({ modelCalls: 1, tokRealCalls: 1, cacheUnknownCalls: 0 }), '—', '这一行压根没有可比的输入量');
  assert.equal(cacheHitRate({}), '—', '什么都没有时也不许算出个数来');
});

test('C16 命中率：这一行含「没拿到真 token」的调用 → —（分子分母口径不同，硬除出来的数不是事实）', () => {
  assert.equal(cacheHitRate({ ...OK_ROW, modelCalls: 3, tokRealCalls: 1 }), '—');
  assert.equal(cacheHitRate({ cachedTok: 3000, inTok: 1000, cacheUnknownCalls: 0, estimated: true }), '—', '后端直接给的标注同样认');
  assert.equal(cacheHitRate({ cachedTok: 3000, inTok: 1000, cacheUnknownCalls: 0, estimated: false }), '75%', '后端说这行是真的就照给');
});

test('C16 命中率：口径不明（老账混着新账）→ —，这是上一轮漏掉的那一类', () => {
  // 2026-09-07 引擎在协议出口把 OpenAI 的「cached ⊆ prompt」折成「两者并列」之前，落盘的账是另一种记法。
  // 两种记法混进同一个分母，算出来的数没有意义——所以后端把「说不清口径的调用数」如实报上来，这里据此不出数。
  assert.equal(cacheHitRate({ ...OK_ROW, cacheUnknownCalls: 1 }), '—', '哪怕只有一次说不清，也不许出比值');
  assert.equal(cacheHitRate({ ...OK_ROW, cacheUnknownCalls: 7 }), '—');
  // ★最关键的一条：证据那一列**根本没送来**时同样不许出数（默认拒绝）。
  //   少送一列就恢复出比值＝闸的输入集能被改小，正是这一轮点名要防的假绿形状。
  assert.equal(cacheHitRate({ cachedTok: 3000, inTok: 1000, modelCalls: 2, tokRealCalls: 2 }), '—', '没报口径＝证明不了，显示 —');
  assert.equal(cacheCaliberKnown({ cacheUnknownCalls: 0 }), true);
  assert.equal(cacheCaliberKnown({ cacheUnknownCalls: 3 }), false);
  assert.equal(cacheCaliberKnown({}), false, '这一列没送来就是「证明不了」，不是「默认没问题」');
});

test('C16 estimated 判定：后端给了用后端的，没给就按两个计数现算（同一把尺）', () => {
  assert.equal(isEstimatedRow({ modelCalls: 3, tokRealCalls: 3 }), false);
  assert.equal(isEstimatedRow({ modelCalls: 3, tokRealCalls: 2 }), true);
  assert.equal(isEstimatedRow({ estimated: false, modelCalls: 3, tokRealCalls: 2 }), false, '后端的标注优先——报表与面板必须同一口径');
  assert.equal(isEstimatedRow({}), false, '两个计数都没有＝没有「少记的调用」这一说');
});

test('C16 口径说明：如实报「几次调用里几次拿到了真 token」，以及命中率为什么不给数', () => {
  const full = tokenScopeNote({ modelCalls: 4, tokRealCalls: 4, cacheUnknownCalls: 0 });
  assert.ok(full.includes('4 次模型调用中 4 次'), '数字如实');
  assert.ok(full.includes('全是真 token'));
  const part = tokenScopeNote({ modelCalls: 4, tokRealCalls: 1, cacheUnknownCalls: 0 });
  assert.ok(part.includes('4 次模型调用中 1 次'));
  assert.ok(part.includes('显示 —'), '含估算行时要说清为什么不给百分比');
  const oldCal = tokenScopeNote({ modelCalls: 4, tokRealCalls: 4, cacheUnknownCalls: 2, cachedTok: 10, inTok: 10 });
  assert.ok(oldCal.includes('2 次') && oldCal.includes('旧口径'), '口径不明时要说清是几次、为什么');
  assert.ok(oldCal.includes('显示 —'));
  const noCol = tokenScopeNote({ modelCalls: 4, tokRealCalls: 4 });
  assert.ok(noCol.includes('没报缓存口径'), '连这一列都没送来时，也要说清是「证明不了」而不是「没缓存」');
});
