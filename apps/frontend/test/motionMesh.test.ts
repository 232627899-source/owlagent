import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { motionMesh } from '../src/visual/motionMesh';

function testWorker(methods: Pick<Worker, 'postMessage' | 'terminate'>): Worker {
  return Object.assign(new EventTarget(), methods, {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
  });
}

function carrier() {
  const body = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 3, 220, 210), new THREE.MeshStandardMaterial());
  body.add(mesh);
  return { body, mesh };
}

test('播放精简只影响大件绘制，原始索引、查看和导出不受影响', () => {
  const { body, mesh } = carrier();
  const original = mesh.geometry;
  let jobs = 0, sent = 0, closed = 0;
  const worker = testWorker({
    postMessage({ points, indices }: { points: Float32Array; indices: Uint32Array }) {
      sent++;
      assert.notEqual(points.buffer, original.getAttribute('position').array.buffer);
      assert.notEqual(indices.buffer, original.index!.array.buffer);
    },
    terminate() { closed++; },
  });
  const view = motionMesh(body, () => { jobs++; return worker; });
  assert.equal(jobs, 0);
  body.visible = false;
  view.draw(() => {});
  assert.equal(jobs, 0);
  body.visible = true;
  view.draw(() => assert.equal(mesh.geometry, original));
  assert.equal(sent, 1);
  worker.onmessage!(new MessageEvent('message', { data: new Uint32Array([0, 1, 2]) }));
  assert.equal(closed, 1);
  let freed = 0;
  view.draw(() => {
    assert.notEqual(mesh.geometry, original);
    assert.equal(mesh.geometry.index!.count, 3);
    assert.equal(mesh.geometry.attributes.position, original.attributes.position);
    mesh.geometry.addEventListener('dispose', () => freed++);
  });
  assert.equal(mesh.geometry, original);
  assert.throws(() => view.draw(() => { throw new Error('interrupted'); }), /interrupted/);
  assert.equal(mesh.geometry, original);
  view.dispose();
  assert.equal(freed, 1);
  assert.equal(jobs, 1);
});

test('不处理透明罩、小网格。预览关闭时终止后台处理，迟到的消息不改变几何', () => {
  const { body, mesh } = carrier();
  const original = mesh.geometry;
  mesh.material.transparent = true;
  body.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
  let jobs = 0, closed = 0;
  const worker = testWorker({ postMessage() {}, terminate() { closed++; } });
  const launch = () => { jobs++; return worker; };
  const clear = motionMesh(body, launch);
  clear.draw(() => assert.equal(mesh.geometry, original));
  assert.equal(jobs, 0);
  clear.dispose();
  mesh.material.transparent = false;
  const view = motionMesh(body, launch);
  view.draw(() => {});
  assert.equal(jobs, 1);
  view.dispose();
  worker.onmessage!(new MessageEvent('message', { data: new Uint32Array([2, 1, 0]) }));
  assert.equal(mesh.geometry, original);
  assert.equal(closed, 1);
});

test('后台线程被禁用或启动失败时保持全精度，避免每帧重试', () => {
  const { body, mesh } = carrier();
  let jobs = 0;
  const original = mesh.geometry;
  const view = motionMesh(body, () => { jobs++; throw new Error('disabled'); });
  for (let i = 0; i < 6; i++) view.draw(() => assert.equal(mesh.geometry, original));
  assert.equal(jobs, 1);
  view.dispose();
});
