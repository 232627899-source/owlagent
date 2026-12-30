// 假监督器：写下心跳锁与「被拉起」标记，然后一直活着（模拟真监督器在岗）。
// 收到停止信号、数据目录消失或超过 30 秒后退出。最后移除自己的活动标记。
import fs from 'node:fs';
import path from 'node:path';
const root = process.env.OWLAGENT_APP_DATA;
const lock = path.join(root, 'supervisor.lock');
const stop = path.join(root, 'backend.stop');
const active = path.join(root, 'fake-supervisor-active-' + process.pid);
if (!fs.existsSync(root) || fs.existsSync(stop)) process.exit(0);
fs.writeFileSync(active, '', { flag: 'wx' });
process.once('exit', () => fs.rmSync(active, { force: true }));
fs.appendFileSync(path.join(root, 'spawned.txt'), 'x');
const beat = () => { try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() })); } catch { /* 忽略 */ } };
beat();
const t = setInterval(beat, 100);
const guard = setInterval(() => {
  try { if (!fs.existsSync(root) || fs.existsSync(stop)) process.exit(0); } catch { process.exit(0); }
}, 200);
setTimeout(() => { clearInterval(t); clearInterval(guard); process.exit(0); }, 30_000);