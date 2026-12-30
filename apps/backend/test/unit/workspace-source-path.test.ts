import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkspaceSourcePath } from '../../src/chat/jobs.js';
import { MediaStore } from '../../src/media/store.js';
import { saveProducedFile, videoFromEvent } from '../../src/chat/file-delivery.js';
import { producedFilesFromEvent } from '../../src/apiservice/routes.js';

test('大文件交付只允许工作区内的真实文件，越界路径和空工作区被拒', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-file-delivery-'));
  try {
    const inside = path.join(root, 'output', 'preview.mp4');
    fs.mkdirSync(path.dirname(inside), { recursive: true });
    fs.writeFileSync(inside, Buffer.from('video'));
    assert.equal(resolveWorkspaceSourcePath(root, inside), fs.realpathSync(inside));

    const outside = path.join(path.dirname(root), 'outside.mp4');
    fs.writeFileSync(outside, Buffer.from('outside'));
    assert.throws(() => resolveWorkspaceSourcePath(root, outside), /越过对话工作区/);
    assert.throws(() => resolveWorkspaceSourcePath('', inside), /缺少对话工作区/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(path.dirname(root), 'outside.mp4'), { force: true });
  }
});

test('大文件按路径入库，保留扩展名、真实文件名和完整字节', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-file-media-'));
  const previousRoot = process.env.OWLAGENT_FILES_ROOT;
  process.env.OWLAGENT_FILES_ROOT = path.join(dir, 'media');
  try {
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const source = path.join(workspace, '成片.mp4');
    const bytes = Buffer.alloc(33 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 1024 * 1024) bytes[i] = (i / (1024 * 1024)) % 251;
    fs.writeFileSync(source, bytes);
    const checked = resolveWorkspaceSourcePath(workspace, source);
    const store = new MediaStore(dir);
    const url = store.saveFileFromPath('role-video', checked, 'mp4', 'video/mp4', '搬车机器人介绍');
    assert.match(url, /^\/api\/media\/role-video\/video\/.+\.mp4$/);
    const stored = store.resolveByUrl('role-video', url);
    assert.ok(stored);
    assert.equal(fs.readFileSync(stored.diskPath).equals(bytes), true);
    assert.equal(fs.readFileSync(`${stored.diskPath}.name`, 'utf8'), '搬车机器人介绍.mp4');
  } finally {
    if (previousRoot === undefined) delete process.env.OWLAGENT_FILES_ROOT;
    else process.env.OWLAGENT_FILES_ROOT = previousRoot;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('接口服务与视频事件都能交付工作区大文件，并拒绝越界路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-source-events-'));
  try {
    const source = path.join(dir, '宣传片.mp4');
    const bytes = Buffer.alloc(1024 * 1024, 7);
    fs.writeFileSync(source, bytes);
    const event = JSON.stringify({ type: 'video', video: { source_path: source, name: '宣传片', ext: 'mp4', mime: 'video/mp4' } });
    const store = new MediaStore(dir);
    const delivered = videoFromEvent(event, store, 'role-video', dir);
    assert.equal(delivered?.name, '宣传片');
    assert.equal(delivered?.ext, 'mp4');
    assert.ok(delivered);
    assert.equal(fs.readFileSync(store.resolveByUrl('role-video', delivered.url)!.diskPath).equals(bytes), true);

    const files = producedFilesFromEvent({ type: 'file', source_path: source, name: '宣传片', ext: 'mp4', mime: 'video/mp4' });
    assert.equal(files.length, 1);
    assert.equal(files[0].source_path, source);
    const saved = saveProducedFile(store, 'role-video', files[0], dir);
    assert.equal(saved.name, '宣传片');
    assert.equal(fs.readFileSync(store.resolveByUrl('role-video', saved.url)!.diskPath).equals(bytes), true);
    assert.throws(() => saveProducedFile(store, 'role-video', files[0], path.join(dir, 'missing-workspace')));
    assert.throws(() => videoFromEvent(JSON.stringify({ type: 'video', video: { source_path: path.join(dir, '..', 'outside.mp4') } }), store, 'role-video', dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
