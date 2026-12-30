// 用指定的推理方式把几段文字变成向量，结果写到标准输出。由 embedder-wasm.test.ts 在两个独立进程里各跑一次
// （推理库在一个进程里只能选一种）。用法：node embed-backend-child.mjs native|wasm < 文本数组.json
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function nativeLoaded() {
  if (process.platform !== 'win32') return process.report.getReport().sharedObjects.some((file) => /onnxruntime/.test(file));

  // Windows 上多线程 wasm 推理后采集进程报告曾触发 0xc0000374。只读本测试进程的模块，
  // 同时核对已加载的原生插件，避免把 wasm 替换进缓存的 JS 入口误判成原生库。
  const cached = Object.entries(createRequire(import.meta.url).cache)
    .some(([file, mod]) => mod?.loaded && path.basename(file).toLowerCase() === 'onnxruntime_binding.node');
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$p = [System.Diagnostics.Process]::GetProcessById(${process.pid})`,
    '$names = @($p.Modules | ForEach-Object { $_.ModuleName })',
    "if ($names -notcontains 'ntdll.dll') { throw 'Missing process module list' }",
    "if ($names -match 'onnxruntime') { [Console]::Write('loaded') } else { [Console]::Write('absent') }",
  ].join('; ');
  const observed = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  }).trim();
  if (observed !== (cached ? 'loaded' : 'absent')) throw new Error(`ONNX 加载状态不一致：原生插件缓存=${cached}，系统模块=${observed}`);
  return cached;
}

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
if (process.argv[2] === 'wasm') process.env.OWL_EMBED_BACKEND = 'wasm';
const { prepareOnnxBackend } = await import('../../src/knowledge/onnx-wasm.ts');
const backend = prepareOnnxBackend();
const tf = await import('@huggingface/transformers');
tf.env.localModelPath = path.join(backendRoot, 'models');
tf.env.allowRemoteModels = false;
const texts = JSON.parse(fs.readFileSync(0, 'utf8'));
const started = Date.now();
const extract = await tf.pipeline('feature-extraction', 'Xenova/bge-small-zh-v1.5', { dtype: 'fp32' });
const loadMs = Date.now() - started;
await extract(texts.slice(0, 1), { pooling: 'mean', normalize: true });
const from = Date.now();
const out = await extract(texts, { pooling: 'mean', normalize: true });
process.stdout.write(JSON.stringify({
  backend, dims: out.dims, data: [...out.data], loadMs, runMs: Date.now() - from, rssMb: Math.round(process.memoryUsage().rss / 1048576),
  native: nativeLoaded(),
}));
