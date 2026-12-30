// RPA 运行结果通知（2026-08-18）：失败必发 / 成功按勾 / 发送失败绝不伤运行 / 设置存取与非法渠道回退。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_NOTIFY_SETTINGS, NOTIFY_CHANNELS, loadNotifySettings, saveNotifySettings,
  shouldNotifyRpaRun, buildRpaNotifyText, maybeNotifyRpaRun,
} from '../../src/rpa/notify.js';

const ON = { enabled: true, channel: '飞书' as const, onSuccess: false };
const ON_OK = { ...ON, onSuccess: true };

test('默认设置：关·无渠道·成功不通知（安静极简·绝不骚扰）', () => {
  assert.deepEqual(DEFAULT_NOTIFY_SETTINGS, { enabled: false, channel: '', onSuccess: false });
  assert.equal(shouldNotifyRpaRun(DEFAULT_NOTIFY_SETTINGS, 'failed'), false);
  assert.equal(shouldNotifyRpaRun(DEFAULT_NOTIFY_SETTINGS, 'succeeded'), false);
});

test('该不该发：失败必发·被停也发·成功只按勾·paused 中间态绝不发', () => {
  assert.equal(shouldNotifyRpaRun(ON, 'failed'), true);
  assert.equal(shouldNotifyRpaRun(ON, 'stopped'), true);
  assert.equal(shouldNotifyRpaRun(ON, 'succeeded'), false);
  assert.equal(shouldNotifyRpaRun(ON_OK, 'succeeded'), true);
  assert.equal(shouldNotifyRpaRun(ON_OK, 'paused'), false);
});

test('通知文本：流程名·成/败·步数·耗时·失败在第几步+原因摘要', () => {
  const failRun = {
    status: 'failed', error: '页面没找到按钮',
    started_at: 1_000, finished_at: 4_200,
    steps: [
      { status: 'succeeded', index: 0 },
      { status: 'succeeded', index: 1 },
      { status: 'failed', index: 2, detail: '定位不到「提交」按钮：候选全部失配' },
    ],
  };
  const t = buildRpaNotifyText('日报抓取', failRun);
  assert.ok(t.includes('「日报抓取」'), '带流程名');
  assert.ok(t.includes('运行失败'), '标成败');
  assert.ok(t.includes('3 步'), '带步数');
  assert.ok(t.includes('第 3 步'), '失败步号（index+1）');
  assert.ok(t.includes('提交'), '失败原因摘要');
  assert.ok(t.includes('3.2秒'), '带耗时');
  const okT = buildRpaNotifyText('日报抓取', { status: 'succeeded', started_at: 0, finished_at: 90_000, steps: [{}, {}, {}] });
  assert.ok(okT.includes('运行成功') && okT.includes('1分30秒') && !okT.includes('失败'));
});

test('maybeNotify：失败必发·成功按勾·渠道与文本原样交给投递器', async () => {
  const sent: Array<{ ch: string; text: string; kind?: string; jobName?: string }> = [];
  // T141：RPA 运行通知排队时必须带 kind='notify'（比早报放得久：7 天内说话都还补发得到）+ 流程名（面板/折叠判据用）。
  const deliver = async (ch: string, _u: string, text: string, _p?: unknown, _d?: string, meta?: { kind?: string; jobName?: string }) => {
    sent.push({ ch, text, kind: meta?.kind, jobName: meta?.jobName });
    return { ok: true };
  };
  const failRun = { status: 'failed', steps: [{ status: 'failed', index: 0, detail: '超时' }], started_at: 0, finished_at: 10 };
  let out = await maybeNotifyRpaRun(ON, deliver, 'A', failRun, 'u1');
  assert.equal(out.sent, true); assert.equal(sent.length, 1); assert.equal(sent[0].ch, '飞书');
  assert.ok(sent[0].text.includes('「A」') && sent[0].text.includes('失败'));
  assert.equal(sent[0].kind, 'notify', 'RPA 通知排队必须按 notify 档（TTL 更长）');
  assert.equal(sent[0].jobName, 'A', '带上流程名，补发时看得出是哪条流程的通知');
  // 成功且没勾 → 不发
  out = await maybeNotifyRpaRun(ON, deliver, 'A', { status: 'succeeded', steps: [], started_at: 0, finished_at: 1 }, 'u1');
  assert.equal(out.sent, false); assert.equal(sent.length, 1);
  // 成功且勾了 → 发
  out = await maybeNotifyRpaRun(ON_OK, deliver, 'A', { status: 'succeeded', steps: [], started_at: 0, finished_at: 1 }, 'u1');
  assert.equal(out.sent, true); assert.equal(sent.length, 2);
});

test('发送失败绝不伤运行：投递器返回失败/抛异常都吞成 {sent:false,error}，绝不抛出', async () => {
  const r1 = await maybeNotifyRpaRun(ON, async () => ({ ok: false, error: '飞书通道未连接' }), 'A', { status: 'failed', steps: [] }, 'u');
  assert.equal(r1.sent, false); assert.equal(r1.error, '飞书通道未连接');
  const r2 = await maybeNotifyRpaRun(ON, async () => { throw new Error('网络炸了'); }, 'A', { status: 'failed', steps: [] }, 'u');
  assert.equal(r2.sent, false); assert.ok(r2.error!.includes('网络炸了'));
  const r3 = await maybeNotifyRpaRun(ON, undefined, 'A', { status: 'failed', steps: [] }, 'u'); // 无投递器（旧部署）→ 静默不发不抛
  assert.equal(r3.sent, false);
});

test('设置存取：按工作区隔离·非法渠道回退空·损坏文件当没设置', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpa-notify-'));
  try {
    saveNotifySettings(dir, 'ws1', { enabled: true, channel: '钉钉', onSuccess: true });
    saveNotifySettings(dir, 'ws2', { enabled: false, channel: '', onSuccess: false });
    assert.deepEqual(loadNotifySettings(dir, 'ws1'), { enabled: true, channel: '钉钉', onSuccess: true });
    assert.deepEqual(loadNotifySettings(dir, 'ws2'), DEFAULT_NOTIFY_SETTINGS);
    // 非法渠道（不在四通道名单）落盘时就被拒 → 读回空
    saveNotifySettings(dir, 'ws3', { enabled: true, channel: '短信', onSuccess: false });
    assert.equal(loadNotifySettings(dir, 'ws3').channel, '');
    assert.equal(loadNotifySettings(dir, '没建过').enabled, false);
    assert.ok(NOTIFY_CHANNELS.includes('个人微信') && NOTIFY_CHANNELS.length === 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
