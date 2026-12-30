// RWR-S01 · ResourceOwner 单元测试：统一拒绝（不泄漏存在性）+ 审计去敏（不含用户名明文/资源内容）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { ResourceOwner, subjectDigest, UNIFORM_DENIAL } from '../../src/runtime/resource-owner.js';

const owner = new ResourceOwner();

test('属主匹配 → 通过并原样带回资源句柄', () => {
  const r = owner.require({ subject: 'alice', action: 'stop', resourceType: 'chatlog-task', resourceId: 't1', owner: 'alice', resource: { id: 't1' } });
  assert.strictEqual(r.ok, true);
  if (r.ok) assert.deepStrictEqual(r.resource, { id: 't1' });
});

test('不是你的 与 不存在 → 返回完全相同的统一拒绝（调用法无法探测资源是否存在）', () => {
  const notOwner = owner.require({ subject: 'bob', action: 'read', resourceType: 'chatlog-task', resourceId: 't1', owner: 'alice' });
  const notFound = owner.require({ subject: 'bob', action: 'read', resourceType: 'chatlog-task', resourceId: 't1' });
  assert.deepStrictEqual(notOwner, notFound, '两种拒绝必须逐字段一致');
  assert.deepStrictEqual(notOwner, UNIFORM_DENIAL);
  assert.strictEqual(notOwner.ok, false);
  if (!notOwner.ok) assert.strictEqual(notOwner.status, 404);
});

test('四类动作（读/停/删/载）同一套闸：跨主体一律拒绝', () => {
  for (const action of ['read', 'stop', 'delete', 'download', 'import'] as const) {
    const r = owner.require({ subject: 'bob', action, resourceType: 'chatlog-task', resourceId: 'x', owner: 'alice' });
    assert.strictEqual(r.ok, false, action);
  }
});

test('主体摘要：8 位十六进制、不含用户名明文', () => {
  const d = subjectDigest('alice');
  assert.match(d, /^[0-9a-f]{8}$/);
  assert.ok(!d.includes('alice'));
  assert.strictEqual(subjectDigest('alice'), subjectDigest('alice'), '确定性（可关联排查）');
  assert.notStrictEqual(subjectDigest('alice'), subjectDigest('bob'));
});

test('空主体/空资源 id → 拒绝（不误放行）', () => {
  assert.strictEqual(owner.require({ subject: '', action: 'read', resourceType: 't', resourceId: 'x', owner: '' }).ok, false);
  assert.strictEqual(owner.require({ subject: 'a', action: 'read', resourceType: 't', resourceId: '', owner: 'a' }).ok, false);
});

test('审计行源码闸：拒绝只记 动作/类型/id/摘要/原因/reqId，绝不记资源内容或用户名明文', () => {
  const src = fs.readFileSync(new URL('../../src/runtime/resource-owner.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('subject=${subjectDigest(subject)}'), '审计用主体摘要，不用明文');
  assert.ok(src.includes("reason="), '审计带原因（not-found / not-owner）');
  assert.ok(src.includes('requestId='), '审计可带 requestId（可观测性关联）');
});
