// 把一张标志图整理成它在资料上实际出现的样子——给「三维动画」页签的效果示例用。
// 规则与随包程序整理标志图的那一步一致（lib/modelkit/logotrace.py 的 prepare）：
//   · 图里没有透明、四个角又都是白的 → 白底按深浅变透明（边缘保持柔和）；底是别的颜色的原样留着；
//   · 再把四周的空白裁掉。
// 示例要和真做出来的东西对得上，所以这两条不能各写各的：程序那边改了，这里跟着改。

export interface LogoBox { left: number; top: number; width: number; height: number }

/**
 * 纯像素函数（不碰画布，测试直接打它）：就地改 px 的透明度，返回裁掉空白以后的框；整张都是空的返回 null。
 * @param px RGBA 像素，长度 width × height × 4。
 */
export function prepareLogoPixels(px: Uint8ClampedArray, width: number, height: number): LogoBox | null {
  const count = width * height;
  if (!count || px.length < count * 4) return null;
  let minAlpha = 255;
  for (let i = 0; i < count; i++) if (px[i * 4 + 3] < minAlpha) minAlpha = px[i * 4 + 3];
  if (minAlpha >= 250) {
    const lightest = (x: number, y: number): number => {
      const o = (y * width + x) * 4;
      return Math.min(px[o], px[o + 1], px[o + 2]);
    };
    const corners = Math.min(lightest(0, 0), lightest(width - 1, 0), lightest(0, height - 1), lightest(width - 1, height - 1));
    if (corners >= 240) {
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        const dark = 255 - Math.min(px[o], px[o + 1], px[o + 2]);
        px[o + 3] = Math.max(0, Math.min(255, Math.floor(((dark - 10) * 255) / 38)));
      }
    }
  }
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (px[(y * width + x) * 4 + 3] > 16) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  return right < left ? null : { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** 页面用：把取到的标志图整理好，转成可以直接放进示例里的图片地址；整理不了返回空串。 */
export async function preparedLogoDataUrl(blob: Blob, maxSide = 1200): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return '';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const image = ctx.getImageData(0, 0, width, height);
    const box = prepareLogoPixels(image.data, width, height);
    if (!box) return '';
    ctx.putImageData(image, 0, 0);
    const out = document.createElement('canvas');
    out.width = box.width;
    out.height = box.height;
    out.getContext('2d')?.drawImage(canvas, box.left, box.top, box.width, box.height, 0, 0, box.width, box.height);
    return out.toDataURL('image/png');
  } finally {
    bitmap.close();
  }
}
