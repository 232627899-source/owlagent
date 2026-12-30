import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitLog, extractTs } from '../../../../scripts/t-status-table.mjs';

test('A new checkout has no implied release history', () => {
  assert.deepEqual(parseGitLog(''), []);
  assert.deepEqual(parseGitLog('invalid\n\x1eone|two'), []);
  assert.deepEqual(extractTs(undefined), []);
});

test('Release notes keep Unicode, embedded pipes and task boundaries', () => {
  const records = parseGitLog('\x1eabc1234|2026-12-30|T101 语言切换|Model A | Model B\nT102 T101\n\x1edef1234|2026-12-31|Linux');
  assert.equal(records.length, 2);
  assert.deepEqual(records.map(c => c.subject), ['T101 语言切换', 'Linux']);
  assert.ok(records[0].body.startsWith('Model A | Model B'));
  assert.deepEqual(extractTs(records[0].subject + '\n' + records[0].body), ['T101', 'T102']);
  assert.equal(records[1].body, '');
});
