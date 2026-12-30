// 结果栏归谁写（utils/rpaRunBoard.ts）：两次执行同时有连接开着时不许串，停没停成如实说；
// 双击只执行一次；停下来等人填内容的先请用户填；本页没有连接的流程跑完了，流程卡也要跟着变。
// 列表没查到不能清成空的；连接断了，批量运行要等那条流程真的跑完；修复建议只在它自己那条流程的结果栏里。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextTick, ref } from 'vue';
import { createAsyncScope, createScopedPoller } from '../src/utils/asyncScope';
import { batchFor, closeBatch, createRunBoard, followRun, inputToAsk, openRun, runBatch, startOnce, stopOnBoard, trialStep, useFlowList, useRepairs, useWaitingInput, watchElsewhere } from '../src/utils/rpaRunBoard';
import type { Batch, Flow, RepairDraft, RunResult } from '../src/components/rpa/types';

const start = (id: string): RunResult => ({ flow_id: id, flow_name: id, status: 'running', steps: [] });
const step = (index: number, id: string, status = 'succeeded') => ({ index, id, kind: 'wait', status });
const flow = (id: string, more: Partial<Flow> = {}): Flow => ({ id, name: id, status: 'draft', version: 1, risk_level: 'low', steps: [], updated_at: 0, ...more });
function setup() {
  const board = createRunBoard();
  return { board, open: (id: string) => openRun(board, start(id)) };
}

test('一次执行：步骤按步号放，落定的替换占位；结果到了换成结果，放开「忙」', () => {
  const { board, open } = setup();
  const a = open('a');
  assert.equal(board.busy.value, true);
  a.step(step(0, 's1', 'running'));
  a.step(step(0, 's1'));
  a.step(step(1, 's2', 'running'));
  assert.deepEqual(board.running.value?.steps.map((s) => [s.id, s.status]), [['s1', 'succeeded'], ['s2', 'running']]);
  a.settle({ ...start('a'), status: 'succeeded' });
  assert.equal(board.running.value?.status, 'succeeded');
  assert.equal(a.close().status, 'succeeded');
  assert.equal(board.busy.value, false);
});

test('没跑成：原因写上，已经显示出来的步骤留着', () => {
  const { board, open } = setup();
  const a = open('a');
  a.step(step(0, 's1'));
  a.fail('网络断了', { rpa_missing: ['浏览器'] });
  assert.deepEqual([board.running.value?.status, board.running.value?.error, board.running.value?.steps.length, board.running.value?.rpa_missing], ['failed', '网络断了', 1, ['浏览器']]);
});

test('停完马上再跑一次：上一次的收尾结果晚到，不盖掉新的这次，停止按钮和「忙」都还在', () => {
  const { board, open } = setup();
  const old = open('a');
  const now = open('a');
  old.settle({ ...start('a'), status: 'stopped' });
  assert.equal(old.close().status, 'stopped', '它自己的结果照样拿得到');
  assert.equal(board.running.value?.status, 'running');
  assert.equal(board.busy.value, true);
  now.step(step(0, 's1'));
  assert.equal(board.running.value?.steps.length, 1);
  now.settle({ ...start('a'), status: 'succeeded' });
  now.close();
  assert.deepEqual([board.running.value?.status, board.busy.value], ['succeeded', false]);
});

test('A 跑着时继续了 B：A 的步骤、暂停、失败都不写进 B 的结果栏', () => {
  const { board, open } = setup();
  const a = open('a');
  a.step(step(0, 'a1'));
  const b = open('b');
  a.step(step(1, 'a2'));
  b.step(step(0, 'b1'));
  a.settle({ ...start('a'), status: 'waiting' });
  a.fail('A 出错了');
  assert.deepEqual([a.close().status, a.close().steps], ['failed', []], '它自己的结果里也不混进 B 的步骤');
  assert.deepEqual([...board.here.value], ['b']);
  assert.deepEqual([board.running.value?.flow_id, board.running.value?.status, board.running.value?.steps.map((s) => s.id)], ['b', 'running', ['b1']]);
  assert.equal(board.busy.value, true);
});

test('B 先跑完、A 还在后台跑：还是「忙」，A 的流程卡上还给「停止」', () => {
  const { board, open } = setup();
  const a = open('a');
  const b = open('b');
  assert.deepEqual([...board.here.value], ['a', 'b']);
  b.settle({ ...start('b'), status: 'succeeded' });
  assert.deepEqual([board.running.value?.flow_id, board.busy.value, [...board.here.value]], ['b', true, ['a']]);
  a.settle({ ...start('a'), status: 'succeeded' });
  assert.deepEqual([board.running.value?.flow_id, board.busy.value, [...board.here.value]], ['b', false, []]);
});

test('后台没让跑（它正在执行中）：结果栏还给真在跑的那次，它的步骤、结果照样写得进来', () => {
  const { board, open } = setup();
  const first = open('a');
  first.step(step(0, 's1'));
  const second = open('a');
  first.step(step(1, 's2', 'running'));
  second.fail('这个流程正在执行中——等它跑完或先点「停止」');
  second.giveBack();
  assert.equal(second.close().status, 'failed', '批量运行照样拿得到「没跑成」');
  assert.deepEqual([board.running.value?.status, board.busy.value, board.running.value?.steps.map((s) => s.id)], ['running', true, ['s1', 's2']]);
  first.step(step(1, 's2'));
  assert.equal(board.running.value?.steps[1].status, 'succeeded');
  first.settle({ ...start('a'), status: 'waiting', steps: [{ id: 's3', kind: 'input.request', status: 'waiting' }] });
  assert.deepEqual([board.running.value?.status, board.busy.value], ['waiting', false]);
  open('a').giveBack();
  assert.equal(board.running.value?.status, 'waiting', '还回来的那次已经停下来了，也一样');
});

test('后台没让跑，之前结果栏是空的：不留下一条假的执行', () => {
  const { board, open } = setup();
  open('a').giveBack();
  assert.deepEqual([board.running.value, board.busy.value, board.here.value.size], [null, false, 0]);
});

test('连接断了却没给结果：说清楚没收到，不能一直显示在跑', () => {
  const { board, open } = setup();
  const got = open('a').close();
  assert.deepEqual([got.status, got.lost], ['failed', true]);
  assert.match(String(board.running.value?.error), /没有收到结果.*可能还在跑/);
  assert.equal(board.busy.value, false);
});

test('双击「执行」：预检还没回来时再点不算；一开跑就放开，停完能马上再点', async () => {
  const starting = new Set<string>();
  const ran: string[] = [];
  let checked = (): void => {};
  const precheck = async (go: () => void): Promise<void> => { await new Promise<void>((r) => { checked = r; }); go(); };
  let finish = (): void => {};
  const click = (id = 'a'): Promise<void> => startOnce(starting, id, precheck, async () => { ran.push(id); await new Promise<void>((r) => { finish = r; }); });
  let done = false;
  const one = click().then(() => { done = true; });
  await click();
  checked();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([ran, done], [['a'], false], '只跑一次；跑完才算做完');
  const end = finish;
  void click();
  checked();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ran, ['a', 'a'], '第一次的连接还没结束，也能再点');
  end();
  await one;
  finish();
});

test('预检有问题、等用户看：没开跑就放开；从卡片上点了才跑', async () => {
  const starting = new Set<string>();
  let ran = 0;
  let card = (): void => {};
  const click = (): Promise<void> => startOnce(starting, 'a', async (go) => { card = go; }, async () => { ran += 1; });
  await click();
  assert.deepEqual([ran, starting.size], [0, 0]);
  card();
  assert.equal(ran, 1);
});

test('停止：后台说停成了，才标成已停止、放开「忙」', async () => {
  const { board, open } = setup();
  open('a');
  const asking = stopOnBoard(board, 'a', async () => ({ ok: true }));
  assert.equal(board.running.value?.status, 'running', '还没回话就不能先写「已停止」');
  assert.equal(await asking, '');
  assert.deepEqual([board.running.value?.status, board.running.value?.error, board.busy.value], ['stopped', '已被您手动停止', false]);
});

test('停止：没停成就还是「在跑」，停止按钮留着，把原因带出来', async () => {
  const { board, open } = setup();
  open('a');
  assert.equal(await stopOnBoard(board, 'a', async () => ({ ok: false, error: '这个流程没有在执行' })), '这个流程没有在执行');
  assert.match(await stopOnBoard(board, 'a', async () => ({})), /再点一次/);
  assert.match(await stopOnBoard(board, 'a', async () => { throw new Error('网络连接不上'); }), /网络连接不上.*可能还在跑.*再点一次/);
  assert.deepEqual([board.running.value?.status, board.running.value?.error, board.busy.value], ['running', undefined, true]);
});

test('停止：停的不是结果栏里的这次，或等回话时它已经换了，都不改结果栏', async () => {
  const { board, open } = setup();
  open('a');
  open('b');
  assert.equal(await stopOnBoard(board, 'a', async () => ({ ok: true })), '', '从流程卡上停后台的 A');
  assert.deepEqual([board.running.value?.flow_id, board.running.value?.status, board.busy.value], ['b', 'running', true]);
  await stopOnBoard(board, 'b', async () => { open('b'); return { ok: true }; });
  assert.deepEqual([board.running.value?.status, board.busy.value], ['running', true], '新开始的那次没有被停');
});

test('点「继续」：停在「请人输入」、还没问过用户的，先放进结果栏让他填；停在审批的、填过的照常往下跑', () => {
  const paused = (kind: string, more = {}) => ({ status: 'waiting', steps: [{ id: 's0', kind: 'wait', status: 'succeeded' }, { id: 's1', kind, status: 'waiting', detail: '等待人工输入：收件人' }], ...more });
  const ask = inputToAsk('a', '发邮件', [paused('approval.request'), paused('input.request', { error: '等待人工输入：收件人' }), { status: 'failed', not_started: true }], { resume: true });
  assert.deepEqual([ask?.flow_id, ask?.flow_name, ask?.status, ask?.error, ask?.steps.length], ['a', '发邮件', 'waiting', '等待人工输入：收件人', 2]);
  const { board, open } = setup();
  open('b');
  openRun(board, ask!);
  assert.deepEqual([board.running.value?.flow_id, board.busy.value], ['a', true], '结果栏换成要填的这次；B 还在后台跑');
  assert.equal(inputToAsk('a', '', [paused('input.request')], { resume: true, input: '张三' }), null);
  assert.equal(inputToAsk('a', '', [paused('input.request')], { resume: true, input: undefined }), null, '在输入框里空着交的，也是问过了');
  assert.equal(inputToAsk('a', '', [paused('input.request'), paused('approval.request')], { resume: true }), null);
  assert.equal(inputToAsk('a', '', [paused('input.request'), { status: 'succeeded' }], { resume: true }), null, '后来又跑完了，由引擎说没有可以继续的');
  assert.equal(inputToAsk('a', '', [], { resume: true }), null);
});

test('流程在后台跑、本页没有它的连接：隔一会儿刷新一次列表，都跑完就停；本页自己连着的不查', async () => {
  const going = (id: string, running?: boolean): Flow => flow(id, { running });
  const timers = new Map<number, () => void>();
  const host = { setInterval: (fn: () => void) => { timers.set(1, fn); return 1; }, clearInterval: () => { timers.clear(); } };
  const flows = ref<Flow[]>([]);
  const { board, open } = setup();
  let asked = 0;
  let next: Flow[] = [];
  const batch = ref<Batch | null>(null);
  const elsewhere = (): void => watchElsewhere(flows, board.here, batch, createScopedPoller(createAsyncScope(), 'p', async () => { asked += 1; flows.value = next; }, 5000, host));
  elsewhere();
  const tick = async (): Promise<void> => { timers.get(1)?.(); await new Promise((r) => setImmediate(r)); };
  const mine = open('a');
  flows.value = [going('a', true), going('b')];
  await nextTick();
  assert.equal(timers.size, 0, '自己连着的，跑完会收到结果');
  next = [going('a', true), going('b', true)];
  flows.value = next;
  await nextTick();
  await tick();
  assert.deepEqual([asked, timers.size], [1, 1], 'b 是别处点的，还在跑就接着查');
  next = [going('a', true), going('b')];
  await tick();
  assert.deepEqual([asked, timers.size, flows.value[1].running], [2, 0, undefined], 'b 跑完了，流程卡变回来，不再查');
  next = [going('a', true), flow('b', { finishing: true })];
  flows.value = next;
  await nextTick();
  await tick();
  assert.deepEqual([asked, timers.size], [3, 1], 'b 停下来了、结果还没记完：这时的上次执行还是旧的，接着查');
  next = [going('a', true), going('b')];
  await tick();
  assert.equal(timers.size, 0, '记完了就不查了');
  mine.fail('连接断了');
  await nextTick();
  assert.equal(timers.size, 1, '自己的连接断了、流程还在跑，也要接着查');
  batch.value = { done: false } as Batch; // 这一批是关掉面板之前起的，本页没有它的连接
  next = [going('a'), going('b')];
  await tick();
  assert.equal(timers.size, 1, '两个流程之间的空档也要接着查，不然下一个跑起来了，流程卡上没有「停止」');
  batch.value.done = true;
  await nextTick();
  assert.equal(timers.size, 0);
  flows.value = [];
  batch.value.done = false;
  await nextTick();
  timers.clear();
  elsewhere();
  assert.equal(timers.size, 1, '面板打开时就有没跑完的一批，马上开始查');
});

test('等人填内容：换到另一个也在等人的流程，填到一半的字要清空，要做的事也重新算', async () => {
  const wait = (id: string, kind: string): RunResult => ({ ...start(id), status: 'waiting', steps: [{ id: 's1', kind, status: 'waiting' }] });
  const running = ref<RunResult | null>(null);
  const { waitingKind, humanInput } = useWaitingInput(running);
  running.value = wait('b', 'input.request');
  await nextTick();
  assert.equal(waitingKind.value, 'input.request');
  humanInput.value = '483920';
  running.value = wait('a', 'approval.request');
  await nextTick();
  assert.deepEqual([waitingKind.value, humanInput.value], ['approval.request', '']);
  running.value = start('a');
  await nextTick();
  assert.equal(waitingKind.value, '');
});

test('人工输入必填时拦住空白，凭据保留两端空格。同一流程换问题或重新执行也清空旧回答', async () => {
  const wait = (id: string, secret: boolean, required: boolean): RunResult => ({
    ...start('a'), status: 'waiting', steps: [{ id, kind: 'input.request', status: 'waiting', input_secret: secret, input_required: required }],
  });
  const running = ref<RunResult | null>(wait('pwd', true, true));
  const { waitingKind, humanInput, answer } = useWaitingInput(running);
  assert.equal(waitingKind.value, 'input.request');
  for (const blank of [undefined, '', '  \t　']) {
    assert.ok(inputToAsk('a', '', [running.value!], { resume: true, input: blank }));
    humanInput.value = blank ?? '';
    assert.deepEqual(answer.value, { secret: true, required: true, missing: true, value: undefined });
  }
  humanInput.value = '  abc123   ';
  assert.equal(answer.value.value, '  abc123   ');
  assert.equal(answer.value.missing, false);
  assert.equal(inputToAsk('a', '', [running.value!], { resume: true, input: answer.value.value }), null);
  running.value = wait('who', false, false);
  await nextTick();
  assert.equal(humanInput.value, '');
  assert.deepEqual(answer.value, { secret: false, required: false, missing: false, value: undefined });
  assert.equal(inputToAsk('a', '', [running.value!], { resume: true, input: undefined }), null);
  humanInput.value = ' 李四 ';
  assert.equal(answer.value.value, '李四');
  running.value = wait('who', false, false);
  await nextTick();
  assert.equal(humanInput.value, '');
  humanInput.value = '换成另一问';
  running.value.steps = wait('phone', true, true).steps;
  await nextTick();
  assert.equal(humanInput.value, '');
  assert.equal(answer.value.secret, true);
  humanInput.value = '123456';
  running.value = null;
  await nextTick();
  assert.equal(humanInput.value, '');
});

/** 后台流式回话：给几段文字，之后正常结束，或者像断线那样抛错。 */
function reply(frames: string[], breaks = false): Response {
  let i = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < frames.length) c.enqueue(new TextEncoder().encode(frames[i++]));
      else if (breaks) c.error(new TypeError('network error'));
      else c.close();
    },
  }));
}
const frame = (ev: unknown): string => `data: ${JSON.stringify(ev)}\n\n`;

test('跟着一次执行：步骤、提醒、结果各归各位；保活的注释行不理会；一帧拆成两段到也认得', async () => {
  const { board, open } = setup();
  const notices: string[] = [];
  const done = frame({ type: 'done', run: { status: 'succeeded', steps: [], flow_name: '' } });
  const seat = open('a');
  const refused = await followRun(seat, async () => reply([frame({ type: 'step', step: step(0, 's1') }), ': keep-alive\n\n', frame({ type: 'notice', text: '急停热键没装上' }), done.slice(0, 20), done.slice(20)]), '甲', (t) => notices.push(t));
  assert.deepEqual([refused, notices, seat.close().status, board.running.value?.flow_name], ['', ['急停热键没装上'], 'succeeded', '甲']);
});

test('读到一半连接断了：说「没有收到结果、可能还在跑」，不把浏览器的英文报错写出来；已经显示的步骤留着', async () => {
  const { board, open } = setup();
  const seat = open('a');
  await followRun(seat, async () => reply([frame({ type: 'step', step: step(0, 's1') }), frame({ type: 'step', step: step(1, 's2') })], true), 'a', () => {});
  const got = seat.close();
  assert.deepEqual([got.status, got.lost, got.steps.length], ['failed', true, 2]);
  assert.match(String(board.running.value?.error), /和后台的连接断了.*可能还在跑/);
  assert.doesNotMatch(String(board.running.value?.error), /network/i);
});

test('没跑成：后台说了原因就用后台的，做好的文件也带上；它正在执行中的，把原因交回来；连不上的也算没收到结果', async () => {
  const { open } = setup();
  const no = (status: number, body: string): (() => Promise<Response>) => async () => new Response(body, { status });
  const gone = open('a');
  assert.equal(await followRun(gone, no(404, '{"error":"流程不存在"}'), 'a', () => {}), '');
  assert.deepEqual([gone.close().error, gone.close().lost], ['流程不存在', undefined]);
  const page = open('a');
  await followRun(page, no(502, '<html>'), 'a', () => {});
  assert.equal(page.close().error, '执行失败（502）');
  assert.equal(await followRun(open('a'), no(409, '{"error":"正在执行中"}'), 'a', () => {}), '正在执行中');
  const half = open('a');
  await followRun(half, async () => reply([frame({ type: 'error', error: '引擎中途退出了', files: [{ stepId: 's1', name: '报价.pptx', type: 'file', url: '/x' }] })]), 'a', () => {});
  assert.deepEqual([half.close().error, half.close().files?.length], ['引擎中途退出了', 1]);
  const off = open('a');
  await followRun(off, async () => { throw new Error('网络连接不上'); }, 'a', () => {});
  assert.deepEqual([off.close().error, off.close().lost], ['网络连接不上', true]);
});

test('列表没查到：原来的流程留着、说出原因；查到了才换。先问的后到，不盖掉新的', async () => {
  let answer: () => Promise<{ flows?: Flow[]; error?: string }> = async () => ({ flows: [flow('a'), flow('b')] });
  const why: string[] = [];
  const list = useFlowList(() => answer(), (w) => why.push(w));
  await list.load();
  assert.deepEqual([list.flows.value.length, list.failed.value, list.loading.value, why], [2, false, false, []]);
  answer = async () => ({ flows: [], error: '数据目录没有权限' });
  await list.load();
  assert.deepEqual([list.flows.value.length, list.failed.value, why], [2, true, ['流程列表没查到：数据目录没有权限']]);
  answer = async () => { throw new Error('网络连接不上'); };
  await list.load();
  assert.deepEqual([list.flows.value.length, why.at(-1)], [2, '流程列表没查到：网络连接不上']);
  await assert.rejects(list.refresh(), /网络连接不上/, '悄悄刷新的那种，由来问的人决定怎么说');
  let late = (_r: { flows: Flow[] }): void => {};
  answer = () => new Promise((r) => { late = r; });
  const old = list.refresh();
  answer = async () => ({ flows: [flow('c')] });
  await list.load();
  late({ flows: [] });
  assert.deepEqual([(await old).length, list.flows.value.map((f) => f.id), list.failed.value], [0, ['c'], false]);
});

test('定时任务里选流程：第一次就没查到的要说原因，再查一次就有', async () => {
  let error: string | undefined = '引擎起不来';
  let why = '';
  const list = useFlowList(async () => (error ? { flows: [], error } : { flows: [flow('a')] }), (w) => { why = w; });
  await list.load();
  assert.deepEqual([list.flows.value.length, why], [0, '流程列表没查到：引擎起不来']);
  error = undefined;
  await list.load();
  assert.equal(list.flows.value.length, 1);
});

/** 批量运行两个流程：a 怎么结束由 first 定；was＝开跑前查到的列表；polls＝断线以后每次查到什么。返回跑过哪些，和每次隔几秒之前要做的事。 */
function batchOf(first: Partial<RunResult>, polls: Array<Flow[] | Error> = [[]], { stopOnFail = false, was = [ran('succeeded', 1)] as Flow[] | Error, batch = ref<Batch | null>(null) } = {}) {
  const did: string[] = [];
  const notes: string[] = [];
  const go = (onWait?: () => void): Promise<void> => runBatch(batch, [flow('a', { last_run: { status: 'succeeded', at: 0 } }), flow('b')], {
    run: async (f) => { did.push(f.id); return { ...start(f.id), status: 'succeeded', ...(f.id === 'a' ? first : {}) }; },
    refresh: async () => {
      const got = !did.length ? was : polls.length > 1 ? polls.shift()! : polls[0];
      if (got instanceof Error) throw got;
      return got;
    },
    stopOnFail: () => stopOnFail,
    wait: async () => { assert.deepEqual(did, ['a'], '还没弄清 a 跑完没有，不能开始下一个'); notes.push(batch.value?.note || ''); onWait?.(); },
  });
  const items = (): unknown[] => batch.value!.items.map((i) => [i.name, i.status, i.brief]);
  return { did, notes, batch, go, items };
}
const lost = { status: 'failed', error: '和后台的连接断了', lost: true };
const ran = (status: string, at: number): Flow => flow('a', { last_run: { status, at } });

test('批量运行：都收到结果的，一个接一个跑；失败即停照旧', async () => {
  const ok = batchOf({});
  await ok.go();
  assert.deepEqual([ok.did, ok.batch.value!.done, ok.items()], [['a', 'b'], true, [['a', 'succeeded', ''], ['b', 'succeeded', '']]]);
  const bad = batchOf({ status: 'failed', error: '第 2 步没点成' }, [[]], { stopOnFail: true });
  await bad.go();
  assert.deepEqual([bad.did, bad.batch.value!.stoppedByFail, bad.items()], [['a'], true, [['a', 'failed', '第 2 步没点成']]]);
});

test('批量运行·连接断了：等后台说它不在跑、结果也记完了，才跑下一个；等的时候写明在等谁、怎么停；结果用后台记下的', async () => {
  const b = batchOf(lost, [new Error('连不上'), [flow('a', { running: true, last_run: { status: 'succeeded', at: 1 } })], [flow('a', { finishing: true })], [ran('stopped', 2)]]);
  await b.go();
  assert.deepEqual([b.did, b.items()], [['a', 'b'], [['a', 'stopped', ''], ['b', 'succeeded', '']]]);
  assert.match(b.notes[0], /连不上后台.*「a」/);
  assert.match(b.notes[1], /等「a」跑完.*停止/);
  assert.equal(b.notes.length, 3);
  assert.equal(b.batch.value!.note, '', '等完就不再写着在等');
});

test('批量运行·连接断了、这次没有留下结果：不能拿别的那次的「成功」顶替；失败即停也认', async () => {
  const failed = [['a'], true, [['a', 'failed', '和后台的连接断了']]];
  const none = batchOf(lost, [[ran('succeeded', 1)]], { stopOnFail: true });
  await none.go();
  assert.deepEqual([none.did, none.batch.value!.stoppedByFail, none.items()], failed);
  const stale = batchOf(lost, [[ran('succeeded', 5)]], { stopOnFail: true, was: [ran('succeeded', 5)] });
  await stale.go();
  assert.deepEqual([stale.did, stale.batch.value!.stoppedByFail, stale.items()], failed, '页面上的列表是旧的：开跑前别处已经又跑过一次');
  const unknown = batchOf(lost, [[ran('succeeded', 5)]], { stopOnFail: true, was: new Error('连不上') });
  await unknown.go();
  assert.deepEqual([unknown.did, unknown.batch.value!.stoppedByFail, unknown.items()], failed, '开跑前没查到，就说不清那条「成功」是哪次的');
});

test('批量运行：点了「后面的不跑了」，等着的不再等，后面的不再开始', async () => {
  const b = batchOf(lost, [[flow('a', { running: true })]]);
  await b.go(() => { b.batch.value!.quit = true; });
  assert.deepEqual([b.did, b.notes.length, b.batch.value!.done, b.items()], [['a'], 1, true, [['a', 'lost', '和后台的连接断了']]]);
});

test('批量运行·点了进度卡的 ✕：没跑完的只折成小条，点回来照样能停；跑完的才收走', async () => {
  const b = batchOf(lost, [[flow('a', { running: true })]]);
  await b.go(() => {
    closeBatch(b.batch);
    assert.deepEqual([b.batch.value?.folded, b.batch.value?.done], [true, false], '不能清掉：清掉就没处停，还能再起一批，两批一起跑');
    if (b.notes.length === 2) b.batch.value!.quit = true;
  });
  assert.deepEqual([b.did, b.notes.length], [['a'], 2]);
  closeBatch(b.batch);
  assert.equal(b.batch.value, null);
});

test('批量运行·关掉面板再打开：还是那一批，看得见、停得了；换了账号就不再往下跑，也不给新账号看', async () => {
  const b = batchOf(lost, [[flow('a', { running: true })]], { batch: batchFor('张三') });
  await b.go(() => {
    const again = batchFor('张三');
    assert.deepEqual([again.value?.current, again.value?.done], ['a', false]);
    again.value!.quit = true;
  });
  assert.deepEqual(b.did, ['a']);
  const c = batchOf(lost, [[flow('a', { running: true })]], { batch: batchFor('张三') });
  await c.go(() => { assert.equal(batchFor('李四').value, null); });
  assert.deepEqual([c.did, c.notes.length], [['a'], 1]);
});

test('试跑此步：浏览器这头不限时，由后台判断要不要中断；连接断了要说可能还在跑，后台说没成的照原话', async () => {
  let asked: unknown[] = [];
  const answer = (work: () => { result: { status: string; detail: string } }) => async (...args: unknown[]) => { asked = args; return work(); };
  const no = (message: string, status: number) => (): never => { throw Object.assign(new Error(message), { status }); };
  assert.deepEqual(await trialStep(answer(() => ({ result: { status: 'succeeded', detail: '点到了' } })), { id: 's1' }), { busy: false, text: '✓ 点到了', ok: true });
  assert.deepEqual(asked, ['/api/rpa/try-step', { step: { id: 's1' } }, { timeoutMs: 0 }]);
  assert.match((await trialStep(answer(no('网络连接不上', 0)), {})).text, /^✗ 网络连接不上.*可能还在后台跑/);
  assert.equal((await trialStep(answer(no('缺少权限', 400)), {})).text, '✗ 缺少权限');
});

test('AI 修复：A 的建议只在 A 的结果栏里；等 A 的时候 B 也能问；换回 A 还看得到', async () => {
  const running = ref<RunResult | null>(start('a'));
  const { repair, repairing } = useRepairs(running);
  const shown = () => repair.value;      // 每次重新取：断言会把类型收窄，直接写 repair.value 后面就对不上了
  const draft = (flowId: string): RepairDraft => ({ flowId, stepId: 's1', original: {}, fixed: {}, warnings: [] });
  let answer = (): void => {};
  const asking = repairing('a', async (me) => { await new Promise<void>((r) => { answer = r; }); me.draft = draft('a'); });
  assert.equal(shown().busy, true);
  await repairing('a', async () => { throw new Error('同一个流程正在问，不该再问一遍'); });
  running.value = start('b');
  assert.deepEqual(shown(), { busy: false, draft: null, err: '' });
  await repairing('b', async () => { throw new Error('模型没配好'); });
  answer();
  await asking;
  assert.deepEqual(shown(), { busy: false, draft: null, err: '模型没配好' });
  running.value = start('a');
  assert.deepEqual(shown(), { busy: false, draft: draft('a'), err: '' });
  running.value = null;
  assert.equal(shown().draft, null);
});
