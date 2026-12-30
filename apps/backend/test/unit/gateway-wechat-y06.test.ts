// Y-06（2026-09-12 审查发现）微信「假绿」机制链三环修复闸：
//   ② 心跳更新挪到「返回码真成功」之后（原先在 ret 检查前就刷——鉴权死的空轮询也把心跳刷锃亮）；
//   ③ token 疑似失效接系统告警总线（原先只写日志，用户收不到任何「该重新扫码了」）；
//   恢复（ret=0 真成功一轮）时把告警收掉。
// 源级闸的正当理由：runLoop 要起真微信长轮询才行为得起来（隔离壳不值）；钉的是「代码形态」这两处接线。
// 行为侧另有 gateways-status.test.ts 的 Y-06① 降档判定真跑。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../src/channels/wechat-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('Y-06②：心跳刷新必须在 ret≠0 检查之后（鉴权死的空轮询绝不许再刷心跳）', () => {
  const hbIdx = src.indexOf('ctx.lastHeartbeat = Date.now(); // 一轮**真成功**');
  assert.ok(hbIdx > 0, 'runLoop 里必须有「真成功才刷心跳」那行（带 ★Y-06② 注记的那笔）');
  const retIdx = src.indexOf("if (resp && typeof resp.ret === 'number' && resp.ret !== 0)");
  assert.ok(retIdx > 0 && retIdx < hbIdx, 'ret≠0 检查必须先于心悸刷新——鉴权死的空轮询走到 continue、够不着心跳那行');
});

test('Y-06③：token 疑似失效接告警总线（raise + 恢复 clear），不再只写日志', () => {
  assert.ok(src.includes("import * as alerts from '../core/alerts.js'"), '必须引入告警总线');
  const raiseIdx = src.indexOf("alerts.raise(");
  assert.ok(raiseIdx > 0, 'token 失效处必须 alerts.raise');
  assert.ok(src.includes("fp: 'token-dead'"), '告警必须带固定指纹（同一事态不重复推）');
  const clearIdx = src.indexOf('alerts.clear(tokenAlertKey)');
  assert.ok(clearIdx > raiseIdx, '恢复（真成功一轮）后必须把告警收掉——clear 在 raise 之后');
});

test('Y-06③：告警钥匙按「用户+通道」区分（多通道不互相误清）', () => {
  assert.ok(src.includes('wechat:token:${username}:${channelId.slice(0, 8)}'), '告警 key 必须含用户名与通道前缀');
});
