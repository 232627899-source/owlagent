import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(backend, 'dist', 'index.js');
assert.ok(fs.existsSync(entry), '先运行 npm run build:backend，验收必须针对真实构建产物');

for (const [file, raw, marker] of [
  ['users.json', '{"users":\r\n[', '.corrupt-'],
  ['jobs.json', ' \r\n\t', '.empty-'],
  ['models.json', '{"users":\r\n{', '.corrupt-'],
  ['channels.json', ' \r\n\t', '.empty-'],
]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-p0-startup-data-'));
  const appData = path.join(root, 'app');
  const agentData = path.join(root, 'agent');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  const original = Buffer.from(raw, 'utf8');
  const target = path.join(appData, file);
  fs.writeFileSync(target, original);
  try {
    const r = spawnSync(process.execPath, [entry], {
      cwd: backend,
      encoding: 'utf8',
      timeout: 45_000,
      env: {
        ...process.env,
        OWLAGENT_APP_DATA: appData,
        OWLAGENT_AGENT_DATA: agentData,
        OWLAGENT_HOST: '127.0.0.1',
        OWLAGENT_PORT: '0',
        OWLAGENT_PUBLIC_MODE: '',
        OWLAGENT_NO_NANNY: '1',
        OWLAGENT_AUTOSTART_MM: '0',
      },
    });
    const output = `${r.stdout || ''}\n${r.stderr || ''}`;
    assert.equal(r.status, 70, `${file} 应如实停止启动，不得继续监听或超时：${output.slice(-3500)}`);
    assert.ok(output.includes('后端启动失败') && output.includes('拒绝以空数据覆盖'), `${file} 失败原因必须是主数据损坏：${output.slice(-3500)}`);
    assert.deepEqual(fs.readFileSync(target), original, `${file} 的原字节不得被自动初始化覆盖`);
    assert.ok(fs.readdirSync(appData).some((name) => name.startsWith(file + marker)), `${file} 必须保留事故副本`);
    console.log(`PASS 真实后端启动：${file} 损坏即停止初始化，原字节不变且事故副本存在`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
