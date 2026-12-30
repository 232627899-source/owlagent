/**
 * 证明：嵌入模型已"随包内置、零下载"。
 * 关键手法——把 allowRemoteModels 设为 **false**（彻底断网络回落），
 * 若仍能加载并产出 512 维向量，就证明随包 apps/backend/models 里的实体是自足的、
 * 生产环境根本不会触发任何下载。跑：npx tsx apps/backend/_embedder_bundle_test.ts
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODEL = 'Xenova/bge-small-zh-v1.5';
const MODELS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'models');

function assert(cond: boolean, msg: string) {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ✓ ${msg}`);
}

async function main() {
  console.log(`[bundle] 模型目录：${MODELS_DIR}`);
  const tf = (await import('@huggingface/transformers')) as unknown as {
    pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<
      (texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array; dims: number[] }>
    >;
    env: { remoteHost: string; allowLocalModels: boolean; localModelPath: string; allowRemoteModels: boolean };
  };
  tf.env.localModelPath = MODELS_DIR;
  tf.env.allowLocalModels = true;
  tf.env.allowRemoteModels = false; // ★ 断网络回落：能加载就证明纯本地自足
  console.log('[bundle] allowRemoteModels=false（已禁止任何下载），开始加载…');

  const t0 = Date.now();
  const ex = await tf.pipeline('feature-extraction', MODEL, { dtype: 'fp32' });
  console.log(`[bundle] 加载完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const out = await ex(['老师好，这是一次本地向量化测试。'], { pooling: 'mean', normalize: true });
  const dim = out.dims[out.dims.length - 1];
  assert(dim === 512, `输出维度=512（实得 ${dim}）`);
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += out.data[i] * out.data[i];
  assert(Math.abs(Math.sqrt(norm) - 1) < 1e-3, `已归一化（模长≈1，实得 ${Math.sqrt(norm).toFixed(4)}）`);

  // 语义自检：近义句相似度应明显高于无关句
  const a = await ex(['怎么联系客户经理'], { pooling: 'mean', normalize: true });
  const b = await ex(['如何找业务对接人'], { pooling: 'mean', normalize: true });
  const c = await ex(['今天天气真不错'], { pooling: 'mean', normalize: true });
  const dot = (x: Float32Array, y: Float32Array) => {
    let s = 0;
    for (let i = 0; i < 512; i++) s += x[i] * y[i];
    return s;
  };
  const simNear = dot(a.data as Float32Array, b.data as Float32Array);
  const simFar = dot(a.data as Float32Array, c.data as Float32Array);
  console.log(`  语义相似度：近义=${simNear.toFixed(3)}  无关=${simFar.toFixed(3)}`);
  assert(simNear > simFar, '近义句相似度 > 无关句（语义检索有效）');

  console.log('\n✅ 随包内置模型自足，生产零下载（断网络回落仍正常加载+向量化+语义命中）。');
}

main().catch((e) => {
  console.error('\n❌ 测试失败：', (e as Error).message);
  process.exitCode = 1;
});
