import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordFileEvent, changeCount } from '../src/utils/changeLedger';
import type { ViewMessage } from '../src/utils/conversation';
import { workbenchMeta } from '../src/utils/chatfmt';
import { buildDeliveryNote, isVerifyFailed, reviewStatus } from '../src/utils/workbenchReview';

test('流式文件事件重放保留时间与备份，操作取最后一次', () => {
  const m: Partial<ViewMessage> = {};
  recordFileEvent(m, { path: 'index.html', op: 'write', at: 100, backup: 'v1' });
  recordFileEvent(m, { path: 'index.html', op: 'edit', at: 120, backup2: 'v0' });
  assert.deepEqual(m.filesChanged, [{ path: 'index.html', op: 'edit', at: 100, backup: 'v1', backup2: 'v0' }]);
});

test('工作台与总结去重后包含没有逐条事件的素材，旧对话只有明细也可用', () => {
  const f = {path: 'index.html', op: 'write'};
  const m = { filesChanged: [f] } as ViewMessage;
  assert.equal(changeCount(m), 1);
  m.codingSummary = {total: 1, done: 1, failed: 0, files: [f, f, {path: 'a.png', op: 'write'}]};
  assert.equal(changeCount(m), 2);
  assert.equal(workbenchMeta(m), '改动 2 个文件');
});

test('交付结论需要步骤闭合和有效验证记录，错误、体检问题与空命令均不能报通过', () => {
  const codingSummary = { done: 2, total: 2, failed: 0 };
  const codingVerify = { cmd: 'npm test', ok: true };
  const ok = { codingSummary, codingVerify };
  assert.equal(reviewStatus(ok).tone, 'ok');
  for (const m of [
    { codingSummary },
    { ...ok, error: true },
    { codingSummary, codingVerify: { cmd: ' ', ok: true } },
    { codingSummary, codingVerify: { cmd: 'npm test', ok: false } },
    { ...ok, codingSummary: { ...codingSummary, failed: 1 } },
    { ...ok, codingSummary: { ...codingSummary, done: 1 } },
    { ...ok, codingSummary: { ...codingSummary, checkup: { ok: true, issues: [{ file: 'a', problem: 'bad' }] } } },
  ]) {
    assert.notEqual(reviewStatus(m).tone, 'ok');
    assert.equal(isVerifyFailed(m), true);
    assert.doesNotMatch(buildDeliveryNote(m), /验证通过|任务完成/);
  }
});

test('交付说明只合并本条记录的改动和汇总文件，按路径去重', () => {
  const file = { path: 'a.txt', op: 'edit' };
  const m = { filesChanged: [file], codingPlanKind: 'office',
    codingSummary: { total: 2, done: 1, failed: 1, files: [file, { path: 'b.pdf', op: 'add' }] } };
  const note = buildDeliveryNote(m);
  assert.match(note, /^办公任务 · 有步骤失败/);
  assert.equal(note.split('a.txt').length, 2);
  assert.match(note, /b.pdf/);
  assert.equal(changeCount(m), 2);
});
