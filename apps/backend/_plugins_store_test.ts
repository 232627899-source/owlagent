/* 离线回归测试：PluginsStore（模块7 插件后端）——锁定按用户隔离、能力归一化、来源校验、
   装/更/卸/启停、上限。
   运行：cd apps/backend && npx tsx _plugins_store_test.ts  （临时脚本，跑完即删，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { PluginsStore } from './src/plugins/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-plugins-'));
const store = new PluginsStore(dir);

// 1) 能力目录
check('4 capabilities', store.capabilities().length === 4);
check('capabilities include channel', store.capabilities().includes('channel'));

// 2) 空用户 → 空
check('empty user no plugins', store.list('alice').plugins.length === 0);

// 3) 缺名 → 拒绝
check('reject empty name', store.install('alice', { name: '' }) === null);

// 4) 安装：默认 enabled、version 1.0.0、能力归一化
const p = store.install('alice', {
  name: '微信适配器',
  description: '把机器人接到个人微信',
  capabilities: ['channel', 'unknown-cap', 'channel', 'memory'],
  source: 'local',
  sourceRef: './plugins/wechat',
});
check('install returns plugin', !!p);
check('default enabled=true', p!.enabled === true);
check('default version 1.0.0', p!.version === '1.0.0');
check('caps normalized (dedup + drop unknown)', JSON.stringify(p!.capabilities) === JSON.stringify(['channel', 'memory']));
check('has id + timestamps', !!p!.id && p!.createdAt > 0);

// 5) 来源校验：未知 source → 退回 local
const p2 = store.install('alice', { name: 'X', source: 'evil' });
check('unknown source → local', p2!.source === 'local');

// 6) ★ 按用户隔离
store.install('bob', { name: 'bob 插件' });
check('bob isolated', store.list('bob').plugins.length === 1);
check('alice unaffected (2)', store.list('alice').plugins.length === 2);
check('cross-user update → null', store.update('bob', p!.id, { name: 'x' }) === null);

// 7) 更新：版本 / 能力 / 启停
const u = store.update('alice', p!.id, { version: '2.1.0', capabilities: ['command'], enabled: false });
check('update version', u!.version === '2.1.0');
check('update capabilities', JSON.stringify(u!.capabilities) === JSON.stringify(['command']));
check('update enabled=false', u!.enabled === false);
check('setEnabled back true', store.setEnabled('alice', p!.id, true)!.enabled === true);

// 8) 卸载
check('remove ok', store.remove('alice', p!.id) === true);
check('cross-user remove false', store.remove('bob', p!.id) === false);
check('alice now 1 plugin', store.list('alice').plugins.length === 1);

// 9) 上限 100
const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-plugins-cap-'));
const cap = new PluginsStore(capDir);
let created = 0;
for (let i = 0; i < 105; i++) if (cap.install('z', { name: 'k' + i })) created++;
check('cap at 100', created === 100 && cap.list('z').plugins.length === 100);

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(capDir, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
