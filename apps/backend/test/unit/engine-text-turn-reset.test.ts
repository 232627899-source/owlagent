// 共用底座 runEngineChatText 认快通道升级重跑的 turn_reset（2026-09-18·群聊成员回复接快通道）：
//   真引擎 + 本机桩模型——快通道那一轮（请求里没有工具）模型答了半截、以「这条需要完整功能」收尾 → 引擎作废半截、带着工具重跑；
//   两条路（带私有工作区根的一次性 spawn＝群聊成员回复那条 / 常驻工位）交回的正文都只剩重跑后的完整答复，没有前面那句半截话。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runEngineChatText } from '../../src/core/engine-run.js';

// 半截要长过引擎快通道扣住的末尾（约 24 字）——前半截才会真发出来，才考得到「作废」
const HALF = '这个问题牵涉的面比较广，从原理到应用都得讲清楚，我先简单铺垫一下背景再展开。这条需要完整功能';
const FULL = '完整功能的回答：量子计算用量子比特的叠加与纠缠来并行运算。';

async function withMockModel(fn: (baseURL: string, toolCounts: number[]) => Promise<void>): Promise<void> {
  const toolCounts: number[] = []; // 每次请求带了几件工具（0＝快通道那一轮）
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'm' }] }));
        return;
      }
      let j: { tools?: unknown[]; stream?: boolean } = {};
      try {
        j = JSON.parse(body) as { tools?: unknown[]; stream?: boolean };
      } catch {
        /* 坏体按空处理 */
      }
      const n = Array.isArray(j.tools) ? j.tools.length : 0;
      toolCounts.push(n);
      const t = n ? FULL : HALF;
      if (j.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const c of [{ delta: { role: 'assistant', content: t }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
          res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, ...c }] })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/v1`, toolCounts);
  } finally {
    server.close();
  }
}

const payload = (baseURL: string) => ({
  providers: [{ type: 'openai-compatible', baseURL, apiKey: 'k', model: 'm' }],
  messages: [{ role: 'user', content: '给我讲讲量子计算是什么' }],
  fastLane: true,
});

test('一次性 spawn（带私有工作区根·群聊成员回复那条路）：快通道升级重跑后只交回完整答复', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-turn-reset-'));
  try {
    await withMockModel(async (baseURL, toolCounts) => {
      const r = await runEngineChatText(payload(baseURL), { timeoutMs: 90000, fsRoot: root });
      assert.equal(r.error, undefined, `不该报错：${r.error}`);
      assert.equal(r.text, FULL, '只剩重跑后的完整答复（半截话作废）');
      assert.ok(toolCounts.length >= 2 && toolCounts[0] === 0 && toolCounts.some((n) => n > 0), `先快通道（无工具）、再完整功能（带工具）：${toolCounts.join(' → ')}`);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('常驻工位那条路：同一口径', async () => {
  await withMockModel(async (baseURL, toolCounts) => {
    const r = await runEngineChatText(payload(baseURL), { timeoutMs: 90000 });
    assert.equal(r.error, undefined, `不该报错：${r.error}`);
    assert.equal(r.text, FULL, '只剩重跑后的完整答复（半截话作废）');
    assert.ok(toolCounts[0] === 0 && toolCounts.some((n) => n > 0), `先快通道（无工具）、再完整功能（带工具）：${toolCounts.join(' → ')}`);
  });
});
