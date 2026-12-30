import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isModelDoc } from '../src/utils/mediaDoc';
import { readGlb, validateGlb, PreviewError } from '../src/utils/glbFile';

const local = '/api/media/admin/files/task-123abc.glb';
function glb(fields: Record<string, unknown> = {}, bin = new Uint8Array(16)) {
  const text = JSON.stringify({
    asset: { version: '2.0' }, buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteLength: bin.length }], accessors: [{ count: 1, bufferView: 0 }],
    nodes: [{ children: [1] }, {}], ...fields,
  });
  const data = new TextEncoder().encode(text);
  const length = Math.ceil(data.length / 4) * 4;
  const buf = new ArrayBuffer(28 + length + bin.length);
  const header = new Uint32Array(buf);
  header.set([0x46546c67, 2, buf.byteLength, length, 0x4e4f534a]);
  new Uint8Array(buf, 20, length).fill(32).set(data);
  header.set([bin.length, 0x004e4942], 5 + length / 4);
  new Uint8Array(buf, 28 + length).set(bin);
  return buf;
}

test('三维文件卡只为当前服务保存的模型提供预览', () => {
  for (const url of [local, '/api/media/工作区-1/files/45d17-567.glb']) assert.equal(isModelDoc({url}), true);
  for (const url of [local + '?url=x', local + '.exe', 'https://x.test' + local, '//x.test' + local, local + '#x',
    local.replace('admin', '..'), local.replace('admin', '%2e%2e'), local.replace('admin', 'admin\\..'),
    local.replace('files', 'videos'), local.replace('files', 'files/..')]) {
    assert.equal(isModelDoc({ url }), false, url);
  }
});

test('GLB 预检能识别缺块、越界的缓冲区以及外部资源', () => {
  assert.doesNotThrow(() => validateGlb(glb()));
  for (const buf of [
    glb().slice(0, -1), new ArrayBuffer(0), glb({ buffers: [{ byteLength: 500 }] }),
    glb({ bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 16 }] }),
    glb({ images: [{ uri: 'https://outside.invalid/file' }] }),
    glb({ buffers: [{ uri: 'data:application/octet-stream;base64,AA==', byteLength: 1 }] }),
    glb({ bufferViews: [{ buffer: 0, extensions: { EXT_meshopt_compression: {} } }] }),
  ]) assert.throws(() => validateGlb(buf), PreviewError);
});

test('模型预览限制节点循环、异常图像大小和超量几何', () => {
  const pixels = new Uint8Array(24);
  const v = new DataView(pixels.buffer);
  v.setUint32(0, 0x89504e47);
  v.setUint32(12, 0x49484452);
  v.setUint32(16, 2048);
  v.setUint32(20, 2048);
  const image = { images: [{ bufferView: 0, mimeType: 'image/png' }] };
  assert.doesNotThrow(() => validateGlb(glb(image, pixels)));
  v.setUint32(16, 1000000);
  for (const buf of [
    glb(image, pixels), glb({ nodes: [{ children: [0] }] }), glb({ nodes: [{ children: [1] }, { children: [0] }] }),
    glb({ accessors: [{ count: 9000000, bufferView: 0 }] }),
    glb({ accessors: [{ count: 7000000, bufferView: 0 }, { count: 7000000, bufferView: 0 }] }),
  ]) assert.throws(() => validateGlb(buf), PreviewError);
});

test('只取同源模型，拒绝重定向、大响应和已清理的文件', async t => {
  const signal = new AbortController().signal;
  const buf = glb();
  let response = () => new Response(buf);
  const request = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, local);
    assert.equal(options.signal, signal);
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    return response();
  });
  await assert.rejects(readGlb('https://outside.invalid' + local, {}, signal), PreviewError);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await readGlb(local, {}, signal), buf);
  response = () => new Response(buf, { status: 404 });
  await assert.rejects(readGlb(local, {}, signal), /已被清理/);
  response = () => new Response(buf, { headers: { 'Content-Length': String(65 * 1024 * 1024) } });
  await assert.rejects(readGlb(local, {}, signal), /预览上限/);
});
