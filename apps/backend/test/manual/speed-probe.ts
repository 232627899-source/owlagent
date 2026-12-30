// 真机首响三段测量 v2（锁定 DeepSeek harness 本地中继·同端点对照）：
//   A=直连 harness（同 model/同问题·流式 TTFB）；B=引擎链（spawn cli chat → 逐事件时间线）。
import { ModelStore } from '../../src/models/store.js';
import { Vault } from '../../src/core/vault.js';
import { spawn } from 'node:child_process';
import path from 'node:path';

const appData = process.env.OWLAGENT_APP_DATA || path.join(process.env.USERPROFILE || '', '.owlagent', 'app');
const store = new ModelStore(appData, new Vault(appData));
const cfg = store.getConfig('admin');
// 锁定 127.0.0.1:3080 的 DeepSeek harness（用户实测 <1s 的那条）
const selected = cfg.providers.find((x) => (x.baseURL || '').includes('127.0.0.1:3080')) ?? cfg.providers.find((x) => /deepseek/i.test(x.name || ''));
if (!selected) { console.log('没找到 3080 harness 服务商'); process.exit(1); }
const p = selected;
const model = p.models.includes('deepseek-chat') ? 'deepseek-chat' : p.models[0];
const apiKey = store.getApiKey('admin', p.id);
console.log(`服务商=${p.name || p.id} type=${p.type} base=${p.baseURL} model=${model}`);

const QUESTION = '你好，用一个字回答：好';

async function direct(): Promise<void> {
  const t0 = Date.now();
  const base = (p.baseURL || '').replace(/\/+$/, '');
  const resp = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: QUESTION }], stream: true }),
    signal: AbortSignal.timeout(60_000),
  });
  const tHeaders = Date.now();
  const reader = resp.body!.getReader();
  let first = -1;
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
    if (first < 0) first = Date.now();
  }
  console.log(`A 直连：响应头 ${tHeaders - t0}ms · 首块 ${first - t0}ms · 收完 ${Date.now() - t0}ms`);
}

async function engine(): Promise<void> {
  const t0 = Date.now();
  const provider = { type: p.type, baseURL: p.baseURL, apiKey, model };
  const payload = { providers: [provider], messages: [{ role: 'user', content: QUESTION }] };
  const engineDir = path.resolve('../../engine');
  const child = spawn(process.env.OWLAGENT_PYTHON || 'python', ['-m', 'owlagent_engine.cli', 'chat'], {
    cwd: engineDir,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  let buf = '';
  child.stdout.setEncoding('utf-8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const ev = JSON.parse(line) as { type?: string; text?: string; error?: string };
        const txt = (ev.text || ev.error || '').slice(0, 40);
        console.log(`B 事件 [+${Date.now() - t0}ms] ${ev.type} ${txt}`);
      } catch { /* ignore */ }
    }
  });
  child.stderr.on('data', (d: Buffer) => console.error('[stderr]', String(d).slice(0, 200)));
  child.stdin.write(JSON.stringify(payload));
  child.stdin.end();
  await new Promise<void>((r) => child.on('close', () => r()));
  console.log(`B 引擎链全程 ${Date.now() - t0}ms`);
}

await direct().catch((e) => console.log('A 直连失败：' + (e as Error).message));
await engine().catch((e) => console.log('B 引擎失败：' + (e as Error).message));
