/* 2026-10-21：启动时恢复出「被打断」的作业，要把这件事报上去（否则用户只看到半截回复）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';
import { writeJobFile } from '../regression-helpers.js';

test('盘上有被中断的作业 → restoreReport 报出条数（bootstrap 据此发告警）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-restore-report-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  try {
    const dir = path.join(tmp, 'chat-jobs');
    fs.mkdirSync(dir, { recursive: true });
    // 没有 end 事件＝上次运行被打断
    writeJobFile(dir, 'job-restore-1', { username: 'u', workspaceKey: 'u', convId: 'c-restore', kind: 'chat', startedAt: Date.now() }, [
      { type: 'delta', text: '半截回复' },
    ]);
    const mgr = new ChatJobManager(new MemoryStore(tmp));
    assert.ok(mgr.restoreReport, '应有恢复战果');
    assert.equal(mgr.restoreReport?.interrupted, 1, '应报 1 条被打断');
    assert.equal(mgr.restoreReport?.restored, 1);
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});