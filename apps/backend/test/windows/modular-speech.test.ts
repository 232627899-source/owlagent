import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('可选语音组件按实际依赖识别，不影响已有服务', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-speech-'));
  const root = path.join(temp, '本地多模态');
  let active = 0, maxActive = 0;
  const seen: string[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/speak') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { text } = JSON.parse(raw);
      seen.push(text);
      active++;
      maxActive = Math.max(active, maxActive);
      res.on('close', () => { active--; });
      if (text === 'bad') return res.writeHead(500).end(JSON.stringify({ detail: '生成失败' }));
      await new Promise(resolve => setTimeout(resolve, 50));
      res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(text);
      return;
    }
    if (req.url === '/health') return res.end('OK');
    if (req.url === '/status') return res.end(JSON.stringify({ model_loaded: true, voice: 'zf_001' }));
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const env = {
    OWLAGENT_LOCAL_MM_DIR: root, OWLAGENT_AUTOSTART_MM: '1',
    OWLAGENT_ASR_URL: endpoint, OWLAGENT_TTS_URL: endpoint,
  };
  const previous = { ...process.env };
  t.after(() => {
    server.close();
    server.closeAllConnections();
    for (const name of [...Object.keys(env), 'OWLAGENT_MM_AUTOSTART', 'OWLAGENT_MM_IDLE_EXIT_S']) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  Object.assign(process.env, env);
  const mm = await import('../../src/media/local-multimodal.js');
  const check = (asr: boolean, tts: boolean) => {
    assert.equal(mm.asrStartable(), asr);
    assert.equal(mm.ttsStartable(), tts);
  };
  await t.test('即使没有模型目录也可使用用户已有服务', async () => {
    check(false, false);
    assert.deepEqual(await mm.capabilities(), { packagePresent: false, asrUp: true, canTranscribe: true });
    assert.equal((await mm.ttsStatus()).modelLoaded, true);
    assert.equal(await mm.ensureAsrUp(), true);
    assert.equal(await mm.ensureTtsUp(), true);
  });

  await t.test('不同用户顺序合成，队满提示、取消和错误均不阻塞下一批', async () => {
    const user = { user: 'one' };
    const cancel = new AbortController();
    const first = mm.ttsSpeak('first', undefined, 3_000, user);
    const second = mm.ttsSpeak('cancel', undefined, 3_000, { ...user, signal: cancel.signal });
    const extra = mm.ttsSpeak('extra', undefined, 3_000, user);
    const bad = mm.ttsSpeak('bad', undefined, 3_000, { user: 'two' });
    const last = mm.ttsSpeak('last', undefined, 3_000, { user: 'two' });
    cancel.abort();
    assert.equal((await extra).busy, true);
    assert.equal((await first).audio?.toString(), 'first');
    assert.equal((await second).ok, false);
    assert.equal((await bad).error, '生成失败');
    assert.equal((await last).audio?.toString(), 'last');
    assert.deepEqual(seen, ['first', 'bad', 'last']);
    assert.equal(maxActive, 1);
    assert.equal((await mm.ttsSpeak('timeout', undefined, 5, user)).ok, false);
    assert.equal((await mm.ttsSpeak('recovery', undefined, 3000, user)).ok, true);
  });

  const save = (file: string, data = 'fixture') => {
    const dst = path.join(root, file);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, data, { mode: 0o755 });
  };
  const python = process.platform === 'win32' ? 'engines/asr-python/python.exe' : 'engines/asr-python/bin/python3';
  const script = 'engines/asr_gpu_server.py';
  const model = 'models/sense-voice/model.onnx';
  const quantized = 'models/sense-voice/model.int8.onnx';
  const voice = 'engines/tts_server.py';
  const weights = 'models/kokoro/kokoro-v1.1-zh.onnx';
  await t.test('只有字体、浏览器或部分语音组件时不报告可启动', () => {
    save('engines/chromium/chrome.exe');
    save('engines/fonts/test.ttf');
    check(false, false);
    save(model);
    save(weights);
    save(python);
    check(false, false);
    save(script);
    save(voice);
    check(false, false);
    save('models/kokoro/voices-v1.1-zh.bin');
    check(false, false);
    save('models/kokoro/config.json');
    check(false, true);
    save('models/sense-voice/tokens.txt');
    check(true, true);
  });
  await t.test('量化权重可独立启用识别，空文件、目录、脚本缺失各自降级', () => {
    fs.unlinkSync(path.join(root, model));
    check(false, true);
    save(quantized);
    check(true, true);
    save(voice, '');
    check(true, false);
    save(voice);
    fs.unlinkSync(path.join(root, script));
    fs.mkdirSync(path.join(root, script));
    check(false, true);
    fs.rmdirSync(path.join(root, script));
    save(script);
    save(python, '');
    check(false, false);
  });
});
