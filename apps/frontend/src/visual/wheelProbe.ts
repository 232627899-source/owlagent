import * as THREE from 'three';

// 同一个刚体的轮廓不会随转向改变。只给大网格分块，局部包围盒在关闭预览后可随几何体释放。
const chunk = 128 * 3;
const ranges = new WeakMap<THREE.BufferGeometry, THREE.Box3[]>();

function blocks(geometry: THREE.BufferGeometry, count: number) {
  let boxes = ranges.get(geometry);
  if (boxes) return boxes;
  const position = geometry.getAttribute('position'), index = geometry.index;
  const point = new THREE.Vector3();
  boxes = [];
  for (let start = 0; start < count; start += chunk) {
    const box = new THREE.Box3();
    for (let i = start, end = Math.min(count, start + chunk); i < end; i++) {
      box.expandByPoint(point.fromBufferAttribute(position, index ? index.getX(i) : i));
    }
    boxes.push(box);
  }
  ranges.set(geometry, boxes);
  return boxes;
}

/** 同一次选角中矩阵不变。只对射线穿过的连续面组做精确求交，仍使用 Three 的面朝向与距离规则。 */
export function wheelProbe(meshes: THREE.Mesh[]) {
  const targets = meshes.map(mesh => {
    const g = mesh.geometry;
    const count = g.index?.count ?? g.getAttribute('position')?.count ?? 0;
    if (count < 12 * chunk || mesh instanceof THREE.SkinnedMesh || mesh instanceof THREE.InstancedMesh ||
        mesh.morphTargetInfluences?.length || g.drawRange.start !== 0 || g.drawRange.count !== Infinity) {
      return { mesh };
    }
    return { mesh, count, inverse: new THREE.Matrix4().copy(mesh.matrixWorld).invert() };
  });
  const local = new THREE.Ray();
  const hits: THREE.Intersection[] = [];
  return (ray: THREE.Raycaster): THREE.Object3D | undefined => {
    hits.length = 0;
    for (const { mesh, count, inverse } of targets) {
      if (!mesh.layers.test(ray.layers)) continue;
      if (!inverse || !count) {
        mesh.raycast(ray, hits);
        continue;
      }
      const g = mesh.geometry;
      local.copy(ray.ray).applyMatrix4(inverse);
      if (g.boundingBox && !local.intersectsBox(g.boundingBox)) continue;
      const boxes = blocks(g, count);
      try {
        for (let j = 0; j < boxes.length; j++) {
          if (!local.intersectsBox(boxes[j])) continue;
          const start = j * chunk;
          while (j + 1 < boxes.length && local.intersectsBox(boxes[j + 1])) j++;
          g.setDrawRange(start, Math.min(count, (j + 1) * chunk) - start);
          mesh.raycast(ray, hits);
        }
      } finally {
        g.setDrawRange(0, Infinity);
      }
    }
    let first: THREE.Intersection | undefined;
    for (const hit of hits) if (!first || hit.distance < first.distance) first = hit;
    return first?.object;
  };
}

export function indexedPart(o: THREE.Object3D, min: number): o is THREE.Mesh<THREE.BufferGeometry, THREE.Material> {
  if (!(o instanceof THREE.Mesh) || o instanceof THREE.SkinnedMesh || o instanceof THREE.InstancedMesh ||
      o.morphTargetInfluences?.length || Array.isArray(o.material)) return false;
  const g: THREE.BufferGeometry = o.geometry;
  return !!g.index && g.index.count >= min && !g.groups.length && g.drawRange.start === 0 && g.drawRange.count === Infinity;
}

export function withIndex(g: THREE.BufferGeometry, index: THREE.BufferAttribute) {
  const subset = new THREE.BufferGeometry();
  for (const [key, value] of Object.entries(g.attributes)) subset.setAttribute(key, value);
  if (!g.boundingSphere) g.computeBoundingSphere();
  subset.boundingSphere = g.boundingSphere;
  return subset.setIndex(index);
}

/** 车轮特写通常只看到车身的一小块。按相机的六个裁剪面排除完全在画幅外的面组。
 * 原网格在绘制后立即复位，选角、下载和整车查看始终使用所有原始三角形。
 */
export function closeupDraw(body: THREE.Object3D) {
  const matrix = new THREE.Matrix4(), frustum = new THREE.Frustum();
  const views = new Map<THREE.Mesh, THREE.BufferGeometry>();
  let found = false;
  function draw(camera: THREE.Camera, render: () => void) {
    if (!body.visible) return render();
    if (!found) {
      body.traverse(mesh => {
        if (!indexedPart(mesh, 300 * chunk)) return;
        const g = mesh.geometry;
        const index = new THREE.BufferAttribute(g.index!.array.slice(), 1).setUsage(THREE.DynamicDrawUsage);
        views.set(mesh, withIndex(g, index));
      });
      found = true;
    }
    if (!views.size) return render();
    camera.updateMatrixWorld();
    body.updateWorldMatrix(true, true);
    const original = new Map<THREE.Mesh, THREE.BufferGeometry>();
    try {
      for (const [mesh, subset] of views) {
        const g: THREE.BufferGeometry = mesh.geometry;
        const from = g.index!, to = subset.index!;
        frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(mesh.matrixWorld));
        const boxes = blocks(g, from.count);
        let count = 0;
        for (let j = 0; j < boxes.length; j++) {
          if (!frustum.intersectsBox(boxes[j])) continue;
          const start = j * chunk;
          while (j + 1 < boxes.length && frustum.intersectsBox(boxes[j + 1])) j++;
          const end = Math.min(from.count, (j + 1) * chunk);
          to.array.set(from.array.subarray(start, end), count);
          count += end - start;
        }
        if (count >= from.count * .9) continue;
        to.clearUpdateRanges();
        if (count) to.addUpdateRange(0, count);
        to.needsUpdate = true;
        subset.setDrawRange(0, count);
        original.set(mesh, g);
        mesh.geometry = subset;
      }
      render();
    } finally {
      for (const [mesh, g] of original) mesh.geometry = g;
    }
  }
  return {
    draw,
    dispose() {
      for (const g of views.values()) g.dispose();
      views.clear();
    },
  };
}

// 装配件的内外面可能精确重合。仅把双面不透明板的背面深度稍微推后，保留单层板和检修孔。
// 只在顶点阶段处理，避免逐像素写深度，也不改变拾取、轮轴坐标和导出的 GLB。
export function prioritizePanels(body: THREE.Object3D) {
  body.traverse(o => {
    if (!(o instanceof THREE.Mesh)) return;
    for (const material of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!(material instanceof THREE.MeshStandardMaterial) || material.transparent || material.side !== THREE.DoubleSide) continue;
      material.onBeforeCompile = shader => {
        shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
          if (dot(transformedNormal, mvPosition.xyz) > 0.0) gl_Position.z += 0.0000008 * gl_Position.w;
        `);
      };
    }
  });
}
