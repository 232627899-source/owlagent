import { test } from 'node:test';
import assert from 'node:assert/strict';
import { environmentDirectory, environmentReferences } from '../src/utils/dockEnvironment';

const all = { terminal: true, files: true };

test('环境目录只读当前对话的助手记录，区分终端和交付物权限', () => {
  const turns = [
    { role: 'assistant', shellRuns: [{ cwd: '/old' }] },
    {
      role: 'assistant',
      shellRuns: [{ cwd: '/first' }, { cwd: 'D:\\资料\\订单\\' }, { cwd: '' }],
      docs: [{ savedPath: '/out/result.pdf' }],
    },
    { role: 'user', shellRuns: [{ cwd: '/ignore' }] },
  ] as const;
  const command = { path: 'D:\\资料\\订单\\', name: '订单', from: 'command' };
  assert.deepEqual(environmentDirectory(turns, all), command);
  assert.deepEqual(environmentDirectory(turns, { terminal: true, files: false }), command);
  assert.deepEqual(environmentDirectory(turns, { terminal: false, files: true }), { path: '/out', name: 'out', from: 'file' });
  assert.equal(environmentDirectory(turns, { terminal: false, files: false }), undefined);
  assert.equal(environmentDirectory([], all), undefined);
});

test('新回复的文件记录优先于旧命令，不把文件目录冒充命令工作目录', () => {
  const turns = [
    { role: 'assistant', shellRuns: [{ cwd: '/old' }] },
    { role: 'assistant', filesChanged: [{ path: '项目/源码/main.ts' }] },
  ] as const;
  assert.deepEqual(environmentDirectory(turns, all), { path: '项目/源码', name: '源码', from: 'file' });
  assert.equal(environmentDirectory(turns, { terminal: false, files: true }), undefined);
  const summary = [{ role: 'assistant', codingSummary: { files: [{ path: '\\\\host\\share\\data.csv' }] } }] as const;
  assert.deepEqual(environmentDirectory(summary, all), { path: '\\\\host\\share', name: 'share', from: 'file' });
});

test('保留 Windows 和 POSIX 根目录，不从下载链接、裸文件名或空路径推断目录', () => {
  for (const root of ['C:\\', 'D:/', '/']) {
    const docs = [{ savedPath: root + 'summary.pdf' }];
    assert.deepEqual(environmentDirectory([{ role: 'assistant', docs }], all), { path: root, name: root, from: 'file' });
  }
  const docs = [{ savedPath: 'https://example.invalid/out/file.txt' }, { savedPath: 'summary.pdf' }, {}];
  assert.equal(environmentDirectory([{ role: 'assistant', docs, shellRuns: [{ cwd: '  ' }] }], all), undefined);
});

test('知识库与记忆只统计实际引用，同名专属资料与共享资料各自计数', () => {
  const turns = [
    { role: 'assistant', sources: [{ source: 'mem', ref: 'A' }, { source: 'kb-own', ref: 'B' }] },
    { role: 'assistant', sources: [
      { source: 'mem', ref: 'A' }, { source: 'mem', ref: '  ' }, { source: 'kb-own', ref: 'B' },
      { source: 'kb-shared', ref: 'B' }, { source: 'skill', ref: 'C' }, { source: 'web', ref: 'D' },
    ] },
    { role: 'user', sources: [{ source: 'mem', ref: 'E' }] },
  ] as const;
  assert.deepEqual(environmentReferences(turns), {
    memory: [{ source: 'mem', ref: 'A', turn: 1 }],
    knowledge: [{ source: 'kb-own', ref: 'B', turn: 1 }, { source: 'kb-shared', ref: 'B', turn: 1 }],
  });
  assert.deepEqual(environmentReferences([]), { memory: [], knowledge: [] });
});
