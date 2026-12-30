import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { MediaStore } from '../../src/media/store.js';
import { createMediaGuard, mediaGoneFallback } from '../../src/media/guard.js';

test('Office 真文件直接下载，缺失文件返回不带附件头的 404 页面', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-download-headers-'));
  const media = new MediaStore(root);
  const auth = { publicMode: false } as Parameters<typeof createMediaGuard>[0];
  const app = express();
  app.use('/api/media', createMediaGuard(auth, media));
  app.use('/api/media', express.static(media.directory));
  app.use('/api/media', mediaGoneFallback);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const original = Buffer.from('synthetic-office-download');
    const url = media.saveFileB64('alice', original.toString('base64'), 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'sample');
    const valid = await fetch(base + url);
    assert.equal(valid.status, 200);
    assert.match(valid.headers.get('content-disposition') || '', /^attachment/);
    assert.deepEqual(Buffer.from(await valid.arrayBuffer()), original);

    for (const ext of ['docx', 'xlsx', 'pptx']) {
      const missing = await fetch(`${base}/api/media/alice/files/missing.${ext}`);
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get('content-disposition'), null, `${ext} 死链不得把 HTML 当附件`);
      assert.match(missing.headers.get('content-type') || '', /text\/html/);
      assert.match(await missing.text(), /这份文件已不在/);
    }
    const dir = path.join(root, 'files');
    const offline = path.join(root, 'offline');
    assert.equal(media.directory, dir);
    assert.equal(fs.lstatSync(dir).isSymbolicLink(), false);
    assert.equal(path.dirname(dir), root);
    assert.equal(path.dirname(offline), root);
    fs.renameSync(dir, offline);
    for (const accept of ['text/html', 'application/json']) {
      const r = await fetch(base + url, { headers: { accept } });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get('content-disposition'), null);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.match(r.headers.get('content-type') || '', new RegExp(accept));
      const msg = await r.text();
      assert.match(msg, /附件目录暂时不可用/);
      assert.doesNotMatch(msg, /文件已不在/);
      assert.ok(!msg.includes(root));
    }
    fs.renameSync(offline, dir);
    const restored = await fetch(base + url);
    assert.equal(restored.status, 200);
    assert.deepEqual(Buffer.from(await restored.arrayBuffer()), original);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
