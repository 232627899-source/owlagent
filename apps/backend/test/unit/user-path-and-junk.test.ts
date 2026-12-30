// 用户手填的位置、换系统后的旧路径、上传时混进来的系统元数据、Windows 上的 npx：四处「看着正常其实错了」的入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { localPathProblem, remapMissingDrive } from '../../src/core/drive-fallback.js';
import { readBackupSettings, settingsFile } from '../../src/admin/backup-scheduler.js';
import { resolveCommand } from '../../src/mcp/stdio-client.js';
import { UploadStagingStore } from '../../src/uploads/staging.js';

const WIN = process.platform === 'win32';

test('手填位置：~ 展开成主目录，不会在程序目录里建出名叫 ~ 的文件夹', { skip: WIN }, () => {
  assert.equal(remapMissingDrive('~/Documents/资料').path, path.join(os.homedir(), 'Documents/资料'));
  assert.equal(remapMissingDrive('~').path, os.homedir());
  assert.equal(remapMissingDrive('/data/~x').path, '/data/~x', '中间的 ~ 原样');
  assert.equal(remapMissingDrive('~别人/x').path, '~别人/x', '不认识的写法不乱猜');
});

test('手填位置：相对路径、别的系统的路径都说清原因；完整路径放行；没填不归这里管', () => {
  assert.equal(localPathProblem(''), '');
  assert.equal(localPathProblem(os.homedir()), '');
  assert.match(localPathProblem('资料/客户'), /不是完整的位置/);
  if (WIN) return;
  assert.match(localPathProblem('D:\\OwlAgent备份'), /Windows 电脑/);
  assert.match(localPathProblem('\\\\nas\\share'), /Windows 电脑/);
});

test('备份从 Windows 搬到 Mac / Linux：用不了的旧位置按没设过处理，自动备份不会天天失败', { skip: WIN }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-foreign-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const save = (o: object): void => { fs.mkdirSync(path.dirname(settingsFile(root)), { recursive: true }); fs.writeFileSync(settingsFile(root), JSON.stringify(o)); };
  save({ targetDir: 'D:\\OwlAgent备份', enabled: true, hour: 5 });
  const foreign = readBackupSettings(root);
  assert.ok(path.isAbsolute(foreign.targetDir) && !foreign.targetDir.includes('D:'), foreign.targetDir);
  assert.equal(foreign.hour, 5, '其余设置照旧');
  assert.match(fs.readFileSync(settingsFile(root), 'utf8'), /D:/, '只读不改写原值');
  save({ targetDir: path.join(root, '备份') });
  assert.equal(readBackupSettings(root).targetDir, path.join(root, '备份'));
});

test('上传文件夹：访达的附属文件收下不落盘，不会变成一份打不开的文档', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-junk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staging = new UploadStagingStore(root);
  const id = staging.begin('u').stagingId;
  for (const junk of ['资料/._报告.docx', '资料/.DS_Store', '资料/__MACOSX/报告.docx', '资料/Thumbs.db']) {
    assert.deepEqual(await staging.writeFile('u', id, junk, Readable.from([Buffer.from('x')])), { bytes: 0 }, junk);
  }
  assert.equal((await staging.writeFile('u', id, '资料/报告.docx', Readable.from([Buffer.from('真的')]))).bytes, 6);
  const src = staging.resolveSrc('u', id)!;
  const found = fs.readdirSync(src, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(src, f)).isFile());
  assert.deepEqual(found, [path.join('资料', '报告.docx')]);
});

test('Windows 上的 npx：改用旁边的 node 和真正的脚本，参数一个字不动、不经命令解释器', () => {
  const dir = 'C:\\Program Files\\nodejs';
  const files = new Set([`${dir}\\node.exe`, `${dir}\\node_modules\\npm\\bin\\npx-cli.js`]);
  const host = { platform: 'win32', path: `C:\\Windows;"${dir}"`, exists: (f: fs.PathLike) => files.has(String(f)) };
  const args = ['-y', '@x/server', 'a & calc.exe'];
  assert.deepEqual(resolveCommand('npx', args, host), [`${dir}\\node.exe`, [`${dir}\\node_modules\\npm\\bin\\npx-cli.js`, ...args]]);
  assert.deepEqual(resolveCommand('NPX.cmd', [], host)[0], `${dir}\\node.exe`);
  assert.deepEqual(resolveCommand('uvx', args, host), ['uvx', args]);
  assert.deepEqual(resolveCommand('npx', args, { ...host, path: 'C:\\Windows' }), ['npx', args], '找不到就原样，由系统报错');
  assert.deepEqual(resolveCommand('npx', args, { ...host, platform: 'darwin' }), ['npx', args]);
});
