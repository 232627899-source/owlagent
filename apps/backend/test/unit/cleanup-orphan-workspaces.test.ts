/* 2026-10-18：只读识别「已删对话残留的引擎工作区」。
   为什么要有这条闸：我先用 /api/chat/conversations 粗测，得出「276 个孤儿 / 1.9GB」——**那是错的**，
   因为该接口只列当前工作区的对话，别的工作区的正常目录全被我当成了孤儿。
   真实现走 conversationStore.allIds()（全用户），实测当前是 **0 个**。这条测试用临时目录钉住判据本身。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleanupStore } from '../../src/cleanup/store.js';

test('已删对话残留工作区：只认 conv-<uuid>，在册的不算、别的一律不碰', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-orphanws-'));
  const files = path.join(root, 'files');
  const ws = path.join(root, 'workspace');
  fs.mkdirSync(files);
  fs.mkdirSync(ws);
  const keep = '11111111-1111-1111-1111-111111111111';
  const gone = '22222222-2222-2222-2222-222222222222';
  fs.mkdirSync(path.join(ws, 'conv-' + keep));
  fs.writeFileSync(path.join(ws, 'conv-' + keep, 'draft.txt'), 'x'.repeat(10));
  fs.mkdirSync(path.join(ws, 'conv-' + gone));
  fs.writeFileSync(path.join(ws, 'conv-' + gone, 'draft.txt'), 'y'.repeat(100));
  fs.mkdirSync(path.join(ws, 'default')); // 非 conv- 命名的目录绝不算孤儿
  try {
    const store = new CleanupStore(files, { workspaceRoot: ws, convIds: () => [keep] });
    const scan = store.scan(30);
    assert.equal(scan.orphanWorkspaces.dirs, 1);
    assert.equal(scan.orphanWorkspaces.bytes, 100);
    // 拿不到在册名单 → 一律不判（宁可不报也不误报）
    const blind = new CleanupStore(files, { workspaceRoot: ws, convIds: () => { throw new Error('读不到'); } });
    assert.deepEqual(blind.scan(30).orphanWorkspaces, { dirs: 0, bytes: 0, oldestDays: -1 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
