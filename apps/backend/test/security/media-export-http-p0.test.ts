import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createChatRouter } from '../../src/chat/routes.js';
import { registerMediaOwnerDirectory } from '../../src/media/access.js';
import { MediaStore } from '../../src/media/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import type { ModelStore } from '../../src/models/store.js';
import type { AuthInfo } from '../../src/auth/service.js';

const ENGINE_DIR = fileURLToPath(new URL('../../../../engine/', import.meta.url));
const PY = path.join(ENGINE_DIR, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

async function withApp(fn: (base: string, media: MediaStore, ownUrl: string, otherUrl: string, otherPath: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-export-http-p0-'));
  const old = {
    files: process.env.OWLAGENT_FILES_ROOT,
    app: process.env.OWLAGENT_APP_DATA,
    agent: process.env.OWLAGENT_AGENT_DATA,
    public: process.env.OWLAGENT_PUBLIC_MODE,
    python: process.env.OWLAGENT_PYTHON,
  };
  process.env.OWLAGENT_FILES_ROOT = path.join(root, 'files');
  process.env.OWLAGENT_APP_DATA = root;
  process.env.OWLAGENT_AGENT_DATA = path.join(root, 'agent');
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  process.env.OWLAGENT_PYTHON = PY;
  const media = new MediaStore(root);
  const memory = new MemoryStore(root);
  const auth: AuthInfo = {
    username: 'alice', role: 'user', profileDir: 'u-a', workspaceKey: 'alice', via: 'session',
    permissions: { chat: true } as AuthInfo['permissions'],
  };
  registerMediaOwnerDirectory(media, {
    accounts: () => [
      { username: 'alice', profileDir: 'u-a', role: 'user' },
      { username: 'bob', profileDir: 'u-b', role: 'user' },
    ],
    workspaceKeysOf: (username) => [username],
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const ownUrl = media.saveFileB64('u-a', png.toString('base64'), 'png', 'image/png');
  const otherUrl = media.saveFileB64('u-b', png.toString('base64'), 'png', 'image/png');
  const otherPath = media.resolveUrlToPath(otherUrl)!;
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/chat', (_req, res, next) => {
    res.locals.auth = auth;
    next();
  }, createChatRouter({} as ModelStore, memory, undefined, media));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await fn(base, media, ownUrl, otherUrl, otherPath);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [key, value] of Object.entries(old)) {
      const envKey = { files: 'OWLAGENT_FILES_ROOT', app: 'OWLAGENT_APP_DATA', agent: 'OWLAGENT_AGENT_DATA', public: 'OWLAGENT_PUBLIC_MODE', python: 'OWLAGENT_PYTHON' }[key]!;
      if (value === undefined) delete process.env[envKey];
      else process.env[envKey] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('P0-SEC-04 真实 HTTP 导出：跨用户 Markdown 无 DOCX，本人真实 DOCX 成功', async () => {
  await withApp(async (base, _media, ownUrl, otherUrl, otherPath) => {
    const before = fs.readFileSync(otherPath);
    const denied = await fetch(`${base}/api/chat/export`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'docx', title: '越权导出', content: `![他人图片](${otherUrl})` }),
    });
    const deniedBody = await denied.text();
    assert.notEqual(denied.status, 200, '跨用户 Markdown 不能返回成功文件');
    assert.ok(!deniedBody.startsWith('PK'), '拒绝时不能回传 DOCX/ZIP 字节');
    assert.ok(deniedBody.includes('无权'), deniedBody);
    assert.deepEqual(fs.readFileSync(otherPath), before, '拒绝导出不能改源图片');

    const own = await fetch(`${base}/api/chat/export`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'docx', title: '本人导出', content: `![本人图片](${ownUrl})` }),
    });
    assert.equal(own.status, 200);
    const blob = Buffer.from(await own.arrayBuffer());
    assert.equal(blob.subarray(0, 2).toString(), 'PK');
  });
});
