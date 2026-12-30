import { ui as uiText } from '../i18n/ui.js';
import * as THREE from 'three';
import room from './room-light.lut?url&inline';

// 预先过滤的中性室内光，六档粗糙度。只缓存通用光照，不缓存用户模型和 WebGL 上下文。
let source: Promise<Uint8Array> | undefined;
async function expand() {
  const chars = atob(room.slice(room.indexOf(',') + 1));
  const bytes = Uint8Array.from(chars, s => s.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  const data = new Uint8Array(await new Response(stream).arrayBuffer());
  if (data.length !== 524160) throw new Error(uiText('光照表长度异常'));
  for (let i = 1; i < data.length; i++) data[i] += data[i - 1]!;
  return data;
}

export async function roomLight() {
  source ??= expand();
  const pixels = await source;
  const values = Uint16Array.from({ length: 256 }, (_, i) => THREE.DataUtils.toHalfFloat(Math.expm1(i / 49) / 4));
  let n = 0;
  const images = Array.from({ length: 6 }, () => {
    const mipmaps = [];
    for (let size = 256; size >= 8; size >>= 1) {
      const data = new Uint16Array(size * size * 4);
      for (let p = 0; p < data.length; p += 4) {
        data[p] = data[p + 1] = data[p + 2] = values[pixels[n++]!]!;
        data[p + 3] = 0x3c00;
      }
      mipmaps.push({ width: size, height: size, data });
    }
    return { width: 256, height: 256, mipmaps };
  });
  // Three r188 读取含完整 mip 层的半精度 RGBA 立方体贴图，无需在每个新上下文重新预过滤。
  const light = new THREE.CompressedCubeTexture(images, undefined, THREE.HalfFloatType);
  Object.assign(light, { isPMREMTexture: true });
  light.colorSpace = THREE.LinearSRGBColorSpace;
  light.needsUpdate = true;
  return light;
}
