import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 没有原生推理库的机器（目前只有 Intel 芯片的 Mac：onnxruntime-node 自 1.26 起不再带它的库）改用 wasm 版推理。
 * 两个推理包都是 transformers 自己的依赖，不新增任何东西；同一份模型、同样的结果，只是慢一些。
 *
 * transformers 在 node 里写死了加载 onnxruntime-node，库缺失时连它自己都导入不了。
 * 所以要在导入它**之前**，把这个包在模块缓存里换成 wasm 版（两者的接口相同，wasm 版也认 cpu 这个设备名）。
 */
interface OrtWeb {
  env: { wasm: { wasmPaths?: string; numThreads?: number } };
  InferenceSession: unknown;
  Tensor: unknown;
}

/** 从 transformers 自己的位置解析，取到的就是它要用的那两份。 */
const ortRequire = (): NodeJS.Require => createRequire(createRequire(import.meta.url).resolve('@huggingface/transformers'));

export function nativeOnnxAvailable(platform: string = process.platform, arch: string = process.arch): boolean {
  try {
    const dist = path.dirname(ortRequire().resolve('onnxruntime-node'));
    return fs.existsSync(path.join(dist, '..', 'bin', 'napi-v6', platform, arch, 'onnxruntime_binding.node'));
  } catch {
    return false;
  }
}

/**
 * 需要时切到 wasm 版，返回实际用的是哪一种。必须在第一次导入 transformers 之前调用。
 * OWL_EMBED_BACKEND=wasm 可以在任何机器上强制走 wasm（测试和对比用）。
 */
export function prepareOnnxBackend(): 'native' | 'wasm' {
  if (process.env.OWL_EMBED_BACKEND !== 'wasm' && nativeOnnxAvailable()) return 'native';
  let require: NodeJS.Require;
  try {
    require = ortRequire();
  } catch {
    return 'native'; // 连 transformers 都找不到：不在这里报错，交给导入它的地方去说
  }
  const entry = require.resolve('onnxruntime-node');
  const web = require.resolve('onnxruntime-web'); // 在 node 里解析到它专供 node 的那份；/wasm 那份给浏览器用，开多线程时会用 fetch 取本机文件，node 做不到
  const ort = require(web) as OrtWeb;
  // 不设的话 transformers 会指到外网的下载地址：断网就用不了，也不该让知识库检索去连外网。
  ort.env.wasm.wasmPaths = `${pathToFileURL(path.dirname(web)).href}/`;
  ort.env.wasm.numThreads = Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));
  require.cache[entry] = Object.assign(Object.create(Object.getPrototypeOf(require.cache[web]) as object) as NodeJS.Module, {
    id: entry, filename: entry, loaded: true, exports: ort, children: [], paths: [],
  });
  return 'wasm';
}
