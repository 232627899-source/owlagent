/* T118 · 冷会话两段式装载（utils/lazyChunk）行为测试。
   由来：几百条的老对话点开时是一次性把整段消息塞进列表，Vue 在同一个任务里把整份 diff 完、
   把可见那一屏挂完才把主线程还给浏览器——内容早在内存里了，用户看到的却是「白一下才出来」。
   改成两段式之后，必须把两件事钉死，一件都不能只靠肉眼：
     ① 分两段之后**最终数组与一次性赋值时完全一致**（不丢、不乱序、连元素对象都还是同一批）；
     ② **第一段确实先于第二段落地**，而且让出去的是宏任务（微任务排在渲染之前，让了等于没让）。
   这里全部真造输入、真跑、真看落地顺序——不读源码、不断字符串。 */
import { applyInTwoChunks, tailChunkStart, nextMacroTask, visibleMessageRows } from '../src/utils/lazyChunk';
import { computed, ref } from 'vue';
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Msg = { role: 'user' | 'assistant'; content: string; at: number };

/** 造一条 n 条消息的会话：内容各不相同，乱序/丢条一比就露馅。 */
function makeConv(n: number): Msg[] {
  return Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: '第' + i + '条',
    at: 1_700_000_000_000 + i,
  } as Msg));
}

/** 记录每一次「装载」：把落地的那一份原样留下来，顺序即调用顺序。 */
function recorder() {
  const landed: Msg[][] = [];
  return { landed, assign: (arr: Msg[]) => { landed.push(arr); } };
}

/** 逐个元素同一个对象、同一个顺序（比 deepEqual 更狠：连「重新克隆一份」都算不合格）。 */
function sameItemsInOrder(got: readonly Msg[], want: readonly Msg[]): boolean {
  return got.length === want.length && want.every((m, i) => got[i] === m);
}

test('① 最终数组与一次性赋值完全一致：300 条一条不少、一条不乱、元素对象还是同一批', async () => {
  const src = makeConv(300);
  const oneShot = src.slice(); // 对照组：改造前那一次性赋值拿到的就是这一份
  const r = recorder();

  const outcome = await applyInTwoChunks(src, 60, { assign: r.assign });

  assert.equal(outcome, 'two-stage');
  assert.equal(r.landed.length, 2, '300 条必须真的分成两段装');
  const final = r.landed[1];
  assert.equal(final.length, 300, '一条都不许少');
  assert.ok(sameItemsInOrder(final, oneShot), '最终数组与一次性赋值逐个元素同一个对象、同一个顺序');
  assert.deepEqual(final.map((m) => m.content), oneShot.map((m) => m.content), '内容顺序原样（乱序在这里露馅）');
  assert.equal(final, src, '第二段装的是整份原数组本身，不是现拼的新数组');
});

test('① 续：第一段就是末尾那一屏，且补齐后这一屏的元素对象没换（上层的稳定 key 不会失效→不重渲）', async () => {
  const src = makeConv(300);
  const r = recorder();

  await applyInTwoChunks(src, 60, { assign: r.assign });

  const first = r.landed[0];
  assert.equal(first.length, 60, '第一段＝折叠窗口那一屏');
  assert.ok(sameItemsInOrder(first, src.slice(240)), '第一段正是末尾 60 条、顺序原样');

  // 补齐后按折叠口径算出来的可见段（foldFrom = 总数 - 窗口）必须还是同一批对象——
  // 这就是「补前段时可见那一屏不重渲、不闪」的机器证明。
  const final = r.landed[1];
  const visibleAfter = final.slice(Math.max(0, final.length - 60));
  assert.ok(sameItemsInOrder(visibleAfter, first), '补齐前后可见那一屏是同一批对象');
});

test('折叠窗口不访问隐藏消息，补齐和展开后仍沿用消息对象及原始下标', () => {
  const all = makeConv(2000);
  Object.defineProperty(all, 0, { get() { assert.fail('读取了折叠区域的消息'); } });
  const tail = visibleMessageRows(all.slice(-60), 0);
  const full = visibleMessageRows(all, 1940);
  const more = visibleMessageRows(all, 1880);
  assert.deepEqual(visibleMessageRows([], 0), []);
  assert.equal(full.length, 60);
  assert.equal(more.length, 120);
  full.forEach(({ m, i }, j) => {
    assert.equal(i, 1940 + j);
    assert.equal(m, tail[j].m);
    assert.equal(more[j + 60].m, m);
    assert.equal(more[j + 60].i, i);
  });
});

test('展开、删除、流式追加与切换会话后，每个操作指向完整数组里的对应消息', () => {
  for (const n of [60, 300, 2000]) {
    const messages = ref(makeConv(n));
    const count = ref(60);
    const rows = computed(() => visibleMessageRows(messages.value, Math.max(0, messages.value.length - count.value)));
    function check() {
      const length = Math.min(count.value, messages.value.length);
      assert.equal(rows.value.length, length);
      rows.value.forEach(({ m, i }, j) => {
        assert.equal(i, messages.value.length - length + j);
        assert.equal(m, messages.value[i]);
      });
    }
    check();
    count.value += 60;
    check();
    const last = messages.value[n - 1];
    const target = rows.value[5];
    assert.equal(messages.value.splice(target.i, 1)[0], target.m);
    check();
    assert.equal(rows.value.at(-1)?.m, last);
    count.value = 60;
    messages.value.push(...makeConv(2));
    const streaming = rows.value;
    messages.value[n].content += '追加';
    assert.equal(rows.value, streaming);
    assert.ok(rows.value.at(-1)?.m.content.endsWith('追加'));
    check();
    const saved = messages.value;
    messages.value = makeConv(4);
    check();
    messages.value = saved;
    check();
  }
});

test('② 第一段先于第二段落地，而且是同步落地的（调用方不 await，界面也已经有东西看了）', async () => {
  const src = makeConv(300);
  const r = recorder();

  const running = applyInTwoChunks(src, 60, { assign: r.assign });
  assert.equal(r.landed.length, 1, '还没 await，第一段就必须已经在界面上了');
  assert.equal(r.landed[0].length, 60);

  await running;
  assert.equal(r.landed.length, 2, '第二段在让出主线程之后才补上');
  assert.equal(r.landed[1].length, 300);
});

test('② 续：让出去的是宏任务不是微任务（微任务排在渲染之前，让了等于没让）', async () => {
  const src = makeConv(300);
  const order: string[] = [];

  const running = applyInTwoChunks(src, 60, { assign: (arr) => { order.push('装载' + arr.length); } });
  // 紧跟着排一个微任务：宏任务让出时它必然插在两段中间；若实现里让的是微任务，它只能排在两段之后。
  void Promise.resolve().then(() => { order.push('微任务'); });
  await running;

  assert.deepEqual(order, ['装载60', '微任务', '装载300'], '两段之间必须真的把主线程还给了浏览器一次');
});

test('② 续：让出点确实被走到了一次（注入的让出函数被调用，且调用时只落地了第一段）', async () => {
  const src = makeConv(120);
  const r = recorder();
  let yielded = 0;
  let landedAtYield = -1;

  await applyInTwoChunks(src, 60, {
    assign: r.assign,
    yieldOnce: async () => { yielded++; landedAtYield = r.landed.length; await nextMacroTask(); },
  });

  assert.equal(yielded, 1, '只让一次——不是每条消息让一次（那会把点开拖成几百帧）');
  assert.equal(landedAtYield, 1, '让出的那一刻，界面上有且只有第一段');
});

test('短对话零额外等待：没有前段可分就一次性装完，与改造前逐字一致', async () => {
  const src = makeConv(12);
  const r = recorder();
  let yielded = 0;

  const outcome = await applyInTwoChunks(src, 60, { assign: r.assign, yieldOnce: async () => { yielded++; } });

  assert.equal(outcome, 'one-shot');
  assert.equal(yielded, 0, '短对话绝不让出主线程（多让一次就是白多等一帧）');
  assert.equal(r.landed.length, 1);
  assert.equal(r.landed[0], src, '一次性赋值拿到的就是整份原数组');
});

test('边界：正好一屏、空会话都走一次性装载，且内容不丢', async () => {
  for (const n of [0, 1, 59, 60]) {
    const src = makeConv(n);
    const r = recorder();
    const outcome = await applyInTwoChunks(src, 60, { assign: r.assign });
    assert.equal(outcome, 'one-shot', n + ' 条不该分段');
    assert.equal(r.landed.length, 1);
    assert.ok(sameItemsInOrder(r.landed[0], src), n + ' 条一次性装载内容原样');
  }
  const src61 = makeConv(61);
  const r61 = recorder();
  assert.equal(await applyInTwoChunks(src61, 60, { assign: r61.assign }), 'two-stage', '多出一条就该分段');
  assert.ok(sameItemsInOrder(r61.landed[1], src61), '61 条分段后仍一条不少一条不乱');
});

test('让出期间用户切走了：第二段绝不落地（旧内容不许盖回已经换好的界面）', async () => {
  const src = makeConv(300);
  const r = recorder();
  let stillHere = true;

  const outcome = await applyInTwoChunks(src, 60, {
    assign: r.assign,
    yieldOnce: async () => { stillHere = false; await nextMacroTask(); }, // 让出这一刻用户切到了别的对话
    stillValid: () => stillHere,
  });

  assert.equal(outcome, 'aborted');
  assert.equal(r.landed.length, 1, '作废之后一次都不许再装');
});

test('切走又切回来（A→B→A）：旧号那一段照样作废，不会把旧数组盖回新装好的界面', async () => {
  const src = makeConv(300);
  const r = recorder();
  let seq = 1; // 每打开一次会话号 +1；旧号的后半段醒过来时判等失败
  const mySeq = seq;

  const outcome = await applyInTwoChunks(src, 60, {
    assign: r.assign,
    yieldOnce: async () => { seq = 3; await nextMacroTask(); }, // 让出期间切去 B 又切回 A：号已经翻过两轮
    stillValid: () => seq === mySeq,
  });

  assert.equal(outcome, 'aborted');
  assert.equal(r.landed.length, 1);
});

test('tailChunkStart 边界：算得出前段有多长，算不出就退回一次性装载', () => {
  assert.equal(tailChunkStart(300, 60), 240);
  assert.equal(tailChunkStart(60, 60), 0);
  assert.equal(tailChunkStart(10, 60), 0, '不足一屏没有前段');
  assert.equal(tailChunkStart(0, 60), 0);
  assert.equal(tailChunkStart(-5, 60), 0);
  assert.equal(tailChunkStart(300, 0), 0, '窗口为 0 就别分段：否则整份都成了「前段」，反而白等一帧');
  assert.equal(tailChunkStart(300, -1), 0);
  assert.equal(tailChunkStart(Number.NaN, 60), 0);
  assert.equal(tailChunkStart(300, Number.NaN), 0);
  assert.equal(tailChunkStart(300.7, 60.9), 240, '小数按向下取整算，绝不产生半条消息的切口');
});

test('几千条的超长对话照样只让一次、且一条不丢（不因为长就退化成截断）', async () => {
  const src = makeConv(5000);
  const r = recorder();
  let yielded = 0;

  const outcome = await applyInTwoChunks(src, 60, { assign: r.assign, yieldOnce: async () => { yielded++; } });

  assert.equal(outcome, 'two-stage');
  assert.equal(yielded, 1);
  assert.equal(r.landed[0].length, 60);
  assert.ok(sameItemsInOrder(r.landed[1], src), '5000 条一条不少、一条不乱');
});

test('装载动作抛错不会被吞掉（界面装不上必须炸出来，绝不静默留个空列表）', async () => {
  const src = makeConv(300);
  await assert.rejects(
    () => applyInTwoChunks(src, 60, { assign: () => { throw new Error('装载失败'); } }),
    /装载失败/,
  );
});
