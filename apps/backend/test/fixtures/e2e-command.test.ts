import test from 'node:test';
import assert from 'node:assert/strict';

test('P2-05 tsx CLI 真跑夹具', () => {
  console.log('P205_TSX_CLI_REAL');
  assert.equal(process.execPath.length > 0, true);
});
