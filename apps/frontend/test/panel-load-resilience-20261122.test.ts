import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRetryLoad, retryBackoffMs } from '../src/utils/lazyView';
import { PANEL_PREFETCH } from '../src/panels/prefetch';

test('lazyView 重试次数与退避间隔：前三次带递增正延迟重试，避免冷盘瞬断瞬间耗尽四次机会', () => {
  assert.equal(shouldRetryLoad(1), true);
  assert.equal(shouldRetryLoad(2), true);
  assert.equal(shouldRetryLoad(3), true);
  assert.equal(shouldRetryLoad(4), false);

  const d1 = retryBackoffMs(1);
  const d2 = retryBackoffMs(2);
  const d3 = retryBackoffMs(3);
  assert.ok(d1 >= 100 && d2 > d1 && d3 > d2 && d3 <= 1000);
});

test('仅在空闲时预取常用面板，不因经过工具按钮批量拉取其他功能', () => {
  const keys = PANEL_PREFETCH.map(item => item.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.includes('settings') && keys.includes('models'));
  assert.ok(!keys.some(key => ['jobs', 'users', 'channels'].includes(key)));
});
