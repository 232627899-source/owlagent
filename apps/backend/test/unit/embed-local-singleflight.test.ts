import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { embedInProcess } from '../../src/knowledge/embedder.js';

test('本地语义查询并发合并，失败重试、用户结果隔离、批量与不同查询不复用', async () => {
  const mock = [
    'export const env = {};',
    'let calls = 0;',
    'export const pipeline = async () => async texts => {',
    '  if (++calls === 1) throw Error("temporary");',
    '  return { dims: [texts.length, 1], data: new Float32Array(texts.length).fill(calls) };',
    '};',
  ].join('\n');
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@huggingface/transformers') return {
        url: 'data:text/javascript,' + encodeURIComponent(mock), shortCircuit: true,
      };
      return next(specifier, context);
    },
  });
  try {
    const query = (text = '本地测试') => embedInProcess([text]).then(([v]) => v);
    await assert.rejects(query(), /temporary/);
    const [a, b] = await Promise.all([query(), query()]);
    assert.equal(a[0], 2);
    a[0] = 0;
    assert.equal(b[0], 2);
    assert.equal((await query())[0], 2);
    assert.equal((await query('另一条查询'))[0], 3);
    assert.equal((await embedInProcess(['本地测试', '另一条查询']))[0][0], 4);
    for (let i = 0; i < 64; i++) await query(String(i));
    assert.equal((await query())[0], 69);
  } finally {
    hooks.deregister();
  }
});
