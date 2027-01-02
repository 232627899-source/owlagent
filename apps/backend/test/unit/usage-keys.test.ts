/**
 * T131 · 键口径统一（技能配模型 / AI 建任务·技能·MCP 状态 / 微信通道查找键 / 用量记账键）。
 *
 * 这张卡治的是「同一个工作区键在四条链路上各写一份、口径还不一致」：
 *   换角色后技能配的模型丢了 / AI 建的任务查不到 / 微信通道找错账号 / 用量记到别人头上。
 * 本文件同时钉三层：①纯函数单源行为 ②真落盘的行为回归（作业事件 → 落到哪个键、记账折算）
 * ③源码闸（正向必须命中 + 负向 0 命中），防后人换回旧键、也防「换成另一个同样错的键」。
 *
 * 运行：apps/backend 下 `npx tsx --test test/unit/usage-keys.test.ts`（或 npm test 全量）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  skillMatchModelKey,
  wechatKeyFor,
  usernameForWorkspaceKey,
  modelKeyForRun,
} from '../../src/core/workspace-key.js';
import { UsageStore } from '../../src/usage/store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { JobsStore } from '../../src/jobs/store.js';
import { SkillsStore } from '../../src/skills/store.js';
import { McpStore } from '../../src/mcp/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { ModelStore } from '../../src/models/store.js';
import { Vault } from '../../src/core/vault.js';
import { ChatJobManager } from '../../src/chat/jobs.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
/** 递归列 src 下全部 .ts（源码闸扫全树用）。 */
function allTs(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) allTs(p, out);
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}
const tmpRoot = (tag: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `owlagent-t131-${tag}-`));

// ─────────────────────────────────────────────────────────────────────────────
// ① 纯函数单源
// ─────────────────────────────────────────────────────────────────────────────

test('T131 ① 键派生四件：工作区键优先、默认角色回落账号名', () => {
  assert.equal(skillMatchModelKey({ username: 'u1' }), 'u1', '没角色＝默认角色键＝账号名');
  assert.equal(skillMatchModelKey({ username: 'u1', workspaceKey: 'r:abc' }), 'r:abc', '有角色就用角色工作区键');
  assert.equal(wechatKeyFor({ username: 'u1' }), 'u1');
  assert.equal(wechatKeyFor({ username: 'u1', workspaceKey: 'r:abc' }), 'r:abc');
  assert.equal(usernameForWorkspaceKey('u1', {}), 'u1', '非 r: 前缀＝账号名本身，原样返回（不必查库）');
  assert.equal(
    usernameForWorkspaceKey('r:abc', { personas: { ownerOfWorkspaceKey: () => 'u1' } }),
    'u1',
    'r: 键交 personas 反查拥有者',
  );
});

test('T131 ① 铁律 0：反查不到拥有者时原样返回该键——绝不丢事件、绝不空串、绝不并到别人账上', () => {
  assert.equal(usernameForWorkspaceKey('r:gone', { personas: { ownerOfWorkspaceKey: () => '' } }), 'r:gone');
  assert.equal(usernameForWorkspaceKey('r:gone', {}), 'r:gone', '连 personas 都没注入也不丢键');
});

test('T131 ① 铁律 0 两全解 modelKeyForRun：角色配了用角色的，没配回落账号（绝不静默降级成关键词法）', () => {
  const deps = { personas: { ownerOfWorkspaceKey: () => 'u1' } };
  assert.equal(modelKeyForRun({ hasModel: (k) => k === 'r:a' }, 'r:a', deps), 'r:a', '角色自己配了模型 → 用角色的（本卡要修的 bug）');
  assert.equal(modelKeyForRun({ hasModel: (k) => k === 'u1' }, 'r:a', deps), 'u1', '角色没配、账号有 → 回落账号（旧能力一字不减）');
  assert.equal(modelKeyForRun({ hasModel: () => false }, 'r:a', deps), 'r:a', '两边都没配 → 原样回，交上层如实报「未配置」');
  assert.equal(modelKeyForRun({ hasModel: () => false }, '', deps), '', '空键原样回（不臆造）');
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 记账：新列 + 老文件兼容 + 折算不丢账
// ─────────────────────────────────────────────────────────────────────────────

test('T131 ② UsageStore 新列可选：不传就不落字段（老 usage.json 逐字节同形），传了两列都在', () => {
  const root = tmpRoot('usage-cols');
  try {
    const u = new UsageStore(root);
    u.record('u1', { model: 'm1', outChars: 5, ok: true });
    u.record('u1', { model: 'm1', outChars: 7, ok: true, workspaceKey: 'r:a', source: 'channel' });
    const evs = JSON.parse(fs.readFileSync(path.join(root, 'usage.json'), 'utf8')).users.u1 as Array<Record<string, unknown>>;
    assert.equal(evs.length, 2);
    assert.ok(!('workspaceKey' in evs[0]) && !('source' in evs[0]), '没传就不落新字段——老数据形态一字不变');
    assert.equal(evs[1].workspaceKey, 'r:a');
    assert.equal(evs[1].source, 'channel');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T131 ② 只有老字段的 usage.json 照样出数（缺省容错·绝不因新列抛错）', () => {
  const root = tmpRoot('usage-legacy');
  try {
    fs.writeFileSync(
      path.join(root, 'usage.json'),
      JSON.stringify({ users: { u1: [{ model: 'm1', at: Date.now(), outChars: 9, ok: true }] } }),
    );
    const u = new UsageStore(root);
    assert.equal(u.summary('u1').total.count, 1);
    assert.equal(u.summary('u1').total.outChars, 9);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T131 ② 折算不丢账：老的 r: 通道账折进拥有者那一行，无主键单独成组，合计一字不差', () => {
  const root = tmpRoot('usage-fold');
  try {
    const now = Date.now();
    fs.writeFileSync(
      path.join(root, 'usage.json'),
      JSON.stringify({
        users: {
          u1: [
            { model: 'm', at: now, outChars: 1, ok: true },
            { model: 'm', at: now, outChars: 1, ok: true },
            { model: 'm', at: now, outChars: 1, ok: false },
          ],
          'r:a': [
            { model: 'm', at: now, outChars: 2, ok: true },
            { model: 'm', at: now, outChars: 2, ok: true },
          ],
          'r:zz': [{ model: 'm', at: now, outChars: 4, ok: true }],
        },
      }),
    );
    const u = new UsageStore(root);
    // r:a 归 u1；r:zz 的角色已被删（反查不到拥有者）
    const resolve = (k: string): string => usernameForWorkspaceKey(k, { personas: { ownerOfWorkspaceKey: (x) => (x === 'r:a' ? 'u1' : '') } });
    const groups = u.keysByAccount(resolve);
    assert.deepEqual(groups.get('u1'), ['u1', 'r:a'], '角色键折进拥有者组');
    assert.deepEqual(groups.get('r:zz'), ['r:zz'], '★无主键保留成独立一组（诚实露出），绝不被过滤掉');

    const merged = u.summaryOf(['u1', 'r:a']);
    assert.equal(merged.total.count, 5, '合并后＝3+2');
    assert.equal(merged.total.outChars, 3 * 1 + 2 * 2);
    assert.equal(merged.total.ok, 4);

    // 折算前后 calls 合计守恒（一条都不许丢）
    const before = u.usernames().reduce((n, k) => n + u.summary(k).total.count, 0);
    const after = [...groups.values()].reduce((n, keys) => n + u.summaryOf(keys).total.count, 0);
    assert.equal(after, before, '折算前后总调用数必须一字不差');

    // 薄壳重构零回归：summary(x) 与 summaryOf([x]) 逐项相等
    assert.deepEqual(u.summary('u1'), u.summaryOf(['u1']));

    // 月切片也要能按组合并
    const d = new Date(now + 8 * 3600_000);
    const evs = u.monthEventsOf(['u1', 'r:a'], d.getUTCFullYear(), d.getUTCMonth() + 1);
    assert.equal(evs.length, 5, '月切片按组合并（月度成本报表按账号出行）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T131 ② PersonaStore.ownerOfWorkspaceKey：跨账号按工作区键找回拥有者，找不到回空串', () => {
  const root = tmpRoot('persona-owner');
  try {
    const ps = new PersonaStore(root);
    const p = ps.create('u1', { name: '销售顾问', prompt: '你是销售顾问' })!;
    ps.create('u2', { name: '客服', prompt: '你是客服' });
    assert.equal(ps.ownerOfWorkspaceKey(p.workspaceKey), 'u1');
    assert.equal(ps.ownerOfWorkspaceKey('r:不存在'), '');
    assert.equal(ps.ownerOfWorkspaceKey(''), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 行为回归：AI 经对话建任务 / 建技能 / 回写 MCP 状态，一律落当前角色工作区
// ─────────────────────────────────────────────────────────────────────────────

test('T131 ③ AI 建任务/建技能/MCP 状态：按工作区键读得到、按账号键读不到（换角色不再「建了查不到」）', () => {
  const root = tmpRoot('jobs-keys');
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    const jobsStore = new JobsStore(root);
    const skillsStore = new SkillsStore(root);
    const mcpStore = new McpStore(root, new Vault(root));
    const models = new ModelStore(root, new Vault(root));
    const mgr = new ChatJobManager(
      new MemoryStore(root),
      undefined, // usage
      undefined, // media
      undefined, // outputs
      undefined, // wechatGateway
      undefined, // bigData
      jobsStore,
      skillsStore,
      mcpStore,
      undefined, // knowledge
      undefined, // knowledgeVec
      undefined, // kbTasks
      undefined, // mediaTasks
      undefined, // conversations
      models,
    );
    const driverOf = (m: ChatJobManager) => m as unknown as { handleLine(j: unknown, l: string): void };
    const drv = driverOf(mgr);
    const job = {
      id: 'j1', username: 'u1', workspaceKey: 'r:a', profileDir: 'u1', convId: 'c1',
      model: 'm', lines: [] as string[], done: false, subs: new Set<unknown>(),
    };

    // ① 定时任务
    drv.handleLine(job, JSON.stringify({ type: 'schedule', name: '早报', prompt: '做张早报', schedule: '0 8 * * *' }));
    assert.equal(jobsStore.list('r:a').length, 1, '任务落在当前角色工作区（该角色面板即见）');
    assert.equal(jobsStore.list('u1').length, 0, '绝不再落到默认角色头上');
    assert.equal(jobsStore.list('r:a')[0].originWorkspaceKey, 'r:a', 'originWorkspaceKey 仍随任务带上（到点回投用）');

    // ② 技能
    drv.handleLine(job, JSON.stringify({ type: 'skill', name: '周报模板', prompt: '按模板写周报' }));
    assert.equal(skillsStore.list('r:a').skills.length, 1, '技能落在当前角色工作区');
    assert.equal(skillsStore.list('u1').skills.length, 0);

    // ③ MCP 状态回写
    const mine = mcpStore.create('r:a', { name: '本角色的服务', transport: 'stdio', command: 'node' })!;
    const other = mcpStore.create('u1', { name: '默认角色的服务', transport: 'stdio', command: 'node' })!;
    drv.handleLine(job, JSON.stringify({ type: 'mcp_status', id: mine.id, ok: true, toolCount: 3 }));
    const got = mcpStore.list('r:a').servers.find((s) => s.id === mine.id)!;
    assert.equal(got.status, 'connected', 'MCP 状态回写到当前角色（此前永远停在未连接）');
    assert.equal(got.toolCount, 3);
    // 对只存在于别的工作区的 id 发同样事件 → 那边状态不变（绝不跨工作区乱写）
    drv.handleLine(job, JSON.stringify({ type: 'mcp_status', id: other.id, ok: true, toolCount: 9 }));
    assert.notEqual(mcpStore.list('u1').servers.find((s) => s.id === other.id)!.status, 'connected', '绝不跨工作区乱写状态');

    // ④ 部署本地模型（2026-09-18）：作业里就地登记（此前在「转发给页面」那步做——页面关了不登记，且登记进账号默认角色）
    const linesBefore = job.lines.length;
    drv.handleLine(job, JSON.stringify({ type: 'local_model_deploy', model: 'qwen2.5:7b', baseURL: 'http://127.0.0.1:11434/v1' }));
    const local = models.getOwnConfig('r:a').providers.find((p) => p.id === 'ollama-local');
    assert.deepEqual(local?.models, ['qwen2.5:7b'], '本地模型登记进当前角色的模型列表（该角色「模型配置」里即见即用）');
    assert.equal(models.getOwnConfig('u1').providers.length, 0, '绝不再登记进账号默认角色');
    assert.equal(job.lines.length, linesBefore, '纯服务端登记：没人在听也照登，事件不进转发给页面的那条流');
    // 正文里恰好提到这个词的普通增量照常转发（预筛只是省解析，判定看事件类型）
    drv.handleLine(job, JSON.stringify({ type: 'delta', text: '事件名叫 "local_model_deploy"' }));
    assert.equal(job.lines.length, linesBefore + 1, '正文增量照常转发');
    drv.handleLine(job, '{"type":"local_model_deploy","model":');
    assert.equal(job.lines.length, linesBefore + 2, '解析不了的行照普通行转发（不吞）');
    drv.handleLine(job, JSON.stringify({ type: 'local_model_deploy' }));
    assert.equal(job.lines.length, linesBefore + 2, '没带模型名：无从登记，也不转发');
    assert.deepEqual(models.getOwnConfig('r:a').providers.find((p) => p.id === 'ollama-local')?.models, ['qwen2.5:7b'], '没带模型名什么都不登记');
    // 写不进模型配置（磁盘满 / 权限被收）：把如实说明接进这一轮回复——绝不让工具那句「正在登记」独自送出去
    const broken = { ensureLocalOllama: (): { providerId: string; added: boolean } => { throw new Error('磁盘写不进去'); } };
    const brokenMgr = new ChatJobManager(new MemoryStore(root), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, broken);
    const brokenJob = { ...job, id: 'j2', lines: [] as string[] };
    driverOf(brokenMgr).handleLine(brokenJob, JSON.stringify({ type: 'local_model_deploy', model: 'llama3.1:8b' }));
    const note = brokenJob.lines.map((l) => JSON.parse(l) as { type?: string; text?: string }).find((e) => e.type === 'delta');
    assert.ok(note?.text?.includes('llama3.1:8b') && note.text.includes('没能自动登记'), `没登记上：如实说明接进这一轮回复（${note?.text}）`);
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T131 ③ 网页对话产物「发我微信」按工作区键查通道（角色下扫的码，找的就是它）', async () => {
  const root = tmpRoot('wechat-key');
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    const seen: string[] = [];
    const media = {
      resolveByUrl: () => ({ diskPath: path.join(root, 'p.png'), kind: 'image' as const, fileName: 'p.png' }),
    };
    fs.writeFileSync(path.join(root, 'p.png'), Buffer.from([1, 2, 3]));
    const mgr = new ChatJobManager(
      new MemoryStore(root),
      undefined,
      media as never,
      undefined,
      { sendProductToWechat: async (key: string) => { seen.push(key); return { ok: true }; } } as never,
    );
    const drv = mgr as unknown as { finalizeWithWechat(j: unknown): Promise<void> };
    const job = {
      id: 'j2', username: 'u1', workspaceKey: 'r:a', profileDir: 'u1', convId: 'c1', model: 'm',
      lines: [] as string[], done: false, subs: new Set<unknown>(),
      autoSendWechat: true, producedFiles: [{ url: '/api/media/u1/p.png', name: 'p.png' }],
    };
    await drv.finalizeWithWechat(job);
    assert.deepEqual(seen, ['r:a'], '查通道用工作区键（与网页端 chat/routes.ts 同口径）');
    assert.equal(job.lines.some(line => JSON.parse(line).type === 'error'), false, '已生成文件，无正文也不应报空回复');
    const cancelled = {
      ...job, id: 'j3', lines: [] as string[], done: false, cancelled: false,
      producedFiles: [{ url: '/api/media/u1/p.png', name: 'p.png' }],
    };
    const preparing = drv.finalizeWithWechat(cancelled);
    cancelled.cancelled = true;
    await preparing;
    assert.deepEqual(seen, ['r:a'], '读文件期间取消，发送前必须再核对一次');

  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 源码闸：负向 0 命中 + 正向必须命中（防换回旧键，也防换成另一个同样错的键）
// ─────────────────────────────────────────────────────────────────────────────

test('T131 ④ 源码闸·负向：旧的错键写法在 src 全树 0 命中', () => {
  const files = allTs(SRC);
  const hits: string[] = [];
  for (const f of files) {
    const s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
    const rel = path.relative(SRC, f).replace(/\\/g, '/');
    if (/modelKey:\s*a\.username/.test(s)) hits.push(`${rel}: modelKey: a.username`);
    if (/modelKey:\s*username\b/.test(s)) hits.push(`${rel}: modelKey: username`);
    if (/syncAll\(auth\.accounts/.test(s)) hits.push(`${rel}: syncAll(auth.accounts…)`);
  }
  assert.deepEqual(hits, [], '技能配模型键 / 微信 syncAll 不许再退回账号名口径');

  const jobs = [read('chat/jobs.ts'), read('chat/job-tool-events.ts')].join('\n');
  for (const re of [/scheduledJobs\.create\(job\.username/, /skillsStore\.create\(job\.username/, /saveSkillFromChat\(this\.skillsStore, job\.username/, /setStatus\(job\.username/]) {
    assert.ok(!re.test(jobs), `chat/jobs.ts 不许再按账号键落库/回写：${re}`);
  }
  assert.ok(!/sendProductToWechat\(\s*job\.username/.test(jobs), '「发我微信」不许再按账号键查通道');

  const wsKey = read('core/workspace-key.ts');
  assert.ok(!/'r:'/.test(wsKey), "角色前缀只许从 roles/workspace.js 引入，绝不在 core/workspace-key.ts 再写一遍 'r:'");
});

test('T131 ④ 源码闸·正向：五处取模型键 + 微信两处 + jobs 三处都改到位（单源函数在场）', () => {
  assert.ok(/modelKey:\s*skillMatchModelKey\(a\)/.test(read('chat/routes.ts')), '网页对话技能判定走 skillMatchModelKey');
  assert.ok(/modelKey:\s*skillMatchModelKey\(a\)/.test(read('skills/routes.ts')), '技能召回走 skillMatchModelKey');
  const studio = read('studio/routes.ts');
  assert.ok(/modelKey:\s*skillMatchModelKey\(\{ workspaceKey, username \}\)/.test(studio), '智能海报技能注入走 skillMatchModelKey');
  assert.ok(
    /buildProviders\(modelStore, modelStore\.hasModel\(workspaceKey\) \? workspaceKey : username\)/.test(studio),
    '智能海报创意方向的对话模型也按角色取、没配才回落账号（同一块里两处口径必须一致）',
  );
  assert.ok(/autofillSkillFields\(skillMatchModelKey\(a\)/.test(read('skills/routes.ts')), '技能「一键补齐」同一把尺');

  const boot = read('server/bootstrap.ts');
  assert.ok(/syncAll\(channelsStore\.allKeys\(\)\)/.test(boot), '微信网关与三家官方网关同口径按工作区键对账');
  assert.ok(/modelKeyForRun\(modelStore, workspaceKey/.test(boot), '嵌入源解析套两全回落');
  assert.ok(/modelKeyForRun\(modelStore, modelKey/.test(boot), '对话模型法套两全回落');

  const jobs = [read('chat/jobs.ts'), read('chat/job-tool-events.ts')].join('\n');
  assert.ok(/scheduledJobs\.create(?:Deduped)?\(job\.workspaceKey/.test(jobs), '对话建定时任务落库键＝本轮角色工作区（T142 改走 createDeduped 顺带查重，键的口径分毫未动）');
  assert.ok(/saveSkillFromChat\(store, job\.workspaceKey/.test(jobs), '对话存技能落库键＝本轮角色工作区（统一口子 saveSkillFromChat 的参数 store，键的口径不变）');
  assert.ok(/setStatus\(job\.workspaceKey/.test(jobs));
  assert.ok(/sendProductToWechat\(\s*\n?\s*wechatKeyFor\(job\)/.test(jobs), '「发我微信」走 wechatKeyFor 单源');
  assert.ok(/MCP 状态回写落空/.test(jobs), '回写落空必须 warn（做不到还不吭声比一句提示更差）');

  assert.ok(/from '\.\.\/roles\/workspace\.js'/.test(read('core/workspace-key.ts')), '前缀单源');
  assert.ok(/ownerOfWorkspaceKey\(workspaceKey: string\): string/.test(read('personas/store.ts')), '拥有者反查与 promptByWorkspaceKey 同一趟遍历');
});

test('T131 ④ 源码闸·记账六面各一处 + 出口一个不漏 + 接口键豁免钉死', () => {
  // T117：网页对话的记账整族搬到 chat/job-usage.ts（jobs.ts 只留一行调用），source 口径一字未改。
  assert.ok(/source: 'chat'/.test(read('chat/job-usage.ts')), '网页对话入账');
  assert.ok(/recordTurnUsage\(this\.usage, job\)/.test(read('chat/jobs.ts')), '网页对话收尾必须经共用记账口（同一逻辑只留一处）');
  assert.ok(/source: 'channel'/.test(read('channels/gateway-reply.ts')), '外部通道入账');
  assert.ok(/source: 'job'/.test(read('jobs/executor.ts')), '定时任务入账');
  assert.ok(/source: 'api'/.test(read('apiservice/routes.ts')), '对外接口入账');
  assert.ok(/source: 'groupchat'/.test(read('groupchat/routes.ts')), '群聊入账（D23-A 全部模型调用入账）');

  // 通道记账落到人头上（反查拥有者），不再记在工作区键上
  assert.ok(
    /usernameForWorkspaceKey\(workspaceKey, \{ personas: s\.personas \}\)/.test(read('channels/gateway-reply.ts')),
    '通道记账必须先反查拥有者账号（分账/月报按客户对账）',
  );

  // 定时任务每轮各记一条（首轮 + 重试轮）——漏一处就少算钱
  const exec = read('jobs/executor.ts');
  assert.equal((exec.match(/billOnce\(r\);/g) || []).length, 2, '首轮 + 重试轮各记一条，一处都不许漏');

  // 接口服务三个出口都记（流式 / 502 / 非流式成功）
  const api = read('apiservice/routes.ts');
  assert.equal((api.match(/\bbill\(/g) || []).length, 3, '三个出口（流式 / 502 / 非流式成功）一个都不许漏');
  assert.ok(
    /workspaceKey: username/.test(api),
    '★豁免钉死：接口键＝密钥绑定的账号键（外部调用没有「当前选中角色」，刻意不跟随人类点选），防后人顺手统一',
  );
});
