/* 2026-10-21：云端一键盘点（scripts/support-bundle.mjs）——抹密钥、取尾部、整份装配都得真跑。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redact, tailLines, buildSupportReport, countContinuationMarks, watchdogTaskState, guardianLines } from '../../../../scripts/support-bundle.mjs';

test('脱敏：常见的密钥/令牌/签名写法一律抹掉，普通文字不受影响', () => {
  const raw = [
    '调用失败 key=sk-abcdef1234567890 请检查',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6',
    '{"token":"3f9a8b7c6d5e4f3a2b1c","model":"tt-6-astra"}',
    'password: hunter2',
    '正常一行：用户 示例甲 停止了生成作业',
  ].join('\n');
  const out = redact(raw);
  assert.ok(!out.includes('sk-abcdef1234567890'), 'sk- 密钥抹掉');
  assert.ok(!out.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6'), 'Bearer 令牌抹掉');
  assert.ok(!out.includes('3f9a8b7c6d5e4f3a2b1c'), 'JSON 里的 token 抹掉');
  assert.ok(!out.includes('hunter2'), '密码抹掉');
  assert.ok(out.includes('tt-6-astra'), '模型名这类非密钥字段照留（排障要用）');
  assert.ok(out.includes('用户 *** 停止了生成作业'), '保留排障动作，遮盖使用者姓名');
});

test('尾部读取：文件不存在 → 空串；行数够就取最后 n 行', () => {
  assert.equal(tailLines(path.join(os.tmpdir(), 'definitely-not-here-' + Date.now() + '.log'), 5), '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-support-'));
  try {
    const f = path.join(dir, 'a.log');
    fs.writeFileSync(f, ['1', '2', '3', '4', '5'].join('\n') + '\n', 'utf8');
    assert.equal(tailLines(f, 2), '4\n5');
    assert.equal(tailLines(f, 99), '1\n2\n3\n4\n5');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('盘点默认保留版本、退出码、健康和监督器摘要，隐藏数据目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-support-full-'));
  try {
    fs.mkdirSync(path.join(root, 'diagnostics'), { recursive: true });
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'diagnostics', 'last-exit.json'), JSON.stringify({ code: 3221226505, at: 1, ranSec: 60 }), 'utf8');
    fs.writeFileSync(path.join(root, 'diagnostics', 'health-history.ndjson'), '{"rssMB":878,"vec":"model"}\n', 'utf8');
    fs.writeFileSync(path.join(root, 'logs', 'supervisor.log'), '--- supervisor start\n--- supervisor os-exit code=3221226505\n', 'utf8');
    fs.writeFileSync(path.join(root, 'logs', 'app-2026-10-20.log'), 'x token=abc123secret\n', 'utf8');
    const text = buildSupportReport({ appDataRoot: root, version: '0.1.0', now: new Date(Date.parse('2026-10-21T12:00:00Z')) });
    assert.ok(text.includes('0.1.0'), '版本在位');
    assert.ok(!text.includes(root), '完整目录不进入报告');
    assert.ok(text.includes('3221226505'), '上次退出码在位（这是排障的关键数字）');
    assert.ok(text.includes('health-history') || text.includes('rssMB'), '健康快照在位');
    assert.ok(text.includes('supervisor os-exit'), '监督器日志在位');
    assert.ok(!text.includes('abc123secret'), '日志里的令牌也被抹掉');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('默认报告只允许已知字段，日志和异常快照里的任意文字不会复制到报告', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-support-check-'));
  try {
    const diagnostic = path.join(root, 'diagnostics');
    const logs = path.join(root, 'logs');
    fs.mkdirSync(diagnostic);
    fs.mkdirSync(logs);
    const marker = 'PRIVATE-SAMPLE-CONTENT';
    const payload = JSON.stringify({ note: marker, nested: { info: marker }, code: 42, ranSec: 123, signal: marker });
    fs.writeFileSync(path.join(diagnostic, 'last-exit.json'), payload);
    fs.writeFileSync(path.join(diagnostic, 'health-history.ndjson'), [JSON.stringify({ rssMB: 445, vec: marker, jobs: 2, at: marker }), 'garbage', payload].join('\n'));
    for (const name of ['supervisor.log', 'launcher.log', 'backend-boot.out', 'app-2026-11-30.log']) {
      fs.writeFileSync(path.join(logs, name), '系统自动续跑 ' + marker + ' user@example.invalid\n用户 sample 停止了生成作业\n');
    }
    const text = buildSupportReport({ appDataRoot: root, version: '1.2.3' });
    for (const phrase of [marker, root, 'user@example.invalid', '用户 sample']) assert.equal(text.includes(phrase), false);
    assert.match(text, /445/);
    assert.match(text, /42/);
    assert.match(text, /系统自动续跑 1 次/);
    assert.match(text, /用户主动停止 1 次/);
    assert.match(text, /摘要/);
    assert.match(buildSupportReport({ appDataRoot: root, includeLogs: true }), /分享前/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('显式附日志时遮盖个人目录、邮箱、请求头、转义字段和多行密钥', () => {
  const input = [
    'C:\\Users\\AccountSample\\Documents\\PrivateProject\\file.txt',
    'error /Users/AccountSample/secret /home/AccountSample/secret',
    'user@example.invalid',
    'authorization: Basic c2FtcGxlLWZvci10ZXN0',
    'Set-Cookie: sid=first-hidden; csrf=second-hidden; HttpOnly',
    'Cookie: a=third-hidden; b=fourth-hidden',
    '{"access_token":"fragment-hidden\\"more-hidden","model":"local-demo"}',
    'https://example.invalid/result?key=url-hidden&value=also-hidden',
    '-----BEGIN PRIVATE KEY-----', 'never-share-this', '-----END PRIVATE KEY-----',
    '联系电话 13800000000',
  ].join('\n');
  const clean = redact(input);
  assert.doesNotMatch(clean, /AccountSample|PrivateProject|user@example|c2FtcGxl|hidden|never-share-this|13800000000/);
  assert.match(clean, /local-demo/);
});

test('读取超大日志只读末尾，不返回半行，零行或负数无输出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-support-big-'));
  try {
    const file = path.join(dir, 'large.log');
    fs.writeFileSync(file, 'x'.repeat(5 * 1024 * 1024) + '\n最后两行\r\n完整\n');
    assert.equal(tailLines(file, 30), '最后两行\n完整');
    assert.equal(tailLines(file, 0), '');
    assert.equal(tailLines(file, -1), '');
    assert.equal(tailLines(file, Number.NaN), '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('连续运行盘点命令各自保存，帮助和错误参数不生成文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-support-command-'));
  try {
    const script = fileURLToPath(new URL('../../../../scripts/support-bundle.mjs', import.meta.url));
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, OWLAGENT_APP_DATA: root }, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    assert.equal(run('--help').status, 0);
    assert.notEqual(run('--not-a-mode').status, 0);
    assert.deepEqual(fs.readdirSync(root), []);
    for (let i = 0; i < 2; i++) {
      const result = run();
      assert.equal(result.status, 0);
      assert.match(result.stdout, /分享前/);
      assert.doesNotMatch(result.stdout, /可直接发/);
    }
    const dir = path.join(root, 'diagnostics');
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 2);
    for (const name of files) {
      assert.match(name, /^support-[0-9-]+\.txt$/);
      // Exercise the same bounded reader used for diagnostic attachments on the generated report.
      const report = tailLines(path.join(dir, name), 1000);
      assert.match(report, /运行摘要。已省略个人目录和原始日志/);
      assert.equal(report.includes(root), false, '报告不得泄露用户选择的数据目录');
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, name)).mode & 0o077, 0);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('续跑痕迹计数：系统续跑/通道续跑/崩后重开/用户停止各数各的（排障第一眼要的四个数）', () => {
  const log = [
    '[INFO] (chat-jobs) ↻ 系统自动续跑 1/3（对话 c1）',
    '[INFO] (chat-jobs) ↻ 系统自动续跑 2/3（对话 c1）',
    '[INFO] (channels) 通道侧续跑：计划还有 2 步没做完，整轮再跑一次（会话 u1）',
    '[INFO] (chat-jobs) 对话作业 j1 引擎异常退出 —— 已自动重开接着做',
    '[INFO] (chat-jobs) 用户 示例甲 停止了生成作业 06a5c16c',
    '[INFO] (chat-jobs) 用户 示例甲 停止了生成作业 06a5c16d',
    '[INFO] (chat-jobs) 用户 示例甲 停止了生成作业 06a5c16e',
  ].join(String.fromCharCode(10));
  assert.deepEqual(countContinuationMarks(log), { autoContinue: 2, channelContinue: 1, userStopped: 3, crashResumed: 1 });
  assert.deepEqual(countContinuationMarks(''), { autoContinue: 0, channelContinue: 0, userStopped: 0, crashResumed: 0 });
});

test('看护计划任务状态：查得到＝registered，查不到＝missing，非 Windows＝unknown（只查不注册）', () => {
  assert.equal(watchdogTaskState(() => undefined), 'registered');
  assert.equal(watchdogTaskState(() => { throw new Error('no such task'); }), 'missing');
});

test('看护链状态：谁活着、心跳多久没跳、没锁文件都写清楚（nanny 用 at，supervisor 用 heartbeatAt）', () => {
  const now = Date.parse('2026-10-21T20:00:00Z');
  const alive = (pid: number): boolean => pid === 100;
  const lines = guardianLines({ pid: 100, heartbeatAt: now - 4000 }, { pid: 200, at: now - 65000 }, now, alive);
  assert.match(lines[0], /监督器 supervisor：pid=100 活着 · 心跳 4 秒前/);
  assert.match(lines[1], /看护的看护 nanny：pid=200 已不在 · 心跳 65 秒前/);
  const none = guardianLines(null, undefined, now, alive);
  assert.match(none[0], /没有锁文件/);
  assert.match(none[1], /没有锁文件/);
});
