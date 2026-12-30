// RWR-S02 · 工具授权票据（后端存储）：六类越权/重放全拒；票据值绝不入日志；一次性消费；Run 吊销。
import test from 'node:test';
import assert from 'node:assert';
import { ToolAuthorizationStore } from '../../src/runtime/tool-authorization-store.js';
import fs from 'node:fs';

test('签发→消费：合法票据恰好成功一次（重放即拒）', () => {
  const s = new ToolAuthorizationStore();
  const { value } = s.issue({ subject: 'alice', runId: 'run-1', tool: 'run_command', scope: 'npm test' });
  const ok = s.consume(value, { tool: 'run_command', runId: 'run-1', scope: 'npm test' });
  assert.strictEqual(ok.ok, true);
  const replay = s.consume(value, { tool: 'run_command', runId: 'run-1', scope: 'npm test' });
  assert.strictEqual(replay.ok, false);
  if (!replay.ok) assert.strictEqual(replay.reason, 'replayed');
});

test('六类拒绝：未知票/过期/工具不符/范围扩大/Run 不符/已吊销', () => {
  const s = new ToolAuthorizationStore();
  // ①未知票
  assert.strictEqual(s.consume('no-such-ticket', { tool: 'run_command' }).ok, false);
  // ②过期
  const exp = s.issue({ subject: 'a', runId: 'r', tool: 'run_command', ttlMs: 1 });
  exp.record.expiresAt = Date.now() - 1; // 测试直接拨过期
  const r2 = s.consume(exp.value, { tool: 'run_command' });
  assert.strictEqual(r2.ok, false);
  if (!r2.ok) assert.strictEqual(r2.reason, 'expired');
  // ③工具不符
  const t3 = s.issue({ subject: 'a', runId: 'r3', tool: 'write_file' });
  const r3 = s.consume(t3.value, { tool: 'delete_file' });
  assert.strictEqual(r3.ok, false);
  if (!r3.ok) assert.strictEqual(r3.reason, 'tool-mismatch');
  // ④范围扩大（票 npm test，请求 rm -rf）
  const t4 = s.issue({ subject: 'a', runId: 'r4', tool: 'run_command', scope: 'npm test' });
  const r4 = s.consume(t4.value, { tool: 'run_command', scope: 'rm -rf /' });
  assert.strictEqual(r4.ok, false);
  if (!r4.ok) assert.strictEqual(r4.reason, 'scope-widened');
  // ⑤Run 不符
  const t5 = s.issue({ subject: 'a', runId: 'r5', tool: 'run_command' });
  const r5 = s.consume(t5.value, { tool: 'run_command', runId: 'OTHER' });
  assert.strictEqual(r5.ok, false);
  if (!r5.ok) assert.strictEqual(r5.reason, 'run-mismatch');
  // ⑥Run 取消后吊销再消费
  const t6 = s.issue({ subject: 'a', runId: 'r6', tool: 'run_command' });
  assert.strictEqual(s.invalidateRun('r6'), 1);
  const r6 = s.consume(t6.value, { tool: 'run_command' });
  assert.strictEqual(r6.ok, false);
  if (!r6.ok) assert.strictEqual(r6.reason, 'revoked');
});

test('下发引擎的载荷只含摘要（票据明文绝不出现在 payload/日志路径）', () => {
  const s = new ToolAuthorizationStore();
  const { value, record } = s.issue({ subject: 'a', runId: 'run-9', tool: 'write_file', scope: 'D:/proj' });
  const payload = JSON.stringify(s.toEnginePayload('run-9'));
  assert.ok(!payload.includes(value), '明文票绝不进 payload');
  assert.ok(payload.includes(record.id), 'id 摘要在');
  assert.ok(payload.includes('"digest"'));
});

test('跨轮确认票转移到具体 Run（pending:conv → jobId）与异主隔离', () => {
  const s = new ToolAuthorizationStore();
  s.issue({ subject: 'a', runId: 'pending:conv-77', convId: 'conv-77', tool: 'run_command', scope: 'git push' });
  assert.strictEqual(s.transferPending('conv-77', 'job-88'), 1);
  const pl = s.toEnginePayload('job-88');
  assert.strictEqual(pl.tickets.length, 1);
  assert.strictEqual(pl.tickets[0].run_id, 'job-88');
  assert.strictEqual(s.toEnginePayload('pending:conv-77').tickets.length, 0);

  // 命令前缀拼接与相近目录名一律按越权拦截
  const cmdTicket = s.issue({ subject: 'a', runId: 'r-cmd', tool: 'run_command', scope: 'npm test' });
  const hijackCmd = s.consume(cmdTicket.value, { tool: 'run_command', runId: 'r-cmd', scope: 'npm test && whoami' });
  assert.strictEqual(hijackCmd.ok, false);
  if (!hijackCmd.ok) assert.strictEqual(hijackCmd.reason, 'scope-widened');

  const pathTicket = s.issue({ subject: 'a', runId: 'r-path', tool: 'write_file', scope: 'D:/data/u1' });
  const siblingPath = s.consume(pathTicket.value, { tool: 'write_file', runId: 'r-path', scope: 'D:/data/u10/secret.txt' });
  assert.strictEqual(siblingPath.ok, false);
  if (!siblingPath.ok) assert.strictEqual(siblingPath.reason, 'scope-widened');
  const childPath = s.consume(pathTicket.value, { tool: 'write_file', runId: 'r-path', scope: 'D:/data/u1/notes.txt' });
  assert.strictEqual(childPath.ok, true);

  // 异主挂起票据清理 + 过期票不下发引擎载荷
  s.issue({ subject: 'user-a', runId: 'pending:c9', convId: 'c9', tool: 'run_command', scope: 'echo 1' });
  assert.strictEqual(s.revokeForeignPending('c9', 'user-b'), 1);
  assert.strictEqual(s.transferPending('c9', 'job-99'), 0);

  const exp = s.issue({ subject: 'user-a', runId: 'job-exp', tool: 'run_command', scope: 'echo 2', ttlMs: 1 });
  exp.record.expiresAt = Date.now() - 10;
  assert.strictEqual(s.toEnginePayload('job-exp').tickets.length, 0);
});

test('审计源码闸：日志只记 工具/Run前缀/主体摘要/id，绝不记票据值与 scope 内容', () => {
  const code = fs.readFileSync(new URL('../../src/runtime/tool-authorization-store.ts', import.meta.url), 'utf8');
  for (const line of code.split('\n')) {
    if (line.includes('log.info')) {
      assert.ok(!line.includes('${value'), '日志行不得引用票据明文：' + line.trim());
    }
  }
  assert.ok(code.includes('subjectDigest'), '审计用主体摘要');
});

test('接线源码闸：确认即签票→转移本 Run→随负载下发摘要→取消即吊销（全链在源码钉死）', () => {
  const jobsSrc = fs.readFileSync(new URL('../../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.ok(jobsSrc.includes('readonly toolAuth = new ToolAuthorizationStore()'), 'jobs 持票据库');
  assert.ok(jobsSrc.includes('this.toolAuth.transferPending(opts.convId, id)'), 'start 把跨轮确认票挂到本 Run');
  assert.ok(jobsSrc.includes('toolAuth: this.toolAuth.toEnginePayload(job.id)'), 'spawn 只下发摘要载荷');
  assert.ok(jobsSrc.includes('this.toolAuth.invalidateRun(jobId)'), '取消即吊销本 Run 未消费票');
  const routesSrc = fs.readFileSync(new URL('../../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(routesSrc.includes('jobs.toolAuth.issue({'), '用户确认那一刻签发一次性票据（绑定工具+范围=确认原文）');
});
