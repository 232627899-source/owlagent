/**
 * 系统体检（2026-09-27·自检提示词第二版）——行为级，全用临时目录里造的日志 / 会话日志 / 数据文件：
 *  ① 构建信息：README 每日小标题解析、build-info 读回（坏的字段丢掉、读不到给空）；
 *  ② 报错归类：同一句式归一类、按天计数、摘录打码；网络 / 通道掉线 / 告警没送成 / 时区只计数不展开；
 *  ③ 会话日志：原地打转（看当前状态的操作不算）、工具崩了、回执漏原文（读文件这类不算）、成对的思考过程（报告里写着 <think> 不算）、
 *     中文问英文收尾、各模型首字中位、本轮会话日志是哪份；
 *  ④ 数据健康：出厂内容落后分「该补没补 / 已停用」、停用账号名下的技能不查、重名、引用了用不上的东西（名字自带编号的不算）、过期记忆、凭据类文件连大小都不碰；
 *  ⑤ 技能引用：与引擎同一份语料，认出的种类一致；
 *  ⑥ 汇总成文与分块、已拍板的提醒标注；
 *  ⑦ 接口：没有内部令牌 403、票不是管理员 403、管理员 200。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readBuildInfo } from '../../src/selfcheck/build-info.js';
import { summarizeLogs, normalizeLogMessage, ignoredKind } from '../../src/selfcheck/log-summary.js';
import { summarizeJournals, endsWithEnglishNarration } from '../../src/selfcheck/journal-summary.js';
import { dataHealth } from '../../src/selfcheck/data-health.js';
import { skillForeignRefs } from '../../src/selfcheck/skill-refs.js';
import { runCheckup, type CheckupDeps } from '../../src/selfcheck/checkup.js';
import { createSelfcheckInternalRouter } from '../../src/selfcheck/internal-routes.js';
import { issueKnowledgeGrant } from '../../src/knowledge/search-grants.js';
import { readJsonSafe } from '../../src/core/safe-store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..', '..');

function tmp(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `owl-checkup-${tag}-`));
}
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

test('① 构建信息：README 每日小标题解析；build-info 读回、坏字段丢掉、读不到给空', async () => {
  const mod = (await import(pathToFileURL(path.join(REPO, 'scripts', 'gen-build-info.mjs')).href)) as typeof import('../../../../scripts/gen-build-info.mjs');
  const md = ['# 标题', '### 2026-09-26 · 前一天', '- **甲**：一句', '### 2026-09-27 · 今天', '- **乙**：一句', '- 不带粗体的不算', '- **丙**：', '## 第三方开源组件与模型声明', '- **FFmpeg**：不是升级记录'].join('\n');
  const notes = mod.readmeNotes(md, 10);
  assert.deepEqual(notes.map((n) => [n.date, n.items]), [['2026-09-27', ['乙', '丙']], ['2026-09-26', ['甲']]], '新的在前、只取小标题、声明一节不算');
  assert.equal(mod.readmeNotes(md, 1).length, 1);
  const dir = tmp('bi');
  try {
    assert.deepEqual(readBuildInfo(dir), { commit: '', builtAt: '', notes: [] }, '读不到给空');
    fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ commit: 'a9e53689', builtAt: '2026-09-27T05:00:00Z', notes: [{ date: '2026-09-27', title: 't', items: ['x', 3] }, { date: '坏', title: 'y' }] }));
    const bi = readBuildInfo(dir);
    assert.equal(bi.commit, 'a9e53689');
    assert.deepEqual(bi.notes, [{ date: '2026-09-27', title: 't', items: ['x'] }], '形状不对的丢掉');
    fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ commit: 'rm -rf /', notes: 'x' }));
    assert.equal(readBuildInfo(dir).commit, '', '提交号不是十六进制就不认');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② 报错归类：同句式归一类、按天计数、摘录打码；网络 / 通道 / 告警没送成 / 时区只计数', () => {
  const dir = tmp('logs');
  try {
    const now = new Date();
    const today = dayKey(now);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const yday = dayKey(yesterday);
    const L = (lv: string, mod: string, msg: string) => `2026-09-27T01:00:00.000Z [${lv}] (${mod}) ${msg}`;
    fs.writeFileSync(path.join(dir, `app-${today}.log`), [
      L('WARN', 'skills-store', '技能匹配·对话模型法失败：引擎调用超时（>20s）'),
      L('WARN', 'skills-store', '技能匹配·对话模型法失败：引擎调用超时（>25s）'),
      L('ERROR', 'kb', '读「产品手册」失败：sk-ABCDEFGHIJKLMNOPQRSTUV 手机 13812345678'),
      L('WARN', 'wechat-gw', 'getUpdates 失败：ERR_SSL_PACKET_LENGTH_TOO_LONG'),
      L('WARN', 'alerts', '告警走企业微信没送成（换下一条通道）：还没有用户在企微里跟机器人说过话'),
      L('WARN', 'net', 'fetch failed ECONNRESET'),
      L('WARN', 'clock', '时区对不上'),
      L('INFO', 'x', '普通一行'),
    ].join('\n'));
    fs.writeFileSync(path.join(dir, `app-${yday}.log`), L('WARN', 'skills-store', '技能匹配·对话模型法失败：引擎调用超时（>20s）') + '\n');
    const s = summarizeLogs(dir, 3, now);
    assert.deepEqual(s.ignored, { network: 1, channel: 2, timezone: 1 });
    const judge = s.signatures.find((g) => g.module === 'skills-store');
    assert.ok(judge, JSON.stringify(s.signatures));
    assert.equal(judge.total, 3, '数字不同也归同一类');
    assert.deepEqual(judge.perDay, { [today]: 2, [yday]: 1 });
    const kb = s.signatures.find((g) => g.module === 'kb');
    assert.ok(kb && kb.level === 'ERROR');
    assert.equal(s.signatures[0], kb, 'ERROR 排前面');
    assert.ok(!kb.example.includes('sk-ABCDEFGHIJKLMNOPQRSTUV') && kb.example.includes('138****5678'), kb.example);
    assert.equal(normalizeLogMessage('读「甲」第 12 行 https://x.cn/a?b=1 C:\\Users\\a\\b.txt 0a1b2c3d4e'), '读「…」第 # 行 <网址> <路径> <编号>');
    assert.equal(ignoredKind('overseas-net:admin', '海外通道连不上 (403)'), 'network', '提醒键名带 -net 的算网络类');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('②b 运行日志按本地日历减天：夏令时结束日不重复读同一天', () => {
  const previousTz = process.env.TZ;
  const dir = tmp('dst');
  try {
    process.env.TZ = 'America/Los_Angeles';
    fs.writeFileSync(path.join(dir, 'app-2026-10-31.log'), '2026-10-31T01:00:00.000Z [WARN] (kb) 读资料失败：第 3 段\n');
    const s = summarizeLogs(dir, 3, new Date(2026, 10, 1, 12, 0, 0));
    assert.deepEqual(s.days, ['2026-11-01', '2026-10-31', '2026-10-30']);
    assert.deepEqual(s.files, ['app-2026-10-31.log']);
    assert.equal(s.scanned, 1);
    assert.deepEqual(s.signatures[0].perDay, { '2026-10-31': 1 });
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('③ 会话日志：打转 / 崩了 / 漏原文 / 思考过程 / 英文收尾 / 各模型 / 本轮是哪份', () => {
  const dir = tmp('journals');
  try {
    const t = Date.now() - 60_000;
    const ev = (i: number, jobId: string, kind: string, data: Record<string, unknown>) => JSON.stringify({ ts: t + i * 1000, seq: i, jobId, kind, data });
    const lines = [
      ev(0, 'J1', 'turn.started', { model: 'm1' }),
      ...[1, 2, 3].map((i) => ev(i, 'J1', 'tool_call', { name: 'read_file', args: '{"path":"a.txt"}' })),
      ...[4, 5, 6].map((i) => ev(i, 'J1', 'tool_call', { name: 'browser', args: '{"action": "screenshot"}' })),
      ev(7, 'J1', 'tool_result', { name: 'edit_document', summary: '工具执行出错：\'NoneType\' object has no attribute \'get\'' }),
      ev(8, 'J1', 'tool_result', { name: 'make_document', summary: '做好了，但 Traceback (most recent call last): 在第 3 行' }),
      ev(9, 'J1', 'tool_result', { name: 'read_file', summary: '文件里写着 KeyError 的处理办法' }),
      ev(10, 'J1', 'tool_call', { name: 'write_file', args: JSON.stringify({ content: '报告：检查了 `<think>` 有没有漏出来' }) }),
      ev(11, 'J1', 'tool_call', { name: 'make_document', args: JSON.stringify({ content: '<think>先想一想这份文档怎么写，用户要的是这周的销售周报，要分三节来写</think>正文' }) }),
      ev(12, 'J1', 'model_call', { model: 'm1', ttftMs: 1000, totalMs: 3000, sysChars: 50000, toolChars: 60000, inTok: 10, cachedTok: 90, cacheWriteTok: 0 }),
      ev(13, 'J1', 'model_call', { model: 'm1', ttftMs: 3000, totalMs: 5000, sysChars: 50000, toolChars: 60000, inTok: 10, cachedTok: 90, cacheWriteTok: 0 }),
      ev(14, 'J1', 'turn.completed', { text: '已经做好了周报。\nNow let me write the summary section for the user.' }),
    ];
    fs.writeFileSync(path.join(dir, 'conv-a.ndjson'), lines.join('\n') + '\n');
    const j = summarizeJournals(dir, 3, Date.now(), 'J1');
    assert.equal(j.turns, 1);
    assert.equal(j.counts.loops, 1, '读同一个文件 3 次算打转；连截三次屏不算');
    assert.ok(j.loops[0].what.startsWith('read_file'));
    assert.equal(j.counts.crashes, 1);
    assert.equal(j.counts.rawLeaks, 1, 'make_document 回执漏 Traceback 算；read_file 读到的内容不算');
    assert.equal(j.counts.thinkLeaks, 1, '成对且有内容的才算；报告里写着 <think> 不算');
    assert.equal(j.counts.englishTails, 1);
    assert.equal(j.models[0].model, 'm1');
    assert.equal(j.models[0].ttftP50, 3000);
    assert.equal(j.models[0].prefixP50, 110000);
    assert.equal(j.models[0].cacheShare, 90);
    assert.equal(j.currentFile, 'conv-a.ndjson');
    assert.ok(endsWithEnglishNarration('做好了\nNow let me check the remaining steps please'));
    assert.ok(!endsWithEnglishNarration('做好了\n详见 README.md'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('④ 数据健康：落后分两种、停用账号不查、重名、用不上的引用（名字自带编号的不算）、过期记忆、凭据文件不碰', () => {
  const dir = tmp('data');
  try {
    fs.writeFileSync(path.join(dir, 'seed-state.json'), JSON.stringify({ accounts: {
      admin: { seedVersion: 8 }, bob: { seedVersion: 7 }, gone: { seedVersion: 7, roles: { strategy: { workspaceKey: 'r:gone1' } } },
    } }));
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'skills.json'), JSON.stringify({ users: {
      admin: { list: [
        { name: '开场白', prompt: '先问行业' }, { name: '开场白 ', prompt: '重名的另一个' },
        { name: '合规自查', prompt: '用 Read 读一下，再按技能二的做法' },
        { name: '停用的', prompt: '用 Bash 跑', enabled: false },
      ] },
      'r:old': { list: [{ name: '技能一 · 摸底', prompt: '先摸底' }, { name: '技能二 · 定位', prompt: '接着技能一的结果做' }] },
      'r:gone1': { list: [{ name: 'x', prompt: '按技能九做' }] },
    } }));
    fs.writeFileSync(path.join(dir, 'memory.json'), JSON.stringify({ users: { admin: { facts: [{ text: 'a', validUntil: now - 1000 }, { text: 'b' }], preferences: [{ text: 'c' }] } } }));
    fs.writeFileSync(path.join(dir, 'models.json'), 'x'.repeat(100_000));
    const h = dataHealth(dir, { seedManifest: 8, usableAccounts: ['admin', 'bob'], now });
    assert.deepEqual(h.seed.behind, ['bob']);
    assert.deepEqual(h.seed.inactive, ['gone']);
    assert.equal(h.skills.inactiveSkipped, 1, '停用账号名下的技能不查');
    assert.equal(h.skills.enabled, 5);
    assert.equal(h.skills.duplicates.length, 1);
    assert.equal(h.skills.foreignCount, 1, '只有「合规自查」算；名字自带编号那批里引用「技能一」对得上');
    assert.deepEqual(h.skills.byKind, { tools: 1, ordinal: 1 });
    assert.deepEqual(h.memory, { items: 3, expired: 1 });
    assert.ok(!h.bigFiles.some((f) => f.startsWith('models.json')), '凭据类文件连大小都不碰');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('⑤ 技能引用：与引擎同一份语料，认出的种类一致', () => {
  const c = readJsonSafe<{ cases: Array<{ text: string; kinds: string[] }> }>(path.join(REPO, 'engine', 'tests', 'fixtures', 'skill_foreign_refs_corpus.json'), { cases: [] });
  assert.ok(c.cases.length >= 5, '语料在');
  for (const x of c.cases) assert.deepEqual(skillForeignRefs(x.text).map((r) => r.kind), x.kinds, x.text);
  assert.deepEqual(skillForeignRefs('先读 Q:\\owl-selfcheck-不存在\\a.xlsx', { publicMode: true }).map((r) => r.kind), ['path'], '云端：本机路径一律算用不上（不去探在不在）');
});

function deps(root: string, extra: Partial<CheckupDeps> = {}): CheckupDeps {
  return {
    appDataRoot: root,
    distDir: root,
    publicMode: false,
    startedAt: Date.now() - 7_200_000,
    version: () => ({ version: '0.1.0', buildAt: '2026-09-27T05:00:00Z' }),
    seedManifest: () => 8,
    health: () => ({ ready: true, memTier: 'normal', rssMB: 700, diskTier: 'ok', diskLow: false, loopHeartbeatAgeMs: 1000, supervisorMissing: false, supervisorHeartbeatAgeMs: 3000, busy: 0, engine: { active: 0, waiting: 0, max: 4 }, lastExit: null }),
    alerts: () => [
      { key: 'autostart-off', level: 'warn', text: '这台电脑关机或重启后 OwlAgent 不会自己回来', fp: 'a', firstAt: 1, at: 2 },
      { key: 'gateway:down:feishu:admin:1', level: 'warn', text: '飞书通道已经 10 分钟连不上飞书的服务器了', fp: 'b', firstAt: 1, at: 2 },
      { key: 'key:admin/1', level: 'error', text: '模型通道「甲」的密钥已失效（HTTP 401）', fp: 'c', firstAt: 1, at: 2 },
    ],
    keyHealth: () => [],
    ...extra,
  };
}

test('⑥ 汇总成文：全看有六块；分块只给那一块；已拍板的与网络类提醒标出来', () => {
  const root = tmp('all');
  try {
    fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({ commit: 'cc71a67c', builtAt: '2026-09-27T05:00:00Z', notes: [{ date: '2026-09-27', title: '今天', items: ['甲', '乙'] }] }));
    const all = runCheckup(deps(root), 'all', 3, '');
    for (const h of ['【版本】', '【运行状况】', '【运行日志', '【会话日志', '【各模型', '【数据健康】']) assert.ok(all.includes(h), h);
    assert.ok(all.includes('提交 cc71a67c') && all.includes('2026-09-27「今天」：甲；乙'));
    assert.ok(/这台电脑关机.*← 按约定这台电脑不开开机自启/.test(all), '已拍板的提醒标出来');
    assert.ok(/飞书通道.*← 网络 \/ 通道类，按约定不用报/.test(all));
    assert.ok(!/密钥已失效.*← /.test(all), '密钥失效是真问题，不标');
    const only = runCheckup(deps(root), 'data', 99, '');
    assert.ok(only.startsWith('【数据健康】') && !only.includes('【版本】'), '只给那一块');
    fs.mkdirSync(path.join(root, 'logs'));
    const at = new Date(Date.now() - 3_600_000);
    fs.writeFileSync(path.join(root, 'logs', `app-${dayKey(at)}.log`), `${at.toISOString()} [WARN] (kb) 读资料失败：第 3 段\n`);
    const logs = runCheckup(deps(root), 'logs', 99, '');
    assert.ok(logs.includes('近 14 天'), '天数封顶 14');
    const p2 = (n: number) => String(n).padStart(2, '0');
    const local = `${dayKey(at).slice(5)} ×1；最近 ${p2(at.getMonth() + 1)}-${p2(at.getDate())} ${p2(at.getHours())}:${p2(at.getMinutes())}`;
    assert.ok(logs.includes(local), '最近一次与按天计数同一口径（本地时刻）：' + logs);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('⑦ 接口：没有内部令牌 403；票不是管理员 403；管理员 200', async () => {
  const root = tmp('route');
  const prev = process.env.OWLAGENT_INTERNAL_TOKEN;
  process.env.OWLAGENT_INTERNAL_TOKEN = 'test-internal-token-0927';
  const app = express();
  app.use(express.json());
  app.use('/api/selfcheck-internal', createSelfcheckInternalRouter({ checkup: deps(root), isAdmin: (u) => u === 'admin' }));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const call = (grant: string, token?: string) =>
    fetch(`http://127.0.0.1:${port}/api/selfcheck-internal/checkup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-owlagent-internal': token } : {}) },
      body: JSON.stringify({ grant, part: 'health' }),
    });
  try {
    const admin = issueKnowledgeGrant({ account: 'admin', workspaceKey: 'admin', channel: 'web' });
    const bob = issueKnowledgeGrant({ account: 'bob', workspaceKey: 'bob', channel: 'web' });
    assert.equal((await call(admin)).status, 403, '没有内部令牌');
    assert.equal((await call(bob, 'test-internal-token-0927')).status, 403, '不是管理员');
    assert.equal((await call('0'.repeat(48), 'test-internal-token-0927')).status, 403, '票不存在');
    const ok = await call(admin, 'test-internal-token-0927');
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { text: string };
    assert.ok(body.text.startsWith('【运行状况】'), body.text.slice(0, 40));
  } finally {
    server.close();
    if (prev === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
