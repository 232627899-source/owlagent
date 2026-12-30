// Intel 芯片的 Mac 没有原生推理库，本地向量检索改走 wasm：真加载随包模型、真推理，结果要与原生一致。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeOnnxAvailable } from '../../src/knowledge/onnx-wasm.js';

const child = fileURLToPath(new URL('../fixtures/embed-backend-child.mjs', import.meta.url));
const model = fileURLToPath(new URL('../../models/Xenova/bge-small-zh-v1.5/onnx/model.onnx', import.meta.url));
interface Run { backend: string; dims: number[]; data: number[]; loadMs: number; runMs: number; rssMb: number; native: boolean }

const TEXTS = [
  '怎么申请退货？',
  '客户想把买错的配件退回来，应该走什么流程',
  '今天广州多云转阵雨，气温 18 到 24 度。',
  'How do I return a product?',
  '叉车的额定载重是 2000 公斤，提升高度 3 米；'.repeat(20),
];
const run = (backend: 'native' | 'wasm'): Run => JSON.parse(execFileSync(process.execPath, [child, backend], {
  input: JSON.stringify(TEXTS), encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '' },
})) as Run;
const vector = (r: Run, i: number): number[] => r.data.slice(i * r.dims[1]!, (i + 1) * r.dims[1]!);
const cosine = (a: number[], b: number[]): number =>
  a.reduce((sum, x, i) => sum + x * b[i]!, 0) / Math.sqrt(a.reduce((s, x) => s + x * x, 0) * b.reduce((s, x) => s + x * x, 0));

test('原生推理库在不在按文件判断：Intel Mac 没有，其余目标平台都有', () => {
  assert.equal(nativeOnnxAvailable('darwin', 'x64'), false);
  for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64'], ['linux', 'arm64'], ['win32', 'x64']] as const) {
    // 发行包只留本平台的那一份，所以只在开发目录（几份都在）里逐个核对
    if (fs.existsSync(path.join(path.dirname(child), '..', '..', '..', '..', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', platform))) {
      assert.equal(nativeOnnxAvailable(platform, arch), true, `${platform}-${arch}`);
    }
  }
});

test('wasm 推理：不加载原生库、不连外网，结果与原生一致', { skip: !fs.existsSync(model) && '随包向量模型不在' }, (t) => {
  const wasm = run('wasm');
  assert.equal(wasm.backend, 'wasm');
  assert.equal(wasm.native, false, '走 wasm 时不该再加载原生库');
  assert.deepEqual(wasm.dims, [TEXTS.length, 512]);
  assert.ok(cosine(vector(wasm, 0), vector(wasm, 1)) > cosine(vector(wasm, 0), vector(wasm, 2)) + 0.1, '意思相近的要比不相干的更像');
  if (!nativeOnnxAvailable()) return;
  const native = run('native');
  assert.equal(native.backend, 'native');
  assert.equal(native.native, true, '走原生推理时应能观测到实际加载的原生库');
  TEXTS.forEach((text, i) => {
    const same = cosine(vector(native, i), vector(wasm, i));
    assert.ok(same > 0.9999, `「${text.slice(0, 12)}」两种推理的余弦只有 ${same}`);
  });
  t.diagnostic(`原生：加载 ${native.loadMs}ms，推理 ${native.runMs}ms，内存 ${native.rssMb}MB；wasm：加载 ${wasm.loadMs}ms，推理 ${wasm.runMs}ms，内存 ${wasm.rssMb}MB`);
});
