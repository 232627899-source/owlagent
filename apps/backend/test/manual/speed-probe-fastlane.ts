// 快通道真机对照（阶段2·2026-08-24）：同一条通道、同一轻问答——fastLane 开（核心提示 1.8K）vs 关（全量 40K），首正文计时。
import { ModelStore } from '../../src/models/store.js';
import { Vault } from '../../src/core/vault.js';
import { spawn } from 'node:child_process';
import path from 'node:path';

const appData = process.env.OWLAGENT_APP_DATA || path.join(process.env.USERPROFILE || '', '.owlagent', 'app');
const store = new ModelStore(appData, new Vault(appData));
const cfg = store.getConfig('admin');
const p = cfg.providers.find((x) => /deepseek/i.test(x.name || '')) ?? cfg.providers[0];
const model = (cfg.defaultModel && p.models.includes(cfg.defaultModel)) ? cfg.defaultModel : p.models[0];
const apiKey = store.getApiKey('admin', p.id);
const QUESTION = '你好，用一个字回答：好';

async function once(fastLane: boolean): Promise<void> {
  const t0 = Date.now();
  const provider = { type: p.type, baseURL: p.baseURL, apiKey, model };
  const payload = { providers: [provider], messages: [{ role: 'user', content: QUESTION }], fastLane };
  const child = spawn(process.env.OWLAGENT_PYTHON || 'python', ['-m', 'owlagent_engine.cli', 'chat'], {
    cwd: path.resolve('../../engine'),
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', OWLAGENT_PROXY: 'http://127.0.0.1:3067' },
  });
  let buf = '';
  let firstDelta = -1;
  child.stdout.setEncoding('utf-8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const ev = JSON.parse(line) as { type?: string };
        if (ev.type === 'delta' && firstDelta < 0) firstDelta = Date.now();
      } catch { /* ignore */ }
    }
  });
  child.stderr.on('data', () => {});
  child.stdin.write(JSON.stringify(payload));
  child.stdin.end();
  await new Promise<void>((r) => child.on('close', () => r()));
  console.log(`fastLane=${fastLane}：首正文 ${firstDelta - t0}ms · 全程 ${Date.now() - t0}ms`);
}

await once(false).catch((e) => console.log('关 失败：' + (e as Error).message));
await once(true).catch((e) => console.log('开 失败：' + (e as Error).message));
