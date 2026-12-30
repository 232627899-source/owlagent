/**
 * C26（2026-09-06）· 代理变更钩子 —— 由源码文本闸转成的**行为断言**。
 *
 * 换掉的是 regression-net.test.ts「T143 代理变更钩子」里这三条读源码正则：
 *     assert.ok(/export function setProxyChangedHook/.test(proxySrc), …);
 *     assert.ok(/export function notifyProxyChanged/.test(proxySrc), …);
 *     assert.ok(/if \(uiProxy && uiProxy !== prev\) notifyProxyChanged\(\)/.test(proxySrc), …);
 *
 * 前两条只证明「源码里写了 export function 这几个字」——把函数体掏空、或者把它导出成一个
 * 什么都不做的空壳，正则照样绿。第三条更脆：那是逐字匹配一整行实现，实现换个等价写法
 * （比如提出一个 `const changed = …` 再判）就假红，而真把触发条件写反了（`!==` 改成 `===`）
 * 也未必红——它匹配的是那一串字面量，不是那个条件的语义。
 *
 * 这里全部改成真跑：真设钩子、真调 setUiProxy、真看钩子被调了几次、带的什么值。
 * 触发条件的**四种情形**逐个走一遍（配上/换新/重复设同一个/清空），这才叫钉住了那个条件。
 *
 * 隔离：setUiProxy 会 saveProxyFile() 落盘。全程把 OWLAGENT_APP_DATA 指到临时目录，
 * 跑完还原 —— 绝不碰用户真实数据根里的代理设置。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Call = string | null;

/** 在隔离数据根里加载一份全新的 proxy 模块（模块级状态因此互不串）。 */
async function freshProxyModule() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-proxyhook-'));
  const saved = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dataRoot;
  // 加 query 让每个用例拿到独立的模块实例：uiProxy / proxyChangedHook 都是模块级变量，
  // 共用一份会让用例之间互相污染（上一条设的钩子还挂着）。
  const mod = await import(`../../src/core/proxy.js?c26=${Math.random()}`);
  return {
    mod,
    cleanup: () => {
      if (saved === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = saved;
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

test('★代理钩子·触发条件四种情形：只有「配上/换成新代理」才触发', async () => {
  const { mod, cleanup } = await freshProxyModule();
  try {
    const calls: Call[] = [];
    mod.setProxyChangedHook((p: string | null) => { calls.push(p); });

    // ① 从「没有代理」配上一个 → 触发（这就是「通了」）
    mod.setUiProxy('http://127.0.0.1:7890');
    assert.equal(calls.length, 1, '从无到有配上代理必须触发一次');
    assert.equal(calls[0], 'http://127.0.0.1:7890', '钩子必须收到当前生效的代理串');

    // ② 原样再设一遍同一个 → **不**触发（没变就不是「刚通」，重复触发会白白再补做一轮）
    mod.setUiProxy('http://127.0.0.1:7890');
    assert.equal(calls.length, 1, '重复设同一个代理不该再触发');

    // ③ 换成另一个 → 触发
    mod.setUiProxy('http://127.0.0.1:1080');
    assert.equal(calls.length, 2, '换成新代理必须触发');
    assert.equal(calls[1], 'http://127.0.0.1:1080');

    // ④ 清空 → **不**触发（清空是「断了」，不是「通了」）
    mod.setUiProxy('');
    assert.equal(calls.length, 2, '清空代理不该触发——那不是「通了」');
  } finally { cleanup(); }
});

test('代理钩子·显式补触发：notifyProxyChanged 即便代理串没变也能触发一次（VPN 同口重连用）', async () => {
  const { mod, cleanup } = await freshProxyModule();
  try {
    const calls: Call[] = [];
    mod.setUiProxy('http://127.0.0.1:7890');
    mod.setProxyChangedHook((p: string | null) => { calls.push(p); }); // 设完代理再挂钩子，排除上一步的干扰
    mod.notifyProxyChanged();
    assert.equal(calls.length, 1, 'notifyProxyChanged 必须能显式补触发一次');
    assert.equal(calls[0], 'http://127.0.0.1:7890', '补触发同样要带上当前代理');
  } finally { cleanup(); }
});

test('代理钩子·可摘：置 null 之后不再触发（不是「设了就摘不掉」）', async () => {
  const { mod, cleanup } = await freshProxyModule();
  try {
    let n = 0;
    mod.setProxyChangedHook(() => { n += 1; });
    mod.setUiProxy('http://127.0.0.1:7890');
    assert.equal(n, 1);
    mod.setProxyChangedHook(null);
    mod.setUiProxy('http://127.0.0.1:1080');
    assert.equal(n, 1, '摘掉钩子后不该再被调用');
  } finally { cleanup(); }
});

test('★代理钩子·钩子抛异常绝不连累代理设置（主流程不许被附带动作拖垮）', async () => {
  const { mod, cleanup } = await freshProxyModule();
  try {
    mod.setProxyChangedHook(() => { throw new Error('钩子里炸了'); });
    // 不抛出本身就是断言的一部分：抛了这里直接失败。
    const result = mod.setUiProxy('http://127.0.0.1:7890');
    assert.equal(result, 'http://127.0.0.1:7890', '钩子炸了，代理照样要设置成功并返回');
    assert.equal(mod.proxyStatus().ui, 'http://127.0.0.1:7890', '设置结果必须真落到状态里');
  } finally { cleanup(); }
});

test('代理钩子·补协议：只写 host:port 也会被补成 http:// 再传给钩子', async () => {
  const { mod, cleanup } = await freshProxyModule();
  try {
    const calls: Call[] = [];
    mod.setProxyChangedHook((p: string | null) => { calls.push(p); });
    mod.setUiProxy('127.0.0.1:7890');
    assert.equal(calls[0], 'http://127.0.0.1:7890', '钩子拿到的必须是补全协议后的串（下游要拿它直接当代理用）');
  } finally { cleanup(); }
});
