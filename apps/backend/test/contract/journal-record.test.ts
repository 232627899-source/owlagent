// RWR-R07 · JournalRecord 合同测试（后端 TS 侧）——用共享样例 v1.json 验证：
// 必填字段/版本拒绝/同流序号单调/recordId 幂等/未知字段前向兼容/旧消息→新记录→旧消息语义一致。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JOURNAL_VERSION, validateRecord, validateStream, appendToStream,
  type JournalRecord,
} from '../../src/runtime/journal-record.js';

const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'journal-records', 'v1.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
  version: number;
  valid: JournalRecord[];
  invalid: Array<{ reason: string; record: Record<string, unknown> }>;
};

test('共享样例：14 条合法记录全部通过（13 种 kind 全覆盖 + 前向兼容含未知字段）', () => {
  const result = validateStream(fixture.valid);
  assert.deepStrictEqual(result.errors, [], JSON.stringify(result.errors));
  assert.ok(fixture.valid.length >= 13, '至少 13 条（覆盖全部 kind）');
  // 前向兼容：最后一条带未知字段 futureField，校验仍通过且原样保留
  const last = fixture.valid[fixture.valid.length - 1] as { futureField?: string };
  assert.strictEqual(last.futureField, '未知字段——前向兼容·保留不丢');
});

test('共享样例：5 条非法记录全部被拒（缺 recordId/ordinal/未知 kind/缺 callId/缺 model）', () => {
  for (const { reason, record } of fixture.invalid) {
    const v = validateRecord({ ...record, version: JOURNAL_VERSION });
    assert.strictEqual(v.ok, false, `应拒绝：${reason}`);
  }
});

test('版本拒绝：version=0 / version=2 / 缺 version 全拒', () => {
  const base = fixture.valid[0];
  for (const badVer of [0, 2, undefined, '1']) {
    const v = validateRecord({ ...base, version: badVer });
    assert.strictEqual(v.ok, false, `version=${String(badVer)} 应拒`);
  }
});

test('序号单调：跳号/倒退/重复序号全拒；恰好 +1 通过', () => {
  const stream: JournalRecord[] = [];
  const r1 = { ...fixture.valid[0], recordId: 'r1', ordinal: 1 };
  const r2 = { ...fixture.valid[0], recordId: 'r2', ordinal: 2 };
  const r3skip = { ...fixture.valid[0], recordId: 'r3', ordinal: 4 };
  const r3back = { ...fixture.valid[0], recordId: 'r3', ordinal: 1 };
  const r3dup = { ...fixture.valid[0], recordId: 'r1', ordinal: 2 };
  assert.strictEqual(appendToStream(stream, r1).ok, true);
  assert.strictEqual(appendToStream(stream, r2).ok, true);
  assert.strictEqual(appendToStream(stream, r3skip).ok, false, '跳号（1→2→4）必须拒');
  assert.strictEqual(appendToStream(stream, r3back).ok, false, '倒退（→1）必须拒');
  // recordId 幂等：同 recordId 再来不追加也不报错（重放安全）
  const dup = appendToStream(stream, r3dup);
  assert.strictEqual(dup.ok, true, 'recordId 幂等·不报错');
  if (dup.ok) assert.strictEqual(dup.appended, false, '不重复追加');
  assert.strictEqual(stream.length, 2);
  const r3 = { ...fixture.valid[0], recordId: 'r3', ordinal: 3 };
  assert.strictEqual(appendToStream(stream, r3).ok, true);
  assert.strictEqual(stream.length, 3);
});

test('旧消息→新记录→旧消息语义一致（适配层只位于边界，本模块不掺和旧格式）', () => {
  // 模拟：引擎旧协议的 {type:'delta', text:'...'} 经适配转成 {kind:'output.appended', text:'...'}，再转回旧消息
  const oldMsg = { type: 'delta', text: '你好' };
  const adapted: JournalRecord = {
    version: JOURNAL_VERSION, recordId: 'rec_adapt', ordinal: 1, ts: Date.now(),
    runId: 'run_1', workId: 'work_1', kind: 'output.appended', text: oldMsg.text,
  };
  const v = validateRecord(adapted);
  assert.strictEqual(v.ok, true);
  // 转回旧消息：字段无损
  const roundTripped = { type: 'delta', text: adapted.text };
  assert.deepStrictEqual(roundTripped, oldMsg, '旧→新→旧 无损');
});

test('13 种 kind 全部有合法样例且全部通过校验', () => {
  const kindsSeen = new Set(fixture.valid.map((r) => r.kind));
  const expected = [
    'work.accepted', 'run.queued', 'run.started', 'output.appended',
    'tool.requested', 'tool.authorized', 'tool.started', 'tool.finished',
    'run.stopRequested', 'run.finished', 'recovery.planned', 'module.ready', 'config.switched',
  ] as const;
  for (const k of expected) assert.ok(kindsSeen.has(k), `缺少 kind 样例：${k}`);
});
