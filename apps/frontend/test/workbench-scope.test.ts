import test from 'node:test';
import assert from 'node:assert/strict';
import { collectChangedFiles, firstHtmlChange, hasOwlSelfChange, previewFileUrl, reviewStatus, stepProgress } from '../src/utils/workbenchReview';
import { hasWorkbench } from '../src/utils/chatfmt';

test('任务预览包含汇总中的网页，忽略删除项和前一条消息，区分 Windows 自身修改', () => {
  const a = { filesChanged: [{ path: 'D:\\owlagent\\apps\\frontend\\a.html', op: 'write', backup: 'first' }] };
  const b = { codingSummary: { files: [{ path: '/tmp/b.HTM', op: 'write' }] } };
  assert.equal(firstHtmlChange(a), a.filesChanged[0].path);
  assert.equal(firstHtmlChange(b), '/tmp/b.HTM');
  assert.equal(firstHtmlChange({ ...b, filesChanged: [{ path: '/tmp/b.HTM', op: 'delete' }] }), '');
  assert.equal(firstHtmlChange({}), '');
  assert.equal(hasOwlSelfChange(a), true);
  assert.equal(hasOwlSelfChange(b), false);
  assert.equal(hasOwlSelfChange({ filesChanged: [{ path: 'D:\\notowlagent\\apps\\test.ts' }] }), false);
  assert.equal(hasWorkbench({role:'assistant', content:'', codingSummary:{...b.codingSummary, done:1, total:1, failed:0}}), true);
  assert.equal(collectChangedFiles([a, b]).length, 2);
  assert.equal(collectChangedFiles([b])[0].backup, undefined);
  const reused = { codingSummary: { files: [{ path: a.filesChanged[0].path, op: 'write' }] } };
  assert.equal(collectChangedFiles([a, reused])[0].backup, undefined);
  assert.equal(collectChangedFiles([{ ...a, ...reused }])[0].backup, 'first');
});

test('本地预览转义空格、中文、井号和百分号，拒绝非本机路径', () => {
  assert.equal(previewFileUrl('D:\\A B\\图#1%.html'), 'file:///D:/A%20B/%E5%9B%BE%231%25.html');
  assert.equal(previewFileUrl('/tmp/test.html'), 'file:///tmp/test.html');
  for (const path of ['//server/share/index.html','https://example.com','readme.html']) {
    assert.throws(() => previewFileUrl(path));
  }
});

test('汇总全绿但步骤有冲突时不得显示验证通过', () => {
  const summary = { codingSummary: { total: 1, done: 1 }, codingVerify: { cmd: 'test', ok: true } };
  assert.equal(stepProgress({ ...summary, codingPlan: [{ status: 'unchecked' }] }), '0/1');
  for (const status of ['unchecked','doing','pending','failed','skip']) {
    assert.notEqual(reviewStatus({ ...summary, codingPlan: [{ status }] }).tone, 'ok');
  }
  assert.equal(reviewStatus({ ...summary, codingPlan: [{ status: 'done' }] }).tone, 'ok');
});
