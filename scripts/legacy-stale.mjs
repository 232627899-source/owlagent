// C26（2026-09-06）· 「隔离的历史独立检查」登记册 —— **唯一真源**。
//
// 收口前这张表在 scripts/run-legacy-tests.mjs 与 scripts/test-manifest.mjs 里各存一份、逐字重复，
// 于是「归还一份测试」这件事要在两个地方各删一次，漏一处就出现「运行器已经在跑它、清单里还标着隔离」
// （或反过来）的不一致。现在两处都 import 本文件。
//
// 为什么真源是这个只有数据的小模块、而不是 test-manifest.mjs 的一个导出：
// test-manifest.mjs 顶层就干活、干完还 process.exit——谁 import 它，谁就顺带跑一遍全量清单并被它退出。
// 真源必须是「只有数据、没有副作用」的。
//
// 这张表是**登记册**（名单），不是判据，所以它天然就是枚举，保持枚举是对的：
// 判据在 run-legacy-tests.mjs（在册的跳过并打印理由）与 test-manifest.mjs（在册的降档为 level='stale'）。
//
// 2026-09-06 · C26：七份全部按现行合同刷新完毕并归还，表清空。
// **真源保留**——今后再有需要隔离的历史检查，往这里加一行（键＝文件名，值＝隔离理由＋归还卡片），
// 上面那两处判据（运行器跳过并打印理由 / 清单降档为 stale）自动跟上，不必重新发明一套分档。
//
// 2026-09-07 返工·把话说准：上面那句「加一行两处自动跟上」当时**不成立**——
// 同批新加的 apps/backend/test/unit/test-manifest.test.ts 里有一条 `assert.deepEqual(stale, [])`
// （「stale 档必须为空」），真照这句话加一行，那条断言当场红，等于把这张登记册封死。
// 现在那条断言已改成「登记册与实际隔离态严丝合缝」：加一行只要写清理由，判据就跟着走；
// 反过来，谁把测试偷偷隔离回去却不在这里登记理由，照样当场红。
// 唯一的例外是那七份归还过的：它们不许再被写回这张表（要重新隔离得走新卡片），
// 这条也钉在同一支测试里。
export const STALE = new Map([
  // 例：['_foo_test.ts', '断言与现行合同不符（xxx）——随 Cnn 刷新'],
]);

/** 文件名是否处在隔离态。 */
export const isStale = (basename) => STALE.has(basename);

/** 隔离理由（不在册返回 undefined）。 */
export const staleReason = (basename) => STALE.get(basename);
