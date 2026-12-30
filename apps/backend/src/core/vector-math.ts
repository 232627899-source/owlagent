/** 余弦相似度（防御式·按模长归一，兼容未归一/桩向量）；不同维度不能比较，零向量和非有限输入返回 0。 */
export function cosineSim(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  const n = a.length;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb || !Number.isFinite(dot)) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 一组分数 min-max 归一到 [0,1]，供关键词分与语义分**同尺度**融合；全相等→全 0（无区分度，不干扰另一路）。 */
export function minMaxNorm(vals: number[]): number[] {
  if (!vals.length) return vals;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of vals) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (hi - lo < 1e-9) return vals.map(() => 0);
  return vals.map((v) => (v - lo) / (hi - lo));
}
