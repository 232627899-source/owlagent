/**
 * 2026-09-27 第三份本机自检 F-07「两对规矩互相打架」——出厂种子这半：
 *  ① 开机补播：出厂种子升版的增量原先只在登录那一刻补，一直保持登录的账号永远等不到（本机 24 个账号停在 v7，首席每轮照旧注入
 *     「再调度专家分头干」）。开机后把「播过种、版本落后、账号还在且能用」的逐个补一遍，走登录时那同一个 seedForAccount；
 *     不在可用名单里的（删了 / 停用）不碰，从没播过种的照旧等首登，第二遍零动作。
 *  ② 真种子·真场景：停在 v7 的账号，开机补播后首席人设与三条记忆换成新文、先留底。
 *  ③ 门禁：出厂角色的原则条目（每轮都注入）不许叫角色去调度 / 找别的官 / 串流水线——谁都没有派活给别的角色的工具。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { catchUpSeededAccounts, makeFactorySeeder, seedForAccount } from '../../src/seed/seeder.js';
import { V7_CHIEF_MEMS, V7_CHIEF_PROMPT } from '../../src/seed/v8-fixes.js';
import { readJsonSafe } from '../../src/core/safe-store.js';
import { isRolePrinciple } from '../../src/memory/principles.js';
import { FX_V1, buildSeedFixture, mkSeedStores, withSeedDir, type FxRole } from '../regression-helpers.js';

const SEED = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'seed');

function tmp(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `owl-seed-catchup-${tag}-`));
}
function versionOf(appRoot: string, u: string): number | undefined {
  return readJsonSafe<{ accounts?: Record<string, { seedVersion?: number }> }>(path.join(appRoot, 'seed-state.json'), {}).accounts?.[u]?.seedVersion;
}
/** v2 种子：首席多一条人格记忆（出厂增量）。 */
const FX_V2: FxRole[] = FX_V1.map((r) => (r.isDefault ? { ...r, memory: [...(r.memory || []), { seedId: 'mem:chief:2', kind: 'fact', text: '首席人格记忆丙（v2 新增）' }] } : r));

test('开机补播：播过种、版本落后、账号能用的补齐；不在可用名单的不碰；没播过种的照旧等首登；第二遍零动作', async () => {
  const root = tmp('fx');
  const v1 = path.join(root, 'seed-v1');
  const v2 = path.join(root, 'seed-v2');
  const app = path.join(root, 'app');
  try {
    buildSeedFixture(v1, 1, FX_V1);
    buildSeedFixture(v2, 2, FX_V2);
    const stores = mkSeedStores(app);
    withSeedDir(v1, () => {
      seedForAccount(app, 'bob', stores);
      seedForAccount(app, 'carol', stores);
    });
    const facts = (u: string) => stores.memory.list(u).facts.map((f) => f.text);
    assert.equal(versionOf(app, 'bob'), 1, '测试前提：bob 停在 v1');
    const prev = process.env.OWLAGENT_SEED_DIR;
    process.env.OWLAGENT_SEED_DIR = v2;
    try {
      const done = await catchUpSeededAccounts(app, stores, ['bob', 'dave'], 0);
      assert.deepEqual(done, ['bob'], '只补 bob：carol 不在可用名单，dave 从没播过种');
      assert.ok(facts('bob').includes('首席人格记忆丙（v2 新增）'), 'bob 拿到新版增量');
      assert.equal(versionOf(app, 'bob'), 2);
      assert.ok(!facts('carol').includes('首席人格记忆丙（v2 新增）'), '不在可用名单（删了 / 停用）的一条不碰');
      assert.equal(versionOf(app, 'carol'), 1);
      assert.equal(versionOf(app, 'dave'), undefined, '从没播过种的不替他提前装');
      assert.equal(stores.personas.list('dave').personas.length, 0);
      assert.deepEqual(await catchUpSeededAccounts(app, stores, ['bob', 'dave'], 0), [], '第二遍零动作');
    } finally {
      if (prev === undefined) delete process.env.OWLAGENT_SEED_DIR;
      else process.env.OWLAGENT_SEED_DIR = prev;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('开机补播接线：runFactorySeeding 播完管理员后，按可用名单在后台补齐；读名单出错这次不补、不抛', async () => {
  const root = tmp('wire');
  const v1 = path.join(root, 'seed-v1');
  const v2 = path.join(root, 'seed-v2');
  const app = path.join(root, 'app');
  const prev = { dir: process.env.OWLAGENT_SEED_DIR, delay: process.env.OWLAGENT_SEED_CATCHUP_DELAY_MS };
  try {
    buildSeedFixture(v1, 1, FX_V1);
    buildSeedFixture(v2, 2, FX_V2);
    const stores = mkSeedStores(app);
    withSeedDir(v1, () => {
      seedForAccount(app, 'carol', stores);
      seedForAccount(app, 'erin', stores);
    });
    process.env.OWLAGENT_SEED_DIR = v2;
    process.env.OWLAGENT_SEED_CATCHUP_DELAY_MS = '0';
    await makeFactorySeeder(app, stores, () => { throw new Error('账号表读坏了'); }).runFactorySeeding();
    await makeFactorySeeder(app, stores, () => ['carol']).runFactorySeeding();
    const t0 = Date.now();
    while (versionOf(app, 'carol') !== 2 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
    assert.equal(versionOf(app, 'carol'), 2, '开机后在后台补上了');
    assert.equal(versionOf(app, 'erin'), 1, '不在名单里的不碰');
    assert.equal(versionOf(app, 'admin'), 2, '管理员照旧先播');
  } finally {
    for (const [k, v] of [['OWLAGENT_SEED_DIR', prev.dir], ['OWLAGENT_SEED_CATCHUP_DELAY_MS', prev.delay]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('真种子：停在 v7 的账号（首席还写着「调度七位专家」），开机补播后人设与三条记忆换成新文、先留底', async () => {
  const app = tmp('real');
  const prev = process.env.OWLAGENT_SEED_DIR;
  delete process.env.OWLAGENT_SEED_DIR; // 用随包的真种子
  try {
    const stores = mkSeedStores(app);
    seedForAccount(app, 'bob', stores);
    const seedMems = readJsonSafe<{ items?: Array<{ seedId: string; text: string }> }>(path.join(SEED, 'roles', 'chief', 'memory.json'), {}).items || [];
    const newOf = new Map(V7_CHIEF_MEMS.map((m) => [m.seedId, seedMems.find((x) => x.seedId === m.seedId)?.text] as const));
    // 退回 v7 的样子：人设与三条记忆是 v7 原文，账本停在 7
    stores.personas.setDefaultRole('bob', { name: '首席品牌官', prompt: V7_CHIEF_PROMPT });
    for (const m of V7_CHIEF_MEMS) {
      const n = newOf.get(m.seedId);
      assert.ok(n, `测试前提：找得到 ${m.seedId} 的新文`);
      stores.memory.removeByExactText('bob', 'fact', n!);
      stores.memory.add('bob', 'fact', m.text, true);
    }
    const sf = path.join(app, 'seed-state.json');
    const st = readJsonSafe<{ accounts: Record<string, { seedVersion: number }> }>(sf, { accounts: {} });
    st.accounts.bob.seedVersion = 7;
    fs.writeFileSync(sf, JSON.stringify(st));

    assert.deepEqual(await catchUpSeededAccounts(app, stores, ['bob'], 0), ['bob']);
    const prompt = stores.personas.list('bob').defaultRole?.prompt || '';
    assert.ok(!/调度七位专家/.test(prompt), '首席人设是新文');
    const facts = stores.memory.list('bob').facts.map((f) => f.text);
    for (const m of V7_CHIEF_MEMS) {
      assert.ok(!facts.includes(m.text), `${m.seedId} 旧文换掉`);
      assert.ok(facts.includes(newOf.get(m.seedId)!), `${m.seedId} 新文在`);
    }
    const bk = path.join(app, 'seed-backups', 'bob');
    assert.ok(fs.existsSync(bk) && fs.readdirSync(bk).some((d) => d.startsWith('v8-')), '动手前留了底');
  } finally {
    if (prev !== undefined) process.env.OWLAGENT_SEED_DIR = prev;
    fs.rmSync(app, { recursive: true, force: true });
  }
});

test('门禁：出厂角色的原则条目与首席人设，不许叫角色去调度专家 / 找别的官 / 串流水线（谁都没有派活给别的角色的工具）', () => {
  const DISPATCH = /调度(?:七位|各位)?专家|找(?:策略|文案|视觉|传播|知识|销售赋能|运营)官|串起流水线|分头干|派(?:活)?给/;
  const roles = readJsonSafe<{ roles?: Array<{ id: string; prompt: string; isDefault?: boolean }> }>(path.join(SEED, 'personas.json'), {}).roles || [];
  assert.ok(roles.length >= 8, '测试前提：读到了出厂角色');
  const bad: string[] = [];
  let principles = 0;
  for (const r of roles) {
    if (r.isDefault && DISPATCH.test(r.prompt)) bad.push(`${r.id} 人设：${r.prompt}`);
    for (const m of readJsonSafe<{ items?: Array<{ text: string }> }>(path.join(SEED, 'roles', r.id, 'memory.json'), {}).items || []) {
      if (!isRolePrinciple(m.text)) continue;
      principles += 1;
      if (DISPATCH.test(m.text)) bad.push(`${r.id}：${m.text}`);
    }
  }
  assert.ok(principles > 50, '测试前提：读到了原则条目');
  assert.deepEqual(bad, []);
  for (const m of V7_CHIEF_MEMS) assert.ok(DISPATCH.test(m.text), `判句认得出 v7 旧文（${m.seedId}）`);
  assert.ok(DISPATCH.test(V7_CHIEF_PROMPT), '判句认得出 v7 旧人设');
});
