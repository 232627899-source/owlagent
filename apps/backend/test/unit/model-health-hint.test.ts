import test from 'node:test';
import assert from 'node:assert/strict';

import { healthFailHint } from '../../src/models/health.js';

// 巡检失败提示按原因分开说（2026-09-22）：连不上绝不劝人换密钥——真机上 VPN 把国内模型域名带走、fetch failed，
// 日志却写「密钥失效请轮换 Key」，人就会去白换钥匙。
test('401/403 才劝换密钥；连不上 / 超时 / 5xx 说网络或对方服务侧，并点名代理 / VPN 分流', () => {
  assert.match(healthFailHint(true), /API Key 重新填/); // 措辞与界面一致（9/27：界面没有「轮换」这个按钮）
  assert.doesNotMatch(healthFailHint(false), /API Key|轮换/);
  assert.match(healthFailHint(false), /不是密钥问题/);
  assert.match(healthFailHint(false), /VPN/);
});
