import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeForeignRefs, skillForeignRefs } from '../../src/selfcheck/skill-refs.js';

for (const platform of ['darwin', 'linux'] as const) {
  test(platform + ' 的技能体检识别常用绝对路径，并保留中文文件名', () => {
    for (const root of ['Users', 'home', 'Volumes', 'mnt', 'media', 'private', 'tmp', 'var', 'opt', 'srv', 'data']) {
      const file = '/' + root + '/资料/总表.xlsx';
      const probes: string[] = [];
      const refs = skillForeignRefs('先读「' + file + '」，再读 ' + file + '.：', {
        platform, exists: (p) => { probes.push(p); return false; },
      });
      assert.deepEqual(probes, [file]);
      assert.deepEqual(refs, [{ kind: 'path', items: [file] }]);
    }
  });

  test(platform + ' 的网页地址、接口、相对路径和行文不触发文件检查', () => {
    const text = [
      '和/或 读/Users/小张 甲~/下载 docs/home/guide ./tmp/file ../data/file',
      'https://example.org/home/me https://example.org:8080/Users/lee /api/v1/tmp/task /api/data/item',
      'file:///Users/test/file ~alice/tmp/x user~/file /various/test /home/ ~/ /etc/hosts',
    ].join(' ');
    const exists = (): boolean => assert.fail('不应探测本机文件');
    assert.deepEqual(skillForeignRefs(text, { platform, exists }), []);
    assert.deepEqual(skillForeignRefs(text, { platform, publicMode: true, exists }), []);
  });

  test(platform + ' 云端只按原文提醒前3条不同路径，不读取主目录或检查文件', (t) => {
    const home = t.mock.method(os, 'homedir', () => '/Users/测试');
    const exists = t.mock.method(fs, 'existsSync', () => false);
    const refs = skillForeignRefs('读 ~/a、Q:\\b、~/a、/opt/c、/tmp/d。', { platform, publicMode: true });
    assert.equal(home.mock.callCount(), 0);
    assert.equal(exists.mock.callCount(), 0);
    assert.deepEqual(refs, [{ kind: 'path', items: ['~/a', 'Q:\\b', '/opt/c'] }]);
    assert.equal(describeForeignRefs(refs, true), '本机路径 ~/a、Q:\\b、/opt/c（云端用不上）');
  });
}

test('主目录含中文空格时按真实文件判断，提示保留技能里的波浪号', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '技能 资料-'));
  try {
    t.mock.method(os, 'homedir', () => home);
    fs.writeFileSync(path.join(home, '现有.txt'), 'ok');
    const refs = skillForeignRefs('查 ~/现有.txt、~/缺失.txt。', { platform: 'darwin' });
    assert.deepEqual(refs, [{ kind: 'path', items: ['~/缺失.txt'] }]);
    assert.equal(describeForeignRefs(refs), '找不到的路径 ~/缺失.txt');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('展开主目录后再判断，保留路径中的中间目录，先过滤再取前3条', () => {
  const probes: string[] = [];
  const refs = skillForeignRefs('读 ~/ok, /tmp/有, ~/link/../a, /opt/b, D:/c, /var/d', {
    platform: 'linux', home: '/home/小林/',
    exists: (p) => { probes.push(p); return p === '/home/小林/ok' || p === '/tmp/有'; },
  });
  assert.deepEqual(probes, ['/home/小林/ok', '/tmp/有', '/home/小林/link/../a', '/opt/b', 'D:/c', '/var/d']);
  assert.deepEqual(refs, [{ kind: 'path', items: ['~/link/../a', '/opt/b', 'D:/c'] }]);
});

test('Windows 仍然只检查盘符路径，两种分隔符均可用', () => {
  const probes: string[] = [];
  const refs = skillForeignRefs('读 ~/a、/Users/me/b、/tmp/c、C:/Users/me/d、E:\\目录\\a、C:/Users/me/d。', {
    platform: 'win32', exists: (p) => { probes.push(p); return false; },
  });
  assert.deepEqual(probes, ['C:/Users/me/d', 'E:\\目录\\a']);
  assert.deepEqual(refs, [{ kind: 'path', items: probes }]);
});

test('未指定平台时按运行系统判断，主目录的默认值来自系统', (t) => {
  t.mock.method(os, 'homedir', () => '/Users/测试');
  const probes: string[] = [];
  skillForeignRefs('查 ~/总表.txt 和 D:/a.txt', { exists: (p) => { probes.push(p); return true; } });
  assert.deepEqual(probes, process.platform === 'win32' ? ['D:/a.txt'] : ['/Users/测试/总表.txt', 'D:/a.txt']);
});
