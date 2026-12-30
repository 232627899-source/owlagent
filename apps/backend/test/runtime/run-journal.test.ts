// RWR-R08 · RunJournal 运行日志：追加式·去重·校验和·损坏尾部隔离·完整前缀可读。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunJournal } from '../../src/runtime/run-journal.js';

function tmpJournal(runId = 'run-test', workId = 'work-test'): { j: RunJournal; dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-r08j-'));
  const j = new RunJournal(runId, workId, dir);
  return { j, dir, file: path.join(dir, 'run-journals', `${runId}.ndjson`) };
}

test('正常追加：started→tool.requested→tool.finished→output.appended→finished（序号连续·校验和过）', () => {
  const { j } = tmpJournal();
  const r1 = j.append('run.started', { model: 'doubao-seed-2-5' });
  const r2 = j.append('tool.requested', { callId: 'c1', tool: 'make_document' });
  const r3 = j.append('tool.finished', { callId: 'c1', outcome: { summary: '文档已出' } });
  const r4 = j.append('output.appended', { text: '报告已生成。' });
  const r5 = j.append('run.finished', { status: 'succeeded' });
  assert.deepStrictEqual([r1.ordinal, r2.ordinal, r3.ordinal, r4.ordinal, r5.ordinal], [1, 2, 3, 4, 5]);
  const events = j.readPrefix();
  assert.strictEqual(events.length, 5);
  assert.strictEqual(events[0].kind, 'run.started');
  assert.strictEqual(events[4].kind, 'run.finished');
});

test('recordId 去重：同 recordId 再追加 → 幂等跳过（不报错·不追加·序号不进）', () => {
  const { j } = tmpJournal();
  const r1 = j.append('run.started', { model: 'm1' });
  const before = j.currentOrdinal;
  // 用与第一条相同的 recordId 重放（recordId 由 append 生成；重放 = 传同 ordinal 的同 recordId）
  const dup = j.append('run.started', { model: 'm1', recordId: `run_run-test_1` } as never);
  assert.strictEqual(dup.appended, false, '幂等跳过（不追加）');
  assert.strictEqual(j.currentOrdinal, before, '序号不进');
});

test('R07 合同校验：缺 callId 的 tool.requested / 缺 model 的 run.started → 拒绝', () => {
  const { j } = tmpJournal();
  assert.throws(() => j.append('run.started'), /model/);
  assert.throws(() => j.append('tool.requested', { tool: 't' } as never), /callId/);
  assert.strictEqual(j.currentOrdinal, 0, '拒绝后序号不动');
});

test('日志末尾截断（半写崩溃）：完整前缀可读·损坏尾部被隔离到 .tail-damaged', () => {
  const { j, dir, file } = tmpJournal();
  try {
    j.append('run.started', { model: 'm' });
    j.append('tool.requested', { callId: 'c1', tool: 't' });
    j.append('tool.finished', { callId: 'c1', outcome: { summary: 'ok' } });
    // 模拟末尾半写：截掉最后一行的后半截
    const raw = fs.readFileSync(file, 'utf-8');
    const lines = raw.split('\n').filter((l) => l.trim());
    fs.writeFileSync(file, lines.slice(0, 2).join('\n') + '\n' + lines[2].slice(0, 20)); // 第 3 条腰斩
    // 重启（新实例）→ 完整前缀（前 2 条）可读
    const j2 = new RunJournal('run-test', 'work-test', dir);
    const events = j2.readPrefix();
    assert.strictEqual(events.length, 2, '完整前缀 2 条可读（第 3 条腰斩被隔离）');
    assert.strictEqual(events[1].kind, 'tool.requested');
    // 损坏尾部快照存在
    const tailFiles = fs.readdirSync(path.join(dir, 'run-journals')).filter((f) => f.includes('.tail-damaged-'));
    assert.ok(tailFiles.length >= 1, '损坏尾部已快照隔离');
    // 追加仍可继续（从 ordinal=2 之后），且重写后的主文件可被 readPrefix 与再次重启完整读出第 3 条
    const r = j2.append('run.finished', { status: 'succeeded' });
    assert.strictEqual(r.ordinal, 3, '从隔离尾部后继续追加');
    const afterAppend = j2.readPrefix();
    assert.strictEqual(afterAppend.length, 3, '损坏行已在原文件重写截除，新追加的第 3 条可读');
    assert.strictEqual(afterAppend[2].kind, 'run.finished');
    const j3 = new RunJournal('run-test', 'work-test', dir);
    assert.strictEqual(j3.readPrefix().length, 3, '再次重启后三条记录全部完好');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('跨重启连续追加：关闭再打开，序号从上次末尾继续', () => {
  const { j, dir } = tmpJournal();
  try {
    j.append('run.started', { model: 'm' });
    j.append('run.finished', { status: 'ok' });
    const j2 = new RunJournal('run-test', 'work-test', dir); // 「重启」
    const r = j2.append('module.ready', { moduleId: 'mod_1' });
    assert.strictEqual(r.ordinal, 3, '重启后从 ordinal=3 继续（不重不跳）');
    assert.strictEqual(j2.readPrefix().length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
