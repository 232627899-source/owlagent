import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockHtmlPages, dockServerOrigin, readDockServer } from '../src/utils/dockServers';

const health = { product: 'OwlAgent', ok: true, alive: true, ready: true, healthy: true };
const build = { product: 'OwlAgent', version: '1.2.3-rc.1' };

test('网页预览只收录有权限的当前助手文件改动和汇总，保留原路径并按最近改动排在前面', () => {
  const win = { op: 'write', path: 'D:\\A B\\图#1%.html' };
  const linux = { op: 'copy', path: '/tmp/demo.HTM' };
  const turns = [
    { role: 'user', filesChanged: [{ op: 'write', path: '/tmp/upload.html' }] },
    { role: 'assistant', filesChanged: [win, { op: 'send', path: '/tmp/existing.html' }] },
    { role: 'assistant', codingSummary: { files: [linux, { op: 'write', path: '/tmp/note.md' }] } },
  ];
  assert.deepEqual(dockHtmlPages(turns, false), []);
  assert.deepEqual(dockHtmlPages(turns, true), [
    { path: linux.path, name: 'demo.HTM' },
    { path: win.path, name: '图#1%.html' },
  ]);
  assert.deepEqual(dockHtmlPages([], true), []);
});

test('同一路径的删除覆盖此前页面，Windows 大小写和斜杠别名不复活，后续重建才重新列出', () => {
  const file = { path: 'D:\\project\\home.html', op: 'write' };
  const old = { role: 'assistant', filesChanged: [file] };
  const deleted = { role: 'assistant', filesChanged: [{ path: 'd:/PROJECT/home.html', op: 'delete' }] };
  const summary = { role: 'assistant', codingSummary: { files: [file] }, filesChanged: [{ ...file, op: 'delete' }] };
  assert.deepEqual(dockHtmlPages([old, deleted], true), []);
  assert.deepEqual(dockHtmlPages([old, summary], true), []);
  const rebuilt = { role: 'assistant', filesChanged: [{ ...file, op: 'edit' }] };
  assert.deepEqual(dockHtmlPages([old, deleted, old, rebuilt], true), [{ path: file.path, name: 'home.html' }]);
});

test('网页详情不解析消息和命令，不接收网址、网络共享、相对路径与异常文件名', () => {
  const paths = [
    'https://example.test/index.html', 'file:///tmp/index.html', 'data:text/html,x.html', '//server/share/index.html',
    '\\\\server\\share\\index.html', '\\root\\index.html', 'index.html', 'D:relative.html', '/tmp/../hidden.html',
    '/tmp/name.htm.exe', '/tmp/fake\npath.html', '/tmp/hidden\0name.html', '/tmp/\ud800.html',
  ];
  const turn = {
    role: 'assistant', content: '/tmp/from-text.html',
    shellRuns: [{ output: 'http://localhost:1234/page.html' }],
    filesChanged: paths.map(path => ({ path, op: 'write' })),
  };
  assert.deepEqual(dockHtmlPages([turn], true), []);
});

test('服务器地址只保留当前 HTTP(S) 源，去掉路径、查询和片段', () => {
  assert.equal(dockServerOrigin('https://Example.test:443/chat?id=private#user'), 'https://example.test');
  assert.equal(dockServerOrigin('http://[::1]:8100/chat'), 'http://[::1]:8100');
  assert.equal(dockServerOrigin('http://127.0.0.1:8181/'), 'http://127.0.0.1:8181');
  for (const unsafe of ['null', 'file:///tmp/test', 'data:text/plain,abc', 'javascript:void(0)',
    'blob:https://example.test/token', '//elsewhere.test', 'https://user:password@example.test']) {
    assert.equal(dockServerOrigin(unsafe), '');
  }
});

test('只读取固定的同源健康和版本接口，完全不转发内部诊断字段', async () => {
  const calls: string[] = [];
  const { signal } = new AbortController();
  const info = await readDockServer(async (path, options) => {
    calls.push(path);
    assert.equal(options.signal, signal);
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.body, undefined);
    return path === '/api/health'
      ? { ...health, disk: { root: 'private' }, supervisorPid: 42, previewUrl: 'https://elsewhere.test' }
      : { ...build, commit: 'private', debug: 'private' };
  }, signal);
  assert.deepEqual(calls, ['/api/health', '/api/version']);
  assert.deepEqual(info, { state: 'connected', version: '1.2.3-rc.1' });
});

test('版本未部署、返回占位值或不可信文案，健康状态仍按探活结果显示', async () => {
  for (const data of [null, { ...build, version: '0.0.0' }, { ...build, version: '<img src=x>' },
    { ...build, product: 'elsewhere' }, { ...build, version: '2.0.0+private/path' }]) {
    const result = await readDockServer(async path => path === '/api/health' ? health : data, new AbortController().signal);
    assert.deepEqual(result, { state: 'connected', version: '' });
  }
  const degraded = await readDockServer(async path => {
    if (path === '/api/version') throw new Error('internal detail');
    return { ...health, healthy: false };
  }, new AbortController().signal);
  assert.deepEqual(degraded, { state: 'degraded', version: '' });
});

test('探活中断或收到不属于本服务的响应，不能凭版本号报已连接', async () => {
  for (const data of [null, {}, 'gateway', { ...health, product: 'other' }, { ...health, alive: false }]) {
    const result = await readDockServer(async path => path === '/api/health' ? data : build, new AbortController().signal);
    assert.deepEqual(result, { state: 'unknown', version: build.version });
  }
  const failed = await readDockServer(async () => { throw new Error('internal detail'); }, new AbortController().signal);
  assert.deepEqual(failed, { state: 'unknown', version: '' });
});

test('收起详情可以同时取消两条请求，无后台重试', async () => {
  const request = new AbortController();
  let aborted = 0;
  const pending = readDockServer((_path, options) => new Promise((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => { aborted++; reject(new Error('cancelled')); }, { once: true });
  }), request.signal);
  request.abort();
  assert.deepEqual(await pending, { state: 'unknown', version: '' });
  assert.equal(aborted, 2);
});
