// T81 客户档案（2026-09-04）：存储 CRUD + 一键补挂纯函数的行为测试。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CustomerStore } from '../../src/customers/store.js';
import { planCustomerLinks } from '../../src/customers/link.js';

function tmpStore(): CustomerStore {
  return new CustomerStore(mkdtempSync(path.join(tmpdir(), 'owl-customers-')));
}

test('建档/查重/改/删 全链', () => {
  const s = tmpStore();
  const c = s.create({ name: '世昌农牧', industry: '水产饲料', contact: '张老板' });
  assert.equal(s.byName('世昌农牧')?.id, c.id);
  assert.throws(() => s.create({ name: '世昌农牧' }), /同名/);
  assert.equal(s.update(c.id, { note: '重点客户' }).note, '重点客户');
  assert.throws(() => s.update(c.id, { name: '' }), /不能为空/);
  assert.equal(s.remove(c.id).id, c.id);
  assert.equal(s.list().length, 0);
});

test('落盘为 customers.json（原子写·重启可读）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-customers-'));
  const s = new CustomerStore(root);
  s.create({ name: '甲' });
  const raw = JSON.parse(readFileSync(path.join(root, 'customers.json'), 'utf-8'));
  assert.equal(raw.customers.length, 1);
  assert.equal(raw.customers[0].name, '甲');
  assert.equal(new CustomerStore(root).byName('甲')?.name, '甲');
});

test('一键补挂：已挂跳过·精确复用·唯一模糊·多候选绝不猜·无匹配建档', () => {
  const accounts = [
    { username: '世昌', customerId: 'cus_exists' },
    { username: '减速机厂' },
    { username: '翡翠-直播组' },
    { username: '多候选组' },
    { username: '全新客户' },
  ];
  const customers = [
    { id: 'cus_exists', name: '世昌农牧' },
    { id: 'cus_a', name: '减速机厂' },
    { id: 'cus_b', name: '翡翠' },
    { id: 'cus_c1', name: '多候选' },
    { id: 'cus_c2', name: '多候选组备' },
  ];
  const plan = planCustomerLinks(accounts, customers);
  const by = (u: string) => plan.find((p) => p.username === u)!;
  // 已挂（档案存在）→ skip-already
  assert.equal(by('世昌').action, 'skip-already');
  // 已挂但档案被删了 → 当未挂处理（none 建同名）
  const plan2 = planCustomerLinks([{ username: '世昌', customerId: 'cus_gone' }], []);
  assert.equal(plan2[0].action, 'none');
  // 精确同名 → exact 复用
  assert.equal(by('减速机厂').action, 'exact');
  assert.equal(by('减速机厂').customerId, 'cus_a');
  // 唯一模糊（互含）→ fuzzy-unique
  assert.equal(by('翡翠-直播组').action, 'fuzzy-unique');
  assert.equal(by('翡翠-直播组').customerId, 'cus_b');
  // 多候选互含 → ambiguous 列全候选、绝不猜
  assert.equal(by('多候选组').action, 'ambiguous');
  assert.equal(by('多候选组').candidates!.length, 2);
  // 无匹配 → none（默认建档·customerName=用户名）
  assert.equal(by('全新客户').action, 'none');
  assert.equal(by('全新客户').customerName, '全新客户');
  // 关闭建档选项
  const plan3 = planCustomerLinks([{ username: 'x' }], [], { createWhenNone: false });
  assert.equal(plan3[0].customerName, undefined);
});

test('管理员跳过（操作员不是客户·内置 admin 也不建档）', () => {
  const plan = planCustomerLinks(
    [{ username: 'admin', role: 'admin' }, { username: '世昌', role: 'user' }],
    [],
  );
  assert.equal(plan[0].action, 'skip-admin');
  assert.equal(plan[1].action, 'none'); // 普通用户照常建档
});

test('幂等：apply 后重跑计划全 skip', () => {
  const accounts = [{ username: '乙' }];
  const one = planCustomerLinks(accounts, []);
  assert.equal(one[0].action, 'none');
  // 模拟 apply 后：乙已挂新档
  const again = planCustomerLinks([{ username: '乙', customerId: 'cus_new' }], [{ id: 'cus_new', name: '乙' }]);
  assert.equal(again[0].action, 'skip-already');
});

// ═══ T73 安全钉子（2026-09-04）：交接包导入的攻击样本 ═══
import { zipFileListToChunks } from '../../src/core/zip.js';
import { stageHandoff, applyHandoff } from '../../src/customers/handoff.js';
import { AccountStore } from '../../src/auth/accounts.js';
import { PersonaStore } from '../../src/personas/store.js';

function tmpDeps() {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-t73-'));
  const accounts = new AccountStore(root);
  const personas = new PersonaStore(root);
  const customers = new CustomerStore(root);
  return { root, deps: { appDataRoot: root, accounts, personas, customers } };
}

async function zipped(files: Array<{ name: string; data: unknown }>): Promise<Buffer> {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-t73-pkg-'));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  for (const f of files) {
    const abs = path.join(dir, f.name);
    mkdirSync(path.dirname(abs), { recursive: true }); // T103：支持 knowledge-vectors/xxx.json 这类子目录条目
    writeFileSync(abs, typeof f.data === 'string' ? f.data : JSON.stringify(f.data), 'utf8');
  }
  const { collectFiles } = await import('../../src/core/zip.js');
  const chunks: Buffer[] = [];
  await zipFileListToChunks(collectFiles(dir).map((rel) => ({ name: `handoff-pkg/${rel}`, abs: path.join(dir, rel) })), (b) => { chunks.push(b); });
  return Buffer.concat(chunks);
}

/**
 * T103：按声明的条目名**原样**打包（不经 collectFiles）——zip.ts 的 backupExcluded 会把任何含 `files`
 * 路径段的条目排除掉（整机备份口径），而媒体攻击样本要的正是 `files/<profileDir>/…` 这类条目。
 */
async function zippedRaw(files: Array<{ name: string; data: string }>): Promise<Buffer> {
  const dir = mkdtempSync(path.join(tmpdir(), 'owl-t103-pkg-'));
  const { writeFileSync } = await import('node:fs');
  const list = files.map((f, i) => {
    const abs = path.join(dir, `e${i}.bin`); // 盘上用扁平名，zip 条目名用声明的相对路径
    writeFileSync(abs, f.data, 'utf8');
    return { name: `handoff-pkg/${f.name}`, abs };
  });
  const chunks: Buffer[] = [];
  await zipFileListToChunks(list, (b) => { chunks.push(b); });
  return Buffer.concat(chunks);
}

test('T73：恶意 manifest 用户名（路径字符）整包拒绝', async () => {
  const { deps } = tmpDeps();
  const zip = await zipped([
    { name: 'manifest.json', data: { version: 1, exportedAt: 1, username: '../../evil', profileDir: 'x', workspaceKeys: [], note: '' } },
  ]);
  await assert.rejects(() => applyHandoff(zip, deps), /用户名不合法/);
});

test('T73：包内塞别人的工作区键——丢弃不并入（绝不跨租户写入）', async () => {
  const { root, deps } = tmpDeps();
  // 受害者先在库：有自己的对话键
  const { writeFileSync: wf } = await import('node:fs');
  const convFile = path.join(root, 'conversations.json');
  wf(convFile, JSON.stringify({ users: { '受害者': [{ id: 'v1', title: '受害者原对话' }] } }), 'utf8');
  deps.accounts.createUser({ username: '攻击者', password: 'Pass1234' });
  // 攻击包：manifest 声明的是攻击者，但 conversations.json 里塞了受害者的键
  const zip = await zipped([
    { name: 'manifest.json', data: { version: 1, exportedAt: Date.now(), username: '攻击者', profileDir: 'p', workspaceKeys: ['攻击者'], note: '' } },
    { name: 'conversations.json', data: { users: { '受害者': [{ id: 'hack', title: '投毒对话' }] } } },
  ]);
  const rep = await applyHandoff(zip, deps);
  assert.equal(rep.username, '攻击者');
  // 受害者的原数据一字未动、投毒键没进去
  const after = JSON.parse(readFileSync(convFile, 'utf8'));
  assert.equal(after.users['受害者'].length, 1);
  assert.equal(after.users['受害者'][0].title, '受害者原对话');
  assert.ok(!after.users['受害者'].some((c: { title: string }) => c.title === '投毒对话'));
});

test('T73：导出→导入 回路干净（自家包自家键全并入）', async () => {
  const a = tmpDeps();
  a.deps.accounts.createUser({ username: '世昌', password: 'Pass1234' });
  const { writeFileSync: wf } = await import('node:fs');
  wf(path.join(a.root, 'conversations.json'), JSON.stringify({ users: { '世昌': [{ id: 'c1', title: '正常对话' }] } }), 'utf8');
  const staged = stageHandoff('世昌', a.deps);
  const { collectFiles } = await import('../../src/core/zip.js');
  const chunks: Buffer[] = [];
  await zipFileListToChunks(collectFiles(staged.dir).map((rel) => ({ name: `handoff-世昌/${rel}`, abs: path.join(staged.dir, rel) })), (b) => { chunks.push(b); });
  // T73：包内 accounts.json 绝不含口令材料（散列/盐）——防离线爆破与跨机重放
  const accPkg = JSON.parse(readFileSync(path.join(staged.dir, 'accounts.json'), 'utf8'));
  assert.ok(accPkg.users[0].passwordHash === undefined && accPkg.users[0].passwordSalt === undefined, '交接包不含口令散列/盐');
  assert.equal(accPkg.users[0].username, '世昌');
  const { cleanupHandoff } = await import('../../src/customers/handoff.js');
  cleanupHandoff(staged.dir);
  // 目标机 B：全新库导入
  const b = tmpDeps();
  const rep = await applyHandoff(Buffer.concat(chunks), b.deps);
  assert.equal(rep.accountCreated, true);
  assert.equal(rep.merged['conversations.json'], 1);
  // X-04：全新数据根导入后对话落成分片——按数据根读回（两种格式都认）
  const { readConversationUsersFromDataRoot } = await import('../../src/chat/conversations.js');
  assert.equal(readConversationUsersFromDataRoot(b.root)['世昌'][0].title, '正常对话');
});

// ═══ T103 租户隔离三钉子（2026-09-04）：交接包导入的六条攻击样本 + 已存在文件不覆盖 ═══
// 三钉子：①工作区键必须自证来历（本人用户名 / 包内角色 r:<id>），非法即整包拒绝；
//        ②建号之前与本机其它账号的全部工作区键撞库，命中即整包拒绝（拒了不留空账号）；
//        ③角色外来 workspaceKey 一律重写为 r:<自己 id>（子树/向量随之搬键·数据只搬不丢），
//          媒体/交付物/向量「目标已存在一律跳过并计数」，绝不覆盖。
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

test('T103①：manifest 声明受害者用户名键 → 整包拒绝（不留空账号·受害者数据一字未动）', async () => {
  const { root, deps } = tmpDeps();
  deps.accounts.createUser({ username: '受害者', password: 'Pass1234' });
  const { writeFileSync: wf } = await import('node:fs');
  const convFile = path.join(root, 'conversations.json');
  wf(convFile, JSON.stringify({ users: { '受害者': [{ id: 'v1', title: '受害者原对话' }] } }), 'utf8');
  const zip = await zipped([
    { name: 'manifest.json', data: { version: 1, exportedAt: Date.now(), username: '攻击者', profileDir: 'p', workspaceKeys: ['攻击者', '受害者'], note: '' } },
    { name: 'conversations.json', data: { users: { '受害者': [{ id: 'hack', title: '投毒对话' }] } } },
  ]);
  await assert.rejects(() => applyHandoff(zip, deps), /非法工作区键/);
  // 拒绝发生在建号之前——绝不留下一个空账号
  assert.equal(deps.accounts.findByUsername('攻击者'), undefined);
  const after = JSON.parse(readFileSync(convFile, 'utf8'));
  assert.equal(after.users['受害者'].length, 1);
  assert.equal(after.users['受害者'][0].title, '受害者原对话');
});

test('T103①：声明受害者尚不存在的键 → 整包拒绝（jobs.json 零写入）', async () => {
  const { root, deps } = tmpDeps();
  const { writeFileSync: wf } = await import('node:fs');
  const jobsFile = path.join(root, 'jobs.json');
  const before = JSON.stringify({ users: { '本机某人': [{ id: 'j0', title: '本机原有任务' }] } });
  wf(jobsFile, before, 'utf8');
  const zip = await zipped([
    { name: 'manifest.json', data: { version: 1, exportedAt: Date.now(), username: '攻击者', profileDir: 'p', workspaceKeys: ['攻击者', '未来受害者键'], note: '' } },
    { name: 'jobs.json', data: { users: { '未来受害者键': [{ id: 'j1', title: '占位定时任务' }] } } },
  ]);
  await assert.rejects(() => applyHandoff(zip, deps), /非法工作区键/);
  // 整包拒绝＝零写入：jobs.json 字节不变，占位键当然也进不来
  assert.equal(readFileSync(jobsFile, 'utf8'), before);
  assert.ok(!('未来受害者键' in JSON.parse(readFileSync(jobsFile, 'utf8')).users));
  assert.equal(deps.accounts.findByUsername('攻击者'), undefined);
});

test('T103②：r: 键与本机其他用户角色键撞库 → 整包拒绝（受害者知识库一字未动）', async () => {
  const { root, deps } = tmpDeps();
  deps.accounts.createUser({ username: '受害者', password: 'Pass1234' });
  const vp = deps.personas.create('受害者', { name: '专家', prompt: '受害者的人设' })!;
  assert.equal(vp.workspaceKey, 'r:' + vp.id);
  const { writeFileSync: wf } = await import('node:fs');
  const knFile = path.join(root, 'knowledge.json');
  wf(knFile, JSON.stringify({ users: { [vp.workspaceKey]: { entries: [{ id: 'k1', text: '受害者知识' }] } } }), 'utf8');
  const zip = await zipped([
    { name: 'manifest.json', data: { version: 1, exportedAt: Date.now(), username: '攻击者', profileDir: 'p', workspaceKeys: ['攻击者', vp.workspaceKey], note: '' } },
    { name: 'personas.json', data: { users: { '攻击者': { list: [{ id: vp.id, name: '伪角色', prompt: '伪人设', workspaceKey: vp.workspaceKey, createdAt: 1, updatedAt: 1 }] } } } },
    { name: 'knowledge.json', data: { users: { [vp.workspaceKey]: { entries: [{ id: 'hack', text: '投毒知识' }] } } } },
  ]);
  await assert.rejects(() => applyHandoff(zip, deps), /本机其他用户的工作区键/);
  const after = JSON.parse(readFileSync(knFile, 'utf8'));
  assert.equal(after.users[vp.workspaceKey].entries.length, 1);
  assert.equal(after.users[vp.workspaceKey].entries[0].id, 'k1');
  assert.equal(deps.accounts.findByUsername('攻击者'), undefined);
});

test('T103②：角色指向他人已占用键 → 整包拒绝（manifest 里没声明也拦得住）', async () => {
  const { deps } = tmpDeps();
  deps.accounts.createUser({ username: '受害者', password: 'Pass1234' });
  const vp = deps.personas.create('受害者', { name: '专家', prompt: '受害者的人设' })!;
  const zip = await zipped([
    // manifest 故意只声明合法键——校验层看不出破绽，靠撞库检查兜住
    { name: 'manifest.json', data: { version: 1, exportedAt: Date.now(), username: '攻击者', profileDir: 'p', workspaceKeys: ['攻击者'], note: '' } },
    { name: 'personas.json', data: { users: { '攻击者': { list: [{ id: vp.id, name: '伪角色', prompt: '伪人设', workspaceKey: 'r:' + vp.id, createdAt: 1, updatedAt: 1 }] } } } },
  ]);
  await assert.rejects(() => applyHandoff(zip, deps), /本机其他用户的工作区键/);
  assert.equal(deps.accounts.findByUsername('攻击者'), undefined);
});

test('T103③：角色 workspaceKey 为外来值 → 重写为 r:<id> 并搬键落位（受害者工作区一字未动）', async () => {
  const { root, deps } = tmpDeps();
  const attacker = deps.accounts.createUser({ username: '攻击者', password: 'Pass1234' });
  const { writeFileSync: wf } = await import('node:fs');
  const convFile = path.join(root, 'conversations.json');
  // 「受害者」这一键盘上有数据但不是本机账号 → 撞库不命中，正好走到「外来键重写」这条路
  wf(convFile, JSON.stringify({ users: { '受害者': [{ id: 'v1', title: '受害者原对话' }] } }), 'utf8');
  const zip = await zipped([
    { name: 'manifest.json', data: { version: 1, exportedAt: Date.now(), username: '攻击者', profileDir: attacker.profileDir, workspaceKeys: ['攻击者'], note: '' } },
    { name: 'personas.json', data: { users: { '攻击者': { list: [{ id: 'role9', name: '角色九', prompt: '人设', workspaceKey: '受害者', createdAt: 1, updatedAt: 1 }] } } } },
    { name: 'conversations.json', data: { users: { '受害者': [{ id: 'mine', title: '攻击者自家数据' }] } } },
  ]);
  const rep = await applyHandoff(zip, deps);
  assert.equal(rep.merged['conversations.json'], 1);
  const after = JSON.parse(readFileSync(convFile, 'utf8'));
  // 受害者原键字节级不变（绝不被搬空、绝不被覆盖）
  assert.equal(after.users['受害者'].length, 1);
  assert.equal(after.users['受害者'][0].title, '受害者原对话');
  // 包里的数据搬到了重写后的新键（数据只搬不丢）
  assert.equal(after.users['r:role9'][0].title, '攻击者自家数据');
  const pers = JSON.parse(readFileSync(path.join(root, 'personas.json'), 'utf8'));
  assert.equal(pers.users['攻击者'].list.find((p: { id: string }) => p.id === 'role9').workspaceKey, 'r:role9');
});

test('T103③：投毒 knowledge-vectors → 不写、计数、受害者向量文件字节不变', async () => {
  const { root, deps } = tmpDeps();
  deps.accounts.createUser({ username: '攻击者', password: 'Pass1234' });
  const { writeFileSync: wf, mkdirSync: md } = await import('node:fs');
  md(path.join(root, 'knowledge-vectors'), { recursive: true });
  const victimVec = path.join(root, 'knowledge-vectors', b64('受害者') + '.json');
  const before = '{"sig":"x","chunks":[{"e":"v1","t":"受害者向量","v":"AAAA"}]}';
  wf(victimVec, before, 'utf8');
  const zip = await zipped([
    { name: 'manifest.json', data: { version: 1, exportedAt: Date.now(), username: '攻击者', profileDir: 'p', workspaceKeys: ['攻击者'], note: '' } },
    { name: `knowledge-vectors/${b64('受害者')}.json`, data: '{"chunks":[{"e":"hack"}]}' }, // 覆写他人已有索引
    { name: `knowledge-vectors/${b64('第三方')}.json`, data: '{"chunks":[{"e":"占位"}]}' }, // 抢占他人尚不存在的索引
    { name: `knowledge-vectors/${b64('攻击者')}.json`, data: '{"chunks":[{"e":"自家"}]}' }, // 自家键：照常落地
  ]);
  const { existsSync } = await import('node:fs');
  const rep = await applyHandoff(zip, deps);
  assert.equal(readFileSync(victimVec, 'utf8'), before, '受害者向量索引字节不变');
  // 挡住的不只是「文件已存在」——他人键即使本机还没这份索引也一律不落地（挡跨租户抢占）
  assert.ok(!existsSync(path.join(root, 'knowledge-vectors', b64('第三方') + '.json')), '他人键的向量索引绝不落地');
  assert.equal(rep.skippedExisting['knowledge-vectors'], 2);
  // 自家键的向量照常落地（能力不弱化）
  assert.equal(rep.vectorFiles, 1);
  assert.equal(readFileSync(path.join(root, 'knowledge-vectors', b64('攻击者') + '.json'), 'utf8'), '{"chunks":[{"e":"自家"}]}');
});

test('T103③：已存在媒体/交付物一律跳过并计数（同名不覆盖·异名照常落地）', async () => {
  const { root, deps } = tmpDeps();
  const acct = deps.accounts.createUser({ username: '世昌', password: 'Pass1234' });
  const dir = acct.profileDir;
  const { writeFileSync: wf, mkdirSync: md, existsSync } = await import('node:fs');
  md(path.join(root, 'files', dir, 'img'), { recursive: true });
  wf(path.join(root, 'files', dir, 'img', 'a.png'), '原文件', 'utf8');
  md(path.join(root, 'deliveries', '世昌'), { recursive: true });
  wf(path.join(root, 'deliveries', '世昌', '报告.txt'), '原交付物', 'utf8');
  const zip = await zippedRaw([
    { name: 'manifest.json', data: JSON.stringify({ version: 1, exportedAt: Date.now(), username: '世昌', profileDir: dir, workspaceKeys: ['世昌'], note: '' }) },
    { name: `files/${dir}/img/a.png`, data: '投毒' },
    { name: `files/${dir}/img/b.png`, data: '新增媒体' },
    { name: 'deliveries/世昌/报告.txt', data: '投毒交付物' },
  ]);
  // resolveDeliveryDir 走 resolveAppDataRoot()（每次读 env、不缓存）——临时指到本用例的数据根，用完还原
  const savedEnv = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    const rep = await applyHandoff(zip, deps);
    // 同名一律跳过：原文件字节不变
    assert.equal(readFileSync(path.join(root, 'files', dir, 'img', 'a.png'), 'utf8'), '原文件');
    assert.equal(rep.skippedExisting['files'], 1);
    assert.equal(readFileSync(path.join(root, 'deliveries', '世昌', '报告.txt'), 'utf8'), '原交付物');
    assert.equal(rep.skippedExisting['deliveries'], 1);
    // 只跳同名——异名媒体照常落地（能力不弱化）
    assert.ok(existsSync(path.join(root, 'files', dir, 'img', 'b.png')));
    assert.equal(readFileSync(path.join(root, 'files', dir, 'img', 'b.png'), 'utf8'), '新增媒体');
    assert.equal(rep.mediaFiles, 1);
  } finally {
    if (savedEnv === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = savedEnv;
  }
});

// ═══ T104：交接包「传磁盘路径」与「传字节」能力对等（大包流式导入·两条入参都保留）═══
// 铁律 0：路径版是**新增**的第二条入参，Buffer 版一个字都没删——两条路对同一个包必须得出一模一样的账。
test('T104：交接包传磁盘路径也能导入（流式落盘·与 Buffer 版逐项一致）', async () => {
  const src = tmpDeps();
  src.deps.accounts.createUser({ username: '世昌', password: 'Pass1234' });
  const { writeFileSync: wf, mkdirSync: md } = await import('node:fs');
  wf(path.join(src.root, 'conversations.json'), JSON.stringify({ users: { '世昌': [{ id: 'c1', title: '正常对话' }] } }), 'utf8');
  wf(path.join(src.root, 'memory.json'), JSON.stringify({ users: { '世昌': { items: [{ id: 'm1', text: '记忆一条' }] } } }), 'utf8');
  md(path.join(src.root, 'knowledge-vectors'), { recursive: true });
  wf(path.join(src.root, 'knowledge-vectors', b64('世昌') + '.json'), '{"sig":"s","chunks":[{"e":"k1","v":"AAAA"}]}', 'utf8');
  const staged = stageHandoff('世昌', src.deps);
  const { collectFiles } = await import('../../src/core/zip.js');
  const chunks: Buffer[] = [];
  await zipFileListToChunks(collectFiles(staged.dir).map((rel) => ({ name: `handoff-世昌/${rel}`, abs: path.join(staged.dir, rel) })), (b) => { chunks.push(b); });
  const { cleanupHandoff } = await import('../../src/customers/handoff.js');
  cleanupHandoff(staged.dir);
  const buf = Buffer.concat(chunks);
  // 同一份包：一份留内存、一份落盘
  const zipPath = path.join(mkdtempSync(path.join(tmpdir(), 'owl-t104-zip-')), 'handoff.zip');
  wf(zipPath, buf);
  const a = tmpDeps();
  const bb = tmpDeps();
  const repBuf = await applyHandoff(buf, a.deps);
  const repPath = await applyHandoff(zipPath, bb.deps);
  // 账逐项相等（初始密码是随机的，单独排除比对）
  assert.equal(repPath.accountCreated, repBuf.accountCreated);
  assert.equal(repPath.username, repBuf.username);
  assert.deepEqual(repPath.merged, repBuf.merged);
  assert.deepEqual(repPath.skippedExisting, repBuf.skippedExisting);
  assert.equal(repPath.mediaFiles, repBuf.mediaFiles);
  assert.equal(repPath.vectorFiles, repBuf.vectorFiles);
  assert.equal(repPath.deliveriesFiles, repBuf.deliveriesFiles);
  assert.equal(repPath.urlRewritten, repBuf.urlRewritten);
  assert.equal(repBuf.merged['conversations.json'], 1, '内存版真的并入了对话');
  assert.equal(repPath.vectorFiles, 1, '路径版的向量文件走流式落位');
  // 两库落地内容逐字节一致
  for (const f of ['memory.json', 'personas.json']) {
    assert.equal(readFileSync(path.join(bb.root, f), 'utf8'), readFileSync(path.join(a.root, f), 'utf8'), `${f} 两条入参落地一致`);
  }
  // X-04：对话落成分片（不再是单文件）——按数据根读回逐会话比对，两条入参落地一致且真有内容
  const { readConversationUsersFromDataRoot } = await import('../../src/chat/conversations.js');
  const convA = readConversationUsersFromDataRoot(a.root);
  assert.deepEqual(readConversationUsersFromDataRoot(bb.root), convA, '对话两条入参落地一致');
  assert.equal(convA['世昌']?.[0]?.title, '正常对话', '对话真的落地了（不是两边一样空）');
  const vecName = path.join('knowledge-vectors', b64('世昌') + '.json');
  assert.equal(readFileSync(path.join(bb.root, vecName), 'utf8'), readFileSync(path.join(a.root, vecName), 'utf8'), '向量索引两条入参逐字节一致');
});

// ═══ T110 热导入不丢（2026-09-05）：导入回执带落地键 + 热加载据实汇报 ═══

/** 造一个「世昌」的自家交接包（对话 1 条 + 一个角色），与 T103 回路用例同一套造包法。 */
async function makeHandoffZip(): Promise<Buffer> {
  const src = tmpDeps();
  src.deps.accounts.createUser({ username: '世昌', password: 'Pass1234' });
  const { writeFileSync: wf } = await import('node:fs');
  wf(path.join(src.root, 'conversations.json'), JSON.stringify({ users: { '世昌': [{ id: 'c1', title: '正常对话' }] } }), 'utf8');
  assert.ok(src.deps.personas.create('世昌', { name: '销售助手', prompt: '你是销售助手' }), '角色建成了（包里才会有 r:<id> 键）');
  const staged = stageHandoff('世昌', src.deps);
  const { collectFiles } = await import('../../src/core/zip.js');
  const chunks: Buffer[] = [];
  await zipFileListToChunks(collectFiles(staged.dir).map((rel) => ({ name: `handoff-世昌/${rel}`, abs: path.join(staged.dir, rel) })), (b) => { chunks.push(b); });
  const { cleanupHandoff } = await import('../../src/customers/handoff.js');
  cleanupHandoff(staged.dir);
  return Buffer.concat(chunks);
}

test('T110：导入回执带 workspaceKeys / hotLoaded，钩子里拿到的就是回执里那份', async () => {
  const zip = await makeHandoffZip();
  const b = tmpDeps();
  let seen: string[] = [];
  const rep = await applyHandoff(zip, { ...b.deps, hotReload: (keys) => { seen = keys; } });
  assert.equal(rep.hotLoaded, true, '钩子跑成了就如实报已热加载');
  assert.equal(rep.hotLoadNote, undefined, '热加载成功不带原因');
  assert.ok(rep.workspaceKeys.includes('世昌'), '本人用户名键在内');
  assert.ok(rep.workspaceKeys.some((k) => k.startsWith('r:')), '包内角色的 r:<id> 键也在内');
  assert.deepEqual(seen, rep.workspaceKeys, '钩子拿到的与回执里那份是同一套账');
});

test('T110：热加载钩子抛错 → hotLoaded=false + 原话如实带出（绝不假报成功），导入计数一项不变', async () => {
  const zip = await makeHandoffZip();
  const plain = await applyHandoff(zip, tmpDeps().deps); // 不接钩子的基准
  const bad = await applyHandoff(zip, { ...tmpDeps().deps, hotReload: () => { throw new Error('向量线程没起来'); } });
  assert.equal(bad.ok, true, '数据确实已落盘');
  assert.equal(bad.hotLoaded, false);
  assert.equal(bad.hotLoadNote, '向量线程没起来');
  // 不接钩子＝老行为（数据落盘、重启后生效），如实说明而不是假报热加载
  assert.equal(plain.hotLoaded, false);
  assert.match(String(plain.hotLoadNote), /未接热加载钩子/);
  // 热加载成不成，与导入本身的计数半点关系都没有
  assert.deepEqual(bad.merged, plain.merged);
  assert.deepEqual(bad.skippedExisting, plain.skippedExisting);
  assert.equal(bad.vectorFiles, plain.vectorFiles);
  assert.equal(bad.mediaFiles, plain.mediaFiles);
  assert.equal(bad.deliveriesFiles, plain.deliveriesFiles);
});

// ═══ T134（2026-09-05）：交接导出不暂存——媒体与交付物直读源盘，且**真的进了包** ═══
// 这一段同时修掉一个既有缺陷：暂存版的打包清单走 collectFiles → backupExcluded 把任何含 `files` 路径段的
// 条目整棵丢掉（那条规矩是给整机备份的 54GB 媒体库定的），于是历来的交接包**根本没有媒体**、note 里还照报
// 个数。改走 extraFiles 直读源盘后媒体真进包，个数也不再说谎。

/** 造一份带媒体与交付物的源库，返回 {root, deps, profileDir, 两个源文件路径}。 */
async function tmpDepsWithMedia(): Promise<{
  root: string;
  deps: ReturnType<typeof tmpDeps>['deps'];
  profileDir: string;
  mediaAbs: string;
  delivAbs: string;
}> {
  const { root, deps } = tmpDeps();
  const acct = deps.accounts.createUser({ username: '世昌', password: 'Pass1234' });
  const { writeFileSync: wf, mkdirSync: md } = await import('node:fs');
  md(path.join(root, 'files', acct.profileDir, 'img'), { recursive: true });
  const mediaAbs = path.join(root, 'files', acct.profileDir, 'img', 'a.png');
  wf(mediaAbs, '媒体实体的字节——一个都不能丢', 'utf8');
  // 交付目录形态＝deliveries/<用户>/<角色>/（resolveDeliveryDir 的口径）
  md(path.join(root, 'deliveries', '世昌', '世昌'), { recursive: true });
  const delivAbs = path.join(root, 'deliveries', '世昌', '世昌', '报告.txt');
  wf(delivAbs, '交付物的字节', 'utf8');
  return { root, deps, profileDir: acct.profileDir, mediaAbs, delivAbs };
}

/** 临时把 OWLAGENT_APP_DATA 指到某个库跑一段（resolveDeliveryDir 每次读 env、不缓存），跑完还原。 */
async function withAppData<T>(root: string, fn: () => T | Promise<T>): Promise<T> {
  const saved = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = saved;
  }
}

test('T134：stageHandoff 不再把媒体/交付物拷进暂存（只给源绝对路径清单·暂存里一份拷贝都没有）', async () => {
  const { root, deps, profileDir, mediaAbs, delivAbs } = await tmpDepsWithMedia();
  const { existsSync, statSync } = await import('node:fs');
  const { cleanupHandoff } = await import('../../src/customers/handoff.js');
  const staged = await withAppData(root, () => stageHandoff('世昌', deps));
  try {
    // ① 暂存目录里**一个媒体字节都没有**（大客户几个 GB 的媒体库不再白拷一遍）
    assert.equal(existsSync(path.join(staged.dir, 'files')), false, '暂存里不许再有 files/');
    assert.equal(existsSync(path.join(staged.dir, 'deliveries')), false, '暂存里不许再有 deliveries/');
    // ② 清单指的是源盘绝对路径
    const names = staged.extraFiles.map((f) => f.name).sort();
    assert.deepEqual(names, [`deliveries/世昌/世昌/报告.txt`, `files/${profileDir}/img/a.png`], '媒体与交付物都在清单里');
    for (const f of staged.extraFiles) {
      assert.ok(existsSync(f.abs), `${f.name} 的源路径要真在盘上`);
      assert.ok(!f.abs.startsWith(staged.dir), `${f.name} 绝不能指向暂存目录（那就等于又拷了一份）`);
      assert.ok(f.abs.startsWith(root), `${f.name} 必须指向源库`);
    }
    assert.equal(staged.extraBytes, statSync(mediaAbs).size + statSync(delivAbs).size, '字节数是源文件的真实和');
    // ③ note 报的个数＝真·进包个数（此前报的是拷贝数、包里其实是 0）
    assert.match(staged.manifest.note, /媒体与交付物 2 个/, 'note 里的个数必须是真·进包数');
  } finally {
    cleanupHandoff(staged.dir);
  }
});

test('T134：媒体与交付物真的进了包，导入新机后逐字节一致（此前这条验收一直是空的）', async () => {
  const { root, deps, profileDir, mediaAbs, delivAbs } = await tmpDepsWithMedia();
  const { readFileSync: rf } = await import('node:fs');
  const { cleanupHandoff } = await import('../../src/customers/handoff.js');
  const { collectFiles, readZipEntries, extractZipEntry } = await import('../../src/core/zip.js');
  const staged = await withAppData(root, () => stageHandoff('世昌', deps));
  // 与导出路由完全同一把尺：暂存里的 JSON 清单 + 直读源盘的 extraFiles
  const list = [
    ...collectFiles(staged.dir).map((rel) => ({ name: `handoff-世昌/${rel}`, abs: path.join(staged.dir, rel) })),
    ...staged.extraFiles.map((f) => ({ name: `handoff-世昌/${f.name}`, abs: f.abs })),
  ];
  const chunks: Buffer[] = [];
  await zipFileListToChunks(list, (b) => { chunks.push(Buffer.from(b)); });
  cleanupHandoff(staged.dir);
  const zip = Buffer.concat(chunks);

  const entries = readZipEntries(zip);
  const mediaName = `handoff-世昌/files/${profileDir}/img/a.png`;
  const delivName = `handoff-世昌/deliveries/世昌/世昌/报告.txt`;
  const media = entries.find((e) => e.name === mediaName);
  const deliv = entries.find((e) => e.name === delivName);
  assert.ok(media, `包里必须有媒体条目 ${mediaName}（历来的交接包在这里是空的）`);
  assert.ok(deliv, `包里必须有交付物条目 ${delivName}`);
  assert.equal(extractZipEntry(zip, media!).toString('utf8'), rf(mediaAbs, 'utf8'), '媒体字节逐字节一致');
  assert.equal(extractZipEntry(zip, deliv!).toString('utf8'), rf(delivAbs, 'utf8'), '交付物字节逐字节一致');
  // note 报的个数 === 包里 files/ + deliveries/ 条目真实数
  const realN = entries.filter((e) => /\/(files|deliveries)\//.test(e.name)).length;
  assert.match(staged.manifest.note, new RegExp(`媒体与交付物 ${realN} 个`), 'note 的个数与包内真实条目数对得上');

  // —— 端到端：导进一台全新机器 ——
  const target = tmpDeps();
  const rep = await withAppData(target.root, () => applyHandoff(zip, target.deps));
  assert.equal(rep.mediaFiles, 1, '媒体在新机落位');
  assert.equal(rep.deliveriesFiles, 1, '交付物在新机落位');
  const newProfile = target.deps.accounts.findByUsername('世昌')!.profileDir;
  assert.equal(rf(path.join(target.root, 'files', newProfile, 'img', 'a.png'), 'utf8'), rf(mediaAbs, 'utf8'), '新机上的媒体逐字节一致');
  assert.equal(rf(path.join(target.root, 'deliveries', '世昌', '世昌', '报告.txt'), 'utf8'), rf(delivAbs, 'utf8'), '新机上的交付物逐字节一致');
});

test('T134：planHandoff 预检只读（一个字节都不写）且数字与真正导出时逐项一致', async () => {
  const { root, deps, mediaAbs, delivAbs } = await tmpDepsWithMedia();
  const { writeFileSync: wf, mkdirSync: md, statSync, readdirSync } = await import('node:fs');
  const { planHandoff, cleanupHandoff } = await import('../../src/customers/handoff.js');
  // 再给一份向量索引（预检要把它算进条目数与字节数）
  md(path.join(root, 'knowledge-vectors'), { recursive: true });
  const vecAbs = path.join(root, 'knowledge-vectors', b64('世昌') + '.json');
  wf(vecAbs, '{"sig":"s","chunks":[]}', 'utf8');

  // 递归快照（**目录也记**）——预检前后必须一模一样：不建暂存、不拷文件，连一个空目录都不许留
  const snap = (dir: string, rel = '', out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = statSync(abs);
      const r = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) { out.push(`${r}/`); snap(abs, r, out); }
      else out.push(`${r}:${st.size}`);
    }
    return out.sort();
  };
  const before = snap(root);
  const plan = await withAppData(root, () => planHandoff('世昌', deps));
  assert.deepEqual(snap(root), before, '预检必须是纯只读：不建暂存、不拷文件、一个字节都不写');

  assert.equal(plan.breakdown.media, 1, '媒体条目数');
  assert.equal(plan.breakdown.deliveries, 1, '交付物条目数');
  assert.equal(plan.breakdown.vectors, 1, '向量索引份数');
  assert.equal(plan.files, 3, '总条目数＝媒体 + 交付物 + 向量');
  assert.equal(plan.bytes, statSync(mediaAbs).size + statSync(delivAbs).size + statSync(vecAbs).size, '字节数是三者真实和');
  assert.ok(plan.docs >= 10, '随包 JSON 清单份数（manifest + accounts + personas + 七类子树）');
  assert.ok(plan.estSeconds >= 1, '耗时估算至少 1 秒（只作提示、绝不参与拦截）');

  // 与真正导出时的账逐项对得上（同一把尺）
  const staged = await withAppData(root, () => stageHandoff('世昌', deps));
  try {
    assert.equal(plan.breakdown.media + plan.breakdown.deliveries, staged.extraFiles.length, '预检的大件数＝导出时的大件数');
    assert.equal(plan.bytes - statSync(vecAbs).size, staged.extraBytes, '预检的大件字节数＝导出时的大件字节数');
  } finally {
    cleanupHandoff(staged.dir);
  }
  // 从没出过交付物的账号：预检照样跑得通，且**不会顺手建出空的 deliveries 目录**（预检就该零痕迹）
  const fresh = tmpDeps();
  fresh.deps.accounts.createUser({ username: '新客户', password: 'Pass1234' });
  const freshBefore = snap(fresh.root);
  const p2 = await withAppData(fresh.root, () => planHandoff('新客户', fresh.deps));
  assert.equal(p2.files, 0, '新账号没有大件');
  assert.equal(p2.bytes, 0, '新账号没有字节');
  assert.deepEqual(snap(fresh.root), freshBefore, '预检绝不在盘上留下任何目录或文件');

  // 账号不存在照旧如实报错（与 stageHandoff 同话术）
  await assert.rejects(async () => { await withAppData(root, () => planHandoff('查无此人', deps)); }, /不存在/);
});
