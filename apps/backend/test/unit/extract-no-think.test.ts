/* 每轮结束后的「自动记忆提取」不拿思考过程当对话（2026-09-26 云端自检）：助手话里原样带着 <think> 推理，
   后端又先把每条截到 4000 字——思考一长，真正的回复被截没了，提取出来的「记忆」可能来自推理。
   钉死：历史里的助手话、本轮回复都先剥思考块再截断；用户的话一个字不动。行为级：真 ChatJobManager 的回顾拼装。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJob, type ChatJobOpts } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';

function extractionFixture(lines: string[], messages: ChatJobOpts['payload']['messages'], minimal = false) {
  const base = { username: 'a', workspaceKey: 'a', convId: 'case', profileDir: 'a', model: 'test' };
  const job: ChatJob = { ...base, id: 'j', lines, done: true, subs: new Set() };
  const opts: ChatJobOpts = { ...base, minimal, engineDir: '', py: '', childEnv: {},
    payload: { providers: [], memory: null, messages } };
  return { job, opts };
}

test('回顾里的助手话先剥思考块再截断：长思考不再把真正的回复挤掉；用户的话不动', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-extract-think-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp; // 作业持久化落临时根（绝不碰真实数据根）
  try {
    const mgr = new ChatJobManager(new MemoryStore(tmp));
    const longThink = '<think>' + 'Let me think step by step. '.repeat(300) + '</think>';
    const { job, opts } = extractionFixture([
      JSON.stringify({ type: 'delta', text: longThink }),
      JSON.stringify({ type: 'delta', text: '好的，已记下：王总下周三来访。' }),
    ], [
      { role: 'user', content: '标签 <think>x</think> 是什么意思' },
      { role: 'assistant', content: longThink + '上一轮的真正回复' },
      { role: 'user', content: '王总下周三来访，帮我记一下' },
    ]);
    const msgs: Array<{ role: string; content: string }> = mgr['buildExtractMessages'](job, opts);
    const all = msgs.map((m) => m.content).join('\n');
    assert.ok(!/Let me think/.test(all), '思考过程不进回顾');
    assert.ok(msgs.some((m) => m.role === 'assistant' && m.content === '上一轮的真正回复'), '历史里的真正回复没被长思考挤掉');
    assert.ok(msgs.some((m) => m.role === 'assistant' && m.content === '好的，已记下：王总下周三来访。'), '本轮回复没被长思考挤掉');
    assert.ok(msgs.some((m) => m.role === 'user' && m.content.includes('<think>x</think>')), '用户的话一个字不动');
    opts.planHistoryLength = opts.payload.messages.length;
    opts.payload.messages.push({ role: 'assistant', content: '之前的中间回执' }, { role: 'user', content: '系统分批指令' });
    assert.deepEqual(mgr['buildExtractMessages'](job, opts), msgs, '分批完成后只提取原对话和完整回复');
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('自动回顾不为寒暄、极简问答、取消和错误轮占用预算，过滤历史和本轮敏感行', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'owl-review-'));
  const prev=process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA=dir;
  t.after(()=>{
    if(prev===undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA=prev;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const memory=new MemoryStore(dir);
  const manager=new ChatJobManager(memory);
  let claimed=0;
  t.mock.method(memory,'claimAutoExtraction',()=>{claimed++;return false;});
  const lines = [JSON.stringify({ type: 'delta', text: '已收到\n电话 13900001234' })];
  const launch = (text: string, minimal = false, override: Partial<ChatJob> = {}) => {
    const { job, opts } = extractionFixture(lines, [{ role: 'user', content: text }], minimal);
    manager['maybeAutoExtract']({ ...job, ...override }, opts);
  };
  launch('你好。');
  launch('请整理会议记录',true);
  launch('请整理会议记录',false,{cancelled:true});
  launch('请整理会议记录',false,{lines:[JSON.stringify({type:'error',error:'unavailable'})]});
  launch('密码为 TEST-FIXTURE-ONLY');
  const phase = extractionFixture(lines, [
    { role: 'user', content: '谢谢' }, { role: 'assistant', content: '进展' }, { role: 'user', content: '系统分批指令' },
  ]);
  manager['maybeAutoExtract'](phase.job, { ...phase.opts, planHistoryLength: 1 });
  assert.equal(claimed,0);
  const privateOnly = extractionFixture(lines, [
    { role: 'user', content: '之前的项目' }, { role: 'user', content: '口令是 TEST-FIXTURE-ONLY' },
  ]);
  manager['maybeAutoExtract'](privateOnly.job, privateOnly.opts);
  assert.equal(claimed, 0, '仅有凭据的新一轮不会靠旧历史触发回顾');
  launch('今后汇报先列出待补充的证据');
  assert.equal(claimed,1);
  const { job, opts } = extractionFixture(lines, [
    {role:'user',content:'客户电话是 13900001234\n按周核对出厂编号'},
    {role:'assistant',content:'访问口令是 TEST-FIXTURE-ONLY'},
  ]);
  assert.deepEqual(manager['buildExtractMessages'](job,opts),[
    {role:'user',content:'按周核对出厂编号'}, {role:'assistant',content:'已收到'},
  ]);
});

test('长记录只选最近内容，按字数和条数双重上限裁剪，不拆开表情', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-review-size-'));
  const saved = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  t.after(() => {
    if (saved === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const manager = new ChatJobManager(new MemoryStore(root));
  for (const size of [5, 3999]) {
    const history = Array.from({ length: 500 }, (_, n) => ({
      role: n % 2 ? 'user' as const : 'assistant' as const, content: String(n).padEnd(size, '字') + '🦉',
    }));
    const { job, opts } = extractionFixture([JSON.stringify({ type: 'delta', text: '本轮回答' })], history);
    const messages = manager['buildExtractMessages'](job, opts);
    assert.ok(messages.length <= 30);
    if (size < 10) assert.equal(messages.length, 30);
    assert.ok(messages.reduce((n, m) => n + m.content.length, 0) <= 12_000);
    assert.ok(messages.every(m => m.content.length <= 4000 && !/[\uD800-\uDBFF]$/.test(m.content)));
    assert.match(messages.at(-2)!.content, /^499/);
    assert.equal(messages.at(-1)?.content, '本轮回答');
  }
});

test('关闭或清空时，正在等向量查重的旧任务不能写回，也不能移除重新启动的任务', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-review-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new MemoryStore(root);
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { resolve, promise };
  }
  for (const action of ['关闭', '清空']) {
    const ws = 'user-' + action;
    store.add(ws, 'fact', '讨论时间暂定周五');
    const entered = deferred<void>();
    const release = deferred<Float32Array[]>();
    store.setEmbedder(() => { entered.resolve(); return release.promise; });
    const pending = store.extractions.run(ws, async client => {
      assert.equal(await store.addAuto(ws, 'fact', '现场记录由项目组整理', false, undefined, client), false);
    });
    await entered.promise;
    assert.equal(store.claimAutoExtraction(ws), false);
    if (action === '关闭') {
      store.setAutoExtract(ws, false);
      store.setAutoExtract(ws, true);
    } else store.clear(ws);
    const next = deferred<void>();
    const fresh = store.extractions.run(ws, () => next.promise);
    release.resolve([]);
    await pending;
    assert.equal(store.extractions.has(ws), true);
    next.resolve();
    await fresh;
    assert.equal(store.extractions.has(ws), false);
    assert.deepEqual(store.get(ws).facts.map(f => f.text), action === '关闭' ? ['讨论时间暂定周五'] : []);
  }
});
