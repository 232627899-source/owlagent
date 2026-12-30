/* 离线回归测试：BigDataStore（模块15 AI 大数据·销售线索后端）——锁定配置存取、密钥加密脱敏(序列化绝不含
   明文密钥)、解密取回、按用户隔离(alice/bob 互相读不到密钥)、字段开关、queryCount 累加、未配置判定。
   运行：cd apps/backend && npx tsx _bigdata_store_test.ts  （临时脚本，跑完即删，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { BigDataStore, assertPublicEndpoint } from './src/bigdata/store.js';
import { Vault } from './src/core/vault.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-bigdata-'));
const vault = new Vault(dir);
const store = new BigDataStore(dir, vault);

// 1) 字段目录：工商表格列(leadFields)含常用工商列；类目目录(fieldCatalog)镜像精准线索「字段权限配置」页(编号 1.1/1.4…，2026-06-12 改版)
const fields = store.leadFields();
check('lead fields present', fields.length >= 6);
check('has companyName field', fields.some((f) => f.key === 'companyName'));
check('has legalPerson field', fields.some((f) => f.key === 'legalPerson'));
const catalog = store.fieldCatalog();
check('catalog mirrors 精准线索 (含 1.1 工商信息)', catalog.some((f) => f.id === '1.1'));
check('catalog default-on includes 1.1/1.4/1.11', ['1.1', '1.4', '1.11'].every((id) => catalog.find((f) => f.id === id)?.default === true));

// 2) 初始配置：默认空、未启用、无密钥、未配置完整
const init = store.get('alice');
check('init endpoint empty', init.endpoint === '');
check('init enabled=false (默认关)', init.enabled === false);
check('init hasSecret=false', init.hasSecret === false);
check('init queryCount=0', init.queryCount === 0);
check('init not configured', store.isConfigured('alice') === false);
check('init default fields include 1.1 工商信息 (default on)', init.fields['1.1'] === true);

// 3) 保存配置（含密钥）：地址/应用ID/启用/字段开关回填，密钥指纹生成
const saved = store.save_('alice', {
  endpoint: 'https://api.example.com/lead/query',
  appId: 'APP-ALICE-001',
  secret: 'SUPER-SECRET-KEY-ALICE',
  enabled: true,
  fields: { '1.2': true, '1.1': false },
});
check('save returns config', !!saved);
check('endpoint saved', saved!.endpoint === 'https://api.example.com/lead/query');
check('appId saved (明文)', saved!.appId === 'APP-ALICE-001');
check('enabled=true', saved!.enabled === true);
check('hasSecret=true', saved!.hasSecret === true);
check('fingerprint len=12', !!saved!.secretFingerprint && saved!.secretFingerprint!.length === 12);
check('field toggle 1.2=true (默认关→开)', saved!.fields['1.2'] === true);
check('field toggle 1.1=false (默认开→关)', saved!.fields['1.1'] === false);
check('now configured', store.isConfigured('alice') === true);

// 4) ★ 脱敏：get 序列化里绝不含明文密钥
const pub = store.get('alice');
check('★ no plaintext secret in get JSON', !JSON.stringify(pub).includes('SUPER-SECRET-KEY-ALICE'));
check('★ public config has no secretEncrypted field', !('secretEncrypted' in pub));

// 5) ★ 落盘文件里也不含明文密钥（确认 Vault 真加密、写盘脱敏）
const onDisk = fs.readFileSync(path.join(dir, 'bigdata.json'), 'utf-8');
check('★ on-disk file has no plaintext secret', !onDisk.includes('SUPER-SECRET-KEY-ALICE'));
check('on-disk file does contain appId (明文)', onDisk.includes('APP-ALICE-001'));

// 6) 解密取回（仅供 routes/引擎）：getSecret / getRuntime 拿回明文
check('decrypt secret back', store.getSecret('alice') === 'SUPER-SECRET-KEY-ALICE');
const rt = store.getRuntime('alice');
check('runtime has endpoint+appId+secret', !!rt && rt.endpoint.length > 0 && rt.appId === 'APP-ALICE-001' && rt.secret === 'SUPER-SECRET-KEY-ALICE');
check('runtime returns fields array', !!rt && Array.isArray(rt.fields));

// 7) 密钥留空＝不改（沿用已存的），其余字段可改
const upd = store.save_('alice', { appId: 'APP-ALICE-002', secret: '' });
check('appId updated', upd!.appId === 'APP-ALICE-002');
check('secret unchanged (留空不改)', store.getSecret('alice') === 'SUPER-SECRET-KEY-ALICE');
check('fingerprint unchanged', upd!.secretFingerprint === saved!.secretFingerprint);

// 8) 换密钥则指纹变、解密为新值
const upd2 = store.save_('alice', { secret: 'NEW-SECRET-KEY' });
check('new secret → new fingerprint', upd2!.secretFingerprint !== saved!.secretFingerprint);
check('decrypt updated secret', store.getSecret('alice') === 'NEW-SECRET-KEY');

// 9) ★ 按用户隔离：bob 独立配置，读不到 alice 的密钥与地址
store.save_('bob', { endpoint: 'https://bob.example.com/q', appId: 'APP-BOB', secret: 'BOB-SECRET' });
const bobPub = store.get('bob');
check('bob isolated config', bobPub.appId === 'APP-BOB' && bobPub.endpoint === 'https://bob.example.com/q');
check('★ bob secret is bob own', store.getSecret('bob') === 'BOB-SECRET');
check('★ alice secret unaffected by bob', store.getSecret('alice') === 'NEW-SECRET-KEY');
check('★ carol (未配置) getSecret undefined', store.getSecret('carol') === undefined);
check('★ carol getRuntime undefined', store.getRuntime('carol') === undefined);

// 10) queryCount 累加 + lastQueryAt 记录
const before = store.get('alice').queryCount;
store.recordQuery('alice');
store.recordQuery('alice');
const after = store.get('alice');
check('queryCount += 2', after.queryCount === before + 2);
check('lastQueryAt recorded', typeof after.lastQueryAt === 'number' && after.lastQueryAt! > 0);
check('bob queryCount still 0 (隔离)', store.get('bob').queryCount === 0);

// 11) 未知字段键被忽略（只识别已知字段）
store.save_('alice', { fields: { notARealField: true } as Record<string, unknown> });
const af = store.get('alice');
check('unknown field key ignored', (af.fields as Record<string, unknown>).notARealField === undefined);

// 12) recordQuery 对未配置用户返回 null（不创建空记录乱加）
check('recordQuery on unknown user → null', store.recordQuery('nobody') === null);

// 13) ★ SSRF 防护：内网/环回/链路本地/裸机名一律拒绝，正常公网域名放行
const denied = (u: string) => assertPublicEndpoint(u).ok === false;
const allowed = (u: string) => assertPublicEndpoint(u).ok === true;
// 环回 / 本机
check('★ deny 127.0.0.1', denied('http://127.0.0.1/lead'));
check('★ deny 127.0.0.1:8080 path', denied('http://127.0.0.1:8080/admin'));
check('★ deny localhost', denied('http://localhost/q'));
check('★ deny https localhost', denied('https://localhost:3000/q'));
check('★ deny 0.0.0.0', denied('http://0.0.0.0/q'));
check('★ deny ::1 (IPv6 loopback)', denied('http://[::1]/q'));
check('★ deny :: (IPv6 unspecified)', denied('http://[::]/q'));
// 私有段
check('★ deny 10.0.0.1', denied('http://10.0.0.1/q'));
check('★ deny 192.168.1.1', denied('http://192.168.1.1/q'));
check('★ deny 172.16.0.1 (12位私有下界)', denied('http://172.16.0.1/q'));
check('★ deny 172.31.255.254 (12位私有上界)', denied('http://172.31.255.254/q'));
// 链路本地（含云元数据 169.254.169.254）
check('★ deny 169.254.1.1', denied('http://169.254.1.1/q'));
check('★ deny 169.254.169.254 (cloud metadata)', denied('http://169.254.169.254/latest/meta-data/'));
check('★ deny fe80:: link-local', denied('http://[fe80::1]/q'));
check('★ deny fc00:: unique-local', denied('http://[fc00::1]/q'));
check('★ deny ::ffff:127.0.0.1 (mapped v4 loopback)', denied('http://[::ffff:127.0.0.1]/q'));
// 裸机名 / *.local / *.localhost
check('★ deny bare hostname (无点)', denied('http://intranet/q'));
check('★ deny *.local', denied('http://printer.local/q'));
check('★ deny *.localhost', denied('http://api.localhost/q'));
// 非 http(s) 协议
check('★ deny file://', denied('file:///etc/passwd'));
check('★ deny gopher://', denied('gopher://127.0.0.1:25/'));
// 畸形地址
check('★ deny malformed url', denied('not-a-url'));
check('★ deny empty', denied(''));
// 正常公网放行
check('★ allow public api.example.com', allowed('https://api.example.com/lead/query'));
check('★ allow public http domain', allowed('http://lead.bigdata.cn/v3/query'));
check('★ allow public IP 8.8.8.8', allowed('https://8.8.8.8/q'));
check('★ allow public IP with port', allowed('https://203.0.113.10:8443/q'));
// 公网 172.x（非私有 12 位段）放行
check('★ allow public 172.15.x (段外)', allowed('http://172.15.0.1/q'));
check('★ allow public 172.32.x (段外)', allowed('http://172.32.0.1/q'));

// 清理临时目录
fs.rmSync(dir, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
