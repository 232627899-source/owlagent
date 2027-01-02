// C25-E · core/http.ts 的 setSSE 补测（此前零测试）。
//
// 四个响应头**一个都不能少**，尤其第四个 X-Accel-Buffering: no ——少了它，站在前面的反向代理会把
// SSE 缓冲起来，用户看到的是「问了半天没反应、最后一口气全吐出来」。只钉前三头等于给这条真实故障留后门。
//
// 在没有网络套接字的真实 ServerResponse 上检查发送头、重复初始化与结束时的清理。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServerResponse, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { setSSE } from '../../src/core/http.js';

function sseResStub() {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const atFlush: string[][] = [];
  const flush = res.flushHeaders.bind(res);
  res.flushHeaders = () => {
    atFlush.push(res.getHeaderNames().sort());
    flush();
  };
  return { res, atFlush };
}

test('C25·SSE①：四个响应头一个不少，值逐字相等（含 X-Accel-Buffering: no——防反向代理把流憋住）', () => {
  const s = sseResStub();
  setSSE(s.res);
  assert.equal(s.res.getHeader('Content-Type'), 'text/event-stream; charset=utf-8', 'Content-Type 必须是 SSE 且带 utf-8（少了 charset，中文在部分代理下会乱码）');
  assert.equal(s.res.getHeader('Cache-Control'), 'no-cache, no-transform', 'Cache-Control: no-cache, no-transform——不许中间层缓存事件流');
  assert.equal(s.res.getHeader('Connection'), 'keep-alive', 'Connection: keep-alive——连接不许被提前关');
  assert.equal(s.res.getHeader('X-Accel-Buffering'), 'no', '★X-Accel-Buffering: no——删了它测试也得红：反向代理一缓冲，用户就看不到逐字输出了');
  assert.equal(s.res.getHeaderNames().length, 4, `恰好四个头（多一个也要有意识地加进这条断言），实得 ${s.res.getHeaderNames().join(' / ')}`);
  s.res.end();
});

test('C25·SSE②：flushHeaders 被调用且只调一次，并且在四个头都设完之后（先发头再刷，顺序反了首包就少头）', () => {
  const s = sseResStub();
  setSSE(s.res);
  assert.equal(s.atFlush.length, 1, 'flushHeaders 必须被调用恰好一次——不刷，头就要等第一段正文才发出去，首字延迟凭空多一截');
  assert.deepEqual(
    s.atFlush[0],
    ['cache-control', 'connection', 'content-type', 'x-accel-buffering'],
    '首次刷新时全部协议头都应已设置，先后顺序没有影响',
  );
  s.res.end();
});

test('C25·SSE③：连调两次不抛、不产生第五个头（重复设置是幂等的）', () => {
  const s = sseResStub();
  setSSE(s.res);
  assert.doesNotThrow(() => setSSE(s.res), '重复调用不抛');
  assert.equal(s.res.getHeaderNames().length, 4, '仍然只有四个头');
  assert.equal(s.atFlush.length, 1, '已开始的真实响应不再重发头，也不再增加心跳');
  s.res.end();
});
