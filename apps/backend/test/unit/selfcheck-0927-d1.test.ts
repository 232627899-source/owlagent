/**
 * 9/27 自检提示词第二版·深挖（会话日志 / 运行日志挖出来的，后端侧）：
 *  ① 快通道：带英文品牌名的设计请求（一串字母算一个字）、「设计出来 / 设计成」走完整功能；闲聊照旧快；一长串字母不回溯爆炸；
 *  ② 内存峰值回顾报真实最高值（原先是「新高台阶」，一半写着「堆最高 0MB」）；
 *  ③ 微信主动推送没发成按真实原因说（网络 / 登录失效 / 防打扰窗口 / 其他），不再一律说成防打扰；
 *  ④ 提醒推送：一条提醒只打一行日志，每条通道没成的原因都在那一行里（原先每条通道一行、再加一行排队）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyFastLane } from '../../src/chat/fastlane.js';
import { foldPeak, memoryHighWater, __resetMonitorStateForTest } from '../../src/core/memory-monitor.js';
import { wechatPushFailText, wechatSendFailKind } from '../../src/channels/wechat-gateway.js';
import * as alerts from '../../src/core/alerts.js';

test('① 快通道：英文品牌名的设计请求与「设计出来」走完整功能；闲聊照旧；长串字母不卡', () => {
  const full = (text: string) => !classifyFastLane({ text } as Parameters<typeof classifyFastLane>[0]);
  assert.ok(full('帮我设计一张owlagent的品牌海报'));
  assert.ok(full('将猫头鹰单独设计出来'));
  assert.ok(full('帮我设计一张品牌海报'), '原有的照旧');
  assert.ok(!full('你好'));
  assert.ok(!full('这张海报好看吗'), '纯讨论没有产出动词：照旧快通道');
  const t0 = Date.now();
  classifyFastLane({ text: '做' + 'a'.repeat(50_000) + 'x' } as Parameters<typeof classifyFastLane>[0]);
  assert.ok(Date.now() - t0 < 500, '一长串字母：英文串整段一口吃，不回溯爆炸');
});

test('② 内存峰值：每次采样都算，不按台阶', () => {
  let p = { rssMB: 0, heapMB: 0 };
  for (const s of [{ rssMB: 700, heapUsedMB: 105 }, { rssMB: 873, heapUsedMB: 270 }, { rssMB: 786, heapUsedMB: 120 }]) p = foldPeak(p, s);
  assert.deepEqual(p, { rssMB: 873, heapMB: 270 }, '堆 105→270MB 从没比上次高出 128MB，也照样记到 270');
  __resetMonitorStateForTest();
  assert.deepEqual(memoryHighWater(), { rssMB: 0, heapMB: 0 });
});

test('③ 微信主动推送没发成：按真实原因说', () => {
  assert.equal(wechatSendFailKind(-2, undefined, false), 'window');
  assert.equal(wechatSendFailKind(undefined, -14, false), 'auth', '会话过期（-14）＝登录失效');
  assert.equal(wechatSendFailKind(-1, 5, true), 'auth');
  assert.equal(wechatSendFailKind(-1, 5, false), 'other');
  assert.match(wechatPushFailText('network'), /连不上微信的服务器（网络问题，不是登录失效）/);
  assert.match(wechatPushFailText('auth'), /重新扫码登录/);
  assert.ok(!/防打扰/.test(wechatPushFailText('network')) && !/防打扰/.test(wechatPushFailText('auth')), '网络 / 登录失效不再说成防打扰');
  assert.match(wechatPushFailText('window'), /防打扰/);
  for (const k of ['network', 'auth', 'other', 'window'] as const) assert.match(wechatPushFailText(k), /结果已存网页端「定时任务」/);
});

test('④ 提醒推送：一条提醒一行日志，每条通道没成的原因都在里面', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-alert-merge-'));
  const got: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]): boolean => {
    const s = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (s.includes('(alerts)')) {
      got.push(s);
      return true;
    }
    return orig(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    alerts.initAlerts(dir);
    const queued: string[] = [];
    alerts.setAlertSink({
      channels: [
        { name: '甲通道', platform: 'a', push: async () => ({ ok: false, error: '还没有会话' }) },
        { name: '乙通道', platform: 'b', push: async () => ({ ok: false, error: '断线了' }) },
      ],
      queue: (_u, platform) => queued.push(platform),
      inbox: () => {},
      admin: () => 'admin',
    });
    alerts.raise('merge-test', 'warn', '测试提醒一条');
    await new Promise((r) => setTimeout(r, 50));
    const lines = got.filter((l) => l.includes('merge-test'));
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.ok(lines[0].includes('甲通道：还没有会话') && lines[0].includes('乙通道：断线了'), lines[0]);
    assert.ok(!got.some((l) => l.includes('换下一条通道')), '不再每条通道一行');
    assert.deepEqual(queued, ['a'], '只对首选通道排一次队（照旧）');
  } finally {
    process.stderr.write = orig as typeof process.stderr.write;
    alerts._resetAlertsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
