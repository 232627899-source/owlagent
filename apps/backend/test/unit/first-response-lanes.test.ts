// 首响计时看得出慢在哪（2026-09-27 两份自检：日志只有「装配 5024ms」一个总数，看不出卡在哪一路、用的哪个模型；
//   先调工具再出字的一轮，首事件要等到第一个字才算，被记成好几分钟）。钉死：
//   ① 模型开始调工具（tool 事件·界面上工具卡片已出来）就算首事件；壳事件照旧不算；
//   ② 日志行尾写明装配里各路的耗时（慢的在前）和这一轮的首选模型；原有「装配 · 起作业 · 首事件 · 合计」那段一字不变；
//   ③ 没给各路耗时 / 模型时一个字不多（老调用逐字节不变）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { isEngineFirstEvent, makeFirstResponseTimer } from '../../src/chat/first-response.js';

test('模型开始调工具就算首事件；壳事件照旧不算', () => {
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'tool', name: 'read_file', args: '{}' })), true);
  assert.equal(isEngineFirstEvent(`data: ${JSON.stringify({ type: 'tool', name: 'web_search' })}\n\n`), true);
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'skills', applied: [] })), false);
  assert.equal(isEngineFirstEvent(JSON.stringify({ type: 'status', text: '正在联网' })), false);
});

function run(extra: { lanes?: Record<string, number>; model?: string }): string {
  const lines: string[] = [];
  const timer = makeFirstResponseTimer({ t0: Date.now() - 50, tAssemble: Date.now() - 40, fastLane: false, log: { info: (s) => lines.push(s) }, ...extra });
  timer.markJobStarted();
  const res: Parameters<typeof timer.wrap>[0] = { write: () => true };
  timer.wrap(res);
  res.write(`data: ${JSON.stringify({ type: 'tool', name: 'read_file' })}\n\n`);
  assert.equal(lines.length, 1);
  return lines[0];
}

test('日志行尾写明装配里各路耗时（慢的在前）与模型；原有那段格式不变', () => {
  const line = run({ lanes: { mem: 41, skills: 5003, kb: 212, memSrc: 38 }, model: 'op-5' });
  assert.match(line, /首响计时（完整通道）：装配 \d+ms · 起作业 \d+ms · 首事件 \d+ms（spawn\+模型连接\+预填充）· 合计 \d+ms/);
  assert.match(line, / · 装配里：技能判定 5003ms \/ 知识库 212ms \/ 记忆 41ms \/ 记忆来源 38ms · 模型 op-5$/);
});

test('没给各路耗时和模型时一个字不多', () => {
  const line = run({});
  assert.doesNotMatch(line, /装配里|模型 /);
  assert.match(line, /合计 \d+ms$/);
});
