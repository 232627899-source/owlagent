import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TaskTextCache } from '../../src/kbtask/task-text-cache.js';

test('identical concurrent KB requests coalesce only inside the same task', async () => {
  const cache = new TaskTextCache();
  let calls = 0;
  const generate = async () => String(++calls);
  const results = await Promise.all(Array.from({ length: 20 }, () => cache.get('input', generate)));
  assert.deepEqual(results, Array(20).fill('1'));
  assert.equal(await cache.get('input', generate), '1');
  assert.equal(await new TaskTextCache().get('input', generate), '2');
  assert.equal(await cache.get('input ', generate), '3');
});

test('pending failures, blank replies and large results can be retried', async () => {
  const cache = new TaskTextCache();
  const fail = () => cache.get('same', async () => { throw new Error('retry'); });
  const errors = await Promise.allSettled([fail(), fail()]);
  assert.ok(errors.every(r => r.status === 'rejected'));
  for (const reply of ['  ', 'x'.repeat(65536), 'ok']) {
    assert.equal(await cache.get('same', async () => reply), reply);
  }
});

test('only the 24 most recently used answers stay available', async () => {
  const cache = new TaskTextCache();
  for (let i = 0; i < 24; i++) await cache.get(String(i), async () => 'old');
  const read = (key: string) => cache.get(key, async () => 'new');
  assert.equal(await read('0'), 'old');
  assert.equal(await read('24'), 'new');
  assert.equal(await read('1'), 'new');
  assert.equal(await read('0'), 'old');
});
