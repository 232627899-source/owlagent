import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { createChatRouter } from '../../src/chat/routes.js';
import type { MemoryStore } from '../../src/memory/store.js';
import type { ModelStore } from '../../src/models/store.js';
import type { ConversationStore } from '../../src/chat/conversations.js';

test('聊天子路由按需加载后，所有图像、项目、演示文稿、翻译、语音接口都仍经过原鉴权', async () => {
  const app = express();
  app.use('/api/chat', createChatRouter({} as ModelStore, {} as MemoryStore, undefined, undefined, undefined, {} as ConversationStore));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port + '/api/chat';
    // 真实请求清单独立于路由实现。少注册路由或误删鉴权，测试都应失败。
    const paths: Array<[string, string]> = [
      ['POST', '/image'],
      ['POST', '/image/edit'],
      ['POST', '/images-zip'],
      ['GET', '/projects/overview'],
      ['GET', '/projects/detail/sample'],
      ['POST', '/ppt/source'],
      ['POST', '/ppt/edit'],
      ['POST', '/ppt/write'],
      ['POST', '/ppt/redraw-bg'],
      ['POST', '/ppt/redraw-bg-inplace'],
      ['GET', '/asset-preview'],
      ['GET', '/tts/status'],
      ['GET', '/tts/voices'],
      ['POST', '/tts'],
      ['GET', '/tts/edge/voices'],
      ['POST', '/tts/edge'],
      ['POST', '/tts/clone'],
      ['GET', '/tts/local/status'],
      ['POST', '/tts/local'],
      ['POST', '/asr'],
      ['POST', '/asr/prewarm'],
      ['POST', '/translate'],
      ['GET', '/translate/history'],
      ['GET', '/translate/history/download'],
      ['POST', '/translate/docs'],
      ['GET', '/translate/docs'],
      ['GET', '/translate/docs/sample/content'],
      ['DELETE', '/translate/docs/sample'],
      ['GET', '/translate/docs/sample/download'],
    ];
    paths.push(['GET', '/ASSet-Preview/?from=chat'], ['GET', '/TTS/status?from=chat']);
    await Promise.all(paths.map(async ([method, path]) => {
      const res = await fetch(base + path, { method, signal: AbortSignal.timeout(10000) });
      await res.text();
      assert.equal(res.status, 401, method + ' ' + path);
    }));
    assert.equal((await fetch(base + '/tts-not-a-route')).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
