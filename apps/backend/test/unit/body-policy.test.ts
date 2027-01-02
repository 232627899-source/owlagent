import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bodyPolicy,
  INTERNAL_ONLY_PREFIXES,
  INTERNAL_TOKEN_PREFIXES,
  MACHINE_TOKEN_ROUTES,
  PUBLIC_BODY_ROUTES,
  SELF_AUTH_PREFIXES,
  SESSION_OR_INTERNAL_PREFIXES,
} from '../../src/server/body-policy.js';

test('已登录：业务、根级挂载、通道管理和 restart 一律走大包', () => {
  for (const p of [
    '/api/chat',
    '/api/media/save',
    '/gateway/v1/messages',
    '/api/channels/abc/callback',
    '/api/chat/system/restart-backend',
  ]) {
    assert.equal(bodyPolicy(p, true), 'big', p);
  }
});

test('API Key 通道只有前置校验成功才走大包', () => {
  assert.deepEqual(SELF_AUTH_PREFIXES, ['/api/v1']);
  assert.equal(bodyPolicy('/api/v1/chat/completions', false, true), 'big');
  assert.equal(bodyPolicy('/api/v1/chat/completions', false, false), 'skip');
});

test('根级挂载与 /api/channels 不是匿名自鉴权通道', () => {
  for (const p of ['/gateway/v1/messages', '/api/channels/abc/callback']) {
    assert.equal(bodyPolicy(p, false), 'skip', p);
    assert.equal(bodyPolicy(p, false, true), 'skip', `${p} 也不承认其他通道的前置结果`);
  }
});

test('Guard Token 只精确放行 shutdown，不覆盖 restart 或兄弟路径', () => {
  assert.deepEqual(MACHINE_TOKEN_ROUTES, ['/api/chat/system/shutdown']);
  assert.equal(bodyPolicy('/api/chat/system/shutdown', false, true), 'big');
  assert.equal(bodyPolicy('/api/chat/system/shutdown', false), 'skip');
  assert.equal(bodyPolicy('/api/chat/system/shutdown/extra', false, true), 'skip');
  assert.equal(bodyPolicy('/api/chat/system/restart-backend', false, true), 'skip');
});

test('纯内部票与浏览器双通道只有前置校验成功才走大包', () => {
  assert.deepEqual(INTERNAL_ONLY_PREFIXES, ['/api/knowledge-internal', '/api/selfcheck-internal', '/api/engine-internal']);
  assert.deepEqual(SESSION_OR_INTERNAL_PREFIXES, ['/api/browser']);
  for (const p of [
    '/api/knowledge-internal/search',
    '/api/knowledge-internal/read',
    '/api/selfcheck-internal/checkup',
    '/api/engine-internal/renew-files',
    '/api/browser/action',
  ]) {
    assert.equal(bodyPolicy(p, false, true), 'big', p);
    assert.equal(bodyPolicy(p, false), 'skip', p);
  }
  assert.equal(INTERNAL_TOKEN_PREFIXES.length, 4);
});

test('公开小体路由始终跳过全局大包解析', () => {
  for (const p of PUBLIC_BODY_ROUTES) assert.equal(bodyPolicy(p, false), 'skip', p);
});

test('未登录且无已验证请求头的其它请求一律不解析', () => {
  for (const p of ['/api/chat', '/api/media/save', '/api/admin/backup', '/api/models/test', '/']) {
    assert.equal(bodyPolicy(p, false), 'skip', p);
    assert.equal(bodyPolicy(p, false, true), 'skip', p);
  }
});

test('前缀判定不误伤同名开头', () => {
  for (const p of ['/api/v1x/chat', '/api/v1beta/chat', '/api/browserx/action']) {
    assert.equal(bodyPolicy(p, false, true), 'skip', p);
  }
});
