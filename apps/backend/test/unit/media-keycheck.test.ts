/**
 * 媒体连接带上最近一次密钥巡检的结论、能力总览写明识图与语音识别的真实去向（2026-09-25 自检 F-12 / F-26 / F-25）。
 * 报告：试运行只能说「密钥是否有效要真调才知道」；总览里没有「识图」这一项；语音识别没指定时只写「未指定」，模型以为转写不了。钉的是：
 *  ① 这家服务商巡检过 → 媒体连接带上 { ok, keyInvalid, at }（绝不带原始报错——里面可能有接口地址）；别的工作区 / 别的服务商的结论不串；
 *  ② 巡检结果挪进不带依赖的小文件后，原先的读口（面板 / 周报用的 keyHealthStatus）照旧读得到同一份；
 *  ③ 总览有「识图模型」一项（跟随对话模型、看不了图自动借）；语音识别没指定写明走本机转写引擎，指定了照旧写当前型号。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelStore } from '../../src/models/store.js';
import { Vault } from '../../src/core/vault.js';
import { resolveImageGen } from '../../src/chat/mediaresolve.js';
import { setKeyHealth } from '../../src/models/health-state.js';
import { keyHealthStatus } from '../../src/models/health.js';
import { buildSystemModules } from '../../src/plugins/capability-catalog.js';

function fresh(): { models: ModelStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-keycheck-'));
  return { models: new ModelStore(dir, new Vault(dir)), dir };
}

test('巡检过的服务商：媒体连接带上结论，不带原始报错；别的工作区 / 服务商不串', () => {
  const { models, dir } = fresh();
  try {
    const p = models.upsertProvider('u', { type: 'openai-compatible', name: '中转站', baseURL: 'https://relay.example/v1', models: ['tt-image-2.5'], apiKey: 'K' });
    models.setRole('u', 'image', p.id, 'tt-image-2.5');
    assert.equal(resolveImageGen(models, 'u')?.keyCheck, undefined, '没巡检过：不带这一项（试运行回执逐字节不变）');
    const at = Date.now() - 5 * 60_000;
    setKeyHealth([
      { username: 'other', providerId: p.id, name: '中转站', baseURL: 'https://relay.example/v1', ok: true, keyInvalid: false, at: at - 1 }, // 别的工作区同一家的结论排前面：绝不能串过来
      { username: 'u', providerId: p.id, name: '中转站', baseURL: 'https://relay.example/v1', ok: false, keyInvalid: false, error: 'getaddrinfo ENOTFOUND relay.example', at },
    ]);
    const c = resolveImageGen(models, 'u');
    assert.deepEqual(c?.keyCheck, { ok: false, keyInvalid: false, at });
    assert.doesNotMatch(JSON.stringify(c?.keyCheck), /relay\.example|ENOTFOUND/, '原始报错里的接口地址绝不带进引擎回执');
    assert.equal(keyHealthStatus().length, 2, '面板 / 周报那个读口照旧读得到同一份');
  } finally {
    setKeyHealth([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('能力总览：有「识图模型」一项；语音识别没指定写明走本机转写引擎，指定了照旧写型号', () => {
  const mods = buildSystemModules({ models: { roles: {}, providers: [] } });
  const all = mods.flatMap((c) => c.modules);
  const state = (id: string) => all.find((m) => m.id === id)?.state || '';
  assert.match(state('model.vision'), /^跟随对话模型（它看不了图就自动借备用模型里能看图的那个/);
  assert.match(all.find((m) => m.id === 'model.vision')?.replace || '', /换对话模型/);
  assert.match(state('model.asr'), /^未指定：语音输入与音视频转写用本机转写引擎/);
  const set = buildSystemModules({ models: { roles: { asr: { providerId: 'p1', model: 'asr-x' } }, providers: [{ id: 'p1', name: '云端识别' }] } });
  assert.equal(set.flatMap((c) => c.modules).find((m) => m.id === 'model.asr')?.state, '当前：云端识别 · asr-x');
});
