import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ref, watch } from 'vue';
import { createAsyncScope, createScopedPoller, oncePerKey } from '../src/utils/asyncScope';
import { createObjectUrlScope } from '../src/utils/objectUrlScope';
import { saveBlob } from '../src/utils/textfile';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeUrlLedger() {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  return {
    created,
    revoked,
    createObjectURL: (_blob: Blob): string => {
      const url = `blob:test-${++seq}`;
      created.push(url);
      return url;
    },
    revokeObjectURL: (url: string): void => { revoked.push(url); },
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function screenshotFixture() {
  const ledger = fakeUrlLedger();
  const asyncScope = createAsyncScope();
  const urls = createObjectUrlScope(ledger);
  const lightbox = ref<string | null>(null);
  const stopWatch = watch(lightbox, (next, prev) => {
    if (prev && prev !== next) urls.revoke(prev);
  }, { flush: 'sync' });
  async function capture(gate: Deferred<Blob>): Promise<void> {
    const token = asyncScope.next('acceptance-shot');
    const blob = await gate.promise;
    if (!asyncScope.isCurrent(token)) return;
    lightbox.value = urls.create(blob);
  }
  function dispose(): void {
    asyncScope.dispose();
    urls.dispose();
    stopWatch();
  }
  return { ledger, asyncScope, urls, lightbox, capture, dispose };
}

test('oncePerKey：双击只做一遍，做的期间一直占着，做完或出错都放开', async () => {
  const active = ref<Set<string>>(new Set()); // 面板里就是这样用的：按钮靠它置灰
  const gate = deferred<void>();
  let sent = 0;
  const resume = (id: string): Promise<boolean> => oncePerKey(active.value, id, async () => {
    await gate.promise; // 先查要不要重新填密码，查完才发续跑
    sent += 1;
  });
  const first = resume('a');
  assert.equal(active.value.has('a'), true, '点下去马上占住，不等查完');
  assert.equal(await resume('a'), false);
  const other = resume('b');
  gate.resolve();
  assert.deepEqual(await Promise.all([first, other]), [true, true], '别的流程不受影响');
  assert.equal(sent, 2);
  assert.equal(active.value.size, 0);
  await assert.rejects(oncePerKey(active.value, 'a', () => Promise.reject(new Error('断网'))), /断网/);
  assert.equal(await resume('a'), true, '上一次出错，不影响再点');
});

function assetFixture() {
  const ledger = fakeUrlLedger();
  const asyncScope = createAsyncScope();
  const urls = createObjectUrlScope(ledger);
  const assets = ref<Record<string, string>>({});
  async function load(path: string, gate: Deferred<Blob>): Promise<void> {
    const token = asyncScope.next(`asset:${path}`);
    const blob = await gate.promise;
    if (!asyncScope.isCurrent(token)) return;
    const next = urls.create(blob);
    const prev = assets.value[path];
    assets.value = { ...assets.value, [path]: next };
    if (prev) urls.revoke(prev);
  }
  function dispose(): void {
    asyncScope.dispose();
    urls.dispose();
    assets.value = {};
  }
  return { ledger, asyncScope, urls, assets, load, dispose };
}

function manualFixture() {
  const ledger = fakeUrlLedger();
  const asyncScope = createAsyncScope();
  const urls = createObjectUrlScope(ledger);
  const manualCard = ref<{ url: string } | null>(null);
  function close(): void {
    asyncScope.invalidate('manual');
    if (manualCard.value) urls.revoke(manualCard.value.url);
    manualCard.value = null;
  }
  async function generate(gate: Deferred<Blob>): Promise<void> {
    close();
    const token = asyncScope.next('manual');
    const blob = await gate.promise;
    if (!asyncScope.isCurrent(token)) return;
    manualCard.value = { url: urls.create(blob) };
  }
  function dispose(): void {
    close();
    asyncScope.dispose();
    urls.dispose();
  }
  return { ledger, asyncScope, urls, manualCard, close, generate, dispose };
}

function fakeIntervals() {
  let seq = 0;
  const callbacks = new Map<number, () => void>();
  return {
    callbacks,
    setInterval: (callback: () => void, _ms?: number): number => {
      const id = ++seq;
      callbacks.set(id, callback);
      return id;
    },
    clearInterval: (id?: number): void => {
      if (id !== undefined) callbacks.delete(id);
    },
    fire: (): void => {
      for (const callback of [...callbacks.values()]) callback();
    },
  };
}

test('object URL 台账：只撤自己登记的 URL，重复清理不重复撤销', () => {
  const ledger = fakeUrlLedger();
  const mine = createObjectUrlScope(ledger);
  const other = createObjectUrlScope(ledger);
  const mine1 = mine.create(new Blob(['mine-1']));
  const mine2 = mine.create(new Blob(['mine-2']));
  const foreign = other.create(new Blob(['foreign']));
  assert.equal(mine.revoke(mine1), true);
  assert.equal(mine.revoke(mine1), false);
  assert.equal(mine.revoke(foreign), false);
  mine.clear();
  mine.clear();
  mine.dispose();
  mine.dispose();
  assert.deepEqual(ledger.revoked, [mine1, mine2]);
  assert.equal(other.owns(foreign), true);
  other.dispose();
  assert.deepEqual(ledger.revoked, [mine1, mine2, foreign]);
});

test('二次截图恰好撤上一张一次，灯箱替换与关闭走同一 owner-aware watch', async () => {
  const fx = screenshotFixture();
  const first = deferred<Blob>();
  const second = deferred<Blob>();
  const p1 = fx.capture(first);
  first.resolve(new Blob(['first']));
  await p1;
  const p2 = fx.capture(second);
  second.resolve(new Blob(['second']));
  await p2;
  assert.equal(fx.ledger.created.length, 2);
  assert.deepEqual(fx.ledger.revoked, [fx.ledger.created[0]]);
  fx.lightbox.value = null;
  fx.lightbox.value = null;
  assert.deepEqual(fx.ledger.revoked, [fx.ledger.created[0], fx.ledger.created[1]]);
  fx.lightbox.value = '/api/media/not-owned.png';
  fx.lightbox.value = null;
  assert.equal(fx.ledger.revoked.length, 2);
  fx.dispose();
  assert.equal(fx.ledger.revoked.length, 2);
});

test('卸载后迟到截图响应不增加 createObjectURL', async () => {
  const fx = screenshotFixture();
  const gate = deferred<Blob>();
  const pending = fx.capture(gate);
  fx.dispose();
  gate.resolve(new Blob(['late']));
  await pending;
  assert.equal(fx.ledger.created.length, 0);
  assert.equal(fx.lightbox.value, null);
});

test('素材 map：同路径旧代次不建 URL，替换撤旧且卸载全清', async () => {
  const fx = assetFixture();
  const stale = deferred<Blob>();
  const current = deferred<Blob>();
  const stalePending = fx.load('a.png', stale);
  const currentPending = fx.load('a.png', current);
  stale.resolve(new Blob(['stale']));
  await stalePending;
  assert.equal(fx.ledger.created.length, 0);
  current.resolve(new Blob(['current']));
  await currentPending;
  assert.equal(fx.ledger.created.length, 1);
  const other = deferred<Blob>();
  const otherPending = fx.load('b.png', other);
  other.resolve(new Blob(['other']));
  await otherPending;
  const replacement = deferred<Blob>();
  const replacementPending = fx.load('a.png', replacement);
  replacement.resolve(new Blob(['replacement']));
  await replacementPending;
  assert.equal(fx.ledger.created.length, 3);
  assert.deepEqual(fx.ledger.revoked, [fx.ledger.created[0]]);
  fx.dispose();
  fx.dispose();
  assert.deepEqual(fx.ledger.revoked, [fx.ledger.created[0], fx.ledger.created[1], fx.ledger.created[2]]);
  assert.deepEqual(fx.assets.value, {});
});

test('卸载后迟到素材响应不增加 createObjectURL', async () => {
  const fx = assetFixture();
  const gate = deferred<Blob>();
  const pending = fx.load('late.png', gate);
  fx.dispose();
  gate.resolve(new Blob(['late']));
  await pending;
  assert.equal(fx.ledger.created.length, 0);
});

test('manualCard 重生成与关闭幂等回收，卸载后迟到手册不建 URL', async () => {
  const fx = manualFixture();
  const first = deferred<Blob>();
  const firstPending = fx.generate(first);
  first.resolve(new Blob(['first']));
  await firstPending;
  const late = deferred<Blob>();
  const latePending = fx.generate(late);
  assert.deepEqual(fx.ledger.revoked, [fx.ledger.created[0]]);
  fx.close();
  fx.close();
  assert.deepEqual(fx.ledger.revoked, [fx.ledger.created[0]]);
  fx.dispose();
  late.resolve(new Blob(['late']));
  await latePending;
  assert.equal(fx.ledger.created.length, 1);
  assert.deepEqual(fx.ledger.revoked, [fx.ledger.created[0]]);
});

test('录制轮询：反复 start 只有一个 timer，在途不重叠，stop 后旧响应失效', async () => {
  const scope = createAsyncScope();
  const host = fakeIntervals();
  const gates: Array<Deferred<void>> = [];
  let calls = 0;
  let applied = 0;
  const poller = createScopedPoller(scope, 'recording-poll', async (token) => {
    calls++;
    const gate = deferred<void>();
    gates.push(gate);
    await gate.promise;
    if (scope.isCurrent(token)) applied++;
  }, 1500, host);
  poller.start();
  poller.start();
  assert.equal(host.callbacks.size, 1);
  host.fire();
  await flushPromises();
  host.fire();
  await flushPromises();
  assert.equal(calls, 1);
  poller.stop();
  assert.equal(host.callbacks.size, 0);
  gates[0].resolve();
  await flushPromises();
  assert.equal(applied, 0);
  for (let i = 0; i < 3; i++) {
    poller.start();
    assert.equal(host.callbacks.size, 1);
    poller.stop();
    assert.equal(host.callbacks.size, 0);
  }
});

test('卸载后迟到录制状态不新增 timer，disposed 后 start 也无 timer', async () => {
  const scope = createAsyncScope();
  const host = fakeIntervals();
  const poller = createScopedPoller(scope, 'recording-poll', async () => undefined, 1500, host);
  const gate = deferred<void>();
  async function restore(): Promise<void> {
    const token = scope.next('recording-request');
    await gate.promise;
    if (scope.isCurrent(token)) poller.start();
  }
  const pending = restore();
  poller.stop();
  scope.dispose();
  gate.resolve();
  await pending;
  poller.start();
  assert.equal(host.callbacks.size, 0);
});

test('下载：点击后 8 秒才收回临时地址；组件先卸载的，跟着组件一起收走', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clicks: string[] = [];
  const createElement = () => ({ href: '', download: '', click() { clicks.push(`${this.download} ${this.href}`); }, remove() {} });
  Object.defineProperty(globalThis, 'document', { value: { createElement, body: { appendChild() {} } }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const ledger = fakeUrlLedger();
  const urls = createObjectUrlScope(ledger);
  saveBlob(new Blob(['甲']), '甲.md', urls);
  assert.deepEqual(clicks, [`甲.md ${ledger.created[0]}`]);
  t.mock.timers.tick(7999);
  assert.deepEqual(ledger.revoked, [], 'Safari 和 Mac 窗口这时可能还没读完');
  t.mock.timers.tick(1);
  assert.deepEqual(ledger.revoked, ledger.created);
  saveBlob(new Blob(['乙']), '乙.md', urls);
  urls.dispose();
  assert.deepEqual(ledger.revoked, ledger.created);
  t.mock.timers.tick(8000);
  assert.equal(ledger.revoked.length, 2, '到点不再收第二遍');
});

test('三组件源码不绕过实例 scope 直接创建或撤销 object URL', () => {
  for (const path of ['src/views/ChatHome.vue', 'src/components/BrowserPanel.vue', 'src/components/RpaPanel.vue']) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.ok(source.includes('createObjectUrlScope('), `${path} 缺少实例 URL scope`);
    assert.ok(!source.includes('URL.createObjectURL('), `${path} 仍有未登记创建`);
    assert.ok(!source.includes('URL.revokeObjectURL('), `${path} 仍有绕过台账撤销`);
  }
});

test('ChatHome 现有灯箱背景点击、✕、Esc 源码合同保持不变', () => {
  const chat = readFileSync(new URL('../src/views/ChatHome.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const preview = readFileSync(new URL('../src/components/chat/ChatPreviewLayer.vue', import.meta.url), 'utf8');
  assert.ok(chat.includes("if (lightbox.value) {\n      lightbox.value = null;\n      return;\n    }"));
  assert.match(chat, /watch\(\s*lightbox,/);
  assert.ok(preview.includes('<div v-if="lightbox" class="lightbox" v-focus-layer role="dialog" aria-modal="true" aria-label="查看图片" @click="lightbox = null">'));
  assert.ok(preview.includes('class="lightbox-close" type="button" @click="lightbox = null"'));
});

test('BrowserPanel 的 clearFrame 同时失效代次、abort 与撤销，关闭和切换均接入', () => {
  const source = readFileSync(new URL('../src/components/BrowserPanel.vue', import.meta.url), 'utf8');
  const clear = source.slice(source.indexOf('function clearFrame('), source.indexOf('async function pollFrame('));
  assert.match(clear, /invalidate\('frame'\)/);
  assert.match(clear, /\.abort\(\)/);
  assert.match(clear, /frameUrls\.revoke\(/);
  assert.match(source, /browserScreenshotBlob\(controller\.signal\)/);
  const close = source.slice(source.indexOf('async function closeBrowser('), source.indexOf('async function loadMode('));
  const toggle = source.slice(source.indexOf('async function toggleHeaded('), source.indexOf('// —— 人工像用真浏览器一样操作'));
  assert.match(close, /clearFrame\(\)/);
  assert.match(toggle, /clearFrame\(\)/);
});

test('RpaPanel 只有唯一 start/stopRecPolling，卸载不调 /recording/stop', () => {
  const source = readFileSync(new URL('../src/components/RpaPanel.vue', import.meta.url), 'utf8');
  assert.equal(source.match(/function startRecPolling\(/g)?.length, 1);
  assert.equal(source.match(/function stopRecPolling\(/g)?.length, 1);
  assert.ok(!source.includes('stopRecTimer'));
  const start = source.lastIndexOf('onBeforeUnmount(');
  const end = source.indexOf('// ── C21', start);
  const unmount = source.slice(start, end);
  assert.match(unmount, /stopRecPolling\(\)/);
  assert.doesNotMatch(unmount, /\/api\/rpa\/recording\/stop/);
});
