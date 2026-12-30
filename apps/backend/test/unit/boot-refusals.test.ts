// 后端起不来的两种情形，真起一次后端看它怎么说：端口被占要说中文人话；云服务器安装没有公开模式绝不启动。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BACKEND = fileURLToPath(new URL('../../', import.meta.url));

/** 起后端并等它退出。数据、主目录都是临时的。 */
async function boot(base: string, env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OWLAGENT_/.test(k)));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: BACKEND, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...clean, HOME: base, USERPROFILE: base, OWLAGENT_APP_DATA: path.join(base, 'app'), OWLAGENT_AGENT_DATA: path.join(base, 'agent'), OWLAGENT_NO_NANNY: '1', ...env },
  });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (part: string) => { out += part; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
  const code = await new Promise<number | null>((resolve) => { child.once('close', resolve); });
  clearTimeout(timer);
  return { code, out };
}

function temp(t: { after(fn: () => void): void }): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-boot-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

test('端口被别的程序占着：以 70 退出，说清是哪个端口、怎么办，不是一段英文报错', async (t) => {
  const holder = net.createServer();
  const port = await new Promise<number>((resolve) => { holder.listen(0, '127.0.0.1', () => resolve((holder.address() as net.AddressInfo).port)); });
  t.after(() => { holder.close(); });
  const r = await boot(temp(t), { OWLAGENT_PORT: String(port) });
  assert.equal(r.code, 70, r.out);
  assert.match(r.out, new RegExp(`端口 ${port} 被别的程序占用了`));
  assert.doesNotMatch(r.out, /ReferenceError|EADDRINUSE/);
});

test('安装目录带云服务器安装的标记、却没有公开模式：以 78 退出，数据目录里什么都不写', { skip: process.platform === 'win32' && '这个标记只有 Linux 安装脚本会写' }, async (t) => {
  const base = temp(t);
  fs.mkdirSync(path.join(base, 'opt', 'app'), { recursive: true });
  fs.writeFileSync(path.join(base, 'opt', 'owlagent-server-install'), '');
  const r = await boot(base, { OWLAGENT_HOME: path.join(base, 'opt', 'app'), OWLAGENT_PORT: '1' });
  assert.equal(r.code, 78, r.out);
  assert.match(r.out, /OWLAGENT_PUBLIC_MODE=1/);
  assert.equal(fs.existsSync(path.join(base, 'app')), false);
});
