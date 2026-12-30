import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { decodeImage } from '../../src/memory/image-input.js';

async function fixtures() {
  const create = { width: 8, height: 6, channels: 4 as const, background: { r: 12, g: 48, b: 96, alpha: 1 } };
  return {
    png: await sharp({ create }).png().toBuffer(),
    jpg: await sharp({ create }).jpeg().toBuffer(),
    webp: await sharp({ create }).webp().toBuffer(),
  };
}

test('PNG/JPEG/WebP 都经过真实像素解码并按实际格式返回', async () => {
  const images = await fixtures();
  assert.deepEqual(await decodeImage(images.png), { ext: 'png', mime: 'image/png' });
  assert.deepEqual(await decodeImage(images.jpg), { ext: 'jpg', mime: 'image/jpeg' });
  assert.deepEqual(await decodeImage(images.webp), { ext: 'webp', mime: 'image/webp' });
});

test('合法前缀加损坏主体、截断文件和其他格式都不能通过解码', async () => {
  const images = await fixtures();
  for (const original of Object.values(images)) {
    assert.equal(await decodeImage(original.subarray(0, 24)), null);
    assert.equal(await decodeImage(Buffer.concat([original.subarray(0, 24), Buffer.from('broken-image-body')])), null);
    assert.equal(await decodeImage(original.subarray(0, original.length - 4)), null);
  }
  assert.equal(await decodeImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
});
