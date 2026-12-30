// 两份模型合一（2026-09-22）：主线程上的内置本地嵌入（记忆近义去重 / 技能签名与匹配 / 召回回落 / 技能自动发现）
// 从此都送到知识库向量工作线程算——主线程不再第二次加载同一个模型（裸量：加载即多占近 300 MB）、ONNX 前向不再同步占住主事件循环。
// 本文件钉三点：① 接力口真把 embed() 送出去、主线程模型状态保持 idle；② 真模型：子进程里经工作线程算出 512 维向量、
//   与进程内算的逐位一致（记忆去重的绝对阈值仍按同一坐标系）、主线程 idle / 工作线程 ready；③ 接线钉（bootstrap 启动即接、
//   store 的回落是 embedInProcess 而非 embed()——否则和接力口互相递归）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { embed, embedderStatus, setLocalEmbedVia } from '../../src/knowledge/embedder.js';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url)); // apps/backend/test/unit → 仓库根
const SRC = path.join(REPO, 'apps', 'backend', 'src', 'knowledge');

test('接力口：接上后 embed() 整批送到接力方、主线程模型状态保持 idle；空输入不惊动接力方', async () => {
  const seen: string[][] = [];
  setLocalEmbedVia(async (texts) => {
    seen.push(texts);
    return texts.map(() => new Float32Array([1, 0]));
  });
  try {
    assert.deepEqual(await embed([]), [], '空输入直接回空（不惊动接力方）');
    const v = await embed(['甲', '乙']);
    assert.equal(v.length, 2, '接力方给几条回几条');
    assert.deepEqual(seen, [['甲', '乙']], '整批原样送到接力方、只送一次');
    assert.equal(embedderStatus().status, 'idle', '主线程一个模型都没加载（两份合一的全部意义）');
  } finally {
    setLocalEmbedVia(null); // 摘掉：别影响同进程里别的测试
  }
  assert.equal(embedderStatus().status, 'idle', '摘掉接力口本身不会去加载模型');
});

test('真模型·子进程：主线程 embed() 经工作线程算出 512 维向量，与进程内算的逐位一致；主线程 idle、工作线程 ready', () => {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-unify-'));
  try {
    const child = path.join(fx, 'child.mts'); // .mts＝强制 ESM（临时目录下没有 package.json 可认）
    const store = pathToFileURL(path.join(SRC, 'vector-store.ts')).href; // Windows 绝对路径必须走 file://
    const embedder = pathToFileURL(path.join(SRC, 'embedder.ts')).href;
    fs.writeFileSync(child, [
      `import { KnowledgeVectorIndex } from '${store}';`,
      `import { embed, embedInProcess, embedderStatus } from '${embedder}';`,
      `const idx = new KnowledgeVectorIndex(${JSON.stringify(path.join(fx, 'data'))});`,
      `idx.adoptLocalEmbedding();`,
      `const [a, b] = await embed(['干式变压器支持七天无理由退换货', '发票开具流程说明']);`,
      `console.log('dims=' + a.length + ',' + b.length);`,
      `console.log('main=' + embedderStatus().status);`,
      `console.log('worker=' + (await idx.status()).status);`,
      `const [c] = await embedInProcess(['干式变压器支持七天无理由退换货']);`,
      `let dot = 0; let maxDiff = 0;`,
      `for (let i = 0; i < a.length; i++) { dot += a[i] * c[i]; maxDiff = Math.max(maxDiff, Math.abs(a[i] - c[i])); }`,
      `console.log('dot=' + dot.toFixed(4) + ' maxDiff=' + maxDiff.toExponential(2));`,
      `console.log('mainAfter=' + embedderStatus().status);`,
      `await idx.shutdownWorker(); // 礼貌收线，别拖着子进程`,
    ].join('\n'), 'utf8');
    const r = spawnSync(process.execPath, ['--import', 'tsx', child], { encoding: 'utf8', timeout: 180000, env: { ...process.env } });
    assert.ifError(r.error);
    assert.equal(r.status, 0, '子进程要干净退出：' + String(r.stderr).slice(0, 400));
    const out = String(r.stdout);
    assert.match(out, /dims=512,512/, '经工作线程算出 512 维向量：' + out.slice(0, 200));
    assert.match(out, /main=idle/, '主线程模型状态必须还是 idle（两份合一：主线程零模型）：' + out.slice(0, 200));
    assert.match(out, /worker=ready/, '模型只在工作线程里那一份就绪：' + out.slice(0, 200));
    const m = out.match(/dot=([\d.]+) maxDiff=([\d.e+-]+)/);
    assert.ok(m, '子进程要打出对照数：' + out.slice(0, 200));
    assert.ok(Number(m[1]) > 0.9999 && Number(m[2]) < 1e-5,
      '工作线程与进程内算的同一句向量逐位一致（记忆去重的绝对阈值仍按同一坐标系）：' + m[0]);
    assert.match(out, /mainAfter=ready/, '对照组：进程内真算过一次后主线程才是 ready（证明上面的 idle 不是量具坏了）');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('接线钉：bootstrap 启动即接（adoptLocalEmbedding）；store 的回落必须是 embedInProcess 而非 embed()（否则与接力口互相递归）', () => {
  const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(read('../../src/server/bootstrap.ts'), /knowledgeVec\.adoptLocalEmbedding\(\)/,
    'bootstrap 必须把主线程 embed() 接到知识库向量工作线程（不接＝主线程照样再加载一份模型）');
  assert.match(read('../../src/knowledge/vector-store.ts'), /this\.run\('embedLocal', \[texts\], \(\) => embedInProcess\(texts\)\)/,
    'store 的回落必须是 embedInProcess——回落到 embed() 会和接力口互相递归，工作线程一坏就死循环');
});
