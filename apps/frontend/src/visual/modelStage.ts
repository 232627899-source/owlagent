import { ui as uiText } from '../i18n/ui.js';
import * as THREE from 'three';
import { closeupDraw, prioritizePanels, wheelProbe } from './wheelProbe';
import { motionMesh } from './motionMesh';
import { playbackResolution } from './playbackResolution';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { roomLight } from './roomLight';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { PreviewError, readGlb } from '../utils/glbFile';

export type ViewAngle = 'overview' | 'side' | 'bottom' | number;
export interface ModelStage {
  duration: number;
  wheels: number;
  view: (angle: ViewAngle) => void;
  shell: (visible: boolean) => void;
  seek: (seconds: number) => void;
  play: (speed: number) => void;
  dispose: () => void;
}

function release(root: THREE.Object3D) {
  const objects = new Set<THREE.Material | THREE.BufferGeometry | THREE.Texture>();
  root.traverse((obj) => {
    const { geometry, material } = obj as THREE.Mesh;
    if (geometry) objects.add(geometry);
    if (material) for (const m of Array.isArray(material) ? material : [material]) {
      objects.add(m);
      for (const v of Object.values(m)) if (v instanceof THREE.Texture) objects.add(v);
    }
  });
  for (const obj of objects) {
    obj.dispose();
    if (obj instanceof THREE.Texture && typeof ImageBitmap !== 'undefined' && obj.image instanceof ImageBitmap) obj.image.close();
  }
}

function wheelTone(wheel: THREE.Object3D) {
  let tone = 0.12;
  wheel.traverse(o => {
    if (!(o instanceof THREE.Mesh)) return;
    const materials: THREE.Material[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of materials) {
      if (!(m instanceof THREE.MeshStandardMaterial) || !/轮胎|实心胎|橡胶|聚氨酯|tyre|tire|rubber/i.test(m.name)) continue;
      const { r, g, b } = m.color;
      tone = 0.213 * r + 0.715 * g + 0.072 * b;
    }
  });
  return THREE.MathUtils.clamp((0.34 - tone) / 0.29, 0, 1);
}

function studioLights(scene: THREE.Scene, renderer: THREE.WebGLRenderer) {
  const key = new THREE.DirectionalLight(0xfff6ed, 1.55);
  const edge = new THREE.DirectionalLight(0xe0eeff, 1.1);
  scene.add(key, edge, new THREE.HemisphereLight(0xf7faff, 0xe5eaf5, 1.25));
  // 复用两盏灯。近看时从镜头上方照进轮井，在另一侧勾出轮缘，浅色胎面留出高光余量。
  return (camera: THREE.Camera, detail: number | undefined) => {
    if (detail === undefined) {
      key.position.set(4, 6, 3);
      edge.position.set(-3, 2, -4);
      key.intensity = 1.55;
      edge.intensity = 1.1;
      renderer.toneMappingExposure = 1.12;
      return;
    }
    key.position.set(0.46, 0.65, 1).applyQuaternion(camera.quaternion);
    edge.position.set(-1, 0.09, 0.12).applyQuaternion(camera.quaternion);
    key.intensity = 1.42 + 1.35 * detail;
    edge.intensity = 0.93 + 0.8 * detail;
    renderer.toneMappingExposure = 0.94 + 0.50 * detail;
  };
}

async function light(scene: THREE.Scene, renderer: THREE.WebGLRenderer) {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const texture = await roomLight();
      scene.environment = texture;
      scene.environmentIntensity = 0.62;
      return texture;
    } catch { /* 旧浏览器缺少解压能力时使用实时室内反射。 */ }
  }
  if (!renderer.extensions.has('EXT_color_buffer_float')) return;
  const room = new RoomEnvironment();
  const generator = new THREE.PMREMGenerator(renderer);
  try {
    const map = generator.fromScene(room, 0.04, 0.1, 40, { size: 128 });
    scene.environment = map.texture;
    scene.environmentIntensity = 0.62;
    return map;
  } finally {
    room.dispose();
    generator.dispose();
  }
}

function createGround(bounds: THREE.Box3, radius: number, wheels: THREE.Object3D[]) {
  const floor = new THREE.Group();
  // 固定在地面上的淡网格只用于运动参照，远处逐渐隐去，底部视角完全让开。
  const tile = document.createElement('canvas');
  tile.width = tile.height = 768;
  const pen = tile.getContext('2d')!;
  pen.strokeStyle = '#8e9fb2';
  pen.lineWidth = 1.4;
  for (let n = 0; n <= 768; n += 32) {
    pen.moveTo(n, 0); pen.lineTo(n, 768);
    pen.moveTo(0, n); pen.lineTo(768, n);
  }
  pen.stroke();
  const edge = pen.createRadialGradient(384, 384, 80, 384, 384, 380);
  edge.addColorStop(0, '#000');
  edge.addColorStop(1, 'transparent');
  pen.globalCompositeOperation = 'destination-in';
  pen.fillStyle = edge;
  pen.fillRect(0, 0, 768, 768);
  const grid = new THREE.Mesh(new THREE.PlaneGeometry(radius * 7.2, radius * 7.2),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(tile), transparent: true, opacity: 0.21, depthWrite: false }));
  grid.rotation.x = -Math.PI / 2;
  floor.add(grid);

  const map = document.createElement('canvas');
  map.width = map.height = 128;
  const ctx = map.getContext('2d')!;
  const fade = ctx.createRadialGradient(64, 64, 2, 64, 64, 64);
  fade.addColorStop(0, '#000');
  fade.addColorStop(0.58, 'rgba(0,0,0,.38)');
  fade.addColorStop(1, 'transparent');
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, 128, 128);
  const ink = new THREE.CanvasTexture(map);
  const plane = new THREE.PlaneGeometry(1, 1);
  const soft = new THREE.MeshBasicMaterial({ map: ink, color: 0x10141a, transparent: true, opacity: 0.44, depthWrite: false });
  const dark = soft.clone();
  dark.opacity = 0.68;
  function shadow(width: number, depth: number, material: THREE.Material) {
    const mesh = new THREE.Mesh(plane, material);
    mesh.scale.set(width, depth, 1);
    mesh.rotation.order = 'YXZ';
    mesh.rotation.x = -Math.PI / 2;
    floor.add(mesh);
    return mesh;
  }
  const size = bounds.getSize(new THREE.Vector3());
  const shade = shadow(1.65 * size.x, 1.58 * size.z, soft);
  const contacts = wheels.map(wheel => {
    const r = Number(wheel.userData.radius);
    return shadow(1.44 * r, 2.14 * r, dark);
  });
  // 高位料箱车的轮径可能仅有车高的百分之一，留缝按最小轮径限制。
  const clearance = wheels.reduce((gap, wheel) => Math.min(gap, Number(wheel.userData.radius) * 0.005), radius * 0.002);
  floor.position.y = bounds.min.y - clearance;
  const xyz = new THREE.Vector3(), heading = new THREE.Euler(0, 0, 0, 'YXZ'), orient = new THREE.Quaternion();
  function align(position: THREE.Vector3, rotation: THREE.Quaternion) {
    shade.position.set(position.x, 0, position.z);
    shade.rotation.y = heading.setFromQuaternion(rotation).y;
    const step = radius * 0.3;
    grid.position.set(Math.round(position.x / step) * step, 0, Math.round(position.z / step) * step);
    wheels.forEach((wheel, i) => {
      wheel.getWorldPosition(xyz);
      contacts[i].position.set(xyz.x, 0, xyz.z);
      contacts[i].rotation.y = heading.setFromQuaternion(wheel.parent!.getWorldQuaternion(orient)).y;
    });
  }
  return { floor, align, shade };
}

// 只在切入轮组时取样，避开挡泥板、货叉及相邻轮子。播放时沿用该方向，不反复投射射线。
function wheelView(root: THREE.Object3D, wheel: THREE.Object3D, side: number, rotation: THREE.Quaternion) {
  const r = Number(wheel.userData.radius);
  const center = wheel.getWorldPosition(new THREE.Vector3());
  const ray = new THREE.Raycaster();
  ray.far = 9 * r;
  const objects: THREE.Mesh[] = [];
  root.updateWorldMatrix(true, true);
  root.traverseVisible(o => { if (o instanceof THREE.Mesh) objects.push(o); });
  const firstHit = wheelProbe(objects);
  let best = new THREE.Vector3(side, -2.5, 0.55), score = -1;
  for (const dir of [[side, .16, .36], [side, -.82, .32], [side, -1.7, .72], [-.4 * side, -2, .6], [.18 * side, -2, -.42]]) {
    const axis = new THREE.Vector3(...dir).normalize();
    const world = axis.clone().applyQuaternion(rotation);
    const front = center.clone().addScaledVector(world, 7 * r);
    const across = new THREE.Vector3(world.z, 0, -world.x).normalize();
    const up = new THREE.Vector3().crossVectors(world, across);
    let hits = 0;
    // 轴心的止退螺帽属于固定支架。取样点落在轮辋和胎身上，避免把螺帽当成遮挡物。
    for (const [x,y] of [[0,-.32], [.42,-.12], [-.42,-.12], [0,.42]]) {
      const aim = center.clone().addScaledVector(across, r*x).addScaledVector(up, r*y);
      ray.set(front, aim.sub(front).normalize());
      let obj: THREE.Object3D | null = firstHit(ray) ?? null;
      while (obj && obj !== wheel) obj = obj.parent;
      if (obj === wheel) hits++;
      else if (x === 0 && y < 0) break;
    }
    if (hits > score) { best = axis; score = hits; }
    if (score === 4) break;
  }
  return best;
}

export async function createStage(
  canvas: HTMLCanvasElement, url: string, headers: HeadersInit, signal: AbortSignal,
  onTime: (time: number) => void, onError: (message: string) => void,
): Promise<ModelStage> {
  signal.throwIfAborted();
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' });
  if (!gl) throw new PreviewError(uiText('浏览器无法使用 WebGL 2，请开启图形加速后重试，或下载模型查看。'));
  const scene = new THREE.Scene();
  let renderer: THREE.WebGLRenderer | undefined;
  let controls: OrbitControls | undefined;
  let observer: ResizeObserver | undefined;
  let map: THREE.WebGLRenderTarget | THREE.CompressedCubeTexture | undefined;
  let mixer: THREE.AnimationMixer | undefined;
  let motion: ReturnType<typeof motionMesh> | undefined;
  let detail: ReturnType<typeof closeupDraw> | undefined;
  let frame = 0, disposed = false, last = 0;
  const lost = () => { if (!disposed) onError(uiText('浏览器已暂停三维显示，请关闭其他高负载页面后重试。')); };
  const visibility = () => { last = 0; if (!document.hidden) wake?.(); };
  let wake: (() => void) | undefined;
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    observer?.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    canvas.removeEventListener('webglcontextlost', lost);
    mixer?.stopAllAction();
    controls?.dispose();
    motion?.dispose();
    detail?.dispose();
    release(scene);
    map?.dispose();
    renderer?.dispose();
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
  try {
    const buffer = await readGlb(url, headers, signal);
    const manager = new THREE.LoadingManager();
    // 仅允许解析器为内嵌贴图创建的临时对象 URL。
    manager.setURLModifier((path) => {
      if (path.startsWith('blob:')) return path;
      throw new PreviewError(uiText('模型需要外部文件，请下载原件查看。'));
    });
    const asset = await new GLTFLoader(manager).parseAsync(buffer, '');
    const root = asset.scene;
    scene.add(root);
    signal.throwIfAborted();
    renderer = new THREE.WebGLRenderer({ canvas, context: gl, alpha: true, antialias: true });
    const resolution = playbackResolution();
    let width = 0, height = 0, ratio = 0;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    const illuminate = studioLights(scene, renderer);
    map = await light(scene, renderer);
    signal.throwIfAborted();

    const clip = asset.animations[0];
    const duration = clip && Number.isFinite(clip.duration) && clip.duration > 0 ? clip.duration : 0;
    if (duration) {
      mixer = new THREE.AnimationMixer(root);
      mixer.clipAction(clip).play();
      mixer.setTime(0);
    }
    const bounds = new THREE.Box3().setFromObject(root, true);
    const { center, radius } = bounds.getBoundingSphere(new THREE.Sphere());
    if (!Number.isFinite(radius) || radius <= 0) throw new PreviewError(uiText('未找到可以显示的模型。'));
    const carrier = root.getObjectByName('Carrier');
    const wheels: THREE.Object3D[] = [];
    if (carrier?.userData.driveVersion) carrier.traverse(o => {
      if (o.name.startsWith('Wheel_') && Number(o.userData.radius) > 0) wheels.push(o);
    });
    // 保持与离线渲染一致的固定轮号。GLB 原件使用 01…16 或 FL、FR、ML、MR、RL、RR。
    wheels.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const tones = wheels.map(wheelTone);
    const body = carrier?.getObjectByName('Body');
    if (body && wheels.length) {
      prioritizePanels(body);
      detail = closeupDraw(body);
      if (carrier?.userData.assembly === 'parts') motion = motionMesh(body);
    }
    const { floor, shade, align } = createGround(bounds, radius, wheels);
    scene.add(floor);
    const camera = new THREE.PerspectiveCamera(36, 1, radius / 1000, radius * 80);
    const orbit = controls = new OrbitControls(camera, canvas);
    orbit.minDistance = radius * 0.025;
    orbit.maxDistance = radius * 14;
    orbit.zoomToCursor = true;
    const offset = carrier ? carrier.worldToLocal(center.clone()) : center;
    const target = new THREE.Vector3(), position = new THREE.Vector3(), delta = new THREE.Vector3();
    const rotation = new THREE.Quaternion(), turn = new THREE.Quaternion();
    let time = 0, speed = 0, angle: ViewAngle = 'overview';
    function updateFocus() {
      if (carrier) {
        carrier.localToWorld(position.copy(offset));
        turn.copy(rotation).invert();
        carrier.getWorldQuaternion(rotation);
        if (angle !== 'overview') {
          turn.premultiply(rotation);
          camera.position.sub(target).applyQuaternion(turn).add(target);
          orbit.target.sub(target).applyQuaternion(turn).add(target);
        }
      } else position.copy(center);
      align(position, rotation);
      if (typeof angle === 'number') wheels[angle].getWorldPosition(position);
      delta.copy(position).sub(target);
      camera.position.add(delta);
      orbit.target.add(delta);
      target.copy(position);
    }
    function requestDraw() {
      if (!frame && !disposed) frame = requestAnimationFrame(draw);
    }
    function seek(t: number) {
      time = Math.max(0, Math.min(duration, t));
      // 保留末帧。持续循环的动作允许拖回任意一帧，不会停在结尾。
      mixer?.setTime(Math.min(time, Math.max(0, duration - 0.00001)));
      updateFocus();
      onTime(time);
      requestDraw();
    }
    function draw(now: number) {
      if (disposed) return;
      // 等到控制栏完成布局再按实际可见高度绘制，避免首帧立即被另一张整帧覆盖。
      if (!width || !height) resize();
      if (!width || !height) { frame = 0; return; }
      if (speed && last && !document.hidden && now - last < 1000 / 30 - 1) {
        frame = requestAnimationFrame(draw);
        return;
      }
      try {
        if (speed && last && !document.hidden) seek((time + speed * (now - last) / 1000) % duration);
        const next = resolution(Boolean(speed), last ? now - last : 0, width, height, devicePixelRatio);
        if (width && height && ratio !== next) {
          ratio = next;
          renderer!.setDrawingBufferSize(width, height, ratio);
        }
        last = now;
        orbit.update();
        floor.visible = camera.position.y > floor.position.y + radius * 0.015;
        illuminate(camera, typeof angle === 'number' ? tones[angle] : angle === 'bottom' ? 0.64 : undefined);
        const render = () => renderer!.render(scene, camera);
        if (typeof angle === 'number' && detail) detail.draw(camera, render);
        else if (motion && speed && ratio < Math.min(devicePixelRatio, 1.5) &&
            camera.position.distanceTo(orbit.target) * fitScale() >= radius &&
            Math.min(width, height) * ratio <= 1000) motion.draw(render);
        else render();
        frame = 0;
        if (speed && !document.hidden) requestDraw();
      } catch { onError(uiText('三维预览中断，请重试或下载原件查看。')); }
    }
    function view(next: ViewAngle) {
      angle = next;
      updateFocus();
      const axis = new THREE.Vector3();
      let extent = radius;
      if (typeof angle === 'number') {
        const side = carrier!.worldToLocal(target.clone()).x >= 0 ? 1 : -1;
        extent = Math.min(radius, Number(wheels[angle].userData.radius) * 1.7);
        axis.copy(wheelView(root, wheels[angle], side, rotation));
      } else if (angle === 'bottom') axis.set(0.001, -1, 0.001);
      else if (angle === 'side') axis.set(1, 0.04, 0);
      else axis.set(1.1, 0.56, 1.15);
      orbit.target.copy(target);
      camera.position.copy(axis).applyQuaternion(rotation).setLength(1.06 * extent / fitScale()).add(target);
      orbit.update();
      requestDraw();
    }
    function fitScale() {
      return Math.sin(Math.atan(Math.tan(Math.PI * camera.fov / 360) * Math.min(camera.aspect, 1)));
    }
    function resize() {
      if (disposed || !canvas.clientWidth || !canvas.clientHeight) return;
      if (width === canvas.clientWidth && height === canvas.clientHeight) return;
      const previous = width ? fitScale() : 0;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      ratio = last = 0;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      if (!previous) return view(angle);
      // 侧栏收放或旋转屏幕只调整取景距离，保留已拖动的视角、缩放比例和观察中心。
      camera.position.sub(orbit.target).multiplyScalar(previous / fitScale()).add(orbit.target);
      orbit.update();
      requestDraw();
    }
    wake = requestDraw;
    document.addEventListener('visibilitychange', visibility);
    canvas.addEventListener('webglcontextlost', lost);
    orbit.addEventListener('change', requestDraw);
    observer = new ResizeObserver(resize);
    observer.observe(canvas);
    requestDraw();
    return {
      duration, wheels: body ? wheels.length : 0, dispose, seek, view,
      shell(visible) { if (body) body.visible = visible; shade.visible = visible; requestDraw(); },
      play(rate) { speed = duration ? rate : 0; last = 0; requestDraw(); },
    };
  } catch (e) {
    dispose();
    throw e;
  }
}
