/* 2026-10-22：bigdata 缓存写盘改成去抖——真机上每秒一次 EPERM 重试把主线程卡住，前端因此刷「后端连接中断」。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BigDataStore } from '../../src/bigdata/store.js';
import { Vault } from '../../src/core/vault.js';

test('高频写缓存只落一次盘；flushCache 之后内容齐全（条目按新→旧）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-bigdata-debounce-'));
  const prev = process.env.OWLAGENT_BIGDATA_CACHE_DEBOUNCE_MS;
  process.env.OWLAGENT_BIGDATA_CACHE_DEBOUNCE_MS = '60000'; // 测试里不让定时器自己写，手动 flush
  try {
    const vault = new Vault(root);
    const store = new BigDataStore(root, vault);
    const file = store.cacheFilePath();
    for (let i = 0; i < 50; i++) store.cacheSet('u', 'key-' + i, 'search', '标签' + i, { i });
    assert.equal(fs.existsSync(file), false, '去抖窗口内一次都不写盘（不再每秒撞 EPERM）');
    store.flushCache();
    assert.equal(fs.existsSync(file), true, 'flush 之后落盘');
    const d = JSON.parse(fs.readFileSync(file, 'utf8')) as { users: Record<string, Array<{ key: string }>> };
    assert.equal(d.users.u.length, 50, '50 条一条不少');
    assert.equal(d.users.u[0].key, 'key-49', '最新的在最前');
    // 再写一次并手动 flush：覆盖同 key 不新增
    store.cacheSet('u', 'key-49', 'search', '标签49', { i: 49 });
    store.flushCache();
    const d2 = JSON.parse(fs.readFileSync(file, 'utf8')) as { users: Record<string, Array<{ key: string }>> };
    assert.equal(d2.users.u.length, 50, '同 key 覆盖，不重复');
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_BIGDATA_CACHE_DEBOUNCE_MS;
    else process.env.OWLAGENT_BIGDATA_CACHE_DEBOUNCE_MS = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});