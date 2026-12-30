// Y-02（2026-09-11 审查发现）：网关面板「最近心跳」在钉钉/飞书身上名不副实的修复闸。
// 修法：钉钉任何一帧都刷心跳（不只 ping 帧）+ 面板文案改「最近动静」并说破各平台节奏不同。
// 源级闸的正当理由：onFrame 要起真 WebSocket 才行为得起来，隔离壳不值；钉的是「代码形态」这一处接线。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

test('Y-02：钉钉任何一帧都刷 lastHeartbeat（不只 ping）', () => {
  const src = readFileSync(new URL('../../src/channels/dingtalk-gateway.ts', import.meta.url), 'utf8');
  const onFrameIdx = src.indexOf('private onFrame(');
  assert.ok(onFrameIdx > 0, 'onFrame 必须在');
  const pingIdx = src.indexOf('if (isPing(frame))', onFrameIdx);
  assert.ok(pingIdx > onFrameIdx, 'ping 分支必须在 onFrame 里');
  const between = src.slice(onFrameIdx, pingIdx);
  assert.ok(/ctx\.lastHeartbeat\s*=\s*Date\.now\(\)/.test(between), 'ping 判定之前必须先刷心跳（任何帧都是活着的证据）');
});

test('Y-02：面板文案说破口径（「最近动静」+ 节奏说明），不再笼统叫「心跳」', () => {
  const src = readFileSync(new URL('../../../frontend/src/components/GatewaysPanel.vue', import.meta.url), 'utf8');
  assert.ok(src.includes('最近动静'), '面板必须改叫「最近动静」');
  assert.ok(src.includes('节奏不同') || src.includes('节奏各平台不同'), '必须写明各平台心跳节奏不同');
  assert.ok(!/·\s*最近心跳/.test(src), '旧的「最近心跳」标签必须撤掉');
});
