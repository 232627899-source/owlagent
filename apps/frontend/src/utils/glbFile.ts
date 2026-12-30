import { ui as uiText } from '../i18n/ui.js';
import { isModelDoc } from './mediaDoc';

// 预览只读取单文件 glTF 2.0，不让解析器加载文件引用的地址。大文件保留原始下载。
const LIMIT = 64 * 1024 * 1024;
const tooLarge = '模型较大，超出浏览器预览上限。请下载原件查看。';
const invalid = '模型数据不完整，无法预览。请重新生成或下载原件检查。';
const unsupported = '该模型包含外部资源或暂不支持的格式，请下载原件查看。';
export class PreviewError extends Error { override name = 'PreviewError'; }

function check(condition: unknown, message = invalid): asserts condition {
  if (!condition) throw new PreviewError(message);
}
function size(n: number, max: number): void {
  check(Number.isSafeInteger(n) && n >= 0 && n <= max, tooLarge);
}

interface ModelData {
  asset: { version: string };
  buffers: { byteLength: number }[];
  bufferViews: { buffer: number; byteOffset?: number; byteLength: number }[];
  accessors: { count: number; bufferView?: number; sparse?: unknown }[];
  nodes: { children?: number[] }[];
  images?: { bufferView: number; mimeType: string }[];
}

// 在交给图片解码器之前限制展开后的像素数，避免几张大贴图占满低配电脑的内存。
function pixels(view: DataView, mime: string): number {
  if (mime === 'image/png' && view.byteLength >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
    return view.getUint32(16) * view.getUint32(20);
  }
  if (mime === 'image/jpeg' && view.getUint16(0) === 0xffd8) {
    for (let i = 2; i + 9 < view.byteLength && view.getUint8(i) === 0xff;) {
      const marker = view.getUint8(i + 1);
      if (marker >= 0xc0 && marker <= 0xc3) return view.getUint16(i + 5) * view.getUint16(i + 7);
      if (marker === 0xda) break;
      i += marker === 0xff ? 1 : 2 + view.getUint16(i + 2);
    }
  }
  throw new PreviewError(unsupported);
}

export function validateGlb(data: ArrayBuffer): void {
  size(data.byteLength, LIMIT);
  const view = new DataView(data);
  const word = (i: number) => view.getUint32(i, true);
  check(data.byteLength >= 32 && word(0) === 0x46546c67 && word(4) === 2 && word(8) === data.byteLength);
  const length = word(12);
  const start = 28 + length;
  check(word(16) === 0x4e4f534a && length <= 4 * 1024 * 1024 && start <= data.byteLength);
  check(word(start - 4) === 0x004e4942 && word(start - 8) === data.byteLength - start);
  const model: ModelData = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, length)), (k, v) => {
    check(!['uri', '__proto__', 'constructor', 'prototype', 'EXT_meshopt_compression', 'KHR_draco_mesh_compression'].includes(k), unsupported);
    return v;
  });
  check(model?.asset?.version === '2.0' && model.buffers?.length === 1 && model.buffers[0].byteLength <= data.byteLength - start);
  check(Array.isArray(model.bufferViews) && Array.isArray(model.accessors) && Array.isArray(model.nodes));
  size(model.nodes.length, 8192);
  size(model.bufferViews.length, 16384);
  size(model.images?.length ?? 0, 64);
  let values = 0;
  for (const a of model.accessors) {
    check(!a.sparse && a.bufferView != null && model.bufferViews[a.bufferView], unsupported);
    size(a.count, 8_000_000);
    size(values += a.count, 12_000_000);
  }
  for (const b of model.bufferViews) {
    check(b.buffer === 0);
    size(b.byteOffset ?? 0, model.buffers[0].byteLength);
    size(b.byteLength, model.buffers[0].byteLength - (b.byteOffset ?? 0));
  }
  let total = 0;
  for (const image of model.images ?? []) {
    const b = model.bufferViews[image.bufferView];
    check(b && b.byteLength >= 10);
    const count = pixels(new DataView(data, start + (b.byteOffset ?? 0), b.byteLength), image.mimeType);
    size(count, 4096 * 4096);
    size(total += count, 32 * 1024 * 1024);
  }
  // 同一节点不能属于两个父节点或成为自己的祖先。
  const parents = new Map<number, number>();
  model.nodes.forEach((node, index) => {
    for (const child of node.children ?? []) {
      check(Number.isInteger(child) && model.nodes[child] && !parents.has(child));
      parents.set(child, index);
    }
  });
  for (const node of parents.keys()) {
    let depth = 0;
    for (let p = parents.get(node); p != null; p = parents.get(p)) size(++depth, 128);
  }
}

export async function readGlb(url: string, headers: HeadersInit, signal: AbortSignal): Promise<ArrayBuffer> {
  check(isModelDoc({ url }), unsupported);
  const res = await fetch(url, { headers, signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new PreviewError(res.status === 404 ? uiText('找不到模型文件，可能已被清理。') : uiText('无法读取模型，请检查当前账号的访问权限或稍后重试。'));
  }
  const reader = res.body.getReader();
  const parts: BlobPart[] = [];
  try {
    size(Number(res.headers.get('content-length') || 0), LIMIT);
    let n = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size(n += value.byteLength, LIMIT);
      parts.push(value as Uint8Array<ArrayBuffer>);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  signal.throwIfAborted();
  const buffer = await new Blob(parts).arrayBuffer();
  signal.throwIfAborted();
  try { validateGlb(buffer); }
  catch (e) { throw e instanceof PreviewError ? e : new PreviewError(invalid); }
  return buffer;
}
