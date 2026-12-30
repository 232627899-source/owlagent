/* 孤儿会话日志清理的判定（2026-10-20）：只认「对话已不存在 + 够老」，现存对话的日志一份不动。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { planOrphanJournalPrune } from '../../src/chat/journal-prune.js';

const DAY = 24 * 3600 * 1000;

test('只挑「对话已删且够老」的 .ndjson；现存对话与非 ndjson 一律不动', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-jp-'));
  try {
    const now = Date.UTC(2026, 9, 20);
    const mk = (name: string, ageDays: number) => {
      const p = path.join(dir, name);
      writeFileSync(p, 'x'.repeat(10), 'utf8');
      const t = (now - ageDays * DAY) / 1000;
      utimesSync(p, t, t);
    };
    mk('live-1.ndjson', 30);      // 现存对话：再老也不清
    mk('gone-old.ndjson', 30);    // 已删 + 够老：清
    mk('gone-new.ndjson', 1);     // 已删但太新：留（还在排查期）
    mk('note.txt', 30);           // 非 ndjson：不碰
    mkdirSync(path.join(dir, 'sub.ndjson'), { recursive: true }); // 同名目录：不碰
    const plan = planOrphanJournalPrune(dir, ['live-1'], { now, minAgeMs: 7 * DAY });
    const names = plan.files.map((f) => path.basename(f));
    assert.deepEqual(names, ['gone-old.ndjson']);
    assert.equal(plan.bytes, 10);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('目录不存在 → 空计划（不抛）', () => {
  const plan = planOrphanJournalPrune(path.join(tmpdir(), 'owl-jp-missing-' + Date.now()), []);
  assert.deepEqual(plan, { files: [], bytes: 0 });
});
