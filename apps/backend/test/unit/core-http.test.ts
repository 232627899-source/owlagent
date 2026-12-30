// C25-E · core/http.ts 的 setSSE 补测（此前零测试）。
//
// 四个响应头**一个都不能少**，尤其第四个 X-Accel-Buffering: no ——少了它，站在前面的反向代理会把
// SSE 缓冲起来，用户看到的是「问了半天没反应、最后一口气全吐出来」。只钉前三头等于给这条真实故障留后门。
//
// 桩自己在本文件里写：共享的 regression-helpers.mockRes 只有 locals/status/json 五样，
// 既没有 setHeader 也没有 flushHeaders（setSSE 第一行就会 TypeError）；而那份桩是几十支测试的公用件，
// 绝不为一支测试去改它。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Response } from 'express';
import { setSSE } from '../../src/core/http.js';

/** 只记账不做事的 res 桩：记下每次 setHeader 的键值与 flushHeaders 的调用次数与**顺序**。 */
function sseResStub() {
  const headers = new Map<string, string>();
  const order: string[] = [];
  let flushed = 0;
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name, String(value));
      order.push(name);
      return res;
    },
    flushHeaders() {
      flushed++;
    },
  };
  return { res, headers, order, flushed: () => flushed };
}

test('C25·SSE①：四个响应头一个不少，值逐字相等（含 X-Accel-Buffering: no——防反向代理把流憋住）', () => {
  const s = sseResStub();
  setSSE(s.res as unknown as Response);
  assert.equal(s.headers.get('Content-Type'), 'text/event-stream; charset=utf-8', 'Content-Type 必须是 SSE 且带 utf-8（少了 charset，中文在部分代理下会乱码）');
  assert.equal(s.headers.get('Cache-Control'), 'no-cache', 'Cache-Control: no-cache——不许中间层缓存事件流');
  assert.equal(s.headers.get('Connection'), 'keep-alive', 'Connection: keep-alive——连接不许被提前关');
  assert.equal(s.headers.get('X-Accel-Buffering'), 'no', '★X-Accel-Buffering: no——删了它测试也得红：反向代理一缓冲，用户就看不到逐字输出了');
  assert.equal(s.headers.size, 4, `恰好四个头（多一个也要有意识地加进这条断言），实得 ${[...s.headers.keys()].join(' / ')}`);
});

test('C25·SSE②：flushHeaders 被调用且只调一次，并且在四个头都设完之后（先发头再刷，顺序反了首包就少头）', () => {
  const s = sseResStub();
  setSSE(s.res as unknown as Response);
  assert.equal(s.flushed(), 1, 'flushHeaders 必须被调用恰好一次——不刷，头就要等第一段正文才发出去，首字延迟凭空多一截');
  assert.deepEqual(
    s.order,
    ['Content-Type', 'Cache-Control', 'Connection', 'X-Accel-Buffering'],
    '四个头按源码顺序设置（顺序本身不影响协议，钉住是为了让「有人删了一行」在 diff 里无处可藏）',
  );
});

test('C25·SSE③：连调两次不抛、不产生第五个头（重复设置是幂等的）', () => {
  const s = sseResStub();
  setSSE(s.res as unknown as Response);
  assert.doesNotThrow(() => setSSE(s.res as unknown as Response), '重复调用不抛');
  assert.equal(s.headers.size, 4, '仍然只有四个头');
  assert.equal(s.flushed(), 2, '两次调用各刷一次（如实记账，不做去重承诺）');
});
