// 对真实目录运行打包和命令行校验。旧版和损坏样本由已知的文件内容单独生成。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = new URL('../../../../scripts/package-manifest.mjs', import.meta.url);
const { MANIFEST_NAME, readManifest, verifyManifest, writeManifest } = await import(script.href);

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-package-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ['app/程序.js', 'runtime/node/bin/node', '使用说明.txt'];
  const rows = [];
  for (const name of files) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
    const digest = createHash('sha256').update(name).digest('hex');
    const mode = (fs.statSync(file).mode & 0o777).toString(8);
    rows.push(['f', mode, Buffer.byteLength(name), digest].join(' ') + '\t' + name);
  }
  const output = path.join(root, MANIFEST_NAME);
  const header = 'format=owlagent-package-manifest-v1';
  const write = (lines) => fs.writeFileSync(output, lines.join('\n') + '\n');
  assert.equal(writeManifest(root).files, files.length);
  const check = () => spawnSync(process.execPath, [fileURLToPath(script), root, '--installed'], { encoding: 'utf8' });
  return { root, output, header, rows, write, check };
}

test('已安装校验允许数据目录，但安装清单截掉末尾整条记录也要报错', (t) => {
  const s = setup(t);
  const note = path.join(s.root, 'data/对话.json');
  fs.mkdirSync(path.dirname(note));
  fs.writeFileSync(note, '{}');
  assert.equal(s.check().status, 0);
  assert.equal(verifyManifest(s.root).length, 1);
  fs.truncateSync(s.output, fs.statSync(s.output).size - Buffer.byteLength(s.rows.at(-1) + '\n'));
  const broken = s.check();
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(broken.stderr, /数量/);
  assert.throws(() => readManifest(s.root), /数量/);
  assert.equal(fs.statSync(note).size, 2);
});

test('整条记录被重复写入或替换掉另一项时，清单无效', (t) => {
  const s = setup(t);
  const lines = [s.header, '# entries=3', ...s.rows];
  for (const bad of [lines.concat(lines.at(-1)), [...lines.slice(0, -1), lines.at(-2)]]) {
    s.write(bad);
    assert.throws(() => readManifest(s.root), /重复/);
    assert.ok(verifyManifest(s.root, { extra: false }).length > 0);
  }
});

test('旧版无数量注释的完整清单仍可读取，条目信息与新版一致', (t) => {
  const s = setup(t);
  const expected = readManifest(s.root);
  assert.equal(expected.size, 3);
  s.write(['# 旧版本', s.header, ...s.rows]);
  assert.deepEqual(readManifest(s.root), expected);
  assert.deepEqual(verifyManifest(s.root), []);
  assert.equal(s.check().status, 0);
});

test('格式声明和数量声明不能相互覆盖或包含无效值', (t) => {
  const s = setup(t);
  for (const extra of [s.header, '# entries=3', '# entries=2', '# entries=3.0', '# entries=-1']) {
    s.write([extra, s.header, '# entries=3', ...s.rows]);
    assert.throws(() => readManifest(s.root));
  }
});

test('已安装校验保留用户证书说明，程序变动和新包的内容差异仍会报错', (t) => {
  const s = setup(t);
  const file = path.join(s.root, 'cert/README.txt');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '随包说明');
  writeManifest(s.root);
  assert.deepEqual(verifyManifest(s.root), []);
  fs.writeFileSync(file, '证书说明');
  assert.equal(s.check().status, 0);
  assert.deepEqual(verifyManifest(s.root), ['内容不对：cert/README.txt']);
  fs.writeFileSync(path.join(s.root, 'app/程序.js'), 'app/变更.js');
  const check = s.check();
  assert.equal(check.status, 1);
  assert.match(check.stderr, /app\/程序\.js/);
  assert.doesNotMatch(check.stderr, /cert\/README/);
  assert.equal(verifyManifest(s.root).length, 2);
});

test('从标准输入载入清单工具时只导入模块，不运行文件校验', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-'], {
    input: 'import { MANIFEST_NAME } from ' + JSON.stringify(script.href) + '; console.log(MANIFEST_NAME);',
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), MANIFEST_NAME);
  assert.equal(r.stderr, '');
});

test('清单数量同时包含普通文件和链接，连续生成保持稳定', { skip: process.platform === 'win32' && '需要原生 POSIX 软链接' }, (t) => {
  const s = setup(t);
  fs.symlinkSync('程序.js', path.join(s.root, 'app/入口.js'));
  writeManifest(s.root);
  const first = readManifest(s.root);
  assert.equal(first.size, 4);
  assert.deepEqual(verifyManifest(s.root), []);
  writeManifest(s.root);
  assert.deepEqual(readManifest(s.root), first);
  s.write([s.header, '# entries=4', ...s.rows]);
  assert.throws(() => readManifest(s.root), /数量/);
});
