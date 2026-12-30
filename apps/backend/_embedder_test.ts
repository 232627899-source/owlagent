/* 离线自验：本地中文嵌入 / 向量检索（用户验证清单 D）——证明随包模型零下载可用 + 语义检索真有效。
   验证点：①模型从随包目录加载成功（不联网下载）②输出 512 维归一化向量 ③语义相近的句子相似度更高。
   运行：cd apps/backend && npx tsx _embedder_test.ts  （临时脚本，跑完即删，不进 dist） */
import { embed, embedderStatus, EMBED_DIM } from './src/knowledge/embedder.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}
/** 归一化向量的余弦相似度＝点积。 */
function cos(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

void (async () => {
  const t0 = Date.now();
  const [docFinance, docLeisure, query] = await embed([
    '公司2024年第三季度营业收入同比增长百分之二十，净利润创历史新高。',
    '周末和家人去公园散步看樱花，天气晴朗，心情很惬意。',
    '本季度的营收增长情况怎么样？',
  ]);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`embed 完成，用时 ${secs}s；模型状态=${embedderStatus().status}`);

  check('模型加载就绪（status=ready，零下载本地加载）', embedderStatus().status === 'ready');
  check('输出 512 维向量', docFinance.length === EMBED_DIM && query.length === EMBED_DIM);
  check('向量已归一化（|v|≈1）', Math.abs(cos(docFinance, docFinance) - 1) < 1e-3);

  const sFin = cos(query, docFinance);
  const sLei = cos(query, docLeisure);
  console.log(`  cos(查询, 财报句)=${sFin.toFixed(3)}   cos(查询, 休闲句)=${sLei.toFixed(3)}`);
  check('★ 语义检索有效：查询更贴近"财报句"而非"休闲句"', sFin > sLei);
  check('相似度在合理区间 [-1,1]', sFin <= 1.001 && sLei >= -1.001);

  console.log('ALL', ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
})();
