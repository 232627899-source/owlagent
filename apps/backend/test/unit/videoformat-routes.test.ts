import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../../src/memory/store.js';
import { MediaStore } from '../../src/media/store.js';
import { createMemoryRouter } from '../../src/memory/routes.js';
import { mediaAccessForWorkspace, requireOwnedMediaUrl } from '../../src/media/access.js';
import { lastHandlerFor, callHandler, mockRes, runRoute } from '../regression-helpers.js';
import sharp from 'sharp';

const PNG = (await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 0.5 } } }).png().toBuffer()).toString('base64');
const user = { username: 'u', profileDir: 'u-prof', workspaceKey: 'role-a', role: 'user', permissions: { memory: true } };

function handler(router: unknown, method: string, path: string) {
  return lastHandlerFor(router, method, path);
}

test('视频格式接口：真实读写、部分更新、重置、角色与权限隔离', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-video-routes-'));
  try {
    const store = new MemoryStore(dir);
    const router = createMemoryRouter(store);
    const initial = mockRes(user);
    await callHandler(handler(router, 'get', '/video-format'), {}, initial);
    assert.equal((initial.body as { customized: boolean }).customized, false);
    assert.equal((initial.body as { format: { enabled: boolean } }).format.enabled, false);

    const updated = mockRes(user);
    await callHandler(handler(router, 'put', '/video-format'), { body: { format: { enabled: true, aspect: '9:16' } } }, updated);
    assert.equal((updated.body as { format: { enabled: boolean; height: number } }).format.enabled, true);
    assert.equal((updated.body as { format: { height: number } }).format.height, 1920);

    const reread = mockRes(user);
    await callHandler(handler(router, 'get', '/video-format'), {}, reread);
    assert.equal((reread.body as { customized: boolean }).customized, true);
    const other = mockRes({ ...user, workspaceKey: 'role-b' });
    await callHandler(handler(router, 'get', '/video-format'), {}, other);
    assert.equal((other.body as { customized: boolean }).customized, false);
    assert.equal((other.body as { format: { enabled: boolean } }).format.enabled, false);

    const reset = mockRes(user);
    await callHandler(handler(router, 'put', '/video-format'), { body: { reset: true } }, reset);
    assert.equal((reset.body as { format: { enabled: boolean } }).format.enabled, false);
    const forbidden = mockRes({ ...user, permissions: {} });
    runRoute(router, 'get', '/video-format', {}, forbidden);
    assert.equal(forbidden.statusCode, 403);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('视频 LOGO 接口：PNG 真落盘、输入校验、无媒体与保存失败如实返回', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-video-logo-routes-'));
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-video-logo-media-'));
  try {
    const store = new MemoryStore(dir);
    const media = new MediaStore(mediaDir);
    const router = createMemoryRouter(store, media);
    const post = (body: unknown, res: unknown) => callHandler(handler(router, 'post', '/video-format/logo'), { body }, res);

    const missing = mockRes(user);
    await post({ b64: '' }, missing);
    assert.equal(missing.statusCode, 400);
    const empty = mockRes(user);
    await post({ b64: '====' }, empty);
    assert.equal(empty.statusCode, 400);
    const invalid = mockRes(user);
    await post({ b64: Buffer.from('not an image').toString('base64') }, invalid);
    assert.equal(invalid.statusCode, 400);
    const oversized = mockRes(user);
    await post({ b64: Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64') }, oversized);
    assert.equal(oversized.statusCode, 400);

    const uploaded = mockRes(user);
    await post({ dataUrl: `data:image/png;base64,${PNG}`, name: '标志.png' }, uploaded);
    assert.equal(uploaded.statusCode, 200, JSON.stringify(uploaded.body));
    const logo = (uploaded.body as { format: { logo?: { url: string; name: string }; logoEnabled: boolean } }).format.logo;
    assert.ok(logo && logo.url.startsWith('/api/media/'));
    assert.equal(logo.name, '标志.png');
    const file = requireOwnedMediaUrl(media, logo.url, mediaAccessForWorkspace(media, 'role-a'));
    assert.ok(file);
    assert.ok((await sharp(file).raw().toBuffer()).equals(await sharp(Buffer.from(PNG, 'base64')).raw().toBuffer()), '接口落盘图像与上传图片解码后的像素一致');
    assert.equal(store.getVideoFormat('role-b').logo, null, '另一个角色不能读到这份 LOGO');

    const noMedia = createMemoryRouter(store);
    const unavailable = mockRes(user);
    await callHandler(handler(noMedia, 'post', '/video-format/logo'), { body: { b64: PNG } }, unavailable);
    assert.equal(unavailable.statusCode, 503);

    const failing = new MemoryStore(dir);
    Object.assign(failing, { setVideoFormat: () => { throw new Error('写入失败（测试注入）'); } });
    const failedRouter = createMemoryRouter(failing, media);
    const failed = mockRes(user);
    await callHandler(handler(failedRouter, 'post', '/video-format/logo'), { body: { b64: PNG } }, failed);
    assert.equal(failed.statusCode, 500);
    assert.match(String((failed.body as { error: string }).error), /写入失败/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
});
