import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createPptRouter } from '../../src/chat/ppt-routes.js';
import { createMiscRouter } from '../../src/chat/misc-routes.js';
import { createBrowserRouter } from '../../src/browser/routes.js';
import { DEFAULT_USER_PERMISSIONS, adminPermissions } from '../../src/auth/permissions.js';
import { foldsCase } from '../../src/core/platform/fs-case.js';
import type { AuthInfo } from '../../src/auth/service.js';
import type { MediaStore } from '../../src/media/store.js';
import type { ModelStore } from '../../src/models/store.js';
import type { MemoryStore } from '../../src/memory/store.js';
import type { ChatJobManager } from '../../src/chat/jobs.js';
import type { BrowserManager } from '../../src/browser/manager.js';
import type { HarvestStore } from '../../src/browser/harvest.js';

const A_IMAGE = 'A_IMAGE_SENTINEL';
const B_IMAGE = 'B_IMAGE_SENTINEL';
const A_OLD = 'A_OLD_SENTINEL\nsame\n';
const A_NEW = 'A_NEW_SENTINEL\nsame\n';
const B_OLD = 'B_OLD_SENTINEL\nsame\n';
const B_NEW = 'B_NEW_SENTINEL\nsame\n';

interface Fixture {
  root: string;
  appData: string;
  filesRoot: string;
  outside: string;
  request(method: string, route: string, user?: string, body?: unknown): Promise<{ status: number; text: string }>;
  navigated: string[];
}

function auth(username: string, role: 'admin' | 'user' = 'user'): AuthInfo {
  return {
    username,
    role,
    profileDir: username === 'admin' ? 'default' : `u-${username}`,
    permissions: role === 'admin' ? adminPermissions() : { ...DEFAULT_USER_PERMISSIONS, browser: true, terminal: true },
    via: 'session',
    workspaceKey: username,
  };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

function seedRegistry(appData: string): void {
  writeJson(path.join(appData, 'users.json'), {
    users: [
      { username: 'admin', role: 'admin', profileDir: 'default' },
      { username: 'alice', role: 'user', profileDir: 'u-alice' },
      { username: 'bob', role: 'user', profileDir: 'u-bob' },
    ],
  });
  writeJson(path.join(appData, 'personas.json'), {
    users: {
      alice: { list: [{ id: 'role-a', name: 'A role', prompt: 'A', workspaceKey: 'r:role-a', createdAt: 1, updatedAt: 1 }] },
      bob: { list: [{ id: 'role-b', name: 'B role', prompt: 'B', workspaceKey: 'r:role-b', createdAt: 1, updatedAt: 1 }] },
    },
  });
}

function seedFiles(filesRoot: string): { aBackup: string; aTarget: string; bBackup: string; bTarget: string } {
  const aDir = path.join(filesRoot, 'u-alice', 'files');
  const bDir = path.join(filesRoot, 'u-bob', 'files');
  fs.mkdirSync(aDir, { recursive: true });
  fs.mkdirSync(bDir, { recursive: true });
  const out = {
    aBackup: path.join(aDir, 'a.覆盖前备份.txt'),
    aTarget: path.join(aDir, 'a.txt'),
    bBackup: path.join(bDir, 'b.覆盖前备份.txt'),
    bTarget: path.join(bDir, 'b.txt'),
  };
  fs.writeFileSync(out.aBackup, A_OLD);
  fs.writeFileSync(out.aTarget, A_NEW);
  fs.writeFileSync(out.bBackup, B_OLD);
  fs.writeFileSync(out.bTarget, B_NEW);
  fs.writeFileSync(path.join(aDir, 'a.png'), A_IMAGE);
  fs.writeFileSync(path.join(bDir, 'b.png'), B_IMAGE);
  return out;
}

async function withFixture(
  publicMode: boolean,
  run: (fx: Fixture) => Promise<void>,
  seed?: (fx: Pick<Fixture, 'root' | 'appData' | 'filesRoot' | 'outside'>) => void,
): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-http-file-owner-'));
  const appData = path.join(root, 'app');
  const filesRoot = path.join(root, 'files');
  const outside = path.join(root, 'outside');
  for (const dir of [appData, filesRoot, outside]) fs.mkdirSync(dir, { recursive: true });
  const saved = {
    app: process.env.OWLAGENT_APP_DATA,
    agent: process.env.OWLAGENT_AGENT_DATA,
    files: process.env.OWLAGENT_FILES_ROOT,
    pub: process.env.OWLAGENT_PUBLIC_MODE,
  };
  process.env.OWLAGENT_APP_DATA = appData;
  process.env.OWLAGENT_AGENT_DATA = path.join(root, 'agent');
  process.env.OWLAGENT_FILES_ROOT = filesRoot;
  if (publicMode) process.env.OWLAGENT_PUBLIC_MODE = '1';
  else delete process.env.OWLAGENT_PUBLIC_MODE;
  seedRegistry(appData);
  seed?.({ root, appData, filesRoot, outside });

  const principals = new Map(['admin', 'alice', 'bob'].map((u) => [u, auth(u, u === 'admin' ? 'admin' : 'user')]));
  const app = express();
  app.use((req, res, next) => {
    const principal = principals.get(String(req.header('x-test-user') || 'alice'));
    if (principal) res.locals.auth = principal;
    next();
  });
  app.use(express.json());
  const media = { directory: filesRoot } as MediaStore;
  app.use('/api/chat', createPptRouter({} as ModelStore, media, {} as MemoryStore));
  app.use('/api/chat', createMiscRouter(media, { steer: () => ({ ok: false }) } as unknown as ChatJobManager));

  const navigated: string[] = [];
  let currentUrl = '';
  let owner = '';
  const manager = {
    async navigate(url: string) {
      navigated.push(url);
      currentUrl = url === 'https://redirect.invalid/to-b' ? pathToFileURL(path.join(outside, 'b.html')).href : url;
      return { url: currentUrl, title: 'isolated-browser' };
    },
    async getText() {
      const text = currentUrl.startsWith('file:') ? fs.readFileSync(new URL(currentUrl), 'utf8') : '';
      return { text, total: text.length };
    },
    currentUrl: () => currentUrl,
    claimOwner(seg: string) { owner = seg; return true; },
    isOwnedByOther(seg: string) { return !!owner && owner !== seg; },
    releaseOwner() { owner = ''; },
    ownerInfo() { return { owner, idleMs: 0 }; },
  } as unknown as BrowserManager;
  app.use('/api/browser', createBrowserRouter(manager, {} as HarvestStore, { selfPort: 0 }));

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request: Fixture['request'] = async (method, route, user = 'alice', body) => {
    const response = await fetch(base + route, {
      method,
      headers: {
        'x-test-user': user,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: Buffer.from(await response.arrayBuffer()).toString('utf8') };
  };
  try {
    await run({ root, appData, filesRoot, outside, request, navigated });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    if (saved.app === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = saved.app;
    if (saved.agent === undefined) delete process.env.OWLAGENT_AGENT_DATA; else process.env.OWLAGENT_AGENT_DATA = saved.agent;
    if (saved.files === undefined) delete process.env.OWLAGENT_FILES_ROOT; else process.env.OWLAGENT_FILES_ROOT = saved.files;
    if (saved.pub === undefined) delete process.env.OWLAGENT_PUBLIC_MODE; else process.env.OWLAGENT_PUBLIC_MODE = saved.pub;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

const query = (name: string, value: string): string => `${name}=${encodeURIComponent(value)}`;
const diffRoute = (backup: string, target: string): string => `/api/chat/file-diff?${query('backup', backup)}&${query('target', target)}`;
const previewRoute = (target: string): string => `/api/chat/asset-preview?${query('path', target)}`;

function seedJob(appData: string, input: { jobId: string; username: string; workspaceKey: string; convId: string; profileDir?: string; events: Array<Record<string, unknown>> }): void {
  const header = {
    __meta__: {
      id: input.jobId,
      username: input.username,
      workspaceKey: input.workspaceKey,
      profileDir: input.profileDir ?? `u-${input.username}`,
      convId: input.convId,
      model: 'fake',
      startedAt: Date.now(),
    },
  };
  const file = path.join(appData, 'chat-jobs', `${input.jobId}.ndjson`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [header, ...input.events].map((v) => JSON.stringify(v)).join('\n') + '\n');
}

test('公开用户：本人 profileDir/全部角色可读可还原，B 的 preview/diff/revert 全部拒绝且无副作用', async () => {
  await withFixture(true, async (fx) => {
    const f = seedFiles(fx.filesRoot);
    const aImage = path.join(fx.filesRoot, 'u-alice', 'files', 'a.png');
    const bImage = path.join(fx.filesRoot, 'u-bob', 'files', 'b.png');
    assert.deepStrictEqual(await fx.request('GET', previewRoute(aImage)), { status: 200, text: A_IMAGE });
    const roleImage = path.join(fx.filesRoot, 'r_role-a', 'images', 'role.png');
    fs.mkdirSync(path.dirname(roleImage), { recursive: true });
    fs.writeFileSync(roleImage, A_IMAGE);
    assert.deepStrictEqual(await fx.request('GET', previewRoute(roleImage)), { status: 200, text: A_IMAGE });
    for (const owned of [
      path.join(fx.appData, 'uploads-staging', 'r_role-a', 'upload.png'),
      path.join(fx.appData, 'deliveries', 'alice', 'r_role-a', 'delivery.png'),
    ]) {
      fs.mkdirSync(path.dirname(owned), { recursive: true });
      fs.writeFileSync(owned, A_IMAGE);
      assert.deepStrictEqual(await fx.request('GET', previewRoute(owned)), { status: 200, text: A_IMAGE });
    }

    const previewB = await fx.request('GET', previewRoute(bImage));
    assert.equal(previewB.status, 403);
    assert.ok(!previewB.text.includes(B_IMAGE));
    const diffA = await fx.request('GET', diffRoute(f.aBackup, f.aTarget));
    assert.equal(diffA.status, 200);
    const diffLines = (JSON.parse(diffA.text) as { hunks: Array<{ lines: string[] }> }).hunks.flatMap((h) => h.lines);
    assert.ok(diffLines.includes('A_OLD_SENTINEL'));
    assert.ok(diffLines.includes('A_NEW_SENTINEL'));
    for (const route of [diffRoute(f.bBackup, f.aTarget), diffRoute(f.aBackup, f.bTarget), diffRoute(f.bBackup, f.bTarget)]) {
      const denied = await fx.request('GET', route);
      assert.equal(denied.status, 403);
      assert.ok(!denied.text.includes('B_OLD_SENTINEL') && !denied.text.includes('B_NEW_SENTINEL'));
    }

    const revertB = await fx.request('POST', '/api/chat/revert-file', 'alice', { backup: f.aBackup, target: f.bTarget });
    assert.equal(revertB.status, 403);
    assert.equal(fs.readFileSync(f.bTarget, 'utf8'), B_NEW);
    const revertBSource = await fx.request('POST', '/api/chat/revert-file', 'alice', { backup: f.bBackup, target: f.aTarget });
    assert.equal(revertBSource.status, 403);
    assert.equal(fs.readFileSync(f.aTarget, 'utf8'), A_NEW);
    const revertA = await fx.request('POST', '/api/chat/revert-file', 'alice', { backup: f.aBackup, target: f.aTarget });
    assert.equal(revertA.status, 200);
    assert.equal(fs.readFileSync(f.aTarget, 'utf8'), A_OLD);
  });
});

test('公开用户：缺失本人目标可重建；不存在目标经 junction 不能写出允许区', async () => {
  await withFixture(true, async (fx) => {
    const f = seedFiles(fx.filesRoot);
    const recreated = path.join(fx.filesRoot, 'u-alice', 'files', 'recreated.txt');
    const ok = await fx.request('POST', '/api/chat/revert-file', 'alice', { backup: f.aBackup, target: recreated });
    assert.equal(ok.status, 200);
    assert.equal(fs.readFileSync(recreated, 'utf8'), A_OLD);
    const directMissing = path.join(fx.outside, 'direct-missing.txt');
    const directDenied = await fx.request('POST', '/api/chat/revert-file', 'alice', { backup: f.aBackup, target: directMissing });
    assert.equal(directDenied.status, 403);
    assert.equal(fs.existsSync(directMissing), false);

    const link = path.join(fx.filesRoot, 'u-alice', 'files', 'escape-link');
    let linked = true;
    try { fs.symlinkSync(fx.outside, link, 'junction'); } catch { linked = false; }
    if (!linked) return;
    const escaped = path.join(fx.outside, 'must-not-exist.txt');
    const denied = await fx.request('POST', '/api/chat/revert-file', 'alice', { backup: f.aBackup, target: path.join(link, 'must-not-exist.txt') });
    assert.equal(denied.status, 403);
    assert.equal(fs.existsSync(escaped), false);

    const linkedBackup = path.join(fx.outside, 'b.覆盖前备份.txt');
    fs.writeFileSync(linkedBackup, B_OLD);
    const sourceDenied = await fx.request('POST', '/api/chat/revert-file', 'alice', { backup: path.join(link, 'b.覆盖前备份.txt'), target: f.aTarget });
    assert.equal(sourceDenied.status, 403);
    assert.equal(fs.readFileSync(f.aTarget, 'utf8'), A_NEW);
    const linkedDiff = await fx.request('GET', diffRoute(path.join(link, 'b.覆盖前备份.txt'), f.aTarget));
    assert.equal(linkedDiff.status, 403);
    assert.ok(!linkedDiff.text.includes('B_OLD_SENTINEL'));
  });
});

test('公开用户：允许根本身是 junction 时不能把其真实目标当作本人目录', async () => {
  await withFixture(true, async (fx) => {
    const realB = path.join(fx.outside, 'b-real');
    fs.mkdirSync(realB, { recursive: true });
    fs.writeFileSync(path.join(realB, 'b.png'), B_IMAGE);
    const ownRoot = path.join(fx.filesRoot, 'u-alice');
    let linked = true;
    try { fs.symlinkSync(realB, ownRoot, 'junction'); } catch { linked = false; }
    if (!linked) return;
    const denied = await fx.request('GET', previewRoute(path.join(ownRoot, 'b.png')));
    assert.equal(denied.status, 403);
    assert.ok(!denied.text.includes(B_IMAGE));
  });
});

test('公开用户：配置的媒体根可为合法 junction，根下本人文件仍可预览', async () => {
  await withFixture(true, async (fx) => {
    seedFiles(fx.filesRoot);
    const ownImage = path.join(fx.filesRoot, 'u-alice', 'files', 'a.png');
    assert.equal((await fx.request('GET', previewRoute(ownImage))).status, 200);
  }, (seed) => {
    const realFiles = path.join(seed.root, 'real-files');
    fs.mkdirSync(realFiles, { recursive: true });
    fs.rmSync(seed.filesRoot, { recursive: true, force: true });
    let linked = true;
    try { fs.symlinkSync(realFiles, seed.filesRoot, 'junction'); } catch { linked = false; }
    assert.ok(linked, '隔离环境必须能建立媒体根 junction，否则不能伪报此兼容性通过');
  });
});

test('公开用户：前缀相似、..、相对路径及冲突工作区别名均不能扩大边界', async () => {
  await withFixture(true, async (fx) => {
    const f = seedFiles(fx.filesRoot);
    const sibling = path.join(fx.filesRoot, 'u-alice-other', 'files');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'b.png'), B_IMAGE);
    const similar = await fx.request('GET', previewRoute(path.join(sibling, 'b.png')));
    assert.equal(similar.status, 403);

    const traversal = `${path.dirname(f.aTarget)}${path.sep}..${path.sep}..${path.sep}u-bob${path.sep}files${path.sep}b.txt`;
    const dotDot = await fx.request('GET', diffRoute(f.aBackup, traversal));
    assert.equal(dotDot.status, 403);
    assert.ok(!dotDot.text.includes('B_NEW_SENTINEL'));

    const previousCwd = process.cwd();
    try {
      process.chdir(fx.root);
      const relative = path.relative(fx.root, f.aTarget);
      assert.ok(!path.isAbsolute(relative));
      const rel = await fx.request('GET', diffRoute(f.aBackup, relative));
      assert.equal(rel.status, 403);
    } finally {
      process.chdir(previousCwd);
    }

    const shared = path.join(fx.filesRoot, 'r_shared', 'images', 'shared.png');
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, A_IMAGE);
    writeJson(path.join(fx.appData, 'personas.json'), {
      users: {
        alice: { list: [{ id: 'same', name: 'A', prompt: 'A', workspaceKey: 'r:shared', createdAt: 1, updatedAt: 1 }] },
        bob: { list: [{ id: 'same', name: 'B', prompt: 'B', workspaceKey: 'r:shared', createdAt: 1, updatedAt: 1 }] },
      },
    });
    const collision = await fx.request('GET', previewRoute(shared));
    assert.equal(collision.status, 403);
    assert.ok(!collision.text.includes(A_IMAGE));
    if (foldsCase(fx.filesRoot)) {
      const caseShared = path.join(fx.filesRoot, 'r_Shared', 'images', 'case.png');
      fs.mkdirSync(path.dirname(caseShared), { recursive: true });
      fs.writeFileSync(caseShared, A_IMAGE);
      writeJson(path.join(fx.appData, 'personas.json'), {
        users: {
          alice: { list: [{ id: 'same', name: 'A', prompt: 'A', workspaceKey: 'r:Shared', createdAt: 1, updatedAt: 1 }] },
          bob: { list: [{ id: 'same', name: 'B', prompt: 'B', workspaceKey: 'r:shared', createdAt: 1, updatedAt: 1 }] },
        },
      });
      const caseCollision = await fx.request('GET', previewRoute(caseShared));
      assert.equal(caseCollision.status, 403);
      assert.ok(!caseCollision.text.includes(A_IMAGE));
    }
  });
});

test('公开用户：只认服务端作业归属与匹配 files_changed，其他租户及无留痕工作区 fail-closed', async () => {
  await withFixture(true, async (fx) => {
    const convRoot = path.join(fx.appData, 'workspace', 'conv-conv-a');
    const backup = path.join(convRoot, '版本覆盖前备份', 'doc.txt');
    const target = path.join(convRoot, 'doc.txt');
    const image = path.join(convRoot, 'shot.png');
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, A_OLD);
    fs.writeFileSync(target, A_NEW);
    fs.writeFileSync(image, A_IMAGE);
    seedJob(fx.appData, {
      jobId: 'job-a', username: 'alice', workspaceKey: 'r:role-a', convId: 'conv-a',
      events: [
        { type: 'files_changed', path: target, op: 'edit', backup },
        { type: 'files_changed', path: image, op: 'write' },
      ],
    });
    assert.equal((await fx.request('GET', previewRoute(image))).status, 200);
    assert.equal((await fx.request('GET', diffRoute(backup, target))).status, 200);
    const asBob = await fx.request('GET', diffRoute(backup, target), 'bob');
    assert.equal(asBob.status, 403);
    assert.ok(!asBob.text.includes('A_OLD_SENTINEL') && !asBob.text.includes('A_NEW_SENTINEL'));
    seedJob(fx.appData, {
      jobId: 'job-b-same-conv', username: 'bob', workspaceKey: 'r:role-b', convId: 'conv-a', events: [],
    });
    const ambiguous = await fx.request('GET', previewRoute(image));
    assert.equal(ambiguous.status, 403);
    assert.ok(!ambiguous.text.includes(A_IMAGE));

    const orphanRoot = path.join(fx.appData, 'workspace', 'conv-orphan');
    const orphan = path.join(orphanRoot, 'orphan.png');
    fs.mkdirSync(orphanRoot, { recursive: true });
    fs.writeFileSync(orphan, A_IMAGE);
    const noProof = await fx.request('GET', previewRoute(orphan));
    assert.equal(noProof.status, 403);
    assert.ok(!noProof.text.includes(A_IMAGE));
  });
});

test('管理员公开模式与本机普通用户：任意非敏感绝对路径三端点能力不变，三红线仍生效', async () => {
  for (const publicMode of [true, false]) {
    await withFixture(publicMode, async (fx) => {
      const backup = path.join(fx.outside, '外部.覆盖前备份.txt');
      const target = path.join(fx.outside, '外部.txt');
      const image = path.join(fx.outside, '外部.png');
      fs.writeFileSync(backup, A_OLD);
      fs.writeFileSync(target, A_NEW);
      fs.writeFileSync(image, A_IMAGE);
      const user = publicMode ? 'admin' : 'alice';
      assert.equal((await fx.request('GET', previewRoute(image), user)).status, 200);
      assert.equal((await fx.request('GET', diffRoute(backup, target), user)).status, 200);
      assert.equal((await fx.request('POST', '/api/chat/revert-file', user, { backup, target })).status, 200);
      assert.equal(fs.readFileSync(target, 'utf8'), A_OLD);

      const sensitive = path.join(fx.outside, '.env');
      fs.writeFileSync(sensitive, 'SECRET_SENTINEL=1');
      const denied = await fx.request('GET', diffRoute(backup, sensitive), user);
      assert.equal(denied.status, 403);
      assert.ok(!denied.text.includes('SECRET_SENTINEL'));
    });
  }
});

test('browser file://：公开 HTTP 用户不能导航并读取任意本地文件；本人/管理员/本机能力保留', async () => {
  await withFixture(true, async (fx) => {
    const foreign = path.join(fx.outside, 'b.html');
    fs.writeFileSync(foreign, '<html><body>B_BROWSER_SENTINEL</body></html>');
    const denied = await fx.request('POST', '/api/browser/navigate', 'alice', { url: pathToFileURL(foreign).href });
    assert.equal(denied.status, 403);
    assert.equal(fx.navigated.length, 0);
    const redirected = await fx.request('POST', '/api/browser/navigate', 'alice', { url: 'https://redirect.invalid/to-b' });
    assert.equal(redirected.status, 403);
    const afterRedirect = await fx.request('GET', '/api/browser/text');
    assert.ok(!afterRedirect.text.includes('B_BROWSER_SENTINEL'));

    const own = path.join(fx.filesRoot, 'u-alice', 'files', 'a.html');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '<html><body>A_BROWSER_SENTINEL</body></html>');
    assert.equal((await fx.request('POST', '/api/browser/navigate', 'alice', { url: pathToFileURL(own).href })).status, 200);
    const ownText = await fx.request('GET', '/api/browser/text');
    assert.equal(ownText.status, 200);
    assert.ok(ownText.text.includes('A_BROWSER_SENTINEL'));

    assert.equal((await fx.request('POST', '/api/browser/navigate', 'admin', { url: pathToFileURL(foreign).href })).status, 200);
    const adminText = await fx.request('GET', '/api/browser/text', 'admin');
    assert.ok(adminText.text.includes('B_BROWSER_SENTINEL'));
  });
  await withFixture(false, async (fx) => {
    const local = path.join(fx.outside, 'local.html');
    fs.writeFileSync(local, '<html><body>LOCAL_BROWSER_SENTINEL</body></html>');
    assert.equal((await fx.request('POST', '/api/browser/navigate', 'alice', { url: pathToFileURL(local).href })).status, 200);
    assert.ok((await fx.request('GET', '/api/browser/text')).text.includes('LOCAL_BROWSER_SENTINEL'));
  });
});

test('公开用户：本人 profileDir 与其他账号工作区别名撞名时不得作为授权依据', async () => {
  await withFixture(true, async (fx) => {
    seedFiles(fx.filesRoot);
    const file = path.join(fx.appData, 'users.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { users: Array<Record<string, unknown>> };
    data.users.push({ username: 'charlie', role: 'user', profileDir: 'u-charlie' });
    writeJson(file, data);
    writeJson(path.join(fx.appData, 'personas.json'), {
      users: { charlie: { list: [{ id: 'c', name: 'C', prompt: 'C', workspaceKey: 'u-alice' }] } },
    });
    const denied = await fx.request('GET', previewRoute(path.join(fx.filesRoot, 'u-alice', 'files', 'a.png')));
    assert.equal(denied.status, 403);
    assert.ok(!denied.text.includes(A_IMAGE));
  });
});

test('公开用户：作业身份显式冲突不能授权；老作业缺省 profileDir 仍按账号与工作区核对', async () => {
  await withFixture(true, async (fx) => {
    const conflict = path.join(fx.appData, 'workspace', 'conv-conflict', 'x.png');
    fs.mkdirSync(path.dirname(conflict), { recursive: true });
    fs.writeFileSync(conflict, A_IMAGE);
    seedJob(fx.appData, {
      jobId: 'conflict', username: 'bob', workspaceKey: 'r:role-a', profileDir: 'u-alice', convId: 'conflict',
      events: [{ type: 'files_changed', path: conflict }],
    });
    const denied = await fx.request('GET', previewRoute(conflict));
    assert.equal(denied.status, 403);
    assert.ok(!denied.text.includes(A_IMAGE));

    const legacy = path.join(fx.appData, 'workspace', 'conv-legacy', 'x.png');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, A_IMAGE);
    seedJob(fx.appData, {
      jobId: 'legacy', username: 'alice', workspaceKey: 'r:role-a', profileDir: 'default', convId: 'legacy',
      events: [{ type: 'files_changed', path: legacy }],
    });
    assert.equal((await fx.request('GET', previewRoute(legacy))).status, 200);
  });
});

test('图片预览先核验体积再读取，公开模式仍先查归属', async () => {
  await withFixture(true, async (fx) => {
    seedFiles(fx.filesRoot);
    const file = path.join(fx.filesRoot, 'u-alice', 'files', 'a.png');
    fs.truncateSync(file, 30 * 1024 * 1024 + 1);
    assert.equal((await fx.request('GET', previewRoute(file))).status, 413);
    const other = path.join(fx.filesRoot, 'u-bob', 'files', 'b.png');
    fs.truncateSync(other, 30 * 1024 * 1024 + 1);
    assert.equal((await fx.request('GET', previewRoute(other))).status, 403);
  });
});
