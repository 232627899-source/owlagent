import test from 'node:test';
import assert from 'node:assert/strict';
import { createPinia, setActivePinia } from 'pinia';
import { redrawPptBgInplace, writePptEdits } from '../src/api/chat';
import { useAuthStore } from '../src/stores/auth';

const storage = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};
setActivePinia(createPinia());
useAuthStore().setSession('token-ppt', { username: 'alice', role: 'user', permissions: {} } as never);
const input = { baseUrl: '/api/media/alice/files/a.pptx', edits: [{ page: 0, sid: 1, text: '改字' }] };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

test('PPT部分保存：返回已验证文件和失败明细，不把partial当网络失败', async () => {
  globalThis.fetch = async () => json({
    ok: false,
    partial: true,
    url: '/api/media/alice/files/partial.pptx',
    name: 'partial.pptx',
    ext: 'pptx',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    applied: [{ index: 0, page: 0, sid: 1 }],
    failed: [{ index: 1, page: 0, sid: 999, stage: 'validate', code: 'shape_not_found', error: '没有这个文字框' }],
  });
  const result = await writePptEdits(input);
  assert.equal(result.partial, true);
  assert.equal(result.applied?.length, 1);
  assert.equal(result.failed?.[0]?.code, 'shape_not_found');
  assert.equal(result.failed?.[0]?.error, '没有这个文字框');
  assert.equal(result.url, '/api/media/alice/files/partial.pptx');
});

test('PPT全部未命中：422没有URL时拒绝交付，不伪造部分文件', async () => {
  globalThis.fetch = async () => json({ ok: false, error: '没有一处编辑经保存并重开读回验证成功，未生成新文件。', applied: [], failed: [{ index: 0, code: 'shape_not_found', error: '没有这个文字框' }] }, 422);
  await assert.rejects(() => writePptEdits(input), /没有一处编辑/);
});

test('PPT背景部分重绘：接受已验证文件和失败明细，不误报全部成功', async () => {
  globalThis.fetch = async () => json({
    ok: false,
    partial: true,
    url: '/api/media/alice/files/partial-bg.pptx',
    name: 'partial-bg.pptx',
    ext: 'pptx',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    applied: [{ index: 1, page: 0, sid: 1 }],
    failed: [{ index: 0, page: 0, sid: 999, stage: 'validate', code: 'shape_not_found', error: '没有这个文字框' }],
  });
  const result = await redrawPptBgInplace(input);
  assert.equal(result.partial, true);
  assert.equal(result.url, '/api/media/alice/files/partial-bg.pptx');
  assert.equal(result.applied?.[0]?.index, 1);
  assert.equal(result.failed?.[0]?.code, 'shape_not_found');
});
