// 在仓库根目录执行 node scripts/bake-preview-light.mjs <本机 Chromium 路径> [输出路径]。
// 仅当 Three.js 的室内场景、反射算法或光照表格式变化时需要重建。离线运行。
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const bin = process.argv[2];
const output = process.argv[3] || fileURLToPath(new URL('../apps/frontend/src/visual/room-light.lut', import.meta.url));
if (!bin) throw new Error('请指定 Chromium 可执行文件。');

const code = `
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const surface = document.createElement('canvas');
document.body.appendChild(surface);
const gl = surface.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' });
if (!gl?.getExtension('EXT_color_buffer_float')) throw new Error('需要 WebGL 2 和浮点渲染缓冲区。');
const renderer = new THREE.WebGLRenderer({ canvas: surface, context: gl, alpha: true, antialias: true });
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
const room = new RoomEnvironment(), generator = new THREE.PMREMGenerator(renderer);
const map = generator.fromScene(room, 0.04, 0.1, 40, { size: 128 });

try {
  // 环境反射使用渲染目标，而加载的立方体贴图从相反的 X 方向读取。
  if (map.width !== 256 || map.texture.mipmaps.length !== 6) throw new Error('预过滤层数发生变化，请同步检查 roomLight.ts。');
  const bytes = new Uint8Array(524160);
  let n = 0, prev = 0;
  for (const face of [1, 0, 2, 3, 4, 5]) {
    for (let level = 0; level < 6; level++) {
      const side = map.width >> level;
      const rgb = new Float32Array(side * side * 4);
      renderer.setRenderTarget(map, face, level);
      gl.readPixels(0, 0, side, side, gl.RGBA, gl.FLOAT, rgb);
      if (gl.getError()) throw new Error('读取反射贴图失败。');
      for (let y = 0; y < side; y++) {
        for (let x = side - 1; x >= 0; x--) {
          const j = 4 * (y * side + x);
          const v = rgb[j];
          const q = Math.round(Math.log1p(v * 4) * 49);
          if (v !== rgb[j + 1] || v !== rgb[j + 2] || !(q >= 0 && q <= 255)) {
            throw new Error('场景色彩已超出中性光照表范围。');
          }
          bytes[n++] = q - prev;
          prev = q;
        }
      }
    }
  }
  if (n !== bytes.byteLength || !bytes.some(Boolean)) throw new Error('反射数据不完整。');
  let raw = '';
  for (let j = 0; j < n; j += 8192) raw += String.fromCharCode(...bytes.subarray(j, j + 8192));
  window.result = btoa(raw);
} finally {
  renderer.setRenderTarget(null);
  map.dispose();
  room.dispose();
  generator.dispose();
  renderer.dispose();
}
`;
const result = await build({ stdin: { contents: code, resolveDir: process.cwd() }, bundle: true, write: false, format: 'iife' });
const browser = await chromium.launch({
  executablePath: bin, headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-networking'],
});
try {
  const page = await browser.newPage();
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><body></body>');
  const raw = await page.evaluate(result.outputFiles[0].text + '\nwindow.result');
  const packed = deflateSync(Buffer.from(raw, 'base64'), { level: 9 });
  await writeFile(output, packed);
  console.log('已生成室内光照表', output, packed.byteLength);
} finally {
  await browser.close();
}
