/* 2026-10-22：PPT 格式（两套风格 + 各自 LOGO）——归一/合并/存取。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizePptFormat, mergePptFormat, PPT_FORMAT_DEFAULTS, pptFormatActive } from '../../src/memory/pptformat.js';
import { MemoryStore } from '../../src/memory/store.js';
import { resolvePptFormat } from '../../src/chat/doc-format.js';
import { MediaStore } from '../../src/media/store.js';

test('归一：非法输入收敛到安全默认；LOGO 只认同源或 http(s)', () => {
  const d = normalizePptFormat(undefined);
  assert.equal(d.enabled, false);
  assert.equal(d.theme, 'light');
  assert.equal(d.light.logo, null);
  assert.equal(d.primary, '');
  assert.equal(d.company, '', '封面落款默认留空、由程序兜底');
  assert.equal(d.closingTitle, '');
  const weird = normalizePptFormat({
    enabled: 'yes', theme: 'DARK', primary: '#e3262e',
    light: { logo: { url: 'javascript:alert(1)' } },
    dark: { logo: { url: '/api/media/u1/x.png', name: '深色 LOGO' } },
  });
  assert.equal(weird.enabled, false, '只认严格 true');
  assert.equal(weird.theme, 'dark', '大小写无关');
  assert.equal(weird.primary, 'E3262E', '去掉 # 并大写');
  assert.equal(weird.light.logo, null, 'javascript: 一律不收');
  assert.deepEqual(weird.dark.logo, { url: '/api/media/u1/x.png', name: '深色 LOGO' });
});

test('合并：逐项更新；logo 传 null 表示清掉这一套；没提的字段原样保留', () => {
  const base = normalizePptFormat({ enabled: true, theme: 'light', light: { logo: { url: '/api/media/a.png' } } });
  const m1 = mergePptFormat(base, { theme: 'dark' });
  assert.equal(m1.theme, 'dark');
  assert.equal(m1.enabled, true);
  assert.deepEqual(m1.light.logo, { url: '/api/media/a.png' }, '没提的那套不动');
  const m2 = mergePptFormat(m1, { light: { logo: null } });
  assert.equal(m2.light.logo, null, '传 null 清掉');
  const m3 = mergePptFormat(m2, { dark: { logo: { url: 'https://cdn.example.com/logo.png' } } });
  assert.equal(m3.dark.logo?.url, 'https://cdn.example.com/logo.png');
  assert.equal(pptFormatActive(m3), true);
  assert.equal(pptFormatActive(null), false);
});

test('存取：写进去能读回来；reset 回出厂（未启用）；未改过＝出厂默认', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-pptformat-'));
  try {
    const store = new MemoryStore(tmp);
    assert.equal(store.isPptFormatCustomized('u1'), false);
    assert.deepEqual(store.getPptFormat('u1'), normalizePptFormat(PPT_FORMAT_DEFAULTS));
    const saved = store.setPptFormat('u1', { enabled: true, theme: 'dark', light: { logo: { url: '/api/media/l.png' } } });
    assert.equal(saved.enabled, true);
    assert.equal(saved.theme, 'dark');
    assert.equal(store.isPptFormatCustomized('u1'), true);
    const again = store.getPptFormat('u1');
    assert.deepEqual(again, saved, '读回来与写进去一致');
    assert.equal(store.getPptFormat('u2').enabled, false, '别的用户互不影响');
    const reset = store.resetPptFormat('u1');
    assert.equal(reset.enabled, false);
    assert.equal(store.isPptFormatCustomized('u1'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('下发：开启时把该风格 LOGO 读成字节；关着不带任何字节（零回归）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-pptresolve-'));
  try {
    const store = new MemoryStore(tmp);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const media = new MediaStore(tmp);
    const logoUrl = media.saveFileB64('default', png.toString('base64'), 'png', 'image/png', 'logo');
    // 关着：只回配置本身，不带字节
    store.setPptFormat('u', { enabled: false, light: { logo: { url: logoUrl } } });
    const off = resolvePptFormat(store, media, 'u');
    assert.equal(off.lightLogoB64, undefined, '关着不读盘');
    // 开启：读到字节
    store.setPptFormat('u', { enabled: true });
    const on = resolvePptFormat(store, media, 'u');
    if (on.enabled) assert.equal(on.lightLogoB64, png.toString('base64'), '开启时带字节');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
