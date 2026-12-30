/* 离线回归测试：ChannelsStore（模块9 外部通道后端）——锁定按用户隔离、凭据加密脱敏(绝不泄露明文)、
   指纹、扫码vs凭据分流、未知字段过滤、状态机、上限。
   运行：cd apps/backend && npx tsx _channels_store_test.ts  （临时脚本，跑完即删，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ChannelsStore } from './src/channels/store.js';
import { Vault } from './src/core/vault.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-channels-'));
const vault = new Vault(dir);
const store = new ChannelsStore(dir, vault);

// 1) 平台目录：覆盖 9 个平台。用户 2026-06-13「官方接入」：个人微信=官方扫码(scan,iLink)；
//    企业微信=官方智能机器人长连接(credentials: botId/secret)；飞书/钉钉/QQ + 国际平台=官方应用凭据(credentials)。
check('9 platforms', store.platforms().length === 9);
check('wechat/wecom authMethod=scan(官方扫码:个人微信iLink/企微AI快连)', ['wechat', 'wecom'].every((pl) => store.platforms().find((p) => p.platform === pl)!.authMethod === 'scan'));
check('wechat scan 无凭据字段', store.platforms().find((p) => p.platform === 'wechat')!.credentialFields.length === 0);
check('feishu/dingtalk/qq authMethod=credentials(官方凭据)', ['feishu', 'dingtalk', 'qq'].every((pl) => store.platforms().find((p) => p.platform === pl)!.authMethod === 'credentials'));
check('wecom scan 带 botId/secret 字段(扫码取码后内部加密存)', (() => { const k = store.platforms().find((p) => p.platform === 'wecom')!.credentialFields.map((x) => x.key); return k.includes('botId') && k.includes('secret'); })());
check('feishu has appId/appSecret fields', (() => { const k = store.platforms().find((p) => p.platform === 'feishu')!.credentialFields.map((x) => x.key); return k.includes('appId') && k.includes('appSecret'); })());
check('telegram still credentials + botToken field', store.platforms().find((p) => p.platform === 'telegram')!.authMethod === 'credentials' && store.platforms().find((p) => p.platform === 'telegram')!.credentialFields.some((f) => f.key === 'botToken'));

// 2) 扫码类创建（个人微信）：待配置、无凭据
const w = store.create('alice', { platform: 'wechat', name: '我的微信' });
check('create wechat', !!w);
check('wechat status=unconfigured', w!.status === 'unconfigured');
check('wechat hasCredentials=false', w!.hasCredentials === false);
check('wechat authMethod=scan', w!.authMethod === 'scan');
check('wechat platformLabel', w!.platformLabel === '个人微信');

// 3) 凭据类创建（Telegram）带 botToken：已配置、有凭据与指纹
const t = store.create('alice', { platform: 'telegram', name: 'TG机器人', credentials: { botToken: '123:ABC-SECRET-TOKEN' } });
check('create telegram', !!t);
check('telegram status=configured', t!.status === 'configured');
check('telegram hasCredentials=true', t!.hasCredentials === true);
check('telegram fingerprint len=12', !!t!.credentialFingerprint && t!.credentialFingerprint!.length === 12);

// 4) ★ 脱敏：list 序列化里绝不含明文凭据
const listed = store.list('alice');
check('alice sees 2 channels', listed.channels.length === 2);
check('★ no plaintext token in list JSON', !JSON.stringify(listed).includes('123:ABC-SECRET-TOKEN'));

// 5) getCredentials 解密回明文（仅供引擎/网关）
check('decrypt botToken', store.getCredentials('alice', t!.id)?.botToken === '123:ABC-SECRET-TOKEN');

// 6) ★ 按用户隔离：bob 看不到/读不到 alice 的通道与凭据
store.create('bob', { platform: 'telegram', name: 'bobTG', credentials: { botToken: 'bob-token' } });
check('bob isolated (1 channel)', store.list('bob').channels.length === 1);
check('★ bob cannot read alice credentials', store.getCredentials('bob', t!.id) === undefined);
check('cross-user update → null', store.update('bob', t!.id, { name: 'x' }) === null);

// 7) 未知字段过滤：telegram 传入 corpId 应被忽略，仅保留 botToken
const c2 = store.create('carol', { platform: 'telegram', credentials: { botToken: 'tok', corpId: 'SHOULD-IGNORE' } });
const c2creds = store.getCredentials('carol', c2!.id);
check('unknown field stripped', c2creds?.corpId === undefined && c2creds?.botToken === 'tok');

// 8) 指纹一致性：相同凭据 → 相同指纹
const a1 = store.create('dave', { platform: 'telegram', credentials: { botToken: 'SAME' } });
const a2 = store.create('dave', { platform: 'telegram', credentials: { botToken: 'SAME' } });
check('same creds → same fingerprint', a1!.credentialFingerprint === a2!.credentialFingerprint);

// 9) update 改名不动凭据；换凭据则指纹变
const upd = store.update('alice', t!.id, { name: 'TG改名' });
check('rename keeps creds + fingerprint', upd!.name === 'TG改名' && upd!.hasCredentials === true && upd!.credentialFingerprint === t!.credentialFingerprint);
const upd2 = store.update('alice', t!.id, { credentials: { botToken: 'NEW-TOKEN' } });
check('new creds → new fingerprint', upd2!.credentialFingerprint !== t!.credentialFingerprint);
check('decrypt updated token', store.getCredentials('alice', t!.id)?.botToken === 'NEW-TOKEN');

// 10) 状态机：connected / error(带 lastError) / 非error清 lastError
check('setStatus connected', store.setStatus('alice', w!.id, 'connected')!.status === 'connected');
const errc = store.setStatus('alice', w!.id, 'error', 'boom');
check('setStatus error + lastError', errc!.status === 'error' && errc!.lastError === 'boom');
check('non-error clears lastError', store.setStatus('alice', w!.id, 'connected')!.lastError === undefined);

// 11) 启停
check('setEnabled false', store.setEnabled('alice', w!.id, false)!.enabled === false);

// 12) 不支持的平台 → null
check('reject unknown platform', store.create('alice', { platform: 'wechaty' }) === null);

// 13) 删除 + 跨用户删除拒绝
check('remove ok', store.remove('alice', w!.id) === true);
check('cross-user remove → false', store.remove('bob', t!.id) === false);

// 15) ★T93 少写盘（升级方案 2026-09-04）：同状态重复 setStatus 零写盘——网关重连风暴/心跳期不再每秒整库落盘
//     （每次整库落盘都是撞杀软扫描 EPERM 的高发源）。用「数 fs.renameSync 次数」当硬证据：
//     一次原子写＝一次 rename；比 mtime 不行——Windows 上 mtime 分辨率可到 15ms，同 tick 内相等证明不了没写盘。
const origRename = fs.renameSync;
let writes = 0;
(fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
  writes++;
  return origRename(a, b);
}) as typeof fs.renameSync;
try {
  writes = 0;
  const first = store.setStatus('alice', t!.id, 'connected'); // configured → connected：变了，写 1 次
  check('T93 状态变化写 1 次', writes === 1);
  check('T93 变化后返回新状态', first!.status === 'connected');
  const stampBefore = store.get('alice', t!.id)!.updatedAt;
  for (let i = 0; i < 100; i++) store.setStatus('alice', t!.id, 'connected');
  check('T93 同状态 100 次 setStatus 零写盘（总写盘 ≤1）', writes === 1);
  check('T93 幂等仍回完整通道对象（绝不误报 null）', store.setStatus('alice', t!.id, 'connected')!.status === 'connected');
  check('T93 幂等不动 updatedAt', store.get('alice', t!.id)!.updatedAt === stampBefore);
  writes = 0;
  store.setStatus('alice', t!.id, 'error', 'boom1'); // 状态变
  check('T93 状态变化各写 1 次', writes === 1);
  writes = 0;
  store.setStatus('alice', t!.id, 'error', 'boom2'); // 只错误文案变
  check('T93 错误文案变化写 1 次', writes === 1);
  writes = 0;
  store.setStatus('alice', t!.id, 'error', 'boom2'); // 全同
  check('T93 错误文案不变零写盘', writes === 0);
  writes = 0;
  check('T93 通道不存在仍回 null', store.setStatus('alice', 'no-such-id', 'connected') === null && writes === 0);
} finally {
  (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = origRename;
}

// 14) 上限 50
const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-channels-cap-'));
const cap = new ChannelsStore(capDir, new Vault(capDir));
let created = 0;
for (let i = 0; i < 55; i++) if (cap.create('z', { platform: 'telegram', credentials: { botToken: 't' + i } })) created++;
check('cap at 50 channels', created === 50 && cap.list('z').channels.length === 50);

// 清理临时目录
fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(capDir, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
