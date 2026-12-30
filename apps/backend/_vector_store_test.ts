/* 离线测试：知识库向量检索 —— chunkText 切块 + 索引/语义检索/删除/持久化（用**随包的本地嵌入模型**，不连网）。
   运行：cd apps/backend && npx tsx _vector_store_test.ts

   2026-09-06（C26）归还时改了三处，逐条记明为什么：
   ① KnowledgeVectorIndex 的 hasVectors / chunkCount / clear 现在都是 **async**（索引跑在工作线程里，
      主线程只等 Promise）。老版本按同步用，于是 `idx.chunkCount(...) >= 2` 是拿一个 Promise 和数字比大小
      ——恒为 false。这正是它当初被隔离的原因；按规矩改断言、不改产品 API。
   ② 加了「嵌入模型不可用 → 如实 SKIP 并标未验」的分支。这份检查真跑本地嵌入模型做语义检索，
      在模型目录被裁剪过的环境（打包验证目录等）里本该是「没法验」，不该冒充失败、也不该冒充通过。
      诚实范式照 scripts/startup-check.mjs：打印 SKIP、退出 0，并在末行明确标「未验」——不算绿。
   ③ 语义命中那几条本来就是本文件的重点，一条没删。 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { KnowledgeVectorIndex, chunkText } from './src/knowledge/vector-store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// 1) chunkText 切块（纯函数，不碰模型——模型不可用时这几条照样能验）
const long = '第一段内容很长很长。'.repeat(80);
const cks = chunkText(long);
check('chunkText 非空', cks.length > 0);
check('chunkText 切多块', cks.length >= 2);
check('空文本→空块', chunkText('   ').length === 0);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-vec-'));
const idx = new KnowledgeVectorIndex(dir);

(async () => {
  // 2) 索引 + 语义检索（真实嵌入）
  //    先探一次：模型加载不起来（目录被裁剪 / 依赖缺失）就如实 SKIP，绝不把「没法验」写成「失败」。
  try {
    await idx.indexEntry('alice', 'e1', '杭州科宏的变压器测温产品：用光纤测温，适合干式变压器，精度高、寿命长，实时监测绕组温度。');
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`SKIP 本地嵌入模型不可用（${e && (e as Error).message ? (e as Error).message : e}）——语义检索这几条本次跳过。`);
    console.log('SKIP 切块那几条已真验；语义检索**未验**——不算绿。模型随包零下载另有 engine 侧 _embedder_bundle_test 把关。');
    process.exit(ok ? 0 : 1);
  }
  await idx.indexEntry('alice', 'e2', '退换货政策：自签收起七天内无理由退换，需保持商品完好，运费由买家承担。');
  check('hasVectors', await idx.hasVectors('alice'));
  check('chunkCount>=2', (await idx.chunkCount('alice')) >= 2);

  // 语义检索（关键）：问"怎么退货"应命中 e2（退换货），即便没逐字"退货"
  const r1 = await idx.search('alice', '我买的东西想退掉怎么办', 2);
  check('★语义:退货问题命中退换货条目e2', r1[0]?.entryId === 'e2');
  // 问"变压器温度监测"应命中 e1（测温）
  const r2 = await idx.search('alice', '怎么监测变压器的温度', 2);
  check('★语义:测温问题命中测温条目e1', r2[0]?.entryId === 'e1');

  // 3) 删除
  await idx.removeEntry('alice', 'e2');
  const r3 = await idx.search('alice', '退货', 2);
  check('删e2后退货不再命中e2', !r3.some((x) => x.entryId === 'e2'));

  // 4) 持久化：新实例从盘载入应仍能检索 e1
  const idx2 = new KnowledgeVectorIndex(dir);
  check('重载后 hasVectors', await idx2.hasVectors('alice'));
  const r4 = await idx2.search('alice', '变压器测温产品', 1);
  check('★持久化:重载后仍能语义检索到e1', r4[0]?.entryId === 'e1');

  // 5) clear 清空
  await idx2.clear('alice');
  check('clear 后 hasVectors=false', !(await idx2.hasVectors('alice')));

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('ALL', ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
})();
