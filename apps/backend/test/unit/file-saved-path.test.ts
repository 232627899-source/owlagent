/* 引擎已按 save_to 落好的文件（2026-09-26 两份自检 F-03）：后端把真实路径直接交给文件卡片、不再二次落，
   也不再按「存桌面」兜底多存一份；引擎没落（save_to 交给系统）的老路子一字不变。
   行为级：真 ChatJobManager + 真 MediaStore，喂引擎的 file 事件行；「桌面」用家目录里的临时文件夹代替（绝不碰真桌面）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';
import { MediaStore } from '../../src/media/store.js';

test('引擎已落好 → 卡片拿真实路径、后端不二次落；引擎没落 → 照旧由后端落并回路径', (t) => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-savedpath-app-'));
  // 临时目录可以在别的盘，Windows 也不能假定它属于当前用户的家目录。
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-savedpath-home-')));
  t.mock.method(os, 'homedir', () => homeDir);
  const fallbackDir = fs.mkdtempSync(path.join(homeDir, 'owl-savedpath-desk-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = appRoot; // 作业持久化 / 数据根落临时目录（绝不碰真实数据根）
  try {
    const mgr = new ChatJobManager(new MemoryStore(appRoot), undefined, new MediaStore(appRoot));
    const mkJob = (): ChatJob =>
      ({ id: 'j1', username: 'u', workspaceKey: 'u', convId: 'c1', profileDir: '', lines: [] as string[], subs: new Set(), done: false, external: true, desktopFallback: fallbackDir }) as Partial<ChatJob> as ChatJob;
    const b64 = Buffer.from('周报正文').toString('base64');

    const real = path.join(appRoot, '引擎已落好', '周报.txt');
    const j1 = mkJob();
    mgr['handleLine'](j1, JSON.stringify({ type: 'file', b64, name: '周报', ext: 'txt', mime: 'text/plain', saved_path: real }));
    const ev1 = JSON.parse(j1.lines.at(-1) || '{}') as { type?: string; savedPath?: string; url?: string };
    assert.equal(ev1.type, 'file');
    assert.equal(ev1.savedPath, real, '文件卡片上写引擎落好的真实路径');
    assert.ok(ev1.url, '下载卡片照发');
    assert.deepEqual(fs.readdirSync(fallbackDir), [], '引擎落好了就不再按「存桌面」兜底多存一份');

    const j2 = mkJob();
    mgr['handleLine'](j2, JSON.stringify({ type: 'file', b64, name: '日报', ext: 'txt', mime: 'text/plain' }));
    const ev2 = JSON.parse(j2.lines.at(-1) || '{}') as { savedPath?: string };
    assert.equal(ev2.savedPath, path.join(fallbackDir, '日报.txt'), '引擎没落的老路子照旧：后端按「存桌面」兜底落并回路径');
    assert.ok(fs.existsSync(path.join(fallbackDir, '日报.txt')));
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(appRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('家目录大小写不同 / 8.3 短名写法也要认（Windows）', { skip: process.platform !== 'win32' }, (t) => {
  // 2026-10-18 审查：darwin 上无此问题；Windows 上「用户填的落点」可能来自短名（RUNNER~1）或大小写变体，
  // 旧实现用大小写敏感的前缀比较 → 静默拒绝落盘（CI 红在 file-saved-path 就是这条）。
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-savedpath2-app-'));
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-savedpath2-home-')));
  t.mock.method(os, 'homedir', () => homeDir);
  const fallbackDir = fs.mkdtempSync(path.join(homeDir, 'owl-savedpath2-desk-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = appRoot;
  try {
    const mgr = new ChatJobManager(new MemoryStore(appRoot), undefined, new MediaStore(appRoot));
    const job = ({ id: 'j2', username: 'u', workspaceKey: 'u', convId: 'c1', profileDir: '', lines: [] as string[], subs: new Set(), done: false, external: true, desktopFallback: fallbackDir.toUpperCase() }) as Partial<ChatJob> as ChatJob;
    const b64 = Buffer.from('周报正文').toString('base64');
    mgr['handleLine'](job, JSON.stringify({ type: 'file', b64, name: '周报', ext: 'txt', mime: 'text/plain' }));
    const ev = JSON.parse(job.lines.at(-1) || '{}') as { savedPath?: string };
    assert.ok(ev.savedPath, '大小写变体的落点也必须认（旧实现这里会是 undefined）');
    assert.ok(fs.existsSync(path.join(fallbackDir, '周报.txt')), '文件要真落盘');
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(appRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
