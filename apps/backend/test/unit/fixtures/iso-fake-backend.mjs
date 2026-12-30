// 假后端（只给 iso-wrapper-evidence.test.ts 用）：顶替隔离启动器 _run-rpa-isolated.mjs 起的真 dist 后端。
// 只答启动器用到的两个口子；往 stdout / stderr 各打一行、往数据根的 logs/ 里写一份日志，好验证「跑挂了这些都留进工件」。
//   FAKE_BACKEND_MODE=boot-fail：一起来就以 3 退出（模拟后端启动失败）；
//   其余：正常起；被测脚本请求 /__die 时以 7 退出（模拟测试途中后端倒了）。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const port = Number(process.env.OWLAGENT_PORT);
const appData = process.env.OWLAGENT_APP_DATA;
fs.mkdirSync(path.join(appData, 'logs'), { recursive: true });
fs.writeFileSync(path.join(appData, 'logs', 'app-fake.log'), '假后端的日志行\n', 'utf8');
console.log(`[fake-backend] 起来了，端口 ${port}`);
console.error('[fake-backend] stderr 这一行也要留下');

if (process.env.FAKE_BACKEND_MODE === 'boot-fail') {
  console.error('[fake-backend] 启动失败：这是假的');
  process.exit(3);
}

http.createServer((req, res) => {
  if (req.url === '/api/rpa/flows') { res.writeHead(401); res.end(); return; }
  if (req.url === '/api/models/providers' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
    return;
  }
  if (req.url === '/__die') {
    res.writeHead(200);
    res.end('bye');
    console.error('[fake-backend] 收到 /__die，模拟半路倒下');
    setTimeout(() => process.exit(7), 20);
    return;
  }
  res.writeHead(404);
  res.end();
}).listen(port, '127.0.0.1');
