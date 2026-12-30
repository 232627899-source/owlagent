import { test } from 'node:test';
import assert from 'node:assert/strict';
import { __textWorkersForTest, runEngineChatText } from '../../src/core/engine-run.js';

test('常驻文本进程复用，配置变化时让在途请求完成，旧进程退出不影响后续请求', async (t) => {
  if (process.env.OWLAGENT_NO_CHAT_WORKER === '1') return t.skip('常驻进程已显式禁用');
  const previous = process.env.OWLAGENT_INTERNAL_TOKEN;
  const pool = __textWorkersForTest();
  const run = () => runEngineChatText({ messages: [{ role: 'user', content: 'test' }] }, { timeoutMs: 20000 });
  try {
    process.env.OWLAGENT_INTERNAL_TOKEN = 'worker-fixture-one';
    const a = run();
    const first = pool.find(w => w?.busy);
    assert(first);
    process.env.OWLAGENT_INTERNAL_TOKEN = 'worker-fixture-two';
    const b = run();
    const second = pool.find(w => w?.busy && w !== first);
    assert(second);
    assert.equal(first.child.stdin.writable, true);
    const [ra, rb] = await Promise.all([a, b]);
    assert.match(ra.error || '', /baseURL/);
    assert.equal(rb.error, ra.error);
    const c = run();
    assert.equal(first.child.stdin.writable, false);
    assert.equal(second.busy, true);
    assert.equal((await c).error, rb.error);
    assert.equal(pool.includes(first), false);
    assert.equal(pool.includes(second), true);
    const d = run();
    assert.equal(second.busy, true);
    assert.equal((await d).error, rb.error);
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = previous;
    for (const w of pool) w?.child.stdin.end();
  }
});
