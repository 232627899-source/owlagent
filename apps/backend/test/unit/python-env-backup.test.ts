/**
 * 2026-09-27 跑命令默认用本系统自带的 Python：AI 用 pip 装的第三方库落在「数据根/python-env」——
 * 可能几百 MB、成千上万个小文件，换台电脑也得按那台的 Python 重装，打进备份纯属死重。
 *  ① 与 logs 同一口径：不进备份、不进交接包、恢复时也跳过（恢复只覆盖包里有的文件，盘上这个目录原样留着）；
 *     只认数据根下那一层：用户自己别处叫这个名字的文件夹照常进包。
 *  ② 账号改名后的残留扫描不钻进去：第三方库里的数据文件碰巧带着旧名字，不算「没改干净」（也省得把几千个文件翻一遍）；
 *  ③ 工具说明书（设置页给人看的那几句）写明跑命令默认用本系统自带的 Python。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupExcluded, collectFiles } from '../../src/core/zip.js';
import { scanResiduals } from '../../src/users/rename.js';
import { TOOL_SPECS } from '../../src/tools/spec.js';

function tmpRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `owl-pyenv-${tag}-`));
}

test('① 跑命令用的 Python 用户库不进备份；别处同名文件夹照常', () => {
  assert.ok(backupExcluded('python-env'));
  assert.ok(backupExcluded('python-env/py314/Lib/site-packages/owl_demo/__init__.py'));
  assert.ok(backupExcluded('python-env/py314/Scripts/pip.cmd'));
  assert.ok(!backupExcluded('knowledge/python-env/a.json'), '只认数据根下那一层');
  assert.ok(!backupExcluded('conversations.json'), '核心数据照常进包');
});

test('① 收集备份文件时整棵 python-env 跳过，其余一个不少', () => {
  const root = tmpRoot('bk');
  try {
    fs.mkdirSync(path.join(root, 'python-env', 'py314', 'Lib', 'site-packages', 'owl_demo'), { recursive: true });
    fs.writeFileSync(path.join(root, 'python-env', 'py314', 'Lib', 'site-packages', 'owl_demo', '__init__.py'), 'VALUE = 1\n');
    fs.writeFileSync(path.join(root, 'python-env', 'py314', 'pyvenv.cfg'), 'include-system-site-packages = false\n');
    fs.mkdirSync(path.join(root, 'knowledge'));
    fs.writeFileSync(path.join(root, 'knowledge', 'a.json'), '{}');
    fs.writeFileSync(path.join(root, 'models.json'), '{}');
    assert.deepEqual(collectFiles(root).sort(), ['knowledge/a.json', 'models.json']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('② 账号改名的残留扫描不钻进 Python 用户库；数据文件里的旧名照样查得出', () => {
  const root = tmpRoot('rn');
  try {
    const lib = path.join(root, 'python-env', 'py314', 'Lib', 'site-packages', 'owl_demo');
    fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(lib, 'data.json'), JSON.stringify({ username: 'alice' }));
    assert.deepEqual(scanResiduals(root, 'alice'), [], '第三方库里的数据文件不算残留');
    fs.writeFileSync(path.join(root, 'memory.json'), JSON.stringify({ items: [{ username: 'alice' }] }));
    assert.equal(scanResiduals(root, 'alice').length, 1, '对照：数据根里的数据文件照样查得出');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('③ 工具说明书写明跑命令默认用本系统自带的 Python', () => {
  assert.ok(TOOL_SPECS.run_command.steps.some((x) => x.includes('本系统自带的那套 Python')), JSON.stringify(TOOL_SPECS.run_command.steps));
});

test('④ 文档抽字缓存不进备份（纯派生数据、删了重抽即可）；别处同名文件夹照常', () => {
  assert.ok(backupExcluded('doc-text-cache'));
  assert.ok(backupExcluded('doc-text-cache/1a2b3c4d5e6f78901234abcd.json'));
  assert.ok(!backupExcluded('knowledge/doc-text-cache/a.json'), '只认数据根下那一层');
  for (const file of ['office-cache/convert.lock', 'engine-slots/video/1.lock']) assert.ok(backupExcluded(file), 'Windows 上锁着的文件读不了，会让整份备份失败');
  assert.ok(!backupExcluded('knowledge/office-cache/a.json'));
});

test('⑤ 账号改名的残留扫描不钻进抽字缓存（条目键里的旧路径换个账号本来也对不上，几千个缓存文件也不用翻）', () => {
  const root = tmpRoot('dtc');
  try {
    fs.mkdirSync(path.join(root, 'doc-text-cache'), { recursive: true });
    fs.writeFileSync(path.join(root, 'doc-text-cache', '1a2b3c4d5e6f78901234abcd.json'), JSON.stringify({ k: ['C:\\app\\workspace\\alice\\旧资料.docx', 10, 1000, 'docx', false], t: '正文' }));
    // 名字恰好是旧名变体的文件：真缓存条目都是散列名、不会有它，但用它钉死「这个目录连钻都不钻」——
    // 去掉跳过登记的话，这行就会把改名判成「没改干净」。
    fs.writeFileSync(path.join(root, 'doc-text-cache', 'alice.json'), '{}');
    assert.deepEqual(scanResiduals(root, 'alice'), [], '缓存目录整个不进残留扫描');
    fs.writeFileSync(path.join(root, 'memory.json'), JSON.stringify({ items: [{ username: 'alice' }] }));
    assert.equal(scanResiduals(root, 'alice').length, 1, '对照：数据根里的数据文件照样查得出');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
