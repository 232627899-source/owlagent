/* 2026-10-18 架构审查 A1 第二刀：引擎每轮 _env 的统一构造（core/proxy.ts engineEnv）。
   三处（常驻工位 / 翻译长工 / 网页对话）原先各写一遍「有代理才带 OWLAGENT_PROXY」，这里钉住口径与边界。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { engineEnv } from '../../src/core/proxy.js';

test('有代理：带上 OWLAGENT_PROXY', () => {
  assert.deepEqual(engineEnv({}, 'http://127.0.0.1:7890'), { OWLAGENT_PROXY: 'http://127.0.0.1:7890' });
});

test('没代理：一个键都不带（引擎据此回收上一轮的代理）', () => {
  assert.deepEqual(engineEnv({}, null), {});
});

test('调用方自带的键原样保留（网页对话要带 FS 根）', () => {
  assert.deepEqual(engineEnv({ OWLAGENT_FS_ROOT: 'D:/ws' }, null), { OWLAGENT_FS_ROOT: 'D:/ws' });
  assert.deepEqual(engineEnv({ OWLAGENT_FS_ROOT: 'D:/ws' }, 'http://p:1'), { OWLAGENT_FS_ROOT: 'D:/ws', OWLAGENT_PROXY: 'http://p:1' });
});
