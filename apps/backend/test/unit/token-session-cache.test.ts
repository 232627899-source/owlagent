/* 2026-10-18 审查（P1-4）：attachAuth 每个请求都 verifySession，原先每请求一次同步 open＋read＋JSON.parse。
   现在按 mtime＋size 缓存。本闸钉三件事：本进程签发/撤销立刻生效、**别的进程写盘后立刻可见**（缓存必须失效）、
   过期会话照旧拒绝——缓存绝不把失效的会话复活。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TokenStore } from '../../src/auth/tokens.js';

function withStore(fn: (dir: string, store: TokenStore) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-token-cache-'));
  try {
    fn(dir, new TokenStore(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('本进程签发/撤销立刻生效（写盘后缓存同步刷新）', () => {
  withStore((_dir, store) => {
    const tok = store.issueSession('alice');
    assert.equal(store.verifySession(tok), 'alice');
    assert.equal(store.verifySession(tok), 'alice', '连续两次（第二次走缓存）仍认');
    store.revokeSession(tok);
    assert.equal(store.verifySession(tok), null, '撤销后必须当场失效，缓存不许复活');
  });
});

test('别的进程写盘后立刻可见（mtime/size 变了就重读）', () => {
  withStore((_dir, store) => {
    const mine = store.issueSession('alice');
    assert.equal(store.verifySession(mine), 'alice');
    const other = new TokenStore(_dir);
    const bobs = other.issueSession('bob');
    assert.equal(store.verifySession(bobs), 'bob', '外部新增的会话必须立刻认（否则多进程/测试场景会串）');
    assert.equal(store.verifySession(mine), 'alice');
  });
});

test('过期会话照旧拒绝（缓存不复活过期令牌）', () => {
  withStore((dir, store) => {
    const tok = store.issueSession('alice');
    assert.equal(store.verifySession(tok), 'alice');
    // 直接把盘上的到期时间改成过去（模拟 7 天后），再让 store 重读
    const file = path.join(dir, 'sessions.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { sessions: Array<{ expiresAt: number }> };
    for (const s of data.sessions) s.expiresAt = Date.now() - 1000;
    fs.writeFileSync(file, JSON.stringify(data), 'utf8');
    assert.equal(store.verifySession(tok), null, '过期的必须拒绝');
  });
});
