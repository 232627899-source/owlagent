import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../../src/memory/store.js';
import { MediaStore } from '../../src/media/store.js';
import { resolveVideoFormat, withVideoSubtitleDefaults } from '../../src/chat/video-format.js';
import { parseExportCueStyle } from '../../src/studio/parse.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('视频格式解析读取本人 LOGO，字幕默认与显式设置正确合并', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-video-resolve-'));
  try {
    const memory = new MemoryStore(path.join(root, 'memory'));
    const media = new MediaStore(path.join(root, 'media'));
    const url = media.saveFileB64('default', PNG, 'png', 'image/png', '标志.png');
    memory.setVideoFormat('role-a', {
      enabled: true, aspect: '4:5', logo: { url, name: '标志.png' },
      subtitle: { fontSize: 36, marginV: 42, color: 'yellow', position: 'top' },
    });
    const resolved = resolveVideoFormat(memory, media, 'role-a');
    assert.equal(resolved.logoB64, PNG);
    assert.equal(resolved.logoExt, 'png');
    assert.equal(resolved.width, 1080);
    assert.equal(resolved.height, 1350);

    const defaults = withVideoSubtitleDefaults(undefined, resolved);
    assert.deepEqual(defaults, { color: 'yellow', position: 'top', fontSize: 36, marginV: 42 });
    const explicit = withVideoSubtitleDefaults({ color: 'black', position: 'bottom', fontSize: 30, marginV: 0 }, resolved);
    assert.deepEqual(explicit, { color: 'black', position: 'bottom', fontSize: 30, marginV: 0 });

    memory.setVideoFormat('role-a', { enabled: false });
    assert.equal(withVideoSubtitleDefaults(undefined, resolveVideoFormat(memory, media, 'role-a')), undefined);
    assert.equal(resolveVideoFormat(memory, media, 'role-a').logoB64, undefined);
    assert.equal(resolveVideoFormat(memory, media, 'role-b').enabled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('字幕整轨样式保留字号和边距，非法值被剔除', () => {
  assert.deepEqual(parseExportCueStyle({ color: 'yellow', position: 'top', fontSize: 32, marginV: 0 }),
    { color: 'yellow', position: 'top', fontSize: 32, marginV: 0 });
  assert.equal(parseExportCueStyle({ fontSize: 3, marginV: -1 }), undefined);
});
