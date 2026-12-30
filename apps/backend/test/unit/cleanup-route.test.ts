/* 2026-10-18：清理路由加「操作者」日志时重写了 /clean 的处理函数——这里钉住它对外行为没变：
   预览只算不删、真删按口径删、返回结构齐全，且不因为多记一行日志而改坏响应。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleanupSafetyError, CleanupStore } from '../../src/cleanup/store.js';
import { createCleanupRouter } from '../../src/cleanup/routes.js';
import { ConversationStore } from '../../src/chat/conversations.js';
import { OutputStore } from '../../src/chat/outputs.js';
import type { AccountStore } from '../../src/auth/accounts.js';
import type { PersonaStore } from '../../src/personas/store.js';
import type { MediaStore } from '../../src/media/store.js';

const MIN = 60_000;

test('清理路由：预览不删、真删按天数删，响应结构不变', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanuproute-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  const oldFile = path.join(files, 'u-abc', 'old.png');
  fs.writeFileSync(oldFile, 'x'.repeat(64));
  const old = new Date(Date.now() - 100 * 24 * 60 * MIN);
  fs.utimesSync(oldFile, old, old);
  try {
    const store = new CleanupStore(files, { refUrls: () => [] });
    const router = createCleanupRouter(store);
    // 不用 `as unknown as`：文本闸的 asUnknownAs 只许降，新测试别去顶它（Reflect 取出来再声明一次形状即可）
    const stack = Reflect.get(router, 'stack') as Array<{
      route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => void }> };
    }>;
    const layer = stack.find((l) => l.route?.path === '/clean' && l.route.methods?.post);
    assert.ok(layer?.route, '应能找到 POST /clean');
    const handle = layer!.route!.stack.at(-1)!.handle;
    const auth = { username: 'admin', workspaceKey: 'admin', role: 'admin', permissions: {} };
    const call = async (body: Record<string, unknown>): Promise<{ dryRun?: boolean; deletedCount?: number; skipped?: unknown[] }> => {
      let out: Record<string, unknown> = {};
      await handle({ body }, { locals: { auth }, json: (o: unknown) => { out = o as Record<string, unknown>; } });
      return out;
    };
    const preview = await call({ olderThanDays: 30, dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.deletedCount, 0, '预览绝不删');
    assert.ok(fs.existsSync(oldFile), '预览后文件还在');
    const real = await call({ olderThanDays: 30, dryRun: false });
    assert.equal(real.dryRun, false);
    assert.equal(real.deletedCount, 1, '真删按天数删掉那一个');
    assert.ok(Array.isArray(real.skipped));
    assert.equal(fs.existsSync(oldFile), false, '真删后文件没了');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('分批删：一次最多删 maxFiles 个，remaining 如实报还剩多少', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanupbatch-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  const old = new Date(Date.now() - 100 * 24 * 60 * MIN);
  for (let i = 0; i < 5; i++) {
    const f = path.join(files, 'u-abc', `o${i}.png`);
    fs.writeFileSync(f, 'x');
    fs.utimesSync(f, old, old);
  }
  try {
    const store = new CleanupStore(files, { refUrls: () => [] });
    const first = store.clean({ olderThanDays: 30, dryRun: false, maxFiles: 2 });
    assert.equal(first.deletedCount, 2, '上限 2 → 只删 2 个');
    assert.equal(first.remaining, 3, 'remaining 如实报还剩 3 个');
    const second = store.clean({ olderThanDays: 30, dryRun: false, maxFiles: 10 });
    assert.equal(second.deletedCount, 3, '第二次把剩下的删完');
    assert.equal(second.remaining, 0);
    const preview = store.clean({ olderThanDays: 30, dryRun: true, maxFiles: 1 });
    assert.equal(preview.deletedCount, 0, '预览永不删');
    assert.equal(preview.remaining, 0, '预览不报 remaining（没删就没有「还剩」）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 2026-10-19（审查 P1-1②）：预热只跑一次真扫描，之后面板打开必须命中同一份缓存——
//   否则「预热」就成了「每次打开都多扫一遍」，比不做还糟。
test('warm：预热填的是面板打开要用的那份缓存（第二次不再扫描）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanupwarm-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  try {
    const store = new CleanupStore(files, { refUrls: () => [] });
    let scans = 0;
    // 两条路都要算：正常走工作线程（scanOffThread），线程起不来才回落 sync scan——只盯一条会误判成「没扫」。
    const origSync = store.scan.bind(store);
    const origThread = store.scanOffThread.bind(store);
    Object.assign(store, {
      scan: (...args: Parameters<typeof store.scan>) => { scans += 1; return origSync(...args); },
      scanOffThread: async (...args: Parameters<typeof store.scanOffThread>) => { scans += 1; return origThread(...args); },
    });
    const router = createCleanupRouter(store);
    await router.warm();
    const afterWarm = scans;
    assert.ok(afterWarm >= 1, '预热应真扫一次');
    const stack = Reflect.get(router, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => void }> } }>;
    const layer = stack.find((l) => l.route?.path === '/scan' && l.route?.methods?.get);
    assert.ok(layer?.route, '应能找到 GET /scan');
    const handle = layer!.route!.stack.at(-1)!.handle;
    let body: unknown = null;
    await handle({ query: {} }, { json: (o: unknown) => { body = o; } });
    assert.ok(body, 'GET /scan 要有响应');
    assert.equal(scans, afterWarm, '30 秒内再开面板不该再扫一遍（命中预热的那份缓存）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 2026-10-19（P1-1 补充）：缓存按口径分桶——换个阈值再换回来不该重扫（真机实测那一下要 7 秒）。
test('扫描缓存按口径分桶：7 天与 30 天各存一份，互相换回来都命中', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanupcache-'));
  const files = path.join(root, 'files');
  fs.mkdirSync(path.join(files, 'u-abc'), { recursive: true });
  fs.writeFileSync(path.join(files, 'u-abc', 'a.png'), 'x'.repeat(32));
  try {
    const store = new CleanupStore(files, { refUrls: () => [] });
    let scans = 0;
    const origSync = store.scan.bind(store);
    const origThread = store.scanOffThread.bind(store);
    Object.assign(store, {
      scan: (...args: Parameters<typeof store.scan>) => { scans += 1; return origSync(...args); },
      scanOffThread: async (...args: Parameters<typeof store.scanOffThread>) => { scans += 1; return origThread(...args); },
    });
    const router = createCleanupRouter(store);
    const stack = Reflect.get(router, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => void }> } }>;
    const layer = stack.find((l) => l.route?.path === '/scan' && l.route?.methods?.get);
    const handle = layer!.route!.stack.at(-1)!.handle;
    const ask = async (days: number): Promise<unknown> => {
      let body: unknown = null;
      await handle({ query: { olderThanDays: String(days) } }, { json: (o: unknown) => { body = o; } });
      return body;
    };
    await ask(7);
    await ask(30);
    const afterBoth = scans;
    assert.equal(afterBoth, 2, '两个口径各真扫一次');
    const back7 = (await ask(7)) as { cached?: boolean };
    const back30 = (await ask(30)) as { cached?: boolean };
    assert.equal(scans, afterBoth, '换回 7 天 / 30 天都不该再扫');
    assert.equal(back7.cached, true, '7 天命中缓存');
    assert.equal(back30.cached, true, '30 天命中缓存');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('清理引用：空文件、坏分片和缺顺序表都会拒绝真删，常规读取不修改事故文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanup-strict-'));
  try {
    const conversations = new ConversationStore(root);
    conversations.upsert('alice', { id: 'c1', title: '一', updatedAt: 1, messages: [] });
    conversations.flushNow();
    const conversationFile = path.join(root, 'conversations', 'alice', 'c1.json');
    const original = fs.readFileSync(conversationFile, 'utf8');
    fs.writeFileSync(conversationFile, '{bad');
    assert.throws(() => conversations.allMediaUrlsForCleanup(), /会话分片/);
    assert.equal(fs.readFileSync(conversationFile, 'utf8'), '{bad', '严格读取绝不改名或删除事故文件');
    fs.writeFileSync(conversationFile, original);
    fs.rmSync(path.join(root, 'conversations', 'alice', '_order.json'));
    assert.throws(() => conversations.allMediaUrlsForCleanup(), /会话顺序表/);

    const outputs = new OutputStore(root);
    const outputFile = path.join(root, 'chat-outputs.json');
    fs.writeFileSync(outputFile, '');
    assert.throws(() => outputs.allUrlsForCleanup());
    fs.writeFileSync(outputFile, JSON.stringify({ users: { alice: { c1: [{ url: 42 }] } } }));
    assert.throws(() => outputs.allUrlsForCleanup(), /URL 不是字符串/);
    fs.writeFileSync(outputFile, JSON.stringify({ users: { alice: { c1: [{ url: '/api/media/alice/images/a.png' }] } } }));
    assert.deepEqual(outputs.allUrlsForCleanup(), ['/api/media/alice/images/a.png']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('清理路由：活跃账号和角色桶受保护，已删账号两种档位均可清；名录失败返回 503', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanup-live-'));
  try {
    const normalize = (value: string): string => value.replace(/:/g, '_');
    for (const bucket of ['active', 'r_role', 'deleted']) {
      fs.mkdirSync(path.join(root, bucket, 'files'), { recursive: true });
      fs.writeFileSync(path.join(root, bucket, 'files', 'old.docx'), bucket);
    }
    const accounts = { list: () => [{ username: 'active', profileDir: 'active' }] } as AccountStore;
    const personas = { allWorkspaceKeys: (username: string) => [username, 'r:role'] } as PersonaStore;
    const media = { userSeg: normalize } as MediaStore;
    const router = createCleanupRouter(new CleanupStore(root, { refUrls: () => [] }), accounts, undefined, personas, media);
    const stack = Reflect.get(router, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => Promise<void> }> } }>;
    const handle = stack.find((l) => l.route?.path === '/clean')!.route!.stack.at(-1)!.handle;
    const call = async (body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
      let status = 200;
      let out: Record<string, unknown> = {};
      const res = {
        locals: { auth: { username: 'admin', role: 'admin' } },
        status(code: number) { status = code; return this; },
        json(value: unknown) { out = value as Record<string, unknown>; },
      };
      await handle({ body }, res);
      return { status, body: out };
    };
    for (const includeReferenced of [false, true]) {
      const result = await call({ dryRun: false, onlyOrphans: true, includeReferenced });
      assert.equal(result.status, 200);
      assert.equal(result.body.deletedCount, 1);
      assert.equal(fs.existsSync(path.join(root, 'active', 'files', 'old.docx')), true);
      assert.equal(fs.existsSync(path.join(root, 'r_role', 'files', 'old.docx')), true);
      assert.equal(fs.existsSync(path.join(root, 'deleted', 'files', 'old.docx')), false);
      fs.mkdirSync(path.join(root, 'deleted', 'files'), { recursive: true });
      fs.writeFileSync(path.join(root, 'deleted', 'files', 'old.docx'), 'deleted');
    }
    Object.assign(personas, { allWorkspaceKeys: () => { throw new Error('角色库不可读'); } });
    for (const body of [{ dryRun: false, onlyOrphans: true }, { dryRun: false, onlyOrphans: true, includeReferenced: true }]) {
      const failed = await call(body);
      assert.equal(failed.status, 503);
      assert.equal(failed.body.code, 'CLEANUP_SNAPSHOT_UNAVAILABLE');
    }
    const refStore = new CleanupStore(root, { refUrls: () => { throw new Error('引用不可读'); } });
    const refRouter = createCleanupRouter(refStore, accounts, undefined, personas, media);
    const refStack = Reflect.get(refRouter, 'stack') as Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => Promise<void> }> } }>;
    const refHandle = refStack.find((l) => l.route?.path === '/clean')!.route!.stack.at(-1)!.handle;
    let status = 200;
    await refHandle({ body: { dryRun: false } }, { locals: {}, status(code: number) { status = code; return this; }, json() {} });
    assert.equal(status, 503);
    assert.throws(() => refStore.clean({ dryRun: false }), CleanupSafetyError);
    assert.equal(fs.existsSync(path.join(root, 'active', 'files', 'old.docx')), true);
    assert.equal(fs.existsSync(path.join(root, 'deleted', 'files', 'old.docx')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('预览后范围改变、同名替换或新增过期文件会整批拒绝，重新预览才可执行', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-clean-bind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'u'));
  const store = new CleanupStore(root, { refUrls: () => [] });
  const old = new Date(Date.now() - 40 * 86400000);
  const add = (name: string) => {
    const file = path.join(root, 'u', name);
    fs.writeFileSync(file, 'before');
    fs.utimesSync(file, old, old);
    return file;
  };
  const a = add('a.txt');
  const previewId = store.clean({ dryRun: true }).previewId;
  assert.match(previewId!, /^[0-9a-f]{64}$/);
  const opts = { dryRun: false, previewId };
  for (const changed of [{ olderThanDays: 30 }, { includeReferenced: true }, { onlyOrphans: true, liveBuckets: ['other'] }]) {
    assert.throws(() => store.clean({ ...opts, ...changed }), /重新预览/);
  }
  const b = add('b.txt');
  assert.throws(() => store.clean(opts), /重新预览/);
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
  const both = store.clean().previewId;
  fs.writeFileSync(a, 'new data');
  fs.utimesSync(a, old, old);
  assert.throws(() => store.clean({ dryRun: false, previewId: both }), /重新预览/);
  assert.equal(fs.statSync(a).size, Buffer.byteLength('new data'));
  assert.equal(store.clean({ dryRun: false, previewId: store.clean().previewId }).deletedCount, 2);
});
