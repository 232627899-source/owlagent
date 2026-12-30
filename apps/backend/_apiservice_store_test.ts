/* 离线回归测试：ApiServiceStore（对外 OpenAI 兼容接口·密钥管理）——锁定密钥生成/校验/脱敏(只存哈希)、
   接口开关、绑定用户、启停、上限。
   运行：cd apps/backend && npx tsx _apiservice_store_test.ts */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ApiServiceStore } from './src/apiservice/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-apisvc-'));
const store = new ApiServiceStore(dir);

// 1) 默认关闭
check('default disabled', store.isEnabled() === false);

// 2) 开启 + 建密钥
store.setEnabled(true);
const created = store.createKey('alice', '微信桥接');
check('createKey returns plainKey', !!created && created.plainKey.startsWith('sk-owlagent-'));
check('key bound to alice', created!.key.username === 'alice');
check('keyPrefix shown', created!.key.keyPrefix.startsWith('sk-owlagent-'));

// 3) 校验：正确明文 → alice
check('verify ok → alice', store.verify(created!.plainKey) === 'alice');

// 4) ★ 脱敏：listKeys 序列化绝不含明文 / 哈希
const blob = JSON.stringify(store.listKeys());
check('★ no plainKey in list', !blob.includes(created!.plainKey));
check('★ no hash field in list', !blob.includes('keyHash'));

// 5) 接口关闭 → 校验一律 null
store.setEnabled(false);
check('disabled → verify null', store.verify(created!.plainKey) === null);
store.setEnabled(true);

// 6) 错误密钥 → null
check('bad key → null', store.verify('sk-owlagent-deadbeef') === null);

// 7) 停用密钥 → 校验 null
store.setKeyEnabled(created!.key.id, false);
check('disabled key → verify null', store.verify(created!.plainKey) === null);
store.setKeyEnabled(created!.key.id, true);
check('re-enabled key → verify ok', store.verify(created!.plainKey) === 'alice');

// 8) 两个密钥明文不同
const k2 = store.createKey('bob', 'k2');
check('distinct plainKeys', k2!.plainKey !== created!.plainKey);
check('k2 bound to bob', store.verify(k2!.plainKey) === 'bob');

// 9) 删除 → 校验 null
check('remove ok', store.removeKey(k2!.key.id) === true);
check('removed → verify null', store.verify(k2!.plainKey) === null);

// 10) 上限 50
const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-apisvc-cap-'));
const cap = new ApiServiceStore(capDir);
cap.setEnabled(true);
let n = 0;
for (let i = 0; i < 55; i++) if (cap.createKey('z', 'k' + i)) n++;
check('cap at 50 keys', n === 50 && cap.listKeys().keys.length === 50);

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(capDir, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
