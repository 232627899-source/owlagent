import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createMediaRouter } from '../../src/media/routes.js';
import { registerMediaOwnerDirectory } from '../../src/media/access.js';
import { MediaStore } from '../../src/media/store.js';
import type { AuthInfo } from '../../src/auth/service.js';

test('P0-SEC-04 /media/preprocess：越权 403 不碰源，本人角色别名与管理员正向', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-preprocess-http-p0-'));
  const oldFiles = process.env.OWLAGENT_FILES_ROOT;
  const oldPublic = process.env.OWLAGENT_PUBLIC_MODE;
  process.env.OWLAGENT_FILES_ROOT = path.join(root, 'files');
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  const media = new MediaStore(root);
  registerMediaOwnerDirectory(media, {
    accounts: () => [
      { username: 'alice', profileDir: 'u-a', role: 'user' },
      { username: 'bob', profileDir: 'u-b', role: 'user' },
    ],
    workspaceKeysOf: (username) => username === 'alice' ? ['alice', 'r:alice'] : ['bob'],
  });
  const auth: AuthInfo = {
    username: 'alice', role: 'user', profileDir: 'u-a', workspaceKey: 'r:alice', via: 'session',
    permissions: { chat: true } as AuthInfo['permissions'],
  };
  const otherAudio = media.saveFileB64('u-b', Buffer.from('OTHER-AUDIO').toString('base64'), 'mp3', 'audio/mpeg');
  const otherAudioPath = media.resolveUrlToPath(otherAudio)!;
  const before = fs.readFileSync(otherAudioPath);
  const aliasUrl = media.saveFileB64('r:alice', Buffer.from('ALIAS-OCTET').toString('base64'), 'bin', 'application/octet-stream');
  const adminUrl = media.saveFileB64('u-a', Buffer.from('ADMIN-OCTET').toString('base64'), 'bin', 'application/octet-stream');
  const app = express();
  app.use(express.json());
  app.use('/api/media', (_req, res, next) => {
    res.locals.auth = auth;
    next();
  }, createMediaRouter(media));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (url: string, type: string) => fetch(`${base}/api/media/preprocess`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, type }),
    });
    const denied = await post(otherAudio, 'audio/mpeg');
    assert.equal(denied.status, 403);
    assert.ok((await denied.text()).includes('只能处理自己'));
    assert.deepEqual(fs.readFileSync(otherAudioPath), before);

    const alias = await post(aliasUrl, 'application/octet-stream');
    assert.equal(alias.status, 200, '本人其他角色的合法媒体段不能再被单目录闸误伤');
    assert.ok((await alias.text()).includes('"done":true'));
    assert.ok(fs.existsSync(media.resolveUrlToPath(aliasUrl)!));

    auth.role = 'admin';
    const admin = await post(adminUrl, 'application/octet-stream');
    assert.equal(admin.status, 200, '管理员处理本人媒体的能力不退');
    assert.ok((await admin.text()).includes('"done":true'));
    assert.ok(fs.existsSync(media.resolveUrlToPath(adminUrl)!));

    process.env.OWLAGENT_PUBLIC_MODE = '';
    const localDenied = await post(otherAudio, 'audio/mpeg');
    assert.equal(localDenied.status, 403, '本机模式也不能借预处理读取其他用户目录');
    assert.deepEqual(fs.readFileSync(otherAudioPath), before);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (oldFiles === undefined) delete process.env.OWLAGENT_FILES_ROOT;
    else process.env.OWLAGENT_FILES_ROOT = oldFiles;
    if (oldPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = oldPublic;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
