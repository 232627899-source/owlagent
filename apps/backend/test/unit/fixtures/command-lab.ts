import type { TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

type Call = [string[], Record<string, unknown>];

// 用回环服务观测实际收到的命令，避免多个进程争写同一份日志。
export async function commandLab(t: TestContext, cli: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-route-contract-'));
  const engine = path.join(root, 'engine');
  const appData = path.join(root, 'app');
  const env = { ...process.env };
  const py = fileURLToPath(new URL('../../../../../engine/.venv/' + (process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), import.meta.url));
  Object.assign(process.env, {
    OWLAGENT_HOME: root, OWLAGENT_AGENT_DATA: path.join(root, 'agent'), OWLAGENT_APP_DATA: appData,
    OWLAGENT_FILES_ROOT: path.join(root, 'media'), OWLAGENT_PYTHON: fs.existsSync(py) ? py : (env.OWLAGENT_PYTHON || 'python'),
  });
  fs.mkdirSync(path.join(engine, 'owlagent_engine'), { recursive: true });
  fs.writeFileSync(path.join(engine, 'owlagent_engine', '__init__.py'), '');

  const calls: Call[] = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', piece => { data += piece; });
    req.on('end', () => {
      calls.push(JSON.parse(data));
      res.writeHead(204).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OWLAGENT_') && !(key in env)) delete process.env[key];
    }
    Object.assign(process.env, env);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8 });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务启动失败');
  const header = `import http.client,json,sys
def note(body):
    sink=http.client.HTTPConnection('127.0.0.1',${address.port},timeout=5)
    try:
        sink.request("POST","/observe",json.dumps([sys.argv[1:],body]).encode())
        sink.getresponse().read()
    finally:
        sink.close()
`;
  fs.writeFileSync(path.join(engine, 'owlagent_engine', 'cli.py'), header + cli);
  return {root, engine, appData, calls};
}
