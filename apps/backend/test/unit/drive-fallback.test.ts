/* 这台电脑上没有的盘 → 直接按系统盘同样的位置办（2026-09-26 用户：用户电脑或云服务器可能只有 C 盘——「不单单是提示错误并
   建议其他位置，而是直接写入 C 盘」）。后端这头钉死：① 换盘的小工具与引擎同一把尺（有这个盘 / 相对路径 / 系统盘本身原样不动）；
   ② 设置自动备份目录填了这台电脑上没有的盘 → 直接存成 C 盘同样的位置、回执写明改到了哪，目录真建出来、真写得进。
   「没有的盘」用一个真不存在的盘符模拟；系统盘指到临时目录（绝不往真 C 盘根上写）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { AuthService } from '../../src/auth/service.js';
import { createAdminRouter } from '../../src/admin/routes.js';
import { remapMissingDrive } from '../../src/core/drive-fallback.js';
import { MaterialsTaskStore } from '../../src/materials/store.js';
import { KbCompileTaskStore } from '../../src/kbcompile/store.js';

const absent = ((): string => {
  for (const c of 'ZYXWVUTSRQPONMLKJIHGFE') if (!fs.existsSync(`${c}:\\`)) return c;
  return '';
})();
const onWindows = process.platform === 'win32' && !!absent;

function field(o: unknown, k: string): unknown {
  return o !== null && typeof o === 'object' ? Reflect.get(o, k) : undefined;
}

function withSystemDrive<T>(dir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.SystemDrive;
  process.env.SystemDrive = dir;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.SystemDrive;
      else process.env.SystemDrive = prev;
    });
}

test('换盘小工具：没有的盘换成系统盘同样的位置；有这个盘 / 相对路径 / 系统盘本身原样不动', { skip: !onWindows }, async () => {
  const sys = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-drive-sys-'));
  try {
    await withSystemDrive(sys, () => {
      const r = remapMissingDrive(`${absent}:\\OwlAgent备份`);
      assert.equal(r.path, `${sys}\\OwlAgent备份`);
      assert.match(r.note, new RegExp(`没有 ${absent} 盘`));
      assert.equal(remapMissingDrive(`${absent}:`).path, `${sys}\\`, '只写盘符＝那个盘的根');
      const here = path.parse(os.tmpdir()).root.slice(0, 2); // 这台电脑真有的盘
      assert.deepEqual(remapMissingDrive(`${here}\\x`), { path: `${here}\\x`, note: '' });
      assert.deepEqual(remapMissingDrive('相对\\x'), { path: '相对\\x', note: '' });
    });
  } finally {
    fs.rmSync(sys, { recursive: true, force: true });
  }
});

test('「整理资料」「批量整理知识库」两个面板填的保存位置 / 源文件夹：没有那个盘就按 C 盘同样的位置建任务', { skip: !onWindows }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-drive-task-'));
  const sys = path.join(root, 'sysdrive');
  fs.mkdirSync(sys, { recursive: true });
  try {
    await withSystemDrive(sys, () => {
      const m = new MaterialsTaskStore(root).create('u', 'u', { dest: `${absent}:\\公司资料` });
      assert.equal(m?.dest, `${sys}\\公司资料`, '整理资料的保存位置落 C 盘同样的位置');
      const k = new KbCompileTaskStore(root).create('u', 'u', 'u', { dir: `${absent}:\\知识库成品`, sourceDir: `${absent}:\\原始资料` });
      assert.equal(k?.dir, `${sys}\\知识库成品`);
      assert.equal(k?.sourceDir, `${sys}\\原始资料`, '源文件夹同一把尺');
      const here = path.parse(os.tmpdir()).root.slice(0, 2);
      assert.equal(new MaterialsTaskStore(root).create('u', 'u', { dest: `${here}\\公司资料` })?.dest, `${here}\\公司资料`, '有这个盘就原样不动');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('设置备份目录填了这台电脑上没有的盘 → 直接存成 C 盘同样的位置、回执写明、目录真建出来', { skip: !onWindows }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-drive-bk-')));
  const appData = path.join(root, 'app');
  const sys = path.join(root, 'sysdrive');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(sys, { recursive: true });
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
  try {
    await withSystemDrive(sys, async () => {
      const r = await fetch(`http://127.0.0.1:${port}/api/admin/backup/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir: `${absent}:\\OwlAgent备份` }),
      });
      assert.equal(r.status, 200, '不再报「写不进去」');
      const j: unknown = await r.json();
      const want = `${sys}\\OwlAgent备份`;
      assert.equal(field(field(j, 'settings'), 'targetDir'), want, '存成 C 盘同样的位置');
      assert.match(String(field(j, 'note') || ''), new RegExp(`没有 ${absent} 盘.*${want.replace(/\\/g, '\\\\')}`), '回执写明改到了哪');
      assert.ok(fs.statSync(want).isDirectory(), '目录真建出来了');
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
