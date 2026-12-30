// 一键备份下载 / 恢复前快照：压缩整段在工作线程里做，主线程照常转（2026-09-19 真机：数据根被一个 72GB 的旧副本
//   撑大后，点一次「一键备份」把后端按住 20 分钟——事件循环看门狗当成卡死把它收走，正在跑的定时备份也跟着作废）。
// 本文件全程离线、只起进程内的真 express + 真管理路由，钉死：
//   ①打包期间主线程照常转：拿一个 50ms 的心跳量「最长一次卡了多久」，同样一份数据，主线程同步打包必然卡住、工作线程不卡；
//   ②下载到的是完整可解压的 zip（条目与数据根对得上），带 Content-Length（浏览器有下载进度），下完临时件不留；
//   ③打包失败时还没开始发 zip → 干净回一句 JSON（不再写半截 zip 再断线）；
//   ④上次下到一半留下的临时件（进程被杀）过了 6 小时会被顺手清掉，没到点的、别人的文件一律不碰。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { AuthService } from '../../src/auth/service.js';
import { createAdminRouter } from '../../src/admin/routes.js';
import { packZipFile } from '../../src/admin/backup-scheduler.js';
import { prepareTsWorkerAsync } from '../../src/runtime/ts-worker.js';
import { collectBackupEntries, readZipEntriesFromFile } from '../../src/core/zip.js';

const mk = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** 造一份「压起来有活干」的数据根：随机字节（压不动，必须真算）——同步打包必然卡住主线程。 */
function seedHeavyRoot(root: string, mb: number): void {
  fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
  for (let i = 0; i < mb; i++) {
    fs.writeFileSync(path.join(root, 'conversations', `c-${i}.bin`), Buffer.from(Array.from({ length: 1024 * 1024 }, () => Math.floor(Math.random() * 256))));
  }
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ hello: '用户' }), 'utf8');
}

/** 跑 fn，同时用 50ms 心跳量主线程「最长一次被按住多久」。 */
async function maxStallDuring(fn: () => Promise<unknown>): Promise<number> {
  let last = Date.now();
  let worst = 0;
  const t = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last - 50);
    last = now;
  }, 50);
  try {
    await fn();
  } finally {
    // ★最后这一下必须算：主线程被按住那段时间里心跳一次都跑不起来，直接 clearInterval 就把最长的那段漏掉了
    //   （本文件真踩过：同步打包按住 1168ms，量出来却是 0）。
    worst = Math.max(worst, Date.now() - last - 50);
    clearInterval(t);
  }
  return worst;
}

test('①打包期间主线程照常转：工作线程打包不卡，主线程同步打包同样这份数据必然卡住（对照）', { timeout: 180_000 }, async () => {
  const root = mk('owl-bk-worker-');
  const out = mk('owl-bk-out-');
  try {
    seedHeavyRoot(root, 40);
    const entries = collectBackupEntries(root);
    assert.ok(entries.length >= 40, `清单要真有东西（实得 ${entries.length} 项）`);
    const dest = path.join(out, 'worker.zip');
    const workerStall = await maxStallDuring(() => packZipFile(entries, dest));
    assert.ok(fs.statSync(dest).size > 1024, '真打出了包');
    // 对照：同一份数据在主线程上同步打一遍（走 zip 的清单版打包，与回落路径同一套算法）
    const { zipFileListToChunks } = await import('../../src/core/zip.js');
    const fd = fs.openSync(path.join(out, 'main.zip'), 'w');
    const mainStall = await maxStallDuring(async () => {
      await zipFileListToChunks(entries, (b) => {
        let off = 0;
        while (off < b.length) off += fs.writeSync(fd, b, off, b.length - off);
      });
      fs.closeSync(fd);
    });
    assert.ok(mainStall > 300, `对照组必须真卡住（实测最长 ${mainStall}ms）——不卡就说明这份数据太小、①是空转`);
    assert.ok(workerStall < mainStall / 2, `工作线程打包时主线程最长只卡 ${workerStall}ms，对照组卡了 ${mainStall}ms`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('并发准备备份 Worker：一次编译失败只清自己的目录，另两份可以分别使用和释放', { timeout: 60_000 }, async () => {
  const root = mk('owl-bk-prepare-');
  const temp = path.join(root, 'tmp');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  try {
    fs.mkdirSync(temp);
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
    const entry = new URL('../../src/admin/backup-worker.ts', import.meta.url);
    const broken = path.join(root, 'admin', 'broken.ts');
    fs.mkdirSync(path.dirname(broken));
    fs.writeFileSync(broken, 'export const broken = ;');
    const results = await Promise.allSettled([
      prepareTsWorkerAsync(entry),
      prepareTsWorkerAsync(pathToFileURL(broken)),
      prepareTsWorkerAsync(entry),
    ]);
    const ready = results.flatMap((r) => r.status === 'fulfilled' ? [r.value] : []);
    const dirs = () => fs.readdirSync(temp).filter((name) => name.startsWith('owlagent-ts-worker-'));
    try {
      assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
      assert.equal(dirs().length, 2, '编译出错也不能留下临时件');
      assert.notEqual(ready[0].url.href, ready[1].url.href);
      assert.ok(fs.existsSync(ready[0].url));
      ready[0].cleanup();
      assert.equal(fs.existsSync(ready[0].url), false);
      assert.ok(fs.existsSync(ready[1].url));
    } finally {
      for (const launch of ready) launch.cleanup();
    }
    assert.deepEqual(dirs(), []);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function serve(appData: string): Promise<{ base: string; close: () => Promise<void> }> {
  const auth = new AuthService(appData);
  auth.init();
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.auth = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };
    next();
  });
  app.use('/api/admin', createAdminRouter(auth, appData));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/** 系统临时目录里本产品一键备份的临时件（用来核对「下完不留东西」）。 */
function backupTmpFiles(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((n) => /^oa-backup-\d+-(?:\d+\.zip|[A-Za-z0-9]{6})$/.test(n));
}

test('②下载到的是完整 zip：条目与数据根对得上、带 Content-Length、下完临时件不留', { timeout: 120_000 }, async () => {
  const appData = mk('owl-bk-dl-');
  const before = new Set(backupTmpFiles());
  const srv = await serve(appData);
  try {
    fs.mkdirSync(path.join(appData, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(appData, 'conversations', 'a.json'), '{"m":"第一条"}', 'utf8');
    fs.writeFileSync(path.join(appData, 'memory.json'), '{"k":"记得用户爱喝茶"}', 'utf8');
    const resp = await fetch(srv.base + '/api/admin/backup');
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('content-type'), 'application/zip');
    const body = Buffer.from(await resp.arrayBuffer());
    assert.equal(Number(resp.headers.get('content-length')), body.length, 'Content-Length 与真正发下来的字节数一致（浏览器才有进度）');
    const zipPath = path.join(appData, '..', `dl-${process.pid}.zip`);
    fs.writeFileSync(zipPath, body);
    try {
      const names = readZipEntriesFromFile(zipPath).map((e) => e.name);
      assert.ok(names.includes('conversations/a.json'), `包里要有对话文件：${names.join('、')}`);
      assert.ok(names.includes('memory.json'), '包里要有记忆文件');
    } finally {
      fs.rmSync(zipPath, { force: true });
    }
    // 临时件在响应收尾后清（服务端的 close 事件晚于客户端收完最后一个字节）：给它两秒
    let left: string[] = [];
    for (let i = 0; i < 40; i++) {
      left = backupTmpFiles().filter((n) => !before.has(n));
      if (!left.length) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(left, [], `下完临时件要清干净，实剩：${left.join('、')}`);
  } finally {
    await srv.close();
    fs.rmSync(appData, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('③打包失败：还没开始发 zip → 干净回一句 JSON（不再写半截 zip 再断线）', { timeout: 120_000 }, async () => {
  const appData = mk('owl-bk-fail-');
  const srv = await serve(appData);
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR }; // macOS / Linux 认的是 TMPDIR
  try {
    fs.writeFileSync(path.join(appData, 'settings.json'), '{}', 'utf8');
    // 造「打不成包」：把系统临时目录指到一个**文件**上——文件里建不出文件，也没法被顺手建成目录，
    //   工作线程和主线程回落两条路都写不下去（指到「不存在的目录」不行：那条路上有人会把目录建出来）。
    const blocked = path.join(appData, 'blocked-as-tmp.bin');
    fs.writeFileSync(blocked, 'not a directory');
    process.env.TEMP = blocked;
    process.env.TMP = blocked;
    process.env.TMPDIR = blocked;
    let resp: Response;
    try {
      resp = await fetch(srv.base + '/api/admin/backup');
    } finally {
      if (saved.TEMP === undefined) delete process.env.TEMP; else process.env.TEMP = saved.TEMP;
      if (saved.TMP === undefined) delete process.env.TMP; else process.env.TMP = saved.TMP;
      if (saved.TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved.TMPDIR;
    }
    assert.equal(resp.status, 500, '打包失败要如实回 500');
    assert.equal((resp.headers.get('content-type') || '').includes('application/json'), true, '回的是 JSON，不是半截 zip');
    const j: unknown = await resp.json();
    const why = j && typeof j === 'object' ? Reflect.get(j, 'error') : '';
    assert.match(String(why), /没成功|读不回来/, `要说清为什么：${String(why)}`);
  } finally {
    await srv.close();
    fs.rmSync(appData, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('④上次留下的临时件：过了 6 小时才清，没到点的和别人的文件一律不碰', { timeout: 120_000 }, async () => {
  const appData = mk('owl-bk-sweep-');
  const srv = await serve(appData);
  const stale = path.join(os.tmpdir(), `oa-backup-999999-${Date.now() - 99}.zip`);
  const fresh = path.join(os.tmpdir(), `oa-backup-999998-${Date.now()}.zip`);
  const other = path.join(os.tmpdir(), `oa-backup-keep-${process.pid}.txt`);
  try {
    fs.writeFileSync(path.join(appData, 'settings.json'), '{}', 'utf8');
    for (const f of [stale, fresh]) fs.writeFileSync(f, 'PK-fake');
    fs.writeFileSync(other, '别人的文件');
    const old = (Date.now() - 7 * 3600_000) / 1000;
    fs.utimesSync(stale, old, old);
    const resp = await fetch(srv.base + '/api/admin/backup');
    assert.equal(resp.status, 200);
    await resp.arrayBuffer();
    assert.equal(fs.existsSync(stale), false, '过了 6 小时的残骸清掉');
    assert.equal(fs.existsSync(fresh), true, '刚留下的不碰（可能正有人在下）');
    assert.equal(fs.existsSync(other), true, '名字对不上的一律不碰');
  } finally {
    await srv.close();
    for (const f of [stale, fresh, other]) fs.rmSync(f, { force: true });
    fs.rmSync(appData, { recursive: true, force: true, maxRetries: 5 });
  }
});
