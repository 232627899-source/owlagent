/* 账号改名·数据迁移门禁（2026-09-21·用户「用户名软翼改名为示例」）：临时数据根里造出全部按用户名分区的数据形态，真跑 renameAccountData——
   ① 空跑只算不写、冲突就拒（目标名在任一处已有数据 → 一个字节不写）；② 真跑先快照再改，每一处都搬到新名下、旧名一处不留（残留扫描为空）；
   ③ 知识库分片改完真店（KnowledgeStore）读得回来；④ 改完再跑一遍＝无事可做（幂等）。不扫源码文本。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { KnowledgeStore, SHARED_KB_KEY } from '../../src/knowledge/store.js';
import { hexSafeSeg, shardSeg } from '../../src/core/strbits.js';
import { deepRename, renameAccountData, scanResiduals } from '../../src/users/rename.js';
import { AccountStore } from '../../src/auth/accounts.js';
import { createUsersRouter, type RenameSupport } from '../../src/users/routes.js';
import { lastHandlerFor, mockRes, callHandler } from '../regression-helpers.js';

const FROM = '软翼';
const TO = '示例';
const j = (v: unknown) => JSON.stringify(v, null, 1);
const w = (root: string, rel: string, v: unknown) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof v === 'string' ? v : j(v));
};
const r = (root: string, rel: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as Record<string, unknown>;
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** 造一整套按用户名分区的数据（形态按各 store 的真实写法）。 */
function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rename-'));
  w(root, 'memory.json', { users: { [FROM]: { facts: [{ text: '老板姓王', at: 1 }], preferences: [] }, admin: { facts: [], preferences: [] } } });
  w(root, 'skills.json', { users: { [FROM]: { list: [{ id: 's1', name: '周报' }] } }, sharedOptOut: { [FROM]: true } });
  w(root, 'jobs.json', { users: { [FROM]: [{ id: 'j1', username: FROM, workspaceKey: FROM, prompt: '每周一' }] }, archived: { [FROM]: [] } });
  w(root, 'gateway-access.json', { configs: { [`${FROM}::wecom`]: { mode: 'all' } }, members: { [`${FROM}::wecom`]: ['a'] } });
  w(root, 'personas.json', { users: { [FROM]: { list: [{ id: 'r1', name: '销售', workspaceKey: 'r:r1' }, { id: 'r0', name: '默认', workspaceKey: FROM }], activeId: 'r1' } } });
  w(root, 'seed-state.json', { accounts: { [FROM]: { seedVersion: 3, roles: { chief: { workspaceKey: FROM } } } } });
  w(root, 'usage.json', { users: { [FROM]: { events: [{ workspaceKey: FROM, tok: 1 }] }, 'r:r1': { events: [] } } });
  w(root, 'alerts.json', { issues: { k1: { key: 'k1', to: FROM, text: '通道断了' } } });
  w(root, 'sessions.json', { sessions: [{ token: 't1', username: FROM }, { token: 't2', username: 'admin', impersonatedBy: FROM }] });
  w(root, 'apiservice.json', { enabled: true, keys: [{ id: 'k1', username: FROM, hash: 'x' }] });
  w(root, 'models.json', { users: { [FROM]: { providers: [] } }, shares: [{ from: FROM, to: 'admin' }] });
  w(root, 'customers.json', { customers: [{ id: 'c1', name: FROM }] });
  w(root, path.join('rpa', 'notify-settings.json'), { [FROM]: { on: true } });
  w(root, 'kbtasks.json', { users: { [FROM]: { list: [{ id: 'k1', username: FROM, folder: 'D:/x' }] } } });
  w(root, 'studio-jobs.json', { users: { [FROM]: [{ id: 'sj', username: FROM, workspaceKey: FROM, profileDir: 'ruanyi-x' }] } });
  w(root, 'media-tasks.json', { tasks: [{ id: 'mt', username: FROM, workspaceKey: FROM, profileDir: 'ruanyi-x' }] });
  w(root, 'chat-outputs.json', { users: { [FROM]: { c1: [{ url: '/api/media/ruanyi-x/a.docx' }] } } });
  // 知识库：真店写分片 + 退订共享库（_meta.json 里落 sharedOptOut）
  const kb = new KnowledgeStore(root);
  kb.create(FROM, { title: '产品手册', content: '型号命名规则：UR = 潜伏式AGV。' } as never);
  kb.setSharedSubscribed(FROM, false);
  w(root, path.join('knowledge-vectors', b64url(FROM) + '.json'), { sig: 'local:x', chunks: [] });
  w(root, path.join('knowledge-facts', 'events.ndjson'), [j0({ type: 'doc', doc: { entryId: 'e1', space: FROM, title: 'x' } }), j0({ type: 'ev', ev: { username: FROM, entryId: 'e1' } }), ''].join('\n'));
  // 对话分片目录 + 顺序表
  w(root, path.join('conversations', shardSeg(FROM), '_order.json'), { user: FROM, ids: ['c1'] });
  w(root, path.join('conversations', shardSeg(FROM), 'c1.json'), { id: 'c1', title: '第一次对话', messages: [] });
  w(root, path.join('job-runs', hexSafeSeg(FROM), 'j1', '1.ndjson'), '{"step":1}\n');
  w(root, path.join('workspace', 'job-' + hexSafeSeg(FROM), 'j1', 'draft.md'), 'x');
  w(root, path.join('deliveries', FROM, FROM, '方案.docx'), 'x');
  w(root, path.join('deliveries', FROM, 'r_r1', '周报.docx'), 'x');
  w(root, path.join('seed-backups', FROM, '2026', 'chief.json'), { workspaceKey: FROM });
  // RPA 流程工作区（引擎 FlowStore：rpa/workspaces/<工作区>/flows + runs；流程 / 历史版本 / 运行账里都记着 ws）
  w(root, path.join('rpa', 'workspaces', FROM, 'flows', 'rpa_1.json'), { id: 'rpa_1', name: '周报流程', ws: FROM, steps: [] });
  w(root, path.join('rpa', 'workspaces', FROM, 'flows', '_versions', 'rpa_1', 'v1.json'), { id: 'rpa_1', version: 1, ws: FROM });
  w(root, path.join('rpa', 'workspaces', FROM, 'runs', 'run_1.json'), { id: 'run_1', flow: 'rpa_1', ws: FROM, ok: true });
  return root;
}
function j0(v: unknown): string {
  return JSON.stringify(v);
}
function treeHash(root: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const n of fs.readdirSync(d).sort()) {
      const f = path.join(d, n);
      const st = fs.statSync(f);
      h.update(path.relative(root, f));
      if (st.isDirectory()) walk(f);
      else h.update(fs.readFileSync(f));
    }
  };
  walk(root);
  return h.digest('hex');
}

test('deepRename：只改分区表的键、ID 字段的值、复合键前缀；恰好同名的别的键 / 值不动', () => {
  const doc = { users: { [FROM]: { name: FROM, tags: [FROM], workspaceKey: FROM } }, title: FROM, list: [{ username: FROM, note: FROM }], [`${FROM}::wecom`]: 1 };
  const n = deepRename(doc, FROM, TO, { rootIsMap: false });
  assert.deepEqual(doc, { users: { [TO]: { name: FROM, tags: [FROM], workspaceKey: TO } }, title: FROM, list: [{ username: TO, note: FROM }], [`${TO}::wecom`]: 1 });
  assert.equal(n, 4, '改了：一个键、一个 workspaceKey、一个 username、一个复合键');
});

test('空跑只算不写；目标名在任一处已有数据 → 拒绝、一个字节不写', () => {
  const root = fixture();
  try {
    const before = treeHash(root);
    const dry = renameAccountData(root, FROM, TO, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.deepEqual(dry.conflicts, []);
    assert.ok(dry.steps.filter((s) => s.changed > 0).length >= 18, `空跑列出要动的地方（实得 ${dry.steps.filter((s) => s.changed > 0).length} 处）`);
    assert.equal(treeHash(root), before, '空跑一个字节不写');
    // 冲突：目标名已有记忆
    const mem = r(root, 'memory.json') as { users: Record<string, unknown> };
    mem.users[TO] = { facts: [], preferences: [] };
    w(root, 'memory.json', mem);
    const conflict = renameAccountData(root, FROM, TO, { dryRun: false });
    assert.equal(conflict.ok, false);
    assert.ok(conflict.conflicts.some((c) => c.includes('memory.json')), `冲突要点名（实得 ${conflict.conflicts.join(' | ')}）`);
    assert.ok(!fs.existsSync(path.join(root, 'rename-snapshots')), '拒绝时连快照都不建');
    assert.ok(fs.existsSync(path.join(root, 'conversations', shardSeg(FROM))), '拒绝时旧目录原样');
    // 目标名只在「旧名没东西要搬」的那一处有旧数据（如早已删号的同名账号留下的登录锁）→ 不拦，只提醒
    delete mem.users[TO];
    w(root, 'memory.json', mem);
    w(root, 'login-locks.json', { locks: { [TO]: { until: 1 } } });
    const warn = renameAccountData(root, FROM, TO, { dryRun: true });
    assert.equal(warn.ok, true, warn.conflicts.join(' | '));
    assert.deepEqual(warn.conflicts, []);
    assert.ok(warn.warnings.some((x) => x.includes('login-locks.json')), `提醒要点名（实得 ${warn.warnings.join(' | ')}）`);
    fs.rmSync(path.join(root, 'login-locks.json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('真跑：先快照再改，十几处数据全搬到新名下，旧名一处不留；知识库真店读得回来；再跑一遍＝无事可做', () => {
  const root = fixture();
  try {
    const rep = renameAccountData(root, FROM, TO, { dryRun: false, now: Date.UTC(2026, 8, 21, 12) });
    assert.equal(rep.ok, true, rep.conflicts.join(' | '));
    assert.deepEqual(rep.residuals, [], `旧名一处不留（实得残留：${rep.residuals.join(' | ')}）`);
    // 按用户名分区的表
    assert.ok(r(root, 'memory.json').users && (r(root, 'memory.json').users as Record<string, unknown>)[TO] && !(r(root, 'memory.json').users as Record<string, unknown>)[FROM], '记忆搬家');
    const sk = r(root, 'skills.json') as { users: Record<string, unknown>; sharedOptOut: Record<string, unknown> };
    assert.ok(sk.users[TO] && sk.sharedOptOut[TO] === true && !sk.sharedOptOut[FROM], '技能 + 共享库退订按账号搬家');
    const jobs = r(root, 'jobs.json') as { users: Record<string, Array<{ username: string; workspaceKey: string }>>; archived: Record<string, unknown> };
    assert.equal(jobs.users[TO][0].username, TO);
    assert.equal(jobs.users[TO][0].workspaceKey, TO);
    assert.ok(jobs.archived[TO] && !jobs.archived[FROM]);
    const ga = r(root, 'gateway-access.json') as { configs: Record<string, unknown>; members: Record<string, unknown> };
    assert.ok(ga.configs[`${TO}::wecom`] && ga.members[`${TO}::wecom`] && !ga.configs[`${FROM}::wecom`], '复合键改前缀');
    const per = r(root, 'personas.json') as { users: Record<string, { list: Array<{ workspaceKey: string }> }> };
    assert.deepEqual(per.users[TO].list.map((p) => p.workspaceKey), ['r:r1', TO], '角色键 r: 不动、默认角色键跟着改');
    const seed = r(root, 'seed-state.json') as { accounts: Record<string, { roles: { chief: { workspaceKey: string } } }> };
    assert.equal(seed.accounts[TO].roles.chief.workspaceKey, TO);
    const usage = r(root, 'usage.json') as { users: Record<string, unknown> };
    assert.ok(usage.users[TO] && usage.users['r:r1'] && !usage.users[FROM], '用量：账号键搬家、r: 键原样');
    assert.equal((r(root, 'alerts.json') as { issues: { k1: { to: string } } }).issues.k1.to, TO);
    const ses = r(root, 'sessions.json') as { sessions: Array<{ username: string; impersonatedBy?: string }> };
    assert.deepEqual(ses.sessions.map((s) => s.username), [TO, 'admin']);
    assert.equal(ses.sessions[1].impersonatedBy, TO, '代登记录里的操作者也改');
    assert.equal((r(root, 'apiservice.json') as { keys: Array<{ username: string }> }).keys[0].username, TO, '对外接口密钥归属改、密钥本身不动');
    const models = r(root, 'models.json') as { users: Record<string, unknown>; shares: Array<{ from: string }> };
    assert.ok(models.users[TO] && models.shares[0].from === TO);
    assert.equal((r(root, 'customers.json') as { customers: Array<{ name: string }> }).customers[0].name, TO, '客户档案同名跟着改');
    const notify = r(root, path.join('rpa', 'notify-settings.json'));
    assert.ok(notify[TO] && !notify[FROM], '整份文件就是一张表的也改');
    assert.equal((r(root, 'kbtasks.json') as { users: Record<string, { list: Array<{ username: string }> }> }).users[TO].list[0].username, TO);
    assert.equal((r(root, 'media-tasks.json') as { tasks: Array<{ username: string; profileDir: string }> }).tasks[0].username, TO);
    assert.equal((r(root, 'media-tasks.json') as { tasks: Array<{ profileDir: string }> }).tasks[0].profileDir, 'ruanyi-x', 'profileDir 刻意不改（媒体库目录不搬）');
    assert.ok((r(root, 'chat-outputs.json').users as Record<string, unknown>)[TO]);
    // 知识库：分片文件名 + 文件里的 user 一起改，真店读得回来；退订状态跟着搬
    const kb = new KnowledgeStore(root);
    assert.equal(kb.list(TO).entries.length, 1, '新名下读到那条资料');
    assert.equal(kb.list(TO).entries[0].title, '产品手册');
    assert.equal(kb.list(FROM).entries.length, 0);
    assert.equal(kb.isSharedSubscribed(TO), false, '共享库退订状态随账号搬');
    assert.ok(fs.existsSync(path.join(root, 'knowledge-vectors', b64url(TO) + '.json')) && !fs.existsSync(path.join(root, 'knowledge-vectors', b64url(FROM) + '.json')), '向量文件改名');
    const facts = fs.readFileSync(path.join(root, 'knowledge-facts', 'events.ndjson'), 'utf8');
    assert.ok(!facts.includes(FROM) && facts.includes(`"space":"${TO}"`) && facts.includes(`"username":"${TO}"`), '影子事实层逐行改');
    // 目录
    assert.ok(fs.existsSync(path.join(root, 'conversations', shardSeg(TO), 'c1.json')) && !fs.existsSync(path.join(root, 'conversations', shardSeg(FROM))), '对话分片目录改名');
    assert.equal((r(root, path.join('conversations', shardSeg(TO), '_order.json')) as { user: string }).user, TO, '顺序表里的 user 一起改');
    assert.ok(fs.existsSync(path.join(root, 'job-runs', hexSafeSeg(TO), 'j1', '1.ndjson')));
    assert.ok(fs.existsSync(path.join(root, 'workspace', 'job-' + hexSafeSeg(TO), 'j1', 'draft.md')));
    assert.ok(fs.existsSync(path.join(root, 'deliveries', TO, TO, '方案.docx')) && fs.existsSync(path.join(root, 'deliveries', TO, 'r_r1', '周报.docx')), '交付目录两层都改');
    assert.ok(fs.existsSync(path.join(root, 'seed-backups', TO, '2026', 'chief.json')));
    // RPA 流程工作区：目录改名 + 流程 / 历史版本 / 运行账里的 ws 逐份改（真机第一次改名漏掉的那处）
    assert.ok(fs.existsSync(path.join(root, 'rpa', 'workspaces', TO, 'flows', 'rpa_1.json')) && !fs.existsSync(path.join(root, 'rpa', 'workspaces', FROM)), 'RPA 工作区目录改名');
    assert.equal((r(root, path.join('rpa', 'workspaces', TO, 'flows', 'rpa_1.json')) as { ws: string }).ws, TO);
    assert.equal((r(root, path.join('rpa', 'workspaces', TO, 'flows', '_versions', 'rpa_1', 'v1.json')) as { ws: string }).ws, TO, '历史版本（第五层目录）也改');
    assert.equal((r(root, path.join('rpa', 'workspaces', TO, 'runs', 'run_1.json')) as { ws: string }).ws, TO);
    assert.ok(rep.steps.some((s) => s.action === 'rewrite-json' && s.changed === 3), 'RPA 三份 JSON 记进回执');
    // 快照：改之前的原样
    assert.ok(rep.snapshotDir && fs.existsSync(path.join(rep.snapshotDir, 'memory.json')));
    assert.ok((r(rep.snapshotDir!, 'memory.json').users as Record<string, unknown>)[FROM], '快照里还是旧名（改坏了能拷回）');
    assert.ok(fs.existsSync(path.join(rep.snapshotDir!, 'conversations', shardSeg(FROM), 'c1.json')));
    assert.ok(fs.existsSync(path.join(rep.snapshotDir!, 'README.txt')));
    // 残留扫描（独立再扫一遍，与回执一致）；快照目录不算残留
    assert.deepEqual(scanResiduals(root, FROM), []);
    // 幂等：再跑一遍＝无事可做
    const again = renameAccountData(root, FROM, TO, { dryRun: true });
    assert.equal(again.ok, true);
    assert.equal(again.steps.filter((s) => s.changed > 0).length, 0, '改完再跑，一处都不用动');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RPA 的数据不在后端数据根里（便携模式直接启动后端）→ 两处都搬、快照分开放、冲突两处都查；同一个目录时和原来一样', async () => {
  const root = fixture();
  const rpaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rename-rpa-'));
  try {
    const at = (ws: string, ...rest: string[]) => path.join('rpa', 'workspaces', ws, ...rest);
    w(rpaRoot, path.join('rpa', 'notify-settings.json'), { [FROM]: { on: true } });
    w(rpaRoot, at(FROM, 'flows', 'rpa_9.json'), { id: 'rpa_9', ws: FROM });
    w(rpaRoot, at(FROM, 'flows', '_versions', 'rpa_9', 'v1.json'), { id: 'rpa_9', ws: FROM });
    w(rpaRoot, at(FROM, 'runs', 'run_9.json'), { id: 'run_9', ws: FROM });
    w(rpaRoot, 'memory.json', { users: { [FROM]: {} } }); // 不归 RPA 管的，一个字节都不碰
    assert.equal(renameAccountData(root, FROM, TO, { dryRun: true }).steps.filter((s) => s.action === 'rewrite-json').length, 1);

    w(rpaRoot, at(TO, 'flows', 'rpa_8.json'), { id: 'rpa_8', ws: TO });
    const clash = renameAccountData(root, FROM, TO, { dryRun: false, rpaRoot });
    assert.equal(clash.ok, false);
    assert.ok(clash.conflicts.some((c) => c.includes(path.join(rpaRoot, at(TO)))), clash.conflicts.join(' | '));
    assert.ok(fs.existsSync(path.join(root, at(FROM))) && fs.existsSync(path.join(rpaRoot, at(FROM))), '拒绝时两处都没动');
    assert.equal(fs.existsSync(path.join(root, 'rename-snapshots')), false);
    fs.rmSync(path.join(rpaRoot, at(TO)), { recursive: true });

    // 走管理员路由，数据根和 RPA 的根都由它带过去
    const { h } = makeRouter(root, { support: { appDataRoot: root, rpaRoot } });
    const res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: TO } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const { report } = res.body as { report: { residuals: string[]; snapshotDir: string; steps: Array<{ action: string; changed: number }> } };
    assert.deepEqual(report.residuals, [], '两处都没有旧名残留');
    assert.deepEqual(report.steps.filter((s) => s.action === 'rewrite-json').map((s) => s.changed), [3, 3]);
    for (const [dir, id, snap] of [[root, '1', report.snapshotDir], [rpaRoot, '9', path.join(report.snapshotDir, 'rpa-root')]]) {
      for (const rel of [['flows', `rpa_${id}.json`], ['flows', '_versions', `rpa_${id}`, 'v1.json'], ['runs', `run_${id}.json`]]) {
        assert.ok(fs.existsSync(path.join(dir, at(TO, ...rel))), rel.join('/'));
        assert.ok(fs.existsSync(path.join(snap, at(FROM, ...rel))), '快照：' + rel.join('/'));
      }
      assert.equal(fs.existsSync(path.join(dir, at(FROM))), false);
    }
    assert.ok(scanResiduals(rpaRoot, FROM).some((x) => x.startsWith('memory.json')), '那边不归 RPA 管的数据没动');

    w(rpaRoot, at(FROM, 'flows', 'rpa_7.json'), { id: 'rpa_7', ws: FROM });
    assert.ok(scanResiduals(root, FROM, rpaRoot).every((x) => x.includes(rpaRoot)), '残留要说清在哪一处');
    assert.equal(scanResiduals(root, FROM, rpaRoot).length, 2, '目录名一处、ws 字段一处');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(rpaRoot, { recursive: true, force: true });
  }
});

// ── 账号库 + 管理员路由：真 AccountStore、真 createUsersRouter（只拿最后一个 handler；守卫链由既有的 users 路由门禁钉着） ──
type Body = { ok?: boolean; dryRun?: boolean; error?: string; report?: { steps: Array<{ changed: number }>; residuals: string[]; conflicts: string[]; note?: string }; sessionsRevoked?: number; hotLoaded?: boolean; notReloaded?: string[] };
const ADMIN = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };

test('账号库：改名前置核对（规则同建号；同名 / 内置 admin / 已存在一律拒）；renameUser 只改用户名，密码、权限、角色目录原样', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-acc-'));
  try {
    const acc = new AccountStore(root);
    acc.ensureBuiltinAdmin();
    const before = acc.createUser({ username: FROM, password: 'abc123' });
    acc.createUser({ username: '占位', password: 'abc123' });
    assert.throws(() => acc.assertRenamable('admin', TO), /内置管理员不可改名/);
    assert.throws(() => acc.assertRenamable(FROM, FROM), /相同/);
    assert.throws(() => acc.assertRenamable(FROM, '占位'), /已存在/);
    assert.throws(() => acc.assertRenamable(FROM, 'a b'), /用户名只能含/);
    assert.throws(() => acc.assertRenamable('没这人', TO), /用户不存在/);
    acc.assertRenamable(FROM, TO);
    const after = acc.renameUser(FROM, TO);
    assert.equal(after.username, TO);
    assert.equal(after.profileDir, before.profileDir, '角色目录沿用（媒体库不搬）');
    assert.equal(after.passwordHash, before.passwordHash);
    assert.equal(acc.findByUsername(FROM), undefined);
    assert.equal(acc.findByUsername(TO)?.role, 'user');
    assert.equal(acc.list().length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeRouter(root: string, opts: { support?: RenameSupport | null; revoked?: string[] }) {
  const acc = new AccountStore(root);
  acc.ensureBuiltinAdmin();
  if (!acc.findByUsername(FROM)) acc.createUser({ username: FROM, password: 'abc123' });
  const support = opts.support === null ? undefined : (opts.support ?? { appDataRoot: root });
  const router = createUsersRouter(
    acc,
    undefined,
    undefined,
    undefined,
    undefined,
    (u) => {
      opts.revoked?.push(u);
      return 2;
    },
    undefined,
    undefined,
    support,
  );
  return { acc, h: lastHandlerFor(router, 'post', '/:username/rename') };
}

test('改名路由·拒绝面：没接数据根→503；用户不存在→404；新名不合规/重名→400；目标名下有数据→409；TA 有对话在跑→409——每一种都一个字节不写', async () => {
  const root = fixture();
  try {
    const none = makeRouter(root, { support: null });
    let res = mockRes(ADMIN);
    await callHandler(none.h, { params: { username: FROM }, body: { newUsername: TO } }, res);
    assert.equal(res.statusCode, 503);
    const { h } = makeRouter(root, { support: { appDataRoot: root, busyReason: (u) => (u === FROM ? '还有对话在进行中' : undefined) } });
    const before = treeHash(root);
    res = mockRes(ADMIN);
    await callHandler(h, { params: { username: '没这人' }, body: { newUsername: TO } }, res);
    assert.equal(res.statusCode, 404);
    res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: 'a b' } }, res);
    assert.equal(res.statusCode, 400);
    assert.match((res.body as Body).error || '', /用户名只能含/);
    res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: 'admin' } }, res);
    assert.equal(res.statusCode, 400);
    assert.match((res.body as Body).error || '', /已存在/);
    // 目标名下有数据（这里造在 memory.json）→ 409 且点名
    const mem = r(root, 'memory.json') as { users: Record<string, unknown> };
    mem.users[TO] = { facts: [] };
    w(root, 'memory.json', mem);
    res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: TO } }, res);
    assert.equal(res.statusCode, 409);
    assert.match((res.body as Body).error || '', /memory.json/);
    delete mem.users[TO];
    w(root, 'memory.json', mem);
    // TA 有对话在跑 → 409（空跑核对已过、就在真改前一刻拦住）
    res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: TO } }, res);
    assert.equal(res.statusCode, 409);
    assert.match((res.body as Body).error || '', /对话在进行中/);
    assert.equal(treeHash(root), before, '拒绝面一个字节不写');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('改名路由·空跑：只回方案、不改任何东西、账号还是旧名', async () => {
  const root = fixture();
  try {
    const { acc, h } = makeRouter(root, {});
    const before = treeHash(root);
    const res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: TO, dryRun: true } }, res);
    assert.equal(res.statusCode, 200);
    const b = res.body as Body;
    assert.equal(b.dryRun, true);
    assert.ok((b.report?.steps.filter((s) => s.changed > 0).length || 0) >= 18);
    assert.equal(treeHash(root), before);
    assert.ok(acc.findByUsername(FROM) && !acc.findByUsername(TO));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('改名路由·真改：先吊销 TA 的会话 → 搬数据前一刻调 beforeRename（旧目录还在）→ 搬 → 改账号 → 再扫残留为空 → afterRename；没刷成的部件如实回', async () => {
  const root = fixture();
  try {
    const order: string[] = [];
    const revoked: string[] = [];
    const support: RenameSupport = {
      appDataRoot: root,
      beforeRename: (u) => order.push(`before:${u}:${fs.existsSync(path.join(root, 'conversations', shardSeg(FROM)))}`),
      afterRename: async (f, t) => {
        order.push(`after:${f}>${t}:${fs.existsSync(path.join(root, 'conversations', shardSeg(TO)))}`);
        return ['某部件（没刷成）'];
      },
    };
    const { acc, h } = makeRouter(root, { support, revoked });
    const res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: TO } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const b = res.body as Body;
    assert.equal(b.ok, true);
    assert.deepEqual(revoked, [FROM]);
    assert.equal(b.sessionsRevoked, 2);
    assert.deepEqual(order, [`before:${FROM}:true`, `after:${FROM}>${TO}:true`]);
    assert.deepEqual(b.report?.residuals, [], '账号记录也改完之后再扫：users.json 里的旧名不再是残留');
    assert.equal(b.hotLoaded, false);
    assert.deepEqual(b.notReloaded, ['某部件（没刷成）']);
    assert.equal(acc.findByUsername(FROM), undefined);
    assert.equal(acc.findByUsername(TO)?.username, TO);
    assert.equal(new KnowledgeStore(root).list(TO).entries.length, 1);
    assert.deepEqual(scanResiduals(root, FROM), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('改名路由·半途恢复：数据已搬到新名下、账号记录还是旧名（上次改到一半）→ 再点一次接着把账号改掉，不当成冲突', async () => {
  const root = fixture();
  try {
    const { acc, h } = makeRouter(root, {});
    const first = renameAccountData(root, FROM, TO, { dryRun: false });
    assert.equal(first.ok, true);
    assert.ok(acc.findByUsername(FROM), '账号记录还是旧名');
    const res = mockRes(ADMIN);
    await callHandler(h, { params: { username: FROM }, body: { newUsername: TO } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const b = res.body as Body;
    assert.match(b.report?.note || '', /无事可做/);
    assert.equal(b.hotLoaded, true);
    assert.equal(acc.findByUsername(TO)?.username, TO);
    assert.equal(acc.findByUsername(FROM), undefined);
    assert.deepEqual(b.report?.residuals, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
