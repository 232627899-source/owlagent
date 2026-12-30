/**
 * 批量整理知识库：有几批没整理成时，完成提示写着点「续跑」会接着重试这几批（2026-12-24）。原先做完就把分段删了，状态是「已完成」的又不让续跑，
 * 这句话从来没兑现过。这里用假提取引擎 + 指定哪几批失败的模型，走真的任务库、知识库和分段目录：
 * ① 只补没整理成的，补完就地更新原来那一篇；② 还有没补上的，可以接着再续；③ 没补得更全，就不动原来那篇；④ 用户改过、删掉的不覆盖；
 * ⑤ 中途停下、入库写到一半、断点里缺了分段，都接得上；⑥ 留下的分段有人清；⑦ 旧版留下的任务照样能读、能续；
 * ⑧ 上次整理进去的文件这次没读到，知识库里那篇不许变少，放回来还能接着补；⑨ 加了新文件、分批跟着变了，照样认得出原来的都在；
 * ⑩ 断点前面少了文件，后面的挪进了跳过的范围，自己退回去重读，一次续跑就补齐。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KbTaskManager } from '../../src/kbtask/executor.js';
import { KbTaskStore, type KbTask } from '../../src/kbtask/store.js';
import { KnowledgeStore, type KnowledgeEntry } from '../../src/knowledge/store.js';
import { fakeKbEngines, waitFor, type FakeEngine } from './fixtures/fake-kb-engine.js';

/** 第几批没整理成；汇总时顺带做点什么（比如用户正好在这时改了知识条目）。 */
interface Plan {
  fail?: number[];
  onMerge?: () => void;
}
const source = (n: number): string => `第${n}批原文`;
const pick = (...ns: number[]): string[] => ns.map(source);
const files = (total: number): string[] => pick(...Array.from({ length: total }, (_, i) => i + 1));
/** 文档开着时留在文件夹里的锁文件：没有正文、不进任何一批，但引擎数文件时算一个。 */
const LOCK = '~$合同.docx';
/** 和真引擎一样，每个文件前面带一行路径。source(3) 就是 3.txt；要「改过内容」「改了名」，就自己给文件名。 */
const page = (text: string, name = `${text.replace(/\D/g, '')}.txt`): string => (text.startsWith('〔文件：') ? text : `〔文件：/资料/${name}〕\n${text}`);

/** size：引擎每几个文件攒成一批。 */
function harness(t: TestContext, size = 1) {
  const { root, engines, models } = fakeKbEngines(t);
  const store = new KbTaskStore(root);
  const knowledge = new KnowledgeStore(root);
  const mgr = new KbTaskManager(store, models, knowledge, undefined as never, root);
  const created = mgr.start('u', 'u', { folder: root, kbTitle: '资料', tags: ['整理'] });
  assert.ok(created);
  const { id } = created;
  const dir = path.join(root, 'kbtask-parts', id);
  const task = (): KbTask => store.get('u', id)!;

  /** 换上假模型：整理第 N 批回「要点N」，汇总把收到的要点按顺序串起来。返回它被叫去做了哪些事。 */
  const model = ({ fail = [], onMerge }: Plan = {}): string[] => {
    const calls: string[] = [];
    const rt = (Reflect.get(mgr, 'runtimes') as Map<string, { cache?: unknown }>).get(id);
    assert.ok(rt, '前提：任务在跑');
    rt.cache = {
      get: async (prompt: string): Promise<string> => {
        const ns = [...prompt.matchAll(/第(\d+)批原文/g)].map(([, n]) => Number(n));
        if (ns.length) {
          calls.push(`批${ns.join('+')}`);
          if (ns.some((n) => fail.includes(n))) throw new Error('模型没回话');
          return ns.map((n) => `要点${n}`).join('、');
        }
        calls.push('汇总');
        onMerge?.();
        return '汇总：' + [...prompt.matchAll(/要点\d+/g)].map(([m]) => m).join('、');
      },
    };
    return calls;
  };
  /** 引擎从断点往后读，每 size 个文件一批，读完退出。返回它跳过了几个文件。 */
  const read = async (engine: FakeEngine, texts: string[]): Promise<number> => {
    await waitFor('引擎收到参数', () => engine.input.includes('skip_files'));
    const { skip_files: skip } = JSON.parse(engine.input) as { skip_files: number };
    engine.say({ type: 'start', total: texts.length });
    for (let i = skip, seq = 1; i < texts.length; i += size) {
      const group = texts.slice(i, i + size);
      const pages = group.filter((text) => text !== LOCK).map((text) => page(text));
      if (pages.length) engine.batch(seq++, i + group.length, pages.join('\n\n'));
    }
    engine.say({ type: 'done' });
    engine.exit(0);
    return skip;
  };
  const settled = (): Promise<void> => waitFor('这一趟收工', () => !mgr.hasRunningOf('u'));
  /** 第一趟：total 个文件（也可以直接给出有哪些），fail 里的没整理成。 */
  const first = async (total: number | string[], fail: number[]): Promise<KnowledgeEntry> => {
    model({ fail });
    await read(engines[0], typeof total === 'number' ? files(total) : total);
    await settled();
    const entries = knowledge.list('u').entries;
    assert.equal(entries.length, 1);
    return entries[0];
  };
  /** 点一次「续跑」，跑到收工。有内容没读到时它会自己退回去重读，重读的每一遍跳过几个文件记在 reread 里；没重读就没有这一项。 */
  const again = async (texts: string[], plan: Plan = {}): Promise<{ skip: number; calls: string[]; reread?: number[] }> => {
    const n = engines.length;
    assert.equal(mgr.resume('u', id)?.status, 'running');
    assert.equal(engines.length, n + 1, '真的又起了一个引擎');
    const skips: number[] = [];
    const calls: string[] = [];
    while (engines.length > n + skips.length) {
      assert.ok(skips.length < 3, '最多读三遍：从停下的地方、从上次入库的断点、从头');
      const asked = model(plan);
      skips.push(await read(engines[n + skips.length], texts));
      await waitFor('这一遍读完', () => !mgr.hasRunningOf('u') || engines.length > n + skips.length);
      calls.push(...asked);
    }
    const [skip, ...reread] = skips;
    return { skip, calls, ...(reread.length ? { reread } : {}) };
  };
  return { root, dir, engines, store, knowledge, mgr, id, task, model, read, settled, first, again, entries: () => knowledge.list('u').entries };
}

test('有一批没整理成 → 续跑只补这一批，补完就地更新原来那一篇，不多出一篇；用户加的标签和停用都留着', async (t) => {
  const { dir, engines, knowledge, mgr, id, task, first, again, entries } = harness(t);
  const old = await first(3, [2]);
  assert.equal(old.content, '汇总：要点1、要点3', '整理好的先入库');
  assert.deepEqual([task().status, task().retryable, task().checkpointFiles], ['done', true, 1]);
  assert.match(String(task().message), /1 批没整理成——点「续跑」会接着重试这几批/);
  assert.ok(fs.existsSync(dir), '分段要留着，续跑才有得用');
  knowledge.update('u', old.id, { tags: ['我加的'], enabled: false });

  const { skip, calls } = await again(files(3));
  assert.equal(skip, 1, '从缺口开始读');
  assert.deepEqual(calls, ['批2', '汇总'], '第 3 批上次就整理好了，不再花一次模型调用');
  const now = entries();
  assert.deepEqual(now.map((e) => [e.id, e.content]), [[old.id, '汇总：要点1、要点2、要点3']]);
  assert.deepEqual([now[0].tags, now[0].enabled], [['我加的'], false]);
  assert.deepEqual([task().status, task().retryable, task().batchErrors], ['done', undefined, 0]);
  assert.match(String(task().message), /更新了原来那篇/);
  assert.doesNotMatch(String(task().message), /续跑/);
  assert.equal(fs.existsSync(dir), false, '都补齐了，分段照旧清掉');

  assert.equal(mgr.resume('u', id)?.status, 'done');
  assert.equal(engines.length, 2, '没什么可补的，不再起引擎');
});

test('续跑后还有没整理成的 → 提示照旧，可以一次次接着补，始终是同一篇', async (t) => {
  const { task, first, again, entries } = harness(t);
  const { id } = await first(5, [2, 4]);
  const second = await again(files(5), { fail: [4] });
  assert.deepEqual(second, { skip: 1, calls: ['批2', '批4', '汇总'] });
  assert.equal(task().retryable, true);
  assert.match(String(task().message), /1 批没整理成——点「续跑」会接着重试这几批/);
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3、要点5']]);

  const third = await again(files(5));
  assert.deepEqual(third, { skip: 3, calls: ['批4', '汇总'] });
  assert.equal(task().retryable, undefined);
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3、要点4、要点5']]);
});

test('没补得更全（模型还是连不上，文件夹里的内容还变了）→ 不重新汇总，知识库里那篇一个字不动', async (t) => {
  const { task, first, again, entries } = harness(t);
  await first(3, [2]);
  const old = structuredClone(entries());
  const same = await again(files(3), { fail: [2] });
  assert.deepEqual(same.calls, ['批2']);
  assert.match(String(task().message), /保持原样，1 批没整理成——点「续跑」/);
  const worse = await again([source(1), source(7), source(8)], { fail: [7, 8] });
  assert.deepEqual(worse, { skip: 1, calls: ['批7', '批8', '批7', '批8'], reread: [0] }, '第 3 批没读到，从头又找了一遍');
  assert.deepEqual(entries(), old, '原来整理好的第 3 批还在里面');
  assert.equal(task().retryable, true);
});

test('用户改过或删掉了那篇 → 点续跑当场说清楚，不花模型调用，也不覆盖', async (t) => {
  const { engines, knowledge, mgr, id, task, first, entries } = harness(t);
  const old = await first(3, [2]);
  knowledge.update('u', old.id, { content: '我自己改的' });
  assert.equal(mgr.resume('u', id)?.status, 'done');
  assert.match(String(task().message), /没有续跑.*「资料」你已经改过了/);
  assert.equal(entries()[0].content, '我自己改的');
  knowledge.remove('u', old.id);
  assert.equal(mgr.resume('u', id)?.status, 'done');
  assert.match(String(task().message), /没有续跑.*「资料」你已经删掉了/);
  assert.deepEqual([entries().length, engines.length], [0, 1]);
});

for (const [what, act] of [
  ['改过', (kb: KnowledgeStore, id: string) => { kb.update('u', id, { title: '我改的标题' }); }],
  ['删掉', (kb: KnowledgeStore, id: string) => { kb.remove('u', id); }],
] as const) {
  test(`续跑途中用户把那篇${what}了 → 新稿不写进去，说清楚原因`, async (t) => {
    const { dir, knowledge, task, first, again, entries } = harness(t);
    const old = await first(3, [2]);
    await again(files(3), { onMerge: () => act(knowledge, old.id) });
    assert.equal(task().status, 'done');
    assert.match(String(task().message), new RegExp(`没有存进知识库.*被你${what}了，没有动它`));
    assert.deepEqual(entries().map((e) => [e.id, e.title, e.content]), what === '改过' ? [[old.id, '我改的标题', '汇总：要点1、要点3']] : []);
    assert.deepEqual([task().retryable, fs.existsSync(dir)], [undefined, false]);
  });
}

for (const [what, left, gone, last] of [
  ['最后一个文件', [1, 2, 3], '1 个文件（比如「资料/4.txt」）', ['汇总']],
  ['中间的文件', [1, 2, 4], '1 个文件（比如「资料/3.txt」）', ['汇总']],
  ['缺口和它后面的文件全', [1], '2 个文件（比如「资料/3.txt」）', ['批2', '汇总']],
] as const) {
  test(`${what}没读到（挪走了、暂时读不出来），引擎又没报失败 → 知识库里那篇一个字不动，说清楚是哪个文件；放回来再续就补齐`, async (t) => {
    const { dir, task, first, again, entries } = harness(t);
    const { id } = await first(4, [2]);
    const old = structuredClone(entries());
    assert.deepEqual((await again(pick(...left))).reread, [0], '从头又读了一遍，才能说没读到');
    assert.deepEqual(entries(), old, '要点3、要点4 不能从知识库里消失');
    assert.deepEqual([task().status, task().retryable], ['done', true]);
    assert.ok(String(task().message).startsWith(`没有更新知识库里那篇：上次整理进去的内容，有 ${gone}这次没读到一样的`), task().message);
    assert.ok(fs.existsSync(dir), '断点和整理好的分段都要留着');

    assert.deepEqual(await again(files(4)), { skip: 1, calls: last }, '退回上次的缺口读，回来的文件才读得到；整理好的不再花模型调用');
    assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3、要点4']]);
    assert.deepEqual([task().retryable, fs.existsSync(dir)], [undefined, false]);
  });
}

test('上次没整理成的那批，这次原文没读到 → 不当成补齐了，断点留着；别的补上了照样更新', async (t) => {
  const { task, first, again, entries } = harness(t);
  const { id } = await first(4, [2, 3]);
  const old = structuredClone(entries());
  await again(pick(1, 4));
  assert.deepEqual(entries(), old);
  assert.match(String(task().message), /没能补得更全，知识库里那篇保持原样，2 批没整理成（其中 2 批的原文这次没读到）——点「续跑」/);

  await again(pick(1, 2, 4));
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点4']]);
  assert.match(String(task().message), /更新了原来那篇.*，1 批没整理成（其中 1 批的原文这次没读到）——点「续跑」/);
  assert.equal(task().retryable, true);

  assert.deepEqual(await again(files(4)), { skip: 1, calls: ['批3', '汇总'] });
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3、要点4']]);
  assert.equal(task().retryable, undefined);
});

test('文件改过：没整理成的那个改了，按新内容补上就算齐了；已经整理进去的改了，不动原来那篇；只改了名的不算变', async (t) => {
  await t.test('没整理成的改了', async (t) => {
    const { task, first, again, entries } = harness(t);
    await first(3, [2]);
    await again([source(1), page(source(9), '2.txt'), source(3)]);
    assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点9、要点3']);
    assert.deepEqual([task().retryable, task().batchErrors], [undefined, 0]);
    assert.doesNotMatch(String(task().message), /没整理成/);
  });
  await t.test('整理进去的改了', async (t) => {
    const { task, first, again, entries } = harness(t);
    await first(3, [2]);
    await again([source(1), source(2), page(source(9), '3.txt')]);
    assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点3']);
    assert.match(String(task().message), /没有更新知识库里那篇.*资料\/3\.txt.*重新整理一次，会另存成一篇/);
  });
  await t.test('只改了名', async (t) => {
    const { task, first, again, entries } = harness(t);
    await first(3, [2]);
    await again([source(1), source(2), page(source(3), '新名字.txt')]);
    assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3']);
    assert.equal(task().retryable, undefined);
  });
});

test('缺的补上了、新加的文件有一批失败 → 照样更新原来那篇，提示只说还没整理成的那一批', async (t) => {
  const { task, first, again, entries } = harness(t);
  const { id } = await first(3, [2]);
  assert.deepEqual(await again(files(4), { fail: [4] }), { skip: 1, calls: ['批2', '批4', '汇总'] });
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3']]);
  assert.match(String(task().message), /^完成：补好后更新了原来那篇.*，1 批没整理成——点「续跑」会接着重试这几批$/);
  assert.deepEqual(await again(files(4)), { skip: 3, calls: ['批4', '汇总'] });
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3、要点4']]);
  assert.equal(task().retryable, undefined);
});

test('几个文件攒成一批，加了文件后分批跟着变 → 按文件认，原来的都还在就更新；旧内容和新文件一起失败的，不动原来那篇', async (t) => {
  await t.test('都整理成了', async (t) => {
    const { first, again, entries } = harness(t, 2);
    const { id } = await first(5, [1]);
    assert.equal(entries()[0].content, '汇总：要点3、要点4、要点5');
    const { calls } = await again([...pick(1, 2, 3), page(source(9), '3a.txt'), ...pick(4, 5, 6)]);
    assert.deepEqual(calls, ['批1+2', '批3+9', '批4+5', '批6', '汇总']);
    assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3、要点9、要点4、要点5、要点6']]);
  });
  await t.test('5 和新加的 6 一起失败', async (t) => {
    const { task, first, again, entries } = harness(t, 2);
    await first(5, [1]);
    const old = structuredClone(entries());
    await again(files(6), { fail: [6] });
    assert.deepEqual(entries(), old, '要点5 不能因为和 6 攒在一起就丢了');
    assert.match(String(task().message), /没能补得更全，知识库里那篇保持原样，1 批没整理成——点「续跑」/);
    assert.deepEqual((await again(files(6))).calls, ['批5+6', '汇总']);
    assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3、要点4、要点5、要点6']);
  });
});

for (const status of ['cancelled', 'paused', 'error'] as const) {
  test(`续跑到一半停下（${status}），用户改了那篇再点续跑 → 当场说清楚，不起引擎，整理好的分段还在；改回去就能接着补`, async (t) => {
    const { dir, engines, store, knowledge, mgr, id, task, model, first, again, entries } = harness(t);
    const old = await first(3, [2]);
    mgr.resume('u', id);
    model();
    mgr.cancel('u', id);
    store.patch('u', id, { status, error: status === 'error' ? '目录不存在' : undefined });
    knowledge.update('u', old.id, { content: '我自己改的' });
    const kept = fs.readdirSync(dir).sort();

    assert.equal(mgr.resume('u', id)?.status, status);
    assert.equal(engines.length, 2, '不许再起引擎');
    assert.match(String(task().error || task().message), /没有续跑.*「资料」你已经改过了/, '界面先显示 error，那里也要是这句');
    assert.deepEqual(fs.readdirSync(dir).sort(), kept);
    assert.equal(entries()[0].content, '我自己改的');

    knowledge.update('u', old.id, { content: '汇总：要点1、要点3' });
    assert.deepEqual((await again(files(3))).calls, ['批2', '汇总']);
    assert.deepEqual(entries().map((e) => [e.id, e.content]), [[old.id, '汇总：要点1、要点2、要点3']]);
  });
}

test('续跑到一半停下时有个文件没读到，再续跑时它回来了 → 自己退回缺口重读一遍，不说「没读到」', async (t) => {
  const { engines, mgr, id, task, model, read, settled, first, entries } = harness(t);
  const old = await first(4, [2]);
  mgr.resume('u', id);
  model();
  await waitFor('引擎收到参数', () => engines[1].input.includes('skip_files'));
  engines[1].batch(1, 2, page(source(2)));
  engines[1].batch(2, 3, page(source(4))); // 3.txt 这会儿不在
  await waitFor('读过 4.txt', () => task().checkpointFiles === 3);
  mgr.cancel('u', id);

  mgr.resume('u', id);
  model();
  assert.equal(await read(engines[2], files(4)), 3);
  await waitFor('再读一遍', () => engines.length === 4);
  const calls = model();
  assert.equal(await read(engines[3], files(4)), 1);
  await settled();
  assert.deepEqual(calls, ['汇总']);
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[old.id, '汇总：要点1、要点2、要点3、要点4']]);
  assert.deepEqual([task().status, task().retryable, engines.length], ['done', undefined, 4]);
});

for (const { what, before, after, miss, content } of [
  { what: '锁文件消失了', before: [LOCK, ...files(4)], after: files(4), miss: 2, content: '汇总：要点1、要点2、要点3、要点4' },
  { what: '整理好的文件被删了两个', before: files(5), after: pick(3, 4, 5), miss: 3, content: '汇总：要点1、要点2、要点3、要点4、要点5' },
]) {
  test(`断点前面少了文件（${what}），缺的那批原样都在 → 自己从头再读一遍，一次续跑就补齐，不说「没读到」`, async (t) => {
    const { dir, task, first, again, entries } = harness(t);
    const { id } = await first(before, [miss]);
    assert.equal(task().checkpointFiles, 2, '前提：断点记的是跳过前 2 个文件');
    assert.deepEqual(await again(after), { skip: 2, calls: [`批${miss}`, '汇总'], reread: [0] }, '整理好的不再花模型调用');
    assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, content]]);
    assert.match(String(task().message), /更新了原来那篇/);
    assert.doesNotMatch(String(task().message), /没读到|没整理成|续跑/);
    assert.deepEqual([task().status, task().retryable, task().batchErrors, fs.existsSync(dir)], ['done', undefined, 0, false]);
  });
}

test('续跑到一半停下，断点前面又少了文件 → 先退回上次入库的断点，还没读到再从头读，照样补齐', async (t) => {
  const { engines, mgr, id, task, model, first, again, entries } = harness(t);
  const old = await first(5, [3]);
  mgr.resume('u', id);
  model();
  await waitFor('引擎收到参数', () => engines[1].input.includes('skip_files'));
  engines[1].batch(1, 3, page(source(3)));
  await waitFor('第 3 批补好', () => task().checkpointFiles === 3);
  mgr.cancel('u', id);

  assert.deepEqual(await again(pick(3, 4, 5)), { skip: 3, calls: ['汇总'], reread: [2, 0] });
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[old.id, '汇总：要点1、要点2、要点3、要点4、要点5']]);
  assert.deepEqual([task().status, task().retryable], ['done', undefined]);
});

test('续跑到一半停下、再续跑 → 停下前补好的不用再补，也不会整理成两份', async (t) => {
  const { engines, mgr, id, task, model, first, again, entries } = harness(t);
  const old = await first(4, [2]);
  mgr.resume('u', id);
  model();
  await waitFor('引擎收到参数', () => engines[1].input.includes('skip_files'));
  engines[1].batch(1, 2, source(2));
  await waitFor('第 2 批补好', () => task().checkpointFiles === 2);
  mgr.cancel('u', id);
  assert.equal(entries()[0].content, '汇总：要点1、要点3、要点4', '停下时知识库里还是原来那篇');
  assert.deepEqual(await again(files(4)), { skip: 2, calls: ['汇总'] });
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[old.id, '汇总：要点1、要点2、要点3、要点4']]);
});

test('更新那篇时没写成盘，或者写完没来得及记账 → 再续跑直接接着入库，不重读文件夹，也不当成用户改过', async (t) => {
  for (const wrote of [false, true]) {
    await t.test(wrote ? '写完了没记账' : '没写成', async (t) => {
      const { engines, knowledge, mgr, id, task, settled, first, again, entries } = harness(t);
      const old = await first(3, [2]);
      const real = knowledge.replaceBatch;
      knowledge.replaceBatch = function (...args) {
        if (wrote) real.apply(this, args);
        throw new Error('磁盘满了');
      };
      await again(files(3));
      assert.equal(task().status, 'error');
      assert.match(String(task().error), /磁盘满了/);
      knowledge.replaceBatch = real;
      mgr.resume('u', id);
      await settled();
      assert.deepEqual([task().status, engines.length], ['done', 2]);
      assert.deepEqual(entries().map((e) => [e.id, e.content]), [[old.id, '汇总：要点1、要点2、要点3']]);
    });
  }
});

test('断点以内的分段缺了 → 从头读文件夹补上，绝不拿半篇换掉原来那篇；还在的分段照样能用', async (t) => {
  const { dir, first, again, entries } = harness(t);
  const { id } = await first(3, [2]);
  const [lost] = fs.readdirSync(dir).sort();
  fs.rmSync(path.join(dir, lost));
  assert.deepEqual(await again(files(3)), { skip: 0, calls: ['批1', '批2', '汇总'] });
  assert.deepEqual(entries().map((e) => [e.id, e.content]), [[id, '汇总：要点1、要点2、要点3']]);
});

test('入库没写成时还缺一批 → 再续跑先入库，缺的那批没有忘记，接着能补', async (t) => {
  const { engines, knowledge, mgr, id, task, settled, first, again, entries } = harness(t);
  await first(4, [2, 3]);
  const real = knowledge.replaceBatch;
  knowledge.replaceBatch = () => { throw new Error('磁盘满了'); };
  await again(files(4), { fail: [3] });
  assert.equal(task().status, 'error');
  knowledge.replaceBatch = real;
  mgr.resume('u', id);
  await settled();
  assert.equal(engines.length, 2);
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点4']);
  assert.match(String(task().message), /更新了原来那篇.*，1 批没整理成——点「续跑」/);
  assert.deepEqual(await again(files(4)), { skip: 2, calls: ['批3', '汇总'] });
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3、要点4']);
});

test('断点以内的分段缺了，那个文件这次又没读到 → 不动原来那篇；文件回来后从头读，补得齐', async (t) => {
  const { dir, first, again, entries } = harness(t);
  await first(3, [2]);
  fs.rmSync(path.join(dir, fs.readdirSync(dir).sort()[0]));
  assert.equal((await again(pick(2, 3))).skip, 0);
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点3']);
  assert.deepEqual(await again(files(3)), { skip: 0, calls: ['批1', '汇总'] });
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3']);
});

test('一个大文件拆成几批、中间那批没整理成 → 续跑时整个文件重来，前后几批都不会存成两份', async (t) => {
  const { engines, mgr, id, model, settled, entries } = harness(t);
  // 引擎的口径：大文件没拆完的几批，都只算到它前一个文件
  const bigFile = (engine: FakeEngine, from: number): void => {
    [[1, 1], [2, 1], [3, 1], [4, 2]].filter(([n]) => n > from).forEach(([n, done], i) => engine.batch(i + 1, done, source(n)));
    engine.say({ type: 'done' });
    engine.exit(0);
  };
  model({ fail: [3] });
  bigFile(engines[0], 0);
  await settled();
  assert.equal(entries()[0].content, '汇总：要点1、要点2、要点4');
  mgr.resume('u', id);
  const calls = model();
  await waitFor('引擎收到参数', () => engines[1].input.includes('"skip_files":1'));
  bigFile(engines[1], 1);
  await settled();
  assert.deepEqual(calls, ['批3', '汇总']);
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3、要点4']);
});

test('大文件中间那批没整理成，续跑时整个文件都读不出来 → 前半截存着不等于读到了，断点留着，读得出来了再补', async (t) => {
  const { engines, mgr, id, task, model, settled, entries } = harness(t);
  /** 1.txt、拆成两批的 大.txt、4.txt；whole＝大.txt 这次读得出来。 */
  const run = async (engine: FakeEngine, whole: boolean): Promise<void> => {
    await waitFor('引擎收到参数', () => engine.input.includes('skip_files'));
    const { skip_files: skip } = JSON.parse(engine.input) as { skip_files: number };
    const all: Array<[file: string, text: string, done: number]> = [
      ['/资料/1.txt', page(source(1)), 1],
      ['/资料/大.txt', page(source(2), '大.txt'), 1],
      ['/资料/大.txt', source(3), 2],
      ['/资料/4.txt', page(source(4)), 3],
    ];
    all.filter(([file], i) => (skip === 0 || i > 0) && (whole || !file.includes('大')))
      .forEach(([file, text, done], i) => engine.say({ type: 'batch', seq: i + 1, files: [file], text, files_done: done }));
    engine.say({ type: 'done' });
    engine.exit(0);
  };
  model({ fail: [3] });
  await run(engines[0], true);
  await settled();
  const old = structuredClone(entries());
  assert.equal(old[0].content, '汇总：要点1、要点2、要点4');

  mgr.resume('u', id);
  model();
  await run(engines[1], false);
  await waitFor('从头再读一遍', () => engines.length === 3);
  model();
  await run(engines[2], false);
  await settled();
  assert.deepEqual(entries(), old);
  assert.equal(task().retryable, true);
  assert.match(String(task().message), /保持原样，1 批没整理成（其中 1 批的原文这次没读到）——点「续跑」/);

  mgr.resume('u', id);
  const calls = model();
  await run(engines[3], true);
  await settled();
  assert.deepEqual(calls, ['批3', '汇总']);
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3、要点4']);
});

test('留下的分段有人清：删任务时一起删；任务记录没了的，下次启动收掉，还能续跑的不动', async (t) => {
  const { root, dir, mgr, id, first } = harness(t);
  await first(3, [2]);
  const orphan = path.join(root, 'kbtask-parts', '早就没有的任务');
  fs.mkdirSync(orphan);
  mgr.recoverOnBoot();
  await waitFor('没有任务记录的收掉', () => !fs.existsSync(orphan));
  assert.ok(fs.existsSync(dir));
  assert.equal(mgr.remove('u', id), true);
  assert.equal(fs.existsSync(dir), false);
});

test('旧版留下的任务：做完的不再承诺能续跑；暂停的接着旧分段往下整理', async (t) => {
  const { dir, engines, store, mgr, id, task, settled, again, entries } = harness(t);
  mgr.cancel('u', id);
  await settled();
  store.patch('u', id, { status: 'done', batchErrors: 2, checkpointPart: undefined, message: '完成：整理成 1 篇知识库文档（约 9 字，1 个部分），2 批没整理成——点「续跑」会接着重试这几批' });
  assert.match(String(task().message), /^完成：.*2 批没整理成（.*重新整理一次）$/);
  assert.equal(mgr.resume('u', id)?.status, 'done');
  assert.equal(engines.length, 1);

  store.patch('u', id, { status: 'paused', batchErrors: 0, partNo: 2, checkpointFiles: 2, message: '服务重启过' });
  fs.writeFileSync(path.join(dir, 'part_000001.txt'), '要点1');
  fs.writeFileSync(path.join(dir, 'part_000002.txt'), '要点2');
  assert.deepEqual(await again(files(3)), { skip: 2, calls: ['批3', '汇总'] });
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3']);
});

test('旧版留下的分段没有指纹 → 还缺几批的照样能一次次补，旧分段不算丢', async (t) => {
  const { dir, store, mgr, id, settled, again, entries } = harness(t);
  mgr.cancel('u', id);
  await settled();
  store.patch('u', id, { status: 'paused', checkpointPart: undefined, partNo: 2, checkpointFiles: 2 });
  fs.writeFileSync(path.join(dir, 'part_000001.txt'), '要点1');
  fs.writeFileSync(path.join(dir, 'part_000002.txt'), '要点2');
  await again(files(4), { fail: [3] });
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点4']);
  assert.deepEqual(await again(files(4)), { skip: 2, calls: ['批3', '汇总'] });
  assert.deepEqual(entries().map((e) => e.content), ['汇总：要点1、要点2、要点3、要点4']);
});
