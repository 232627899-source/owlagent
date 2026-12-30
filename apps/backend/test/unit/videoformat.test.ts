import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VIDEO_FORMAT_DEFAULTS, mergeVideoFormat, normalizeVideoFormat } from '../../src/memory/videoformat.js';
import { MemoryStore } from '../../src/memory/store.js';

test('视频格式默认值、画幅、参数边界与 LOGO 归一', () => {
  assert.equal(VIDEO_FORMAT_DEFAULTS.enabled, false);
  assert.equal(VIDEO_FORMAT_DEFAULTS.container, 'mp4');
  assert.equal(VIDEO_FORMAT_DEFAULTS.logoPosition, 'top_left');

  const vertical = mergeVideoFormat(VIDEO_FORMAT_DEFAULTS, { aspect: '9:16' });
  assert.equal(vertical.width, 1080);
  assert.equal(vertical.height, 1920);

  const custom = normalizeVideoFormat({
    enabled: true, aspect: 'custom', width: 1279, height: 721, fps: 61,
    container: 'mov', quality: 'high', logo: { url: '/api/media/u/files/logo.png', name: '标志.png' },
    logoOpacity: 0.5, logoWidthPercent: 15, logoMargin: 30,
    subtitle: { fontSize: 32, marginV: 40, color: 'yellow', position: 'top' },
  });
  assert.equal(custom.enabled, true);
  assert.equal(custom.width, 1278);
  assert.equal(custom.height, 720);
  assert.equal(custom.fps, 60);
  assert.equal(custom.container, 'mov');
  assert.equal(custom.logo?.name, '标志.png');
  assert.equal(custom.subtitle.fontSize, 32);
  assert.equal(custom.subtitle.marginV, 40);

  const invalid = normalizeVideoFormat({ logo: { url: 'javascript:alert(1)' }, logoOpacity: 0, logoWidthPercent: 99 });
  assert.equal(invalid.logo, null);
  assert.equal(invalid.logoOpacity, 0.05);
  assert.equal(invalid.logoWidthPercent, 50);
});

test('视频格式按角色读写、局部更新与重置', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-video-format-'));
  try {
    const store = new MemoryStore(dir);
    store.setVideoFormat('role-a', { enabled: true, aspect: '4:5', quality: 'high' });
    store.setVideoFormat('role-b', { enabled: true, aspect: '1:1' });
    assert.equal(store.getVideoFormat('role-a').height, 1350);
    assert.equal(store.getVideoFormat('role-a').quality, 'high');
    assert.equal(store.getVideoFormat('role-b').width, 1080);
    assert.equal(store.isVideoFormatCustomized('role-a'), true);

    store.setVideoFormat('role-a', { subtitle: { fontSize: 36 }, logoEnabled: false });
    assert.equal(store.getVideoFormat('role-a').subtitle.fontSize, 36);
    assert.equal(store.getVideoFormat('role-a').subtitle.marginV, 24);
    assert.equal(store.getVideoFormat('role-a').logoEnabled, false);
    assert.equal(store.getVideoFormat('role-a').aspect, '4:5');

    store.resetVideoFormat('role-a');
    assert.deepEqual(store.getVideoFormat('role-a'), VIDEO_FORMAT_DEFAULTS);
    assert.equal(store.getVideoFormat('role-b').aspect, '1:1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
