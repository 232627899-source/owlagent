import { MeshoptSimplifier } from 'meshoptimizer/simplifier';

export type MotionPart = { points: Float32Array; indices: Uint32Array };

// 沿用原始顶点、法线与材质边界。仅返回绘制整车运动所需的索引，不改动模型。
self.onmessage = async ({ data }: MessageEvent<MotionPart>) => {
  const { points, indices } = data;
  try {
    if (MeshoptSimplifier.supported && indices.length % 3 === 0 &&
        !indices.some(i => i >= points.length / 3) && points.every(Number.isFinite)) {
      await MeshoptSimplifier.ready;
      const target = Math.floor(indices.length * 0.24 / 3) * 3;
      const [out, error] = MeshoptSimplifier.simplify(indices, points, 3, target, 0.00055);
      if (out.length && out.length < indices.length * 0.85 && error <= 0.00055) {
        self.postMessage(out, { transfer: [out.buffer] });
        return;
      }
    }
  } catch { /* 不支持 WebAssembly 或内存不足时保留全精度。 */ }
  self.postMessage(null);
};
