/**
 * 2026-09-28 本机自检（第 2.4 版提示词·23 条）——后端这一侧：
 *  ① F-06 知识库：话题词不当品牌名（「客户嫌贵的时候怎么回应」「价格异议 应对话术」不再叫模型「如实说库里没有」）；
 *     点名一家（空格 / 「的」后面紧跟价格、电话、产品…）照旧明说；全称没有、简称零星出现时说清「只零星提到」；
 *  ② F-15 存知识库：引擎定好的条目号原样落库（回执里当场给得出），不合法 / 撞号另发；定时任务这一面收事件时带上；
 *  ③ F-14 体检：提醒写明最近一次的时刻、是这次启动之前还是之后；失败最多的工具、最慢的几项也分这次启动前后；
 *  ④ F-16 知识库摘录：命中处离段尾近、往后补字时遇到下一份文档（一级标题）就停，不拖进下一份的「# 文件名」和目录行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { kbEntityNote, kbMissingEntities } from '../../src/knowledge/fusion.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { gatewayCreateEntry } from '../../src/knowledge/gateway.js';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { createJobExecutor, knowledgeWriteOf, type KnowledgeWrite } from '../../src/jobs/executor.js';
import type { Job } from '../../src/jobs/store.js';
import { summarizeJournals } from '../../src/selfcheck/journal-summary.js';
import { runCheckup, type CheckupDeps } from '../../src/selfcheck/checkup.js';

const MANUAL = [{ title: '异议处理库（高频 8 问）', text: '10.4 太贵了：先认同，再讲价值，最后给方案。砍价应对三步走。' }];
const tmp = (tag: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `owl-h1-${tag}-`));

test('① F-06 话题词不当品牌名；点名一家照旧明说；简称零星出现说清', () => {
  for (const q of ['客户嫌贵的时候怎么回应', '价格异议 应对话术', '老板说太贵的时候怎么办', '客户嫌贵 怎么回', '首电 邀约话术'])
    assert.deepEqual(kbMissingEntities(q, MANUAL), [], `「${q}」开头是话题词、不是在点名一家`);
  assert.equal(kbEntityNote('客户嫌贵的时候怎么回应', MANUAL), '', '不说「库里没找到」');
  assert.deepEqual(kbMissingEntities('蒙牛 的产品价格', MANUAL), ['蒙牛']);
  assert.deepEqual(kbMissingEntities('杭州科宏 联系电话', MANUAL), ['杭州科宏']);
  assert.deepEqual(kbMissingEntities('台铃的官网', MANUAL), ['台铃']);
  assert.deepEqual(kbMissingEntities('星湾示例智造机械有限公司 联系方式', MANUAL), ['星湾示例智造机械有限公司'], '带公司后缀的照旧认');
  const partial = kbEntityNote('星槐集团 电话', [{ title: '案例营销', text: '星槐是航母，我们是快艇。' }]);
  assert.match(partial, /库里没找到「星槐集团」本身（只零星提到「星槐」，先核对是不是同一家）——/);
  assert.doesNotMatch(kbEntityNote('星槐集团 电话', MANUAL), /零星/, '简称也没有：照旧只说没找到');
});

function job(): Job {
  const now = Date.now();
  return { id: 'job-h1', name: '简报', schedule: '', prompt: '整理并存入知识库', enabled: true, createdAt: now, updatedAt: now, runCount: 0, history: [] };
}

test('② F-15 引擎定好的条目号原样落库；不合法 / 撞号另发；定时任务这一面带上', async () => {
  const root = fs.realpathSync(tmp('kbid'));
  const prevAppData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    const kb = new KnowledgeStore(root);
    const scope = { account: 'u', workspaceKey: 'u', channel: 'web' as const };
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    assert.equal(gatewayCreateEntry({ knowledge: kb }, scope, { title: '口径（旧）', content: '按含税报价。', id })?.id, id, '用引擎定好的号');
    const dup = gatewayCreateEntry({ knowledge: kb }, scope, { title: '口径（重）', content: '另一条。', id });
    assert.ok(dup && dup.id !== id, '撞号：另发一个，绝不覆盖已有那条');
    const bad = kb.create('u', { title: '乱号', content: '正文。' }, { id: '../../etc' });
    assert.ok(bad && /^[0-9a-f-]{36}$/.test(bad.id) && bad.id !== '../../etc', '不是合法条目号：另发');
    const sup = gatewayCreateEntry({ knowledge: kb }, scope, { title: '口径（新）', content: '按不含税报价。', supersedes: id, id: '1e8fad5b-d9cb-469f-a165-70867728950f' });
    assert.equal(sup?.id, '1e8fad5b-d9cb-469f-a165-70867728950f');
    assert.equal(sup?.supersedes, id, '改口径与定好的号一起用');
    assert.equal(knowledgeWriteOf({ id, title: 't', content: 'c' })?.id, id);
    assert.equal(knowledgeWriteOf({ title: 't', content: 'c' })?.id, undefined, '没给号：事件形状照旧');
    const models = new ModelStore(root, new Vault(root));
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    const jid = '2e8fad5b-d9cb-469f-a165-709f7728950a';
    const reply: { summary?: string; fullText?: string; knowledgeWrites?: KnowledgeWrite[] } = {
      summary: '好了', fullText: '好了', knowledgeWrites: [{ id: jid, title: '定时存的', content: '正文。', tags: [] }],
    };
    const exec = createJobExecutor(models, new MemoryStore(root), { knowledge: kb, runEngine: async () => reply });
    const r = await exec('wang', job(), undefined);
    assert.equal(r.error, undefined, r.error);
    assert.ok(kb.list('wang').entries.some((e) => e.id === jid && e.title === '定时存的'), '定时任务落库用的也是引擎定好的号');
  } finally {
    if (prevAppData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevAppData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('③ F-14 体检：提醒带最近一次的时刻与启动前后；失败工具、最慢的几项分这次启动前后', () => {
  const root = tmp('checkup');
  try {
    const started = Date.now() - 30 * 60_000;
    const jdir = path.join(root, 'journals');
    fs.mkdirSync(jdir);
    const ev = (ts: number, i: number, kind: string, data: Record<string, unknown>): string => JSON.stringify({ ts, seq: i, jobId: 'J1', kind, data });
    const old = started - 3 * 3_600_000;
    const now = started + 10 * 60_000;
    fs.writeFileSync(path.join(jdir, 'conv-h1.ndjson'), [
      ev(old, 1, 'turn.started', {}),
      ev(old + 1000, 2, 'tool_call', { name: 'search_files', args: '{"q":"甲"}' }),
      ev(old + 300_000, 3, 'tool_result', { name: 'search_files', summary: '找到 3 处' }),
      ev(old + 301_000, 4, 'tool_call', { name: 'read_file', args: '{"path":"a"}' }),
      ev(old + 302_000, 5, 'tool_result', { name: 'read_file', summary: '找不到这个文件：a' }),
      ev(old + 400_000, 6, 'turn.completed', { text: '好了' }),
      ev(now, 7, 'turn.started', {}),
      ev(now + 1000, 8, 'tool_call', { name: 'read_file', args: '{"path":"b"}' }),
      ev(now + 2000, 9, 'tool_result', { name: 'read_file', summary: '【文件：b】内容' }),
      ev(now + 3000, 10, 'tool_call', { name: 'read_file', args: '{"path":"c"}' }),
      ev(now + 90_000, 11, 'tool_result', { name: 'read_file', summary: '找不到这个文件：c' }),
      ev(now + 100_000, 12, 'turn.completed', { text: '好了' }),
    ].join('\n') + '\n');
    const j = summarizeJournals(jdir, 3, Date.now() + 3_600_000, '', started);
    const rf = j.failingTools.find((t) => t.tool === 'read_file');
    assert.deepEqual([rf?.fails, rf?.calls, rf?.failsSince, rf?.callsSince], [2, 3, 1, 2], '失败工具分得出这次启动之后几次');
    assert.deepEqual(j.slowTools.map((t) => [t.what, t.after]), [['search_files', false], ['read_file', true]], '最慢的几次工具标明启动前后');
    assert.deepEqual(j.slowTurns.map((t) => t.after), [false, true]);
    assert.equal(summarizeJournals(jdir, 3, Date.now() + 3_600_000, '').failingTools[0].callsSince, undefined, '没给 since：不报');
    const deps: CheckupDeps = {
      appDataRoot: root, distDir: root, publicMode: false, startedAt: started,
      version: () => ({ version: '0.1.0', buildAt: '2026-09-27T05:00:00Z' }),
      seedManifest: () => 8,
      health: () => ({ ready: true, memTier: 'normal', rssMB: 700, diskTier: 'ok', diskLow: false, loopHeartbeatAgeMs: 1000, supervisorMissing: false, supervisorHeartbeatAgeMs: 3000, busy: 0, engine: { active: 0, waiting: 0, max: 4 }, lastExit: null }),
      alerts: () => [
        { key: 'crash:fast', level: 'error', text: '后端快速失败（本次存活 94 秒）已自动重启', fp: 'a', firstAt: old, at: old },
        { key: 'key:admin/1', level: 'error', text: '模型通道「甲」的密钥已失效（HTTP 401）', fp: 'c', firstAt: old, at: now },
      ],
      keyHealth: () => [],
    };
    const out = runCheckup(deps, 'all', 3, '');
    assert.match(out, /后端快速失败（本次存活 94 秒）已自动重启（最近一次 \d\d-\d\d \d\d:\d\d·这次启动之前）/);
    assert.match(out, /密钥已失效（HTTP 401）（最近一次 \d\d-\d\d \d\d:\d\d·这次启动之后）/);
    assert.match(out, /read_file 2\/3（其中这次启动之后 1\/2）/);
    assert.match(out, /最慢的几次工具：[^\n]*·这次启动之前[^\n]*·这次启动之后/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('④ F-16 摘录遇到下一份文档就停，不拖进下一份的「# 文件名」和目录行', () => {
  const root = tmp('snip');
  try {
    const kb = new KnowledgeStore(root);
    const content = '# 甲资料.docx\n' + '甲资料的正文一段。'.repeat(90) + '\n已有的世昌、台铃电动车案例放在最前面。\n' +
      '# 乙资料.docx\n目录\n一、项目定位\t4\n二、功能清单\t6\n' + '乙资料的正文一段。'.repeat(90);
    kb.create('u', { title: '三份资料合集', content });
    const r = kb.retrieveForChat('u', '台铃电动车', 4).results;
    assert.equal(r.length, 1);
    assert.match(r[0].snippet, /世昌、台铃电动车案例/);
    assert.doesNotMatch(r[0].snippet, /乙资料|项目定位/, '下一份的文件名和目录行不进摘录：' + r[0].snippet);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
