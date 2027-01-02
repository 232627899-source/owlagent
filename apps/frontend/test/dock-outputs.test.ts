import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockOutputs, directOutputUrl, requestTitle, safeOutputUrl } from '../src/utils/dockOutputs';
import type { ViewMessage } from '../src/utils/conversation';

test('本地文件直接下载，异站链接不能透过下载操作把当前页导航走', () => {
  const origin = 'https://app.example:8080';
  for (const url of ['/file.zip', origin + '/a', 'blob:' + origin + '/id', 'data:image/png;base64,QQ==']) {
    assert.equal(directOutputUrl(url, origin), true, url);
  }
  for (const url of ['https://app.example/a', 'https://app.example.evil.com:8080/a', 'blob:https://else.example/id',
    'http://app.example:8080/a', '//else.example/', 'https://user@app.example:8080/', 'javascript:alert(1)', 'data:text/html;base64,QQ==']) {
    assert.equal(directOutputUrl(url, origin), false, url);
  }
});

test('按最近的回复聚合交付物，重名可追溯，同地址只显示一次，用户附件不混进来', () => {
  const turns: ViewMessage[] = [
    { role: 'user', content: '', images: ['/user.png'] },
    { role: 'assistant', content: '', at: 12, docs: [
      { name: '交接单', ext: 'pdf', url: '/out/old.pdf' },
      { name: '交接单.pdf', url: '/out/first.pdf' },
      { name: '设备图', url: '/out/view.png' },
    ] },
    { role: 'assistant', content: '', at: 27, docs: [
      { name: '交接单', ext: 'pdf', url: '/out/last.pdf', savedPath: 'D:\\资料\\交接单.pdf' },
    ], images: ['/out/view.png'], imageNames: ['设备图.png'] },
  ];
  const first = dockOutputs(turns);
  assert.deepEqual(first.map(f => [f.name, f.url, f.turn, f.at, f.sameName]), [
    ['交接单.pdf', '/out/last.pdf', 2, 27, true],
    ['设备图.png', '/out/view.png', 2, 27, false],
    ['交接单.pdf', '/out/first.pdf', 1, 12, true],
  ]);
  assert.equal(first[0].savedPath, 'D:\\资料\\交接单.pdf');
  assert.deepEqual(dockOutputs([]), []);
  assert.equal(dockOutputs(turns.slice(0, 2))[0].sameName, false);
  assert.ok(!('sameName' in turns[2].docs![0]));
});

test('图片、声音、视频、三维模型和普通文档按文件类型分开，不重复追加后缀', () => {
  const longTitle = '验收附件'.repeat(80);
  const files = dockOutputs([{ role: 'assistant', content: '', docs: [
    { name: longTitle, mime: 'image/png', url: '/asset/paint' },
    { name: '语音.WAV', ext: 'wav', url: '/asset/audio' },
    { name: '视频', ext: 'mp4', url: '/asset/sample' },
    { name: '设备', ext: 'glb', url: '/asset/model' },
    { name: '表格', ext: 'xlsx', url: '/asset/stock' },
  ], videos: ['/out/%E8%AE%BE%E5%A4%87.mp4?file=1'] }]);
  assert.deepEqual(files.map(f => f.kind), ['image', 'audio', 'video', 'model', 'file', 'video']);
  assert.deepEqual(files.map(f => f.name), [longTitle, '语音.WAV', '视频.mp4', '设备.glb', '表格.xlsx', '设备.mp4']);
});

test('只展示可识别的地址和内联媒体，拒绝跨站伪路径、脚本和凭据', () => {
  for (const url of ['/', '', '//outside', '/\\outside', 'file:///private', '/a\nb',
    'javascript:alert(1)', 'data:text/html;base64,QQ==', 'data:image/svg+xml;base64,QQ==',
    'https://user:abc@example.com/b', 'https:////example.com', 'blob:foo']) {
    assert.equal(safeOutputUrl(url), false, url);
  }
  for (const url of ['/media/photo.avif', 'https://example.org/docs/附件.pdf', 'blob:http://localhost:3030/abc',
    'data:image/webp;base64,QQ==', 'data:application/pdf;base64,QQ==']) {
    assert.equal(safeOutputUrl(url), true, url);
  }
  const files = dockOutputs([{ role: 'assistant', content: '', videos: ['//example.com/video.mp4'], images: ['/a.png', 'data:text/html;base64,QQ=='] }]);
  assert.deepEqual(files.map(f => f.url), ['/a.png']);
});

test('目录用完整问题或用户附件名，长标题保留，连续空白合并', () => {
  const title = '型号'.repeat(220);
  assert.equal(requestTitle({ role: 'user', content: ' ' + title + '\n  验收  ' }), title + ' 验收');
  assert.equal(requestTitle({ role: 'user', content: '', imageNames: ['样品.png'] }), '样品.png');
});
