// 工作组房间代次（黑盒报告 BUG-23）：清空后，在飞生成轮的迟到回复绝不复活。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { GroupMessagesStore } from '../../src/groupchat/messages-store.js';

test('房间代次：清空后旧代次写入被拒、新代次照常', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-gc-'));
  try {
    const st = new GroupMessagesStore(dir);
    const msg = (t: string) => ({ id: t, sender: { kind: 'ai' as const, name: 'AI' }, text: t, ts: Date.now() });
    const e0 = st.epochOf('u', 'r1');
    assert.ok(st.append('u', 'r1', msg('第一条'), e0), '当前代次写入正常');
    st.clear('u', 'r1');
    assert.equal(st.epochOf('u', 'r1'), e0 + 1, '清空抬代次');
    assert.strictEqual(st.append('u', 'r1', msg('迟到的旧轮回复'), e0), null, '旧代次迟到写入被拒（不复活孤儿消息）');
    assert.ok(st.append('u', 'r1', msg('新一轮回复'), e0 + 1), '新代次写入正常');
    assert.ok(st.append('u', 'r1', msg('不带代次的调用'), undefined), '不带代次零回归（兼容旧调用方）');
    const list = st.list('u', 'r1');
    assert.deepEqual(list.map((m) => m.text), ['新一轮回复', '不带代次的调用']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
