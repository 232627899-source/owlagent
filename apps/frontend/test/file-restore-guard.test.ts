import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordFileEvent } from '../src/utils/changeLedger';
import { isCurrentBackup, latestFileRevisions, sourceRevision } from '../src/utils/fileRestoreGuard';

const change = { path: 'draft.md', op: 'edit', backup: 'draft.覆盖前备份.md', backup2: 'draft.覆盖前备份.md.1' };
const row = () => ({ filesChanged: [{ ...change }] });

test('同一路径轮转复用备份名，只有最新消息的按钮能还原', () => {
  const old = row(), latest = row();
  const revision = latestFileRevisions([old, latest]).get(change.path);
  assert.equal(sourceRevision(revision, old), undefined);
  assert.ok(isCurrentBackup(sourceRevision(revision, latest), revision, change.backup));
  assert.equal(isCurrentBackup(revision, revision, change.backup2), false);
  assert.ok(isCurrentBackup(revision, revision, change.backup2, true));
  assert.equal(isCurrentBackup(revision, revision, change.backup, true), false);
});

test('切走再切回后重载的相同历史不能接收旧回执，未改动文件的快照仍有效', () => {
  const original = row();
  const previous = latestFileRevisions([original]).get(change.path);
  const unchanged = latestFileRevisions([original, { filesChanged: [{ path: 'other.md' }] }]).get(change.path);
  assert.ok(isCurrentBackup(previous, unchanged, change.backup));
  const reopened = latestFileRevisions([structuredClone(original)]).get(change.path);
  assert.equal(isCurrentBackup(previous, reopened, change.backup), false);
  assert.equal(isCurrentBackup(previous, undefined, change.backup), false);
});

test('真实事件合并替换同消息的改动记录，即使备份名不变也让旧对比及回执失效', () => {
  const message = row();
  const before = latestFileRevisions([message]).get(change.path);
  recordFileEvent(message, { ...change, at: 123 });
  const after = latestFileRevisions([message]).get(change.path);
  assert.equal(isCurrentBackup(before, after, change.backup), false);
  assert.equal(isCurrentBackup(before, after, change.backup2, true), false);
  assert.ok(isCurrentBackup(after, after, change.backup));
});

test('只含汇总或未带备份的新改动不借用其他任务的备份；同一消息以真实事件为准', () => {
  const old = row();
  const summary = { codingSummary: { files: [{ path: change.path }] } };
  assert.equal(latestFileRevisions([old, summary]).get(change.path), undefined);
  const explicit = latestFileRevisions([old, { ...summary, ...row() }]).get(change.path);
  assert.ok(isCurrentBackup(explicit, explicit, change.backup));
  const noBackup = latestFileRevisions([old, { filesChanged: [{ path: change.path }] }]).get(change.path);
  assert.equal(isCurrentBackup(noBackup, noBackup, change.backup), false);
  assert.equal(isCurrentBackup(noBackup, noBackup, change.backup2, true), false);
  assert.equal(isCurrentBackup(noBackup, noBackup, undefined), false);
});

test('就地更新的备份字段也会使原来选中的版本失效', () => {
  const message = row();
  const before = latestFileRevisions([message]).get(change.path);
  message.filesChanged[0].backup = 'new.覆盖前备份.md';
  const after = latestFileRevisions([message]).get(change.path);
  assert.equal(isCurrentBackup(before, after, change.backup), false);
  assert.equal(isCurrentBackup(before, after, change.backup2, true), false);
  assert.equal(isCurrentBackup(before, after, message.filesChanged[0].backup), false);
});
