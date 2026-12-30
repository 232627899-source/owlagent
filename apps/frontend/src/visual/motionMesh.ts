import * as THREE from 'three';
import { indexedPart, withIndex } from './wheelProbe';
import type { MotionPart } from './motionMesh.worker';

// 启用条件是实际持续掉帧，大网格每次只发送一块。后台处理期间仍显示原件。
export function motionMesh(body: THREE.Object3D, launch = () =>
  new Worker(new URL('./motionMesh.worker.ts', import.meta.url), { type: 'module' })) {
  const queue: THREE.Mesh[] = [];
  const ready: { mesh: THREE.Mesh; original: THREE.BufferGeometry; reduced: THREE.BufferGeometry }[] = [];
  let started = false;
  let worker: Worker | undefined;
  function stop() {
    worker?.terminate();
    worker = undefined;
    queue.length = 0;
  }
  function submit() {
    const mesh = queue.pop();
    if (!mesh || !worker) return stop();
    const original: THREE.BufferGeometry = mesh.geometry;
    worker.onmessage = ({ data }: MessageEvent<Uint32Array | null>) => {
      if (!worker) return;
      if (data?.length) {
        const reduced = withIndex(original, new THREE.BufferAttribute(data, 1));
        ready.push({ mesh, original, reduced });
      }
      submit();
    };
    try {
      const points = new Float32Array(original.getAttribute('position').array);
      const indices = new Uint32Array(original.index!.array);
      worker.postMessage({ points, indices } satisfies MotionPart, [points.buffer, indices.buffer]);
    } catch { stop(); }
  }
  function prepare() {
    started = true;
    body.traverse(o => {
      if (!indexedPart(o, 36000) || o.material.transparent) return;
      const pos = o.geometry.getAttribute('position');
      if (!(pos instanceof THREE.BufferAttribute) || !(pos.array instanceof Float32Array) || pos.itemSize !== 3) return;
      queue.push(o);
    });
    if (queue.reduce((n, o) => n + o.geometry.index!.count, 0) < 240000) return stop();
    queue.sort((a, b) => a.geometry.index!.count - b.geometry.index!.count);
    try {
      worker = launch();
      worker.onerror = stop;
      worker.onmessageerror = stop;
      submit();
    } catch { stop(); }
  }
  return {
    draw(render: () => void) {
      if (!body.visible) return render();
      if (!started) prepare();
      try {
        for (const { mesh, reduced } of ready) mesh.geometry = reduced;
        render();
      } finally {
        for (const { mesh, original } of ready) mesh.geometry = original;
      }
    },
    dispose() {
      stop();
      for (const { reduced } of ready) reduced.dispose();
      ready.length = 0;
    }
  };
}
