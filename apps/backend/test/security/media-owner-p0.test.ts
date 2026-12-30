import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MediaStore } from '../../src/media/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { resolveDocFormat, resolvePptFormat } from '../../src/chat/doc-format.js';
import { preprocessMediaRefs, transcribeAudiosToWord } from '../../src/chat/media-prep.js';
import { refsToChannelProducts } from '../../src/channels/channel-products.js';
import { transcribeMediaRefs } from '../../src/channels/gateway-reply.js';
import { foldsCase } from '../../src/core/platform/fs-case.js';

const ENGINE_DIR = fileURLToPath(new URL('../../../../engine/', import.meta.url));
const PY = path.join(ENGINE_DIR, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

interface Sandbox {
  root: string;
  media: MediaStore;
  memory: MemoryStore;
  access: Record<string, unknown>;
  ownUrl: string;
  ownAliasUrl: string;
  otherUrl: string;
}

async function withSandbox(fn: (s: Sandbox) => Promise<void> | void): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-media-owner-p0-'));
  const oldFiles = process.env.OWLAGENT_FILES_ROOT;
  process.env.OWLAGENT_FILES_ROOT = path.join(root, 'files');
  try {
    const media = new MediaStore(root);
    const memory = new MemoryStore(root);
    const owners = {
      accounts: () => [
        { username: 'alice', profileDir: 'u-a', role: 'user' },
        { username: 'bob', profileDir: 'u-b', role: 'user' },
      ],
      workspaceKeysOf: (username: string) => username === 'alice' ? ['alice', 'r:alice'] : ['bob', 'r:bob'],
    };
    const access: Record<string, unknown> = {
      username: 'alice', profileDir: 'u-a', role: 'user', publicMode: true, owners,
    };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const ownUrl = media.saveFileB64('u-a', png.toString('base64'), 'png', 'image/png', '本人图');
    const ownAliasUrl = media.saveFileB64('r:alice', png.toString('base64'), 'png', 'image/png', '本人角色图');
    const otherUrl = media.saveFileB64('u-b', Buffer.from('OTHER-USER-SECRET').toString('base64'), 'png', 'image/png', '他人图');
    await fn({ root, media, memory, access, ownUrl, ownAliasUrl, otherUrl });
  } finally {
    if (oldFiles === undefined) delete process.env.OWLAGENT_FILES_ROOT;
    else process.env.OWLAGENT_FILES_ROOT = oldFiles;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function mediaAccess(s: Sandbox, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...s.access, ...patch };
}

test('P0-SEC-04 文档背景/封面/页眉/PPT LOGO：跨用户读取全部拒绝', async () => {
  await withSandbox(async (s) => {
    s.memory.setDocFormat('alice', { enabled: true, header: false, cover: { enabled: false }, background: { enabled: true, image: { url: s.otherUrl } } });
    assert.throws(() => resolveDocFormat(s.memory, s.media, 'alice', null, mediaAccess(s) as never), /无权|权限/, '背景不能读他人 URL');

    s.memory.setDocFormat('alice', { enabled: true, header: false, background: { enabled: false }, cover: { enabled: true, image: { url: s.otherUrl } } });
    assert.throws(() => resolveDocFormat(s.memory, s.media, 'alice', null, mediaAccess(s) as never), /无权|权限/, '封面不能读他人 URL');

    s.memory.setDocFormat('alice', { enabled: true, header: true, background: { enabled: false }, cover: { enabled: false } });
    assert.throws(() => resolveDocFormat(s.memory, s.media, 'alice', { logos: [{ url: s.otherUrl }] }, mediaAccess(s) as never), /无权|权限/, '页眉 LOGO 不能读他人 URL');

    s.memory.setPptFormat('alice', { enabled: true, light: { logo: { url: s.otherUrl } }, dark: { logo: { url: s.otherUrl } } });
    assert.throws(() => resolvePptFormat(s.memory, s.media, 'alice', mediaAccess(s) as never), /无权|权限/, 'PPT LOGO 不能读他人 URL');
  });
});

test('P0-SEC-04 本人默认目录与合法角色别名：文档和 PPT 图片字节照常下发', async () => {
  await withSandbox(async (s) => {
    const expected = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64').toString('base64');
    s.memory.setDocFormat('alice', {
      enabled: true,
      header: true,
      background: { enabled: true, image: { url: s.ownUrl } },
      cover: { enabled: true, image: { url: s.ownAliasUrl } },
    });
    const doc = resolveDocFormat(s.memory, s.media, 'alice', { logos: [{ url: s.ownAliasUrl }] }, mediaAccess(s) as never) as Record<string, unknown>;
    assert.equal(doc.backgroundB64, expected);
    assert.equal(doc.coverB64, expected);
    assert.equal(doc.logoB64, expected);
    s.memory.setPptFormat('alice', { enabled: true, light: { logo: { url: s.ownUrl } }, dark: { logo: { url: s.ownAliasUrl } } });
    const ppt = resolvePptFormat(s.memory, s.media, 'alice', mediaAccess(s) as never);
    assert.equal(ppt.lightLogoB64, expected);
    assert.equal(ppt.darkLogoB64, expected);
  });
});

test('P0-SEC-04 与别的账号撞名的角色别名不算本人合法媒体段', async () => {
  await withSandbox(async (s) => {
    const collidingUrl = s.media.saveFileB64('r:shared', Buffer.from('COLLISION-SECRET').toString('base64'), 'png', 'image/png');
    const owners = {
      accounts: () => [
        { username: 'alice', profileDir: 'u-a', role: 'user' },
        { username: 'bob', profileDir: 'u-b', role: 'user' },
      ],
      workspaceKeysOf: (username: string) => username === 'alice' ? ['r:shared'] : [foldsCase(s.media.directory) ? 'R:SHARED' : 'r:shared'],
    };
    s.memory.setPptFormat('alice', { enabled: true, light: { logo: { url: collidingUrl } } });
    assert.throws(() => resolvePptFormat(s.memory, s.media, 'alice', mediaAccess(s, { owners }) as never), /无权|权限/);
  });
});

test('P0-SEC-04 本机与管理员合法读取能力不退', async () => {
  await withSandbox(async (s) => {
    s.memory.setPptFormat('alice', { enabled: true, light: { logo: { url: s.otherUrl } } });
    const local = resolvePptFormat(s.memory, s.media, 'alice', mediaAccess(s, { publicMode: false }) as never);
    assert.equal(local.lightLogoB64, Buffer.from('OTHER-USER-SECRET').toString('base64'));
    const admin = resolvePptFormat(s.memory, s.media, 'alice', mediaAccess(s, { role: 'admin', publicMode: true }) as never);
    assert.equal(admin.lightLogoB64, Buffer.from('OTHER-USER-SECRET').toString('base64'));
  });
});

test('P0-SEC-04 外部通道产物引用：越权不回字节，本人别名照常', async () => {
  await withSandbox(async (s) => {
    const denied = refsToChannelProducts(s.media, [{ kind: 'image', url: s.otherUrl, mime: 'image/png' }], mediaAccess(s) as never);
    assert.deepEqual(denied, { images: [], files: [] });
    const own = refsToChannelProducts(s.media, [{ kind: 'image', url: s.ownAliasUrl, mime: 'image/png' }], mediaAccess(s) as never);
    assert.equal(own.images.length, 1);
    assert.ok(own.images[0].b64);
  });
});

function audioMessages(url: string): Array<Record<string, unknown>> {
  return [{ role: 'user', content: '请逐字转写', files: [{ name: '录音.mp3', mime: 'audio/mpeg', mediaUrl: url }] }];
}

function job(): Record<string, unknown> {
  return { id: 'job-p0', cancelled: false, username: 'alice', workspaceKey: 'alice', profileDir: 'u-a' };
}

test('P0-SEC-04 聊天预处理：越权 URL 不读缓存/源、零 ASR、源与完成缓存不变', async () => {
  await withSandbox(async (s) => {
    const otherAudio = s.media.saveFileB64('u-b', Buffer.from('AUDIO-SOURCE-BYTES').toString('base64'), 'mp3', 'audio/mpeg');
    const sourcePath = s.media.resolveUrlToPath(otherAudio)!;
    const before = fs.readFileSync(sourcePath);
    const cacheDir = s.media.transcriptCacheDir('u-a', s.media.mediaKeyFromUrl(otherAudio));
    const donePath = path.join(cacheDir, 'done.txt');
    fs.writeFileSync(donePath, 'CACHED-TRANSCRIPT-SECRET');
    const messages = audioMessages(otherAudio);
    const emitted: string[] = [];
    let preprocessCalls = 0;
    let cacheDirCalls = 0;
    let resolveCalls = 0;
    const originalCacheDir = s.media.transcriptCacheDir.bind(s.media);
    const originalResolve = s.media.resolveUrlToPath.bind(s.media);
    s.media.transcriptCacheDir = (profileDir, mediaKey) => {
      cacheDirCalls++;
      return originalCacheDir(profileDir, mediaKey);
    };
    s.media.resolveUrlToPath = (url) => {
      resolveCalls++;
      return originalResolve(url);
    };
    const deps = {
      media: s.media,
      emit: (_job: unknown, line: string) => emitted.push(line),
      handleLine: (_job: unknown, line: string) => emitted.push(line),
      preprocess: async () => {
        preprocessCalls++;
        return { subtitle: 'SHOULD-NOT-RUN', notes: [], ok: true, done: true };
      },
    };
    await preprocessMediaRefs(deps as never, job() as never, {
      payload: { messages }, mediaAccess: mediaAccess(s),
    } as never);
    assert.equal(preprocessCalls, 0, '拒绝时不能进入转写/ASR');
    assert.equal(cacheDirCalls, 0, '拒绝时不能创建/读取转写缓存');
    assert.equal(resolveCalls, 0, '拒绝时不能解析或读取源文件');
    assert.ok(!emitted.join('\n').includes('CACHED-TRANSCRIPT-SECRET'), '越权缓存文本不能回传');
    assert.ok(!JSON.stringify(messages).includes('CACHED-TRANSCRIPT-SECRET'), '越权缓存文本不能注入后续模型');
    assert.deepEqual(fs.readFileSync(sourcePath), before, '拒绝时源字节不变');
    assert.equal(fs.readFileSync(donePath, 'utf8'), 'CACHED-TRANSCRIPT-SECRET', '拒绝时不能改写完成缓存');
  });
});

test('P0-SEC-04 越权与源不存在分开：拒绝时不创建缓存目录', async () => {
  await withSandbox(async (s) => {
    const otherAudio = s.media.saveFileB64('u-b', Buffer.from('AUDIO-SOURCE-BYTES').toString('base64'), 'mp3', 'audio/mpeg');
    const sourcePath = s.media.resolveUrlToPath(otherAudio)!;
    fs.unlinkSync(sourcePath);
    const cacheDir = path.join(s.media.directory, 'u-a', 'transcripts', s.media.mediaKeyFromUrl(otherAudio));
    const messages = audioMessages(otherAudio);
    const emitted: string[] = [];
    await preprocessMediaRefs({ media: s.media, emit: (_j: unknown, l: string) => emitted.push(l), handleLine: () => {} } as never, job() as never, {
      payload: { messages }, mediaAccess: mediaAccess(s),
    } as never);
    assert.ok(!fs.existsSync(cacheDir), '属主拒绝必须先于缓存目录创建/读取');
    assert.ok(emitted.join('\n').includes('无权'), '拒绝原因不能伪装成源已过期');
  });
});

test('P0-SEC-04 本人 URL + 本人 done 缓存：源已删除仍直接可用且零 ASR', async () => {
  await withSandbox(async (s) => {
    const ownAudio = s.media.saveFileB64('u-a', Buffer.from('OWN-AUDIO').toString('base64'), 'mp3', 'audio/mpeg');
    const sourcePath = s.media.resolveUrlToPath(ownAudio)!;
    const cacheDir = s.media.transcriptCacheDir('u-a', s.media.mediaKeyFromUrl(ownAudio));
    fs.writeFileSync(path.join(cacheDir, 'done.txt'), '本人完整逐字稿');
    fs.unlinkSync(sourcePath);
    const messages = audioMessages(ownAudio);
    const emitted: string[] = [];
    let preprocessCalls = 0;
    await preprocessMediaRefs({
      media: s.media,
      emit: (_j: unknown, l: string) => emitted.push(l),
      handleLine: () => {},
      preprocess: async () => { preprocessCalls++; return { subtitle: '', notes: [], ok: false, done: false }; },
    } as never, job() as never, { payload: { messages }, mediaAccess: mediaAccess(s) } as never);
    assert.equal(preprocessCalls, 0);
    assert.ok(emitted.join('\n').includes('本人完整逐字稿'));
    assert.ok(JSON.stringify(messages).includes('本人完整逐字稿'));
  });
});

test('P0-SEC-04 逐字稿专线：越权缓存不生成 DOCX、零 ASR、源不变', async () => {
  await withSandbox(async (s) => {
    assert.ok(fs.existsSync(PY), `隔离测试需要引擎 Python：${PY}`);
    const otherAudio = s.media.saveFileB64('u-b', Buffer.from('AUDIO-SOURCE-BYTES').toString('base64'), 'mp3', 'audio/mpeg');
    const sourcePath = s.media.resolveUrlToPath(otherAudio)!;
    const before = fs.readFileSync(sourcePath);
    const cacheDir = s.media.transcriptCacheDir('u-a', s.media.mediaKeyFromUrl(otherAudio));
    fs.writeFileSync(path.join(cacheDir, 'done.txt'), 'VERBATIM-CACHED-SECRET');
    const messages = audioMessages(otherAudio);
    const emitted: string[] = [];
    const handled: string[] = [];
    let preprocessCalls = 0;
    await transcribeAudiosToWord({
      media: s.media,
      emit: (_j: unknown, l: string) => emitted.push(l),
      handleLine: (_j: unknown, l: string) => handled.push(l),
      preprocess: async () => { preprocessCalls++; return { subtitle: 'SHOULD-NOT-RUN', notes: [], ok: true, done: true }; },
    } as never, job() as never, {
      payload: { messages }, mediaAccess: mediaAccess(s),
      py: PY, engineDir: ENGINE_DIR,
      childEnv: { ...process.env, OWLAGENT_FILES_ROOT: s.media.directory, OWLAGENT_FS_ROOT: path.join(s.root, 'workspace') },
    } as never);
    assert.equal(preprocessCalls, 0, '逐字稿拒绝时不能调用 ASR');
    assert.ok(!handled.some((l) => l.includes('"type":"file"') || l.includes('"type": "file"')), '越权不能回传 DOCX');
    assert.ok(![...emitted, ...handled].join('\n').includes('VERBATIM-CACHED-SECRET'), '越权逐字稿文本不能外泄');
    assert.deepEqual(fs.readFileSync(sourcePath), before);
  });
});

test('P0-SEC-04 外部通道转写：越权 URL 命中同键 done 缓存也不回文本、不删源', async () => {
  await withSandbox(async (s) => {
    const otherAudio = s.media.saveFileB64('u-b', Buffer.from('CHANNEL-AUDIO-BYTES').toString('base64'), 'mp3', 'audio/mpeg');
    const sourcePath = s.media.resolveUrlToPath(otherAudio)!;
    const before = fs.readFileSync(sourcePath);
    const cacheDir = s.media.transcriptCacheDir('alice', s.media.mediaKeyFromUrl(otherAudio));
    fs.writeFileSync(path.join(cacheDir, 'done.txt'), 'CHANNEL-CACHED-SECRET');
    const messages = audioMessages(otherAudio);
    await transcribeMediaRefs({
      media: s.media,
      modelStore: { getConfig: () => assert.fail("拒绝或缺失的附件不读取模型配置") },
    } as never, 'alice', messages as never, undefined, mediaAccess(s) as never);
    assert.ok(!JSON.stringify(messages).includes('CHANNEL-CACHED-SECRET'));
    assert.deepEqual(fs.readFileSync(sourcePath), before);
  });
});

test('P0-SEC-04 撞名工作区不能借本人 URL 读到共享别名的 done 缓存', async () => {
  await withSandbox(async (s) => {
    const ownAudio = s.media.saveFileB64('u-a', Buffer.from('OWN-AUDIO').toString('base64'), 'mp3', 'audio/mpeg');
    fs.unlinkSync(s.media.resolveUrlToPath(ownAudio)!);
    const cacheDir = s.media.transcriptCacheDir('r:shared', s.media.mediaKeyFromUrl(ownAudio));
    fs.writeFileSync(path.join(cacheDir, 'done.txt'), 'COLLIDING-WORKSPACE-CACHE-SECRET');
    const owners = {
      accounts: () => [
        { username: 'alice', profileDir: 'u-a', role: 'user' },
        { username: 'bob', profileDir: 'u-b', role: 'user' },
      ],
      workspaceKeysOf: () => ['r:shared'],
    };
    const messages = audioMessages(ownAudio);
    await transcribeMediaRefs({ media: s.media, modelStore: { getConfig: () => assert.fail("拒绝或缺失的附件不读取模型配置") } } as never, 'r:shared', messages as never, undefined, mediaAccess(s, { owners }) as never);
    assert.ok(!JSON.stringify(messages).includes('COLLIDING-WORKSPACE-CACHE-SECRET'));
    assert.ok(JSON.stringify(messages).includes('找不到'), '源已删除且安全缓存为空时应明确报缺失');
  });
});

test('P0-SEC-04 本人 profileDir 与他人工作区别名撞名：读取、引擎段和下载闸一致拒绝', async () => {
  await withSandbox(async (s) => {
    const owners = {
      accounts: () => [
        { username: 'alice', profileDir: 'u-a' },
        { username: 'bob', profileDir: 'u-b' },
      ],
      workspaceKeysOf: (username: string) => username === 'alice' ? ['alice', 'r:alice'] : ['u-a'],
    };
    const { canReadMediaSeg, allowedMediaSegments } = await import('../../src/media/access.js');
    const access = mediaAccess(s, { owners });
    assert.equal(canReadMediaSeg(s.media, 'u-a', access as never), false);
    assert.ok(!allowedMediaSegments(s.media, access as never).includes('u-a'));

    if (foldsCase(s.media.directory)) {
      owners.workspaceKeysOf = (username: string) => username === 'alice' ? ['alice', 'r:alice'] : ['U-A'];
      assert.equal(canReadMediaSeg(s.media, 'u-a', access as never), false, '磁盘不分大小写时，大小写变体也必须判撞名');
      assert.ok(!allowedMediaSegments(s.media, access as never).includes('u-a'));
    }

    const { createMediaGuard } = await import('../../src/media/guard.js');
    const guard = createMediaGuard({ publicMode: true } as never, s.media, owners as never);
    let status = 0;
    let nextCalls = 0;
    const req = { originalUrl: s.ownUrl, method: 'GET', headers: {} };
    const res = {
      locals: { auth: { username: 'alice', role: 'user', profileDir: 'u-a', workspaceKey: 'alice', via: 'session', permissions: {} } },
      status(code: number) { status = code; return this; },
      end() { return this; },
      setHeader() { return this; },
    };
    guard(req as never, res as never, () => { nextCalls++; });
    // 分大小写的盘上，bob 的工作区键还是原样的 u-a（上面那段没换），同样撞名——所以各系统都必须拦
    assert.equal(status, 403, '下载闸不能把撞名目录直接当本人目录放行');
    assert.equal(nextCalls, 0);
  });
});

test('P0-SEC-04 非法媒体地址不得先于授权创建缓存目录', async () => {
  await withSandbox(async (s) => {
    const url = '/api/media/u-a/images/%2E%2E/invalid-cache-key.mp3';
    const cacheDir = path.join(s.media.directory, 'u-a', 'transcripts', s.media.mediaKeyFromUrl(url));
    let asrCalls = 0;
    let cacheCalls = 0;
    const originalCacheDir = s.media.transcriptCacheDir.bind(s.media);
    s.media.transcriptCacheDir = (profileDir, key) => {
      cacheCalls++;
      return originalCacheDir(profileDir, key);
    };
    const deps = {
      media: s.media,
      emit: () => {},
      handleLine: () => {},
      preprocess: async () => { asrCalls++; return { subtitle: 'SHOULD-NOT-RUN', notes: [], ok: true, done: true }; },
    };
    await preprocessMediaRefs(deps as never, job() as never, {
      payload: { messages: audioMessages(url) }, mediaAccess: mediaAccess(s),
    } as never);
    await transcribeAudiosToWord(deps as never, job() as never, {
      payload: { messages: audioMessages(url) }, mediaAccess: mediaAccess(s),
    } as never);
    await transcribeMediaRefs({ media: s.media, modelStore: { getConfig: () => assert.fail("拒绝或缺失的附件不读取模型配置") } } as never,
      'alice', audioMessages(url) as never, undefined, mediaAccess(s) as never);
    assert.equal(asrCalls, 0);
    assert.equal(cacheCalls, 0, '三条转写路径都不能先调用缓存目录函数');
    assert.ok(!fs.existsSync(cacheDir), '非法地址不能触发缓存目录创建');
  });
});
