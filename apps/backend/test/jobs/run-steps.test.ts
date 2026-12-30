// 定时任务「过程回看」（2026-09-15 优化盘点第二批）：落盘件 + 跟着运行记录一起清理 + 只读回看口。
//
// 钉死：只收过程四类、先脱敏再截断、单次运行有上限且如实记截断、半行不连累整份、路径段绝不穿越；
//   删一次运行 / 历史淘汰 / 归档淘汰 / 彻底清掉归档任务时过程一并清（不留孤儿文件），删任务（进归档）时过程保留；
//   回看口按工作区隔离，这一版之前的运行如实说没有过程。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stepOf, RunStepsWriter, readRunSteps, runStepsFile, RUN_STEPS_MAX_BYTES } from '../../src/jobs/run-steps.js';
import { JobsStore } from '../../src/jobs/store.js';
import { createJobsRouter } from '../../src/jobs/routes.js';
import { lastHandlerFor, mockRes, callHandler } from '../regression-helpers.js';

const mk = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-run-steps-')));
const rm = (d: string): void => fs.rmSync(d, { recursive: true, force: true });
const writeSteps = (root: string, ws: string, jobId: string, at: number, lines: string[]): void => {
  const w = new RunStepsWriter(runStepsFile(root, ws, jobId, at));
  for (const l of lines) w.feed(l);
  w.close();
};
const status = (text: string): string => JSON.stringify({ type: 'status', text });

test('过程回看①：只收 status / tool / tool_result / error / coding_plan 五类；正文、用量、产物、思考、非 JSON 一律不收', () => {
  assert.equal(stepOf(status('正在搜索行业新闻'))?.kind, 'process');
  assert.equal(stepOf(JSON.stringify({ type: 'tool', name: 'web_search', args: '{"q":"光伏"}' }))?.kind, 'tool_call');
  assert.equal(stepOf(JSON.stringify({ type: 'tool_result', name: 'web_search', summary: '找到 8 条' }))?.kind, 'tool_result');
  const err = stepOf(JSON.stringify({ type: 'error', error: '模型暂时不可用', transient: true }));
  assert.equal(err?.kind, 'error');
  assert.equal(err?.data.transient, true, '瞬时 / 非瞬时如实带上（回看时分得清是抖动还是真坏）');
  // 步骤计划快照：只留「那句话 + 状态」，记号不在后端定（前端 stepIcon 统一给）；空计划不落
  const plan = stepOf(JSON.stringify({
    type: 'coding_plan',
    kind: 'office',
    set_at: 1780000000,
    steps: [
      { text: '拉取本周数据', status: 'done', note: '', doing_since: 1780000001 },
      { text: '整理成表', status: 'doing' },
      { text: '写成简报', status: 'pending' },
    ],
  }));
  assert.equal(plan?.kind, 'plan');
  assert.equal(plan?.source, '步骤计划');
  assert.deepEqual(plan?.data, {
    done: 1,
    total: 3,
    steps: [
      { text: '拉取本周数据', status: 'done' },
      { text: '整理成表', status: 'doing' },
      { text: '写成简报', status: 'pending' },
    ],
    dropped: 0,
  }, '看得出打算怎么做、做到哪一步；实时卡片才用的 set_at / note / doing_since 一概不落');
  const many = stepOf(JSON.stringify({ type: 'coding_plan', steps: Array.from({ length: 23 }, (_, i) => ({ text: `第 ${i + 1} 步`, status: 'pending' })) }));
  assert.equal((many?.data.steps as unknown[]).length, 20, '一份快照最多记 20 步（给收尾留住位置）');
  assert.equal(many?.data.total, 23);
  assert.equal(many?.data.dropped, 3, '没记下的如实报数，绝不装作记全了');
  assert.equal(stepOf(JSON.stringify({ type: 'coding_plan', steps: [] })), null, '空计划不落');
  assert.equal(stepOf(JSON.stringify({ type: 'coding_plan' })), null, '没有步骤的不落');

  for (const t of ['delta', 'text', 'usage', 'file', 'image', 'video', 'thinking', 'memory']) {
    assert.equal(stepOf(JSON.stringify({ type: t, text: 'x', b64: 'AAAA' })), null, `${t} 不进过程日志`);
  }
  assert.equal(stepOf('这不是 JSON'), null);
});

test('过程回看②：密钥形态先整段打码再截断——工具参数 / 状态行 / 出错原话里都留不下明文，截断边界上的也不漏半截', () => {
  const key = 'sk-' + 'A'.repeat(40);
  const bearer = 'b'.repeat(30);
  const all = JSON.stringify([
    stepOf(JSON.stringify({ type: 'tool', name: 'http_get', args: `{"url":"https://api.example.com/v1?token=abc123SECRET","auth":"Bearer ${bearer}"}` })),
    stepOf(status(`用 ${key} 调接口`)),
    stepOf(JSON.stringify({ type: 'error', error: `鉴权失败：${key}` })),
  ]);
  for (const secret of [key, 'abc123SECRET', bearer]) assert.ok(!all.includes(secret), `明文不许进过程日志：${secret}`);
  // 先截再抹会留下「sk-AAAAAAA」这种认不出形态的半截；先抹再截则一个字母都不剩
  const edge = stepOf(JSON.stringify({ type: 'tool', name: 't', args: 'x'.repeat(1990) + key }));
  assert.ok(!String(edge?.data.args).includes('sk-A'), '截断边界上的密钥也先被抹掉再截');
});

test('过程回看③：单次运行有上限——超了不再写，收尾如实补一条「没记下 N 条」；每行都是完整 JSON；close 幂等', () => {
  const root = mk();
  try {
    const file = runStepsFile(root, 'wang', 'job1', 1000);
    const w = new RunStepsWriter(file);
    const big = 'y'.repeat(1900);
    const fed = Math.ceil(RUN_STEPS_MAX_BYTES / 1900) + 60; // 一定超上限
    for (let i = 0; i < fed; i++) w.feed(JSON.stringify({ type: 'tool_result', name: 't', summary: big }));
    w.close();
    w.close();
    // 走产品自己的读回口（坏行会被跳过——所以「记下的 + 没记下的 = 喂进去的」对得上，就证明每一行都完整）
    const back = readRunSteps(root, 'wang', 'job1', 1000) || [];
    const last = back[back.length - 1];
    assert.equal(last?.kind, 'truncated', '最后一条是截断说明（绝不装作记全了）');
    assert.equal(Number(last?.data.dropped) + (back.length - 1), fed, '记下的 + 没记下的 = 喂进去的（一行不缺、一行不坏）');
    assert.equal(back.filter((s) => s.kind === 'truncated').length, 1, 'close 幂等：截断说明只补一条');
    assert.ok(fs.statSync(file).size <= RUN_STEPS_MAX_BYTES + 1024, '体量有界（上限 + 那一条截断说明）');
  } finally {
    rm(root);
  }
});

test('过程回看④：读回容错与路径安全——没有这份日志回 null、写到一半断电的半行跳过、键和任务 id 带 ../ 也出不了 job-runs 目录', () => {
  const root = mk();
  try {
    assert.equal(readRunSteps(root, 'wang', 'nope', 1), null);
    writeSteps(root, 'wang', 'j2', 5, [status('第一步')]);
    fs.appendFileSync(runStepsFile(root, 'wang', 'j2', 5), '{"ts":1,"seq":2,"kind":"proc');
    assert.deepEqual(readRunSteps(root, 'wang', 'j2', 5)?.map((s) => s.data.text), ['第一步'], '半行跳过、其余照读');
    const evil = path.resolve(runStepsFile(root, 'r:../..', '../../etc', 9));
    assert.ok(evil.startsWith(path.join(root, 'job-runs') + path.sep), `路径段不许穿越：${evil}`);
    assert.notEqual(runStepsFile(root, 'r:1', 'j', 1), runStepsFile(root, 'r_1', 'j', 1), '不同的工作区键落在不同目录（转码不撞车）');
  } finally {
    rm(root);
  }
});

test('过程回看⑤：跟着运行记录一起清——历史超 50 条淘汰最旧、删一次运行、彻底清掉归档任务；删任务（进归档）时过程保留', () => {
  const root = mk();
  try {
    const store = new JobsStore(root);
    const j = store.create('wang', { name: '日报', schedule: '', prompt: '写日报' })!;
    for (let at = 1; at <= 50; at++) {
      writeSteps(root, 'wang', j.id, at, [status(`第 ${at} 次`)]);
      store.recordRun('wang', j.id, { at, status: 'ok' });
    }
    assert.ok(readRunSteps(root, 'wang', j.id, 1), '50 条以内都在');
    writeSteps(root, 'wang', j.id, 51, [status('第 51 次')]);
    store.recordRun('wang', j.id, { at: 51, status: 'ok' });
    assert.equal(readRunSteps(root, 'wang', j.id, 1), null, '最旧那条运行记录被淘汰 → 它的过程一并清掉（不留孤儿文件）');
    assert.ok(readRunSteps(root, 'wang', j.id, 51));

    assert.equal(store.removeRun('wang', j.id, 51), true);
    assert.equal(readRunSteps(root, 'wang', j.id, 51), null, '删一次运行 → 过程一并删');

    assert.equal(store.remove('wang', j.id), true);
    assert.ok(readRunSteps(root, 'wang', j.id, 2), '删任务＝进归档、运行历史还查得到 → 过程也保留');
    assert.equal(store.purgeArchived('wang', j.id), true);
    assert.equal(fs.existsSync(path.dirname(runStepsFile(root, 'wang', j.id, 2))), false, '彻底清掉归档任务 → 整个任务的过程目录删掉');
  } finally {
    rm(root);
  }
});

test('过程回看⑥：归档超上限淘汰最旧的任务时，它的过程目录一并清掉', () => {
  const root = mk();
  try {
    const store = new JobsStore(root);
    const first = store.create('wang', { name: '任务 0', schedule: '', prompt: '做事 0' })!;
    writeSteps(root, 'wang', first.id, 1, [status('最早那个任务的过程')]);
    store.recordRun('wang', first.id, { at: 1, status: 'ok' });
    store.remove('wang', first.id);
    for (let i = 1; i <= 200; i++) {
      const j = store.create('wang', { name: `任务 ${i}`, schedule: '', prompt: `做事 ${i}` })!;
      store.remove('wang', j.id);
    }
    assert.equal(store.listArchived('wang').length, 200, '归档封顶 200');
    assert.ok(!store.listArchived('wang').some((x) => x.id === first.id), '最早归档的那个被淘汰');
    assert.equal(fs.existsSync(path.dirname(runStepsFile(root, 'wang', first.id, 1))), false, '被淘汰的归档任务，过程目录一并清掉');
  } finally {
    rm(root);
  }
});

test('过程回看⑦：只读回看口——本工作区按运行时刻读回；别的工作区 / 没有这次运行一律 404；这一版之前的运行如实说没有过程', async () => {
  const root = mk();
  try {
    const store = new JobsStore(root);
    const j = store.create('boss', { name: '早报', schedule: '', prompt: '汇总昨天要点' })!;
    writeSteps(root, 'boss', j.id, 100, [JSON.stringify({ type: 'tool', name: 'web_search', args: '{"q":"要点"}' })]);
    store.recordRun('boss', j.id, { at: 100, status: 'ok' });
    store.recordRun('boss', j.id, { at: 200, status: 'ok' }); // 这一版之前的运行：没有过程日志
    const h = lastHandlerFor(createJobsRouter(store, {} as never), 'get', '/:id/runs/:at/steps');
    const boss = { username: 'boss', workspaceKey: 'boss', profileDir: 'boss' };

    const own = mockRes(boss);
    await callHandler(h, { params: { id: j.id, at: '100' } }, own);
    assert.equal(own.statusCode, 200);
    assert.deepEqual((own.body as { events: Array<{ kind: string }> }).events.map((e) => e.kind), ['tool_call']);

    const old = mockRes(boss);
    await callHandler(h, { params: { id: j.id, at: '200' } }, old);
    assert.equal(old.statusCode, 200);
    assert.deepEqual(old.body, { events: [], total: 0, missing: true }, '没有过程日志：如实说「没有」，不报错也不编');

    const other = mockRes({ username: 'eve', workspaceKey: 'eve', profileDir: 'eve' });
    await callHandler(h, { params: { id: j.id, at: '100' } }, other);
    assert.equal(other.statusCode, 404, '别的工作区读不到（任务按工作区隔离）');

    const nope = mockRes(boss);
    await callHandler(h, { params: { id: j.id, at: '999' } }, nope);
    assert.equal(nope.statusCode, 404, '没有这一次运行 → 404');
  } finally {
    rm(root);
  }
});
