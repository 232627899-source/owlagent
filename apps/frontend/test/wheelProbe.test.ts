import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { closeupDraw, prioritizePanels, wheelProbe } from '../src/visual/wheelProbe';

function direction(x: number, y: number, far: number) {
  return new THREE.Raycaster(new THREE.Vector3(x, y, 4), new THREE.Vector3(0, 0, -1), 0, far);
}

test('轮位取景分块与完整射线结果一致，兼容索引、非索引、旋转和缩放的网格', () => {
  const shape = new THREE.SphereGeometry(1, 57, 34);
  const front = new THREE.Mesh(shape, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const back = new THREE.Mesh(shape.toNonIndexed(), new THREE.MeshBasicMaterial({ side: THREE.BackSide }));
  front.position.set(-0.43, 0.12, 0.24);
  back.position.set(0.5, -0.18, -0.13);
  back.scale.set(1.12, 0.92, 0.86);
  const meshes = [front, back];
  for (let i = 0; i < 3; i++) {
    front.rotation.y += 0.45;
    back.rotation.x -= 0.38;
    meshes.forEach(m => m.updateMatrixWorld());
    const first = wheelProbe(meshes);
    for (let j = 0; j < 36; j++) {
      const ray = direction(Math.sin(j * 1.43) * 1.3, Math.cos(j * 2.73), j % 4 === 2 ? 3.3 : 6);
      const expected = ray.intersectObjects(meshes, false)[0]?.object;
      assert.equal(first(ray), expected);
    }
    for (const m of meshes) assert.deepEqual(m.geometry.drawRange, { start: 0, count: Infinity });
  }
});

test('局部显示的几何体不扩大绘制范围，关闭图层不拦截视线', () => {
  const shape = new THREE.PlaneGeometry(2, 2, 44, 40);
  const hidden = new THREE.Mesh(shape);
  const rear = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  rear.position.z = -1;
  rear.updateMatrixWorld();
  const ray = direction(0.01, 0.02, 7);
  shape.setDrawRange(0, 6);
  assert.equal(wheelProbe([hidden, rear])(ray), rear);
  assert.deepEqual(shape.drawRange, { start: 0, count: 6 });
  shape.setDrawRange(0, Infinity);
  hidden.layers.set(1);
  assert.equal(wheelProbe([hidden, rear])(ray), rear);
});

test('射线求交异常时可继续完整显示车身', () => {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2, 55, 42));
  mesh.raycast = () => { throw new Error('模拟中断'); };
  assert.throws(() => wheelProbe([mesh])(direction(0, 0, 5)), /模拟中断/);
  assert.deepEqual(mesh.geometry.drawRange, { start: 0, count: Infinity });
});

test('车轮特写仅跳过完全出画的车架面组，绘制异常也会还原选角用的网格', () => {
  const shape = new THREE.PlaneGeometry(200, 100, 400, 180);
  const body = new THREE.Mesh(shape, new THREE.MeshBasicMaterial());
  const camera = new THREE.PerspectiveCamera(36, 2, .1, 1000);
  camera.position.set(0, 0, 4);
  const closeup = closeupDraw(body);
  let released = false;
  assert.throws(() => closeup.draw(camera, () => {
    const g = body.geometry;
    assert.notEqual(g, shape);
    assert.ok(g.drawRange.count > 0 && g.drawRange.count < shape.index!.count * .1);
    g.addEventListener('dispose', () => { released = true; });
    // 画幅内的射线命中位置及正反面规则都不变。
    for (const x of [-1.8, -.5, 0, .5, 2.0]) {
      const hit = new THREE.Raycaster(new THREE.Vector3(x, .05, 4), new THREE.Vector3(0, 0, -1));
      assert.ok(hit.intersectObject(body).length);
    }
    throw new Error('render stopped');
  }), /render stopped/);
  assert.equal(body.geometry, shape);
  assert.equal(shape.drawRange.count, Infinity);
  body.position.z = 8;
  closeup.draw(camera, () => assert.equal(body.geometry.drawRange.count, 0));
  body.position.z = -600;
  closeup.draw(camera, () => assert.equal(body.geometry, shape));
  closeup.dispose();
  assert.equal(released, true);
});

test('只为不透明双面机壳修正深度，保留单面板、透明罩和几何坐标', () => {
  const shell = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
  const shield = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide, transparent: true });
  const plate = new THREE.MeshStandardMaterial();
  const body = new THREE.Mesh(new THREE.BoxGeometry(), [shell, shield, plate]);
  const previous = [shell, shield, plate].map(m => m.onBeforeCompile);
  const shape = body.geometry.attributes.position.array.slice();
  prioritizePanels(body);
  assert.notEqual(shell.onBeforeCompile, previous[0]);
  assert.equal(shield.onBeforeCompile, previous[1]);
  assert.equal(plate.onBeforeCompile, previous[2]);
  assert.deepEqual(body.geometry.attributes.position.array, shape);
  const program = { vertexShader: THREE.ShaderLib.standard.vertexShader } as Parameters<typeof shell.onBeforeCompile>[0];
  shell.onBeforeCompile(program, {} as THREE.WebGLRenderer);
  assert.match(program.vertexShader, /#include <project_vertex>\s+if \(dot\(transformedNormal, mvPosition.xyz\)/);
  assert.equal(shell.side, THREE.DoubleSide);
});
