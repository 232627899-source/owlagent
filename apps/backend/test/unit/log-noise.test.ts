/* 日志少噪声、好查（2026-09-26 本机自检 F-19）：
   ① 写盘稍慢的警告，同一个文件默认 30 分钟只记一条（环境变量照旧可调；被压下的次数由下一条如实报出、按天样本一个不少）；
   ② 向量模型的英文报错换成中文人话（原话照附），认不出的原样；同一句警告 10 分钟内只记一条。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { embedErrorCn, shouldWarnOnce } from '../../src/knowledge/embedder.js';
import { persistWarnCooldownMs, PERSIST_WARN_COOLDOWN_DEFAULT_MS } from '../../src/core/persist-timing.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';

test('写盘稍慢的警告：同一文件默认 30 分钟只记一条，环境变量照旧可调', () => {
  const old = process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS;
  delete process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS;
  try {
    assert.equal(PERSIST_WARN_COOLDOWN_DEFAULT_MS, 30 * 60_000);
    assert.equal(persistWarnCooldownMs(), 30 * 60_000);
    process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS = '0';
    assert.equal(persistWarnCooldownMs(), 0, '0＝不冷却、逐次打');
  } finally {
    if (old === undefined) delete process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS;
    else process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS = old;
  }
});

test('向量模型的英文报错换成人话、原话照附；认不出的原样', () => {
  const s = embedErrorCn('远程嵌入失败：The model or endpoint doubao-embedding-vision does not exist or you do not have access to it.', 'doubao-embedding-vision');
  assert.match(s, /向量模型「doubao-embedding-vision」在服务商账号里不存在或没开通/);
  assert.match(s, /原话：远程嵌入失败：The model or endpoint/);
  assert.match(embedErrorCn('远程嵌入失败：Unauthorized', 'm'), /密钥不对或没有权限/);
  assert.match(embedErrorCn('远程嵌入失败：HTTP 401', 'm'), /密钥不对或没有权限/);
  assert.equal(embedErrorCn('远程嵌入失败：HTTP 500', 'm'), '远程嵌入失败：HTTP 500');
  assert.equal(embedErrorCn('远程嵌入失败：HTTP 4011', 'm'), '远程嵌入失败：HTTP 4011', '不是 401 的数字不误判');
});

test('会话日志里的工具结果用详细摘要（前 300 字 + 报错行），没有就用短摘要', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-journal-detail-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp; // 作业持久化与会话日志落临时根（绝不碰真实数据根）
  try {
    const mgr = new ChatJobManager(new MemoryStore(tmp));
    const got: Array<{ kind: string; summary: string }> = [];
    mgr.journalWrite = (_job: ChatJob, kind: string, _source: string, data: unknown): void => {
      got.push({ kind, summary: String((data as { summary?: unknown }).summary ?? '') });
    }; // 接住「写进会话日志」这一步，看写进去的是哪份摘要
    const job = { id: 'j1', username: 'u', workspaceKey: 'u', convId: 'conv-jd', lines: [], subs: new Set(), done: false } as Partial<ChatJob> as ChatJob;
    mgr['journalAppend'](job, JSON.stringify({ type: 'tool_result', name: 'read_file', summary: '短摘要…', detail: '前 300 字……\nValueError: 表格第 5 行格式不对' }));
    mgr['journalAppend'](job, JSON.stringify({ type: 'tool_result', name: 'list_dir', summary: '只有短摘要' }));
    const tr = got.filter((l) => l.kind === 'tool_result');
    assert.equal(tr.length, 2);
    assert.match(tr[0].summary, /ValueError: 表格第 5 行格式不对/);
    assert.equal(tr[1].summary, '只有短摘要');
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('同一句警告 10 分钟内只记一条，过了再记；不同的话各记各的', () => {
  const now = Date.now();
  const msg = '云端嵌入源不可用：测试专用 ' + now;
  assert.equal(shouldWarnOnce(msg, now), true);
  assert.equal(shouldWarnOnce(msg, now + 1000), false, '同一秒并发的几路不刷成好几行');
  assert.equal(shouldWarnOnce(msg + '·另一个原因', now + 1000), true);
  assert.equal(shouldWarnOnce(msg, now + 10 * 60_000 + 1), true, '过了 10 分钟再记');
});
