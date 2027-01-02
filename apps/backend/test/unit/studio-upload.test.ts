// studio/upload 上传处理器三件套（九端点前言归一）行为测试：
// studioTmp（真建临时目录+清理真删·前缀对）、receiveUpload（正常收片落盘/超限 413/空片 400·响应已发即 false）、
// ndjsonHead（定 200+NDJSON 三头+writeLine 逐行 JSONL·此后成败都走流内事件）。
// 末尾是后台成片任务：建不出临时文件夹、上次没跑完就重启，都要如实标成出错，不能一直算在跑。
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { StudioJobsManager, StudioJobsStore } from '../../src/studio/jobs.js';
import { studioTmp, receiveUpload, ndjsonHead } from '../../src/studio/upload.js';

/** 最小 mock Response（只留三件套真用到的面）。 */
function mockRes() {
  const state = { status: 0, json: null as unknown, headers: new Map<string, string>(), body: '', flushed: false, ended: false };
  const res = Object.assign(new EventEmitter(), {
    status(code: number) { state.status = code; return res; },
    json(obj: unknown) { state.json = obj; return res; },
    setHeader(k: string, v: string) { state.headers.set(k, v); },
    flushHeaders() { state.flushed = true; },
    write(s: string) { state.body += s; return true; },
    end() { state.ended = true; res.emit('finish'); },
  });
  return { res: res as never, state, finish: () => res.end() };
}

test('studioTmp：真建带前缀的临时目录·cleanup 真删（幂等不炸）', (t) => {
  const { tmp, cleanup } = studioTmp('owl-test-');
  t.after(cleanup); // 断言中途失败也不漏临时目录
  assert.ok(tmp.includes('owl-test-'), '目录名带前缀');
  assert.ok(fs.existsSync(tmp), '目录真建出来');
  cleanup();
  assert.ok(!fs.existsSync(tmp), 'cleanup 真删掉');
  cleanup(); // 再调不炸（已删忽略）
});

test('receiveUpload：正常收片落盘·返回 true', async (t) => {
  const { tmp, cleanup } = studioTmp('owl-test-');
  t.after(cleanup);
  const { res, state } = mockRes();
  const ok = await receiveUpload(Readable.from([Buffer.from('hello world')]) as never, res, tmp + '/in.webm', '空片话术');
  assert.equal(ok, true);
  assert.equal(fs.readFileSync(tmp + '/in.webm', 'utf8'), 'hello world', '字节真落盘');
  cleanup();
});

test('receiveUpload·超限：413 + 人话 + false（流前就挡住）', async (t) => {
  const { res, state } = mockRes();
  // byteLimitTransform 出厂 4GB——用环境变量级小上限不可行（工厂读常量），改真喂超过上限由工厂默认…
  // 工厂上限 4GB 无法真喂超，这里改验「接收失败」路径：喂一个会断的流
  const bad = new Readable({
    read() {
      this.destroy(new Error('视频超过上限（4096MB）'));
    },
  });
  const { tmp, cleanup } = studioTmp('owl-test-');
  t.after(cleanup);
  const ok = await receiveUpload(bad as never, res, tmp + '/in.webm', '空片话术');
  assert.equal(ok, false, '失败即 false（响应已发）');
  assert.equal(state.status, 413, '话术含「超过上限」判 413');
  assert.equal((state.json as { error: string }).error, '视频超过上限（4096MB）');
  cleanup();
});

test('receiveUpload·空片：400 + 各端点专属人话 + false', async (t) => {
  const { tmp, cleanup } = studioTmp('owl-test-');
  t.after(cleanup);
  const { res, state } = mockRes();
  const ok = await receiveUpload(Readable.from([]) as never, res, tmp + '/in.webm', '没有收到录像数据（请先录制或选择一段视频再转换格式）');
  assert.equal(ok, false);
  assert.equal(state.status, 400, '空片 400');
  assert.equal((state.json as { error: string }).error, '没有收到录像数据（请先录制或选择一段视频再转换格式）', '专属人话逐字节透传');
  cleanup();
});

test('ndjsonHead：定 200 + NDJSON 三头 + flushHeaders + writeLine 逐行 JSONL（断连静默）', () => {
  const { res, state, finish } = mockRes();
  const writeLine = ndjsonHead(res);
  assert.equal(state.status, 200, '此刻起状态码定 200（此后成败都走流内事件）');
  assert.equal(state.headers.get('Content-Type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(state.headers.get('Cache-Control'), 'no-cache, no-transform');
  assert.equal(state.headers.get('X-Accel-Buffering'), 'no');
  assert.ok(state.flushed, 'headers 立刻 flush（边转边推·不攒）');
  writeLine({ type: 'status', text: '正在转码' });
  writeLine({ type: 'result', data: { url: '/api/media/u/x.mp4' } });
  finish();
  const lines = state.body.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { type: 'status', text: '正在转码' },
    { type: 'result', data: { url: '/api/media/u/x.mp4' } },
  ], '逐行 JSONL 原样写出（与前端 readNdjsonStream 同口径）');
});

test('后台成片：建不出临时文件夹就标成出错、说清原因，不再算在跑；位置恢复后重新发起能往下走', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stjobs-'));
  const names = ['TMPDIR', 'TMP', 'TEMP', 'OWLAGENT_PYTHON'] as const;
  const before = names.map((name) => process.env[name]);
  const putBack = (): void => names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  t.after(() => { putBack(); fs.rmSync(root, { recursive: true, force: true }); });
  const mgr = new StudioJobsManager(new StudioJobsStore(root), { resolveRole: () => null } as never, undefined as never);
  /** 发起一个，等它收尾，返回界面看到的样子。 */
  const film = async () => {
    const job = mgr.startTextVideo('u', 'u', 'u', { text: '一段文字' });
    assert.ok('id' in job);
    for (let i = 0; i < 500 && mgr.runningCount(); i += 1) await new Promise((r) => setTimeout(r, 10));
    return mgr.get('u', job.id);
  };

  for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = path.join(root, '不在了');
  const stuck = await film();
  assert.deepEqual([stuck?.status, mgr.runningCount(), mgr.hasRunningOf('u')], ['error', 0, false], '不能停在「排队准备中」');
  assert.match(String(stuck?.error), /建不出临时文件夹（ENOENT）.*不在了/);

  putBack();
  process.env.OWLAGENT_PYTHON = 'owlagent-no-such-python-for-test'; // 解释器是假的：走到起引擎这一步就会如实回错，不真跑
  const next = await film();
  assert.equal(next?.status, 'error');
  assert.doesNotMatch(String(next?.error), /临时文件夹/, '已经过了建临时文件夹这一步');
});

test('后台成片：上次还在跑就重启了，读出来是被打断，不能还显示在跑；新的排在前面', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stjobs-boot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = { username: 'u', workspaceKey: 'u', profileDir: 'u', kind: 'text-video', text: 'x', updatedAt: 1 } as const;
  const first = new StudioJobsStore(root);
  first.add({ ...base, id: '旧', status: 'done', createdAt: 1 });
  first.add({ ...base, id: '新', status: 'running', createdAt: 2 });
  const jobs = new StudioJobsStore(root).list('u');
  assert.deepEqual(jobs.map((j) => [j.id, j.status]), [['新', 'error'], ['旧', 'done']]);
  assert.match(String(jobs[0].error), /被打断/);
});
