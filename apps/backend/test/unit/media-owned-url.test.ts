/* 2026-10-18 审查（P1-1）：resolveUrlToPath 只判「解析结果仍在媒体根内」、不判属主，
   于是拿到别人的 /api/media 地址就能读其 PPT 全文/图片（BUG-30 只被点对点补过）。
   本闸钉 resolveOwnedUrl：A 的地址 A 能解、B 解不出来；且穿越/坏转义仍一律 null（与原来同口径）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MediaStore } from '../../src/media/store.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

test('resolveOwnedUrl：A 的媒体只有 A 能解，B 一律 null', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-own-'));
  try {
    const media = new MediaStore(root);
    const url = media.saveFileB64('user-a', PNG, 'png', 'image/png', '图.png');
    assert.ok(url.startsWith('/api/media/'), '落盘返回同源地址');
    const own = media.resolveOwnedUrl('user-a', url);
    assert.ok(own && fs.existsSync(own), '自己名下：解得出、文件在');
    assert.equal(media.resolveOwnedUrl('user-b', url), null, '别人名下：一律不认');
    assert.equal(media.resolveUrlToPath(url), own, '原方法行为不变（内部链路照旧可用）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveOwnedUrl：目录穿越 / 坏转义仍一律 null（属主校验不放松原有防护）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-own2-'));
  try {
    const media = new MediaStore(root);
    const url = media.saveFileB64('user-a', PNG, 'png', 'image/png', '图.png');
    const userSeg = url.split('/')[3];
    assert.equal(media.resolveOwnedUrl('user-a', '/api/media/' + userSeg + '/../user-b/x.png'), null);
    assert.equal(media.resolveOwnedUrl('user-a', '/api/media/%zz'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
