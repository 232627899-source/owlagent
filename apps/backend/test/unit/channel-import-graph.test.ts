/**
 * 门禁：外部通道模块图无循环互引（2026-08-30 断环收口）。
 * 此前两对文件互相 import（ESM 靠延迟绑定侥幸能跑，但加载顺序一变就是经典的 undefined 陷阱）：
 * ①gateway-reply ↔ wechat-gateway（引擎对话驱动族 build*Gen/EngineChatResult/runEngineChat 拆到 engine-chat.ts 断环）；
 * ②wechat-gateway ↔ wechat-media（iLink 协议常量 ILINK_BASE 归位 wechat-text.ts 断环）。
 * 本门禁源码扫描钉死：谁把 import 加回去，测试当场红。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('断环①：gateway-reply 不再 import wechat-gateway（引擎对话驱动族已拆 engine-chat.ts 单源）', () => {
  const src = read('../../src/channels/gateway-reply.ts');
  assert.ok(!/from\s+'\.\.\/|from\s+'\.\/wechat-gateway\.js'/.test(src) ? true : !src.includes("'./wechat-gateway.js'"), 'gateway-reply 不得引 wechat-gateway（要引擎驱动 → ./engine-chat.js；要纯函数 → ./wechat-text.js；要回退链 → ../core/engine-run.js）');
  assert.ok(src.includes("from './engine-chat.js'"), '引擎对话驱动族从 ./engine-chat.js 引（断环后的正路）');
});

test('断环②：wechat-media 不再 import wechat-gateway（iLink 协议族已归 wechat-text.ts）', () => {
  const src = read('../../src/channels/wechat-media.ts');
  assert.ok(!src.includes("'./wechat-gateway.js'"), 'wechat-media 不得引 wechat-gateway（协议常量/协议头 → ./wechat-text.js）');
});

test('兼容面：wechat-gateway 仍原样再导出引擎驱动族与协议常量（既有消费方 import 路径零变化）', () => {
  const src = read('../../src/channels/wechat-gateway.ts');
  assert.ok(/export\s*\{[^}]*runEngineChat[^}]*\}\s*from\s*'\.\/engine-chat\.js'/.test(src), '再导出 runEngineChat（含 build*Gen/EngineChatResult）自 engine-chat.js');
  assert.ok(/export\s*\{[^}]*ILINK_BASE[^}]*\}\s*from\s*'\.\/wechat-text\.js'/.test(src), '再导出 ILINK_BASE 自 wechat-text.js');
});
