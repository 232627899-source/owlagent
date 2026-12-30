// 隔离浏览器用例共用真实可解码的图片，避免手写的 PNG 只剩有效文件头。
import sharp from 'sharp';

export const fixturePng = await sharp({
  create: { width: 8, height: 8, channels: 3, background: '#3974ba' },
}).png().toBuffer();

// 交给 Playwright 的 locator.evaluate，在浏览器里确认实际像素可解码。
export async function fixtureImageDecoded(image) {
  try { await image.decode(); } catch { return false; }
  return image.complete && image.naturalWidth === 8 && image.naturalHeight === 8;
}
