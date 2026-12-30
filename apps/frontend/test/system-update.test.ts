// 下载完升级包之后怎么装：运行 OwlAgent 的是哪个系统，就说哪个系统的办法。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, h, nextTick, ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';

// 登录状态模块一加载就读 localStorage，Node 里没有，要先补桩再加载。
Object.assign(globalThis, { localStorage: { getItem: () => '', setItem: () => {}, removeItem: () => {} } });
const { installGuide, useSystemUpdate } = await import('../src/components/useSystemUpdate');

test('Linux 给出要运行的命令，macOS 说清楚怎么替换，都不提 Windows 才有的「一键升级.cmd」', () => {
  const command = "sudo owlagentctl upgrade '/opt/owlagent/data/app/updates/public/v1/OwlAgent-public-linux-x64.tar.gz'";
  const linux = installGuide({ file: '/u/v1/a.tar.gz', dir: '/u/v1', command }, 'linux');
  assert.ok(linux.includes(command));
  const mac = installGuide({ file: '/u/v1/OwlAgent-public-macos-arm64.dmg', dir: '/u/v1' }, 'darwin');
  assert.ok(mac.includes('/u/v1/OwlAgent-public-macos-arm64.dmg') && mac.includes('退出') && mac.includes('应用程序'), mac);
  for (const text of [linux, mac, installGuide({ file: '/u/a', dir: '/u' }, 'linux')]) assert.doesNotMatch(text, /一键升级|解压/);
});

test('Linux 没有命令可给时是在容器里：说清楚要重新做镜像，数据不用动', () => {
  const text = installGuide({ file: '/data/app/updates/public/v1/OwlAgent-public-linux-x64.tar.gz', dir: '/data/app/updates/v1' }, 'linux');
  assert.ok(text.includes('/data/app/updates/public/v1/OwlAgent-public-linux-x64.tar.gz'), text);
  assert.match(text, /重新做镜像[\s\S]*启动容器[\s\S]*数据目录不用动/);
  assert.doesNotMatch(text, /终端|owlagentctl/);
});

test('Windows 的说法不变；旧后端没有报系统时按 Windows 说', () => {
  for (const platform of ['win32', undefined]) {
    assert.equal(installGuide({ dir: 'D:\\u\\v1', file: 'D:\\u\\v1\\a.zip', launcher: 'D:\\u\\v1\\一键升级.cmd' }, platform), '已下载至 D:\\u\\v1，双击「一键升级.cmd」即可升级。');
    assert.equal(installGuide({ dir: 'D:\\u\\v1', file: 'D:\\u\\v1\\a.zip' }, platform), '已下载至 D:\\u\\v1，解压后双击「一键升级.cmd」。');
  }
});

test('中英文切换时保留版本号、文件位置、命令、脚本文件名和服务端原文', async () => {
  const { setUiLocale } = await import('../src/i18n/ui');
  const { releaseSummary } = await import('../src/components/useSystemUpdate');
  const command = 'install-package "/tmp/设置/$&{0}.tar.gz"';
  const file = '/tmp/设置/升级包.dmg';
  const win = { dir: 'D:\\设置', launcher: 'D:\\设置\\一键升级.cmd' };
  const initial = installGuide(win, 'win32');
  try {
    await setUiLocale('en', false);
    const guide = installGuide(win, 'win32');
    assert.ok(guide.includes(win.dir) && guide.includes('一键升级.cmd'));
    assert.match(guide, /double-click/i);
    assert.match(installGuide({ file }, 'darwin'), /Applications/);
    assert.ok(installGuide({ file }, 'darwin').includes(file));
    assert.ok(installGuide({ command }, 'linux').endsWith(command));
    assert.match(installGuide({ file: '/tmp/a' }, 'linux'), /container/i);
    assert.ok(releaseSummary({ ok: true, latestTag: '设置', newer: true, pick: 'a' }).includes('设置'));
    assert.equal(releaseSummary({ ok: false, error: '设置' }), '设置');
  } finally {
    await setUiLocale('zh-CN', false);
  }
  assert.equal(installGuide(win, 'win32'), initial);
});

test('发布页缺少本机对应的包时说明原因，不误报已是最新，也不提示下载', async () => {
  const { releaseSummary } = await import('../src/components/useSystemUpdate');
  const tag = 'pkg-2026.12.30';
  for (const newer of [true, false]) {
    const text = releaseSummary({ ok: true, latestTag: tag, newer });
    assert.match(text, /暂无适用于这台设备的升级包/);
    assert.doesNotMatch(text, /已是最新|有新版本/);
  }
  assert.equal(releaseSummary({ ok: true, newer: true, latestTag: tag, pick: 'a' }), '有新版本 ' + tag);
  assert.match(releaseSummary({ ok: true, newer: false, latestTag: tag, pick: 'a' }), /已是最新/);
  assert.equal(releaseSummary({ ok: false, error: '请核对版本' }), '请核对版本');
});

test('更新页不再显示上一版或另一种部署方式的安装命令，保留运行中的任务', async () => {
  const { downloadForRelease } = await import('../src/components/useSystemUpdate');
  const done = { state: 'done', dir: '/old', command: 'install-old', tag: 'v1', asset: 'desktop', received: 8, total: 8 };
  const last = { ok: true, newer: true, latestTag: 'v1', pick: 'desktop' };
  assert.equal(downloadForRelease(done, last).command, done.command);
  for (const changed of [{ latestTag: 'v2' }, { pick: 'cloud' }, { newer: false }, { ok: false }]) {
    const state = downloadForRelease(done, { ...last, ...changed });
    assert.equal(state.state, 'idle');
    assert.equal(state.command, undefined);
    assert.equal(downloadForRelease({ ...done, state: 'downloading' }, { ...last, ...changed }).state, 'downloading');
  }
});

test('Windows 指向实际解压出的启动器目录，兼容旧服务只给出文件名', () => {
  const dir = 'D:\\下载\\v2';
  for (const nested of [dir + '\\OwlAgent-upgrade', 'D:/下载/v2/云服务器']) {
    const launcher = nested + (nested.includes('/') ? '/' : '\\') + '一键升级.cmd';
    assert.ok(installGuide({ dir, launcher }, 'win32').includes(nested));
  }
  assert.ok(installGuide({ dir, launcher: '一键升级.cmd' }, 'win32').includes(dir));
});

// 挂载真实组合函数，通过统一客户端读取模拟服务。离开页面、重连、卸载均走 Vue 生命周期。
const { render } = createRenderer<object, object>({
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
  parentNode: () => null, nextSibling: () => null,
});
const source = { channel: 'public', repo: 'offline/project', automatic: false, hasToken: false };
const idle = { state: 'idle', received: 0, total: 0 };
const active = { state: 'downloading', received: 25, total: 100 };
const done = { ...active, received: 100, state: 'done', file: '/tmp/a.tar.gz', command: 'install-latest' };
const last = { ok: true, latestTag: 'v2', newer: true, pick: 'a.tar.gz' };
function status(download: typeof idle & { error?: string } = idle, release: typeof last & { assets?: { name: string; size: number }[] } = last) {
  return Response.json({ ok: true, ...source, last: release, platform: 'linux', download });
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
function mountUpdate(t: TestContext, reply: (path: string, init: RequestInit) => Promise<Response>) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', reply);
  const events = new EventTarget();
  Object.assign(globalThis, { window: events });
  setActivePinia(createPinia());
  const visible = ref(true);
  let update!: ReturnType<typeof useSystemUpdate>;
  const root = {};
  render(h({ setup() { update = useSystemUpdate(visible); return () => null; } }), root);
  const unmount = () => render(null, root);
  t.after(unmount);
  return { update, visible, events, unmount };
}

test('下载请求已发出但没收到确认，只读进度并阻止连点，能接回同一个任务', async t => {
  const calls: string[] = [];
  const { update } = mountUpdate(t, async path => {
    calls.push(path.split('/').at(-1)!);
    if (path.endsWith('/download')) throw new TypeError('lost response');
    return status(calls.length <= 3 ? idle : active);
  });
  await settle();
  await Promise.all([update.downloadUpdate(), update.downloadUpdate()]);
  await settle();
  assert.equal(update.updBusy.value, true);
  assert.match(update.updDownloadText.value, /确认下载进度/);
  await update.downloadUpdate();
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(update.updPercent.value, 25);
  assert.equal(update.updMsg.value, '');
  assert.deepEqual(calls, ['status', 'download', 'status', 'status']);
});

test('服务一直没有下载记录时停止确认，只有用户再次点击才重新发起下载', async t => {
  let reads = 0, writes = 0;
  const { update } = mountUpdate(t, async path => {
    if (path.endsWith('/download')) {
      return ++writes === 1 ? Response.json({}) : Response.json({ ok: true, download: active });
    }
    reads++;
    return status();
  });
  await settle();
  await update.downloadUpdate();
  await settle();
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(3000); await settle(); }
  assert.equal(writes, 1);
  assert.equal(reads, 4);
  assert.equal(update.updBusy.value, false);
  assert.match(update.updMsg.value, /暂未查到下载任务/);
  await update.downloadUpdate();
  assert.equal(writes, 2);
  assert.equal(update.updPercent.value, 25);
  assert.equal(update.updMsg.value, '');
});

test('服务明确拒绝下载时保留原因，不把权限错误误当作暂时断线', async t => {
  let calls = 0;
  const { update } = mountUpdate(t, async path => {
    calls++;
    return path.endsWith('/download')
      ? Response.json({ error: '仅管理员可管理更新' }, { status: 403 })
      : status();
  });
  await settle();
  await update.downloadUpdate();
  t.mock.timers.tick(15000);
  assert.equal(update.updBusy.value, false);
  assert.match(update.updMsg.value, /仅管理员可管理更新/);
  assert.equal(calls, 2);
});

test('切换页面不重复提交。迟到的下载回包不能把当前状态改回旧版命令', async t => {
  let resolve!: (r: Response) => void;
  const calls: string[] = [];
  const { update, visible } = mountUpdate(t, async path => {
    calls.push(path.split('/').at(-1)!);
    if (path.endsWith('/download')) return new Promise<Response>(done => { resolve = done; });
    return calls.length === 1 ? status() : status(idle, { ...last, latestTag: 'v3' });
  });
  await settle();
  const pending = update.downloadUpdate();
  visible.value = false;
  await nextTick();
  visible.value = true;
  await nextTick();
  await update.downloadUpdate();
  assert.equal(update.updBusy.value, true);
  resolve(Response.json({ ok: true, download: done }));
  await pending;
  assert.equal(update.upd.value.download.state, 'idle');
  await settle();
  assert.deepEqual(calls, ['status', 'download', 'status']);
  assert.equal(update.upd.value.last?.latestTag, 'v3');
  assert.equal(update.updCopy.value, undefined);
});

test('检查更新时按当前部署选择附件大小。再次检查断网也不能残留可复制的旧命令', async t => {
  const assets = [{ name: 'other', size: 0 }, { name: last.pick, size: 4194304 }];
  const { update } = mountUpdate(t, async path => {
    if (path.endsWith('/check')) throw new TypeError('offline');
    return status(done, { ...last, assets });
  });
  await settle();
  assert.equal(update.updSize.value, '4.0 MB');
  assert.equal(update.updCopy.value?.text, done.command);
  await update.checkUpdate();
  assert.equal(update.upd.value.last?.ok, false);
  assert.equal(update.updSize.value, '');
  assert.equal(update.updCopy.value, undefined);
});

test('离开时取消旧状态读取，再次打开立即同步，后到的旧响应不能关闭新请求的忙碌状态', async t => {
  const requests: { resolve: (r: Response) => void; signal: AbortSignal }[] = [];
  const { update, visible, unmount } = mountUpdate(t, (_, init) => new Promise(resolve => {
    requests.push({ resolve, signal: init.signal! });
  }));
  visible.value = false;
  await nextTick();
  assert.equal(requests[0].signal.aborted, true);
  visible.value = true;
  await nextTick();
  assert.equal(requests.length, 2);
  requests[0].resolve(status(done));
  await settle();
  assert.equal(update.updReading.value, true);
  assert.equal(update.updateLoaded.value, false);
  assert.equal(update.updCopy.value, undefined);
  requests[1].resolve(status(active));
  await settle();
  assert.equal(update.updPercent.value, 25);
  t.mock.timers.tick(1500);
  unmount();
  assert.equal(requests[2].signal.aborted, true);
  requests[2].resolve(status(done));
  await settle();
  assert.equal(update.updPercent.value, 25);
});

test('连续断网保留最后进度，暂停轮询。联网只重读一次，恢复后显示安装命令', async t => {
  let reads = 0;
  const { update, events, unmount } = mountUpdate(t, async () => {
    if (++reads === 1) return status(active);
    if (reads < 5) throw new TypeError('offline');
    return status(done);
  });
  await settle();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(i ? 3000 : 1500);
    await settle();
    assert.equal(update.updateUnavailable.value, i === 2);
    assert.match(update.updDownloadText.value, /上次进度 25%/);
  }
  t.mock.timers.tick(60000);
  assert.equal(reads, 4);
  const online = () => events.dispatchEvent(new Event('online'));
  online(); online();
  await settle();
  assert.equal(update.updateUnavailable.value, false);
  assert.deepEqual(update.updCopy.value, { name: '命令', text: done.command });
  unmount();
  online();
  t.mock.timers.tick(60000);
  assert.equal(reads, 5);
});

test('状态读取超时可重试。重试未完成时再次点击不会并行发请求', async t => {
  let reads = 0;
  const { update } = mountUpdate(t, async (_, init) => {
    if (++reads > 1) return status();
    return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('timeout'))));
  });
  t.mock.timers.tick(12000);
  await settle();
  assert.equal(update.updateUnavailable.value, true);
  await Promise.all([update.loadUpdate(), update.loadUpdate()]);
  assert.equal(update.updateUnavailable.value, false);
  assert.equal(reads, 2);
});

test('无总量时只显示实际字节数，核对和解压有独立提示，不把异常进度或错误指令交给用户', async t => {
  const stages = [{ ...active, total: 0 }, { ...active, state: 'verifying' }, { ...active, state: 'extracting' }];
  const { update } = mountUpdate(t, async () => status(stages.shift()));
  await settle();
  assert.match(update.updDownloadText.value, /25 B/);
  assert.equal(update.updPercent.value, undefined);
  for (const phase of [/核对/, /解压/]) {
    await update.loadUpdate();
    assert.match(update.updDownloadLabel.value, phase);
    assert.equal(update.updPercent.value, undefined);
  }
  await update.loadUpdate();
  for (const invalid of [{ ...active, received: -1 }, { ...active, received: 101 }, { ...done, received: 10 }, { ...done, command: 42 }]) {
    stages.push(invalid);
    await update.loadUpdate();
    assert.equal(update.updateUnavailable.value, true);
    assert.equal(update.updCopy.value, undefined);
  }
});

test('中断给出可操作提示，保留磁盘错误，不重复播报相同的检查失败原因', async t => {
  const disk = '磁盘空间不够，请先腾出空间后重试。';
  const responses = [
    status({ ...idle, state: 'error', error: 'fetch failed' }),
    status({ ...idle, state: 'error', error: disk }),
    Response.json({ ok: true, ...source, last: { ok: false, error: '发布页拒绝访问' },
      download: { ...idle, state: 'error', error: '发布页拒绝访问' } }),
  ];
  const { update } = mountUpdate(t, async () => responses.shift()!);
  await settle();
  assert.match(update.updDownloadText.value, /下载连接中断.*下载升级包/);
  await update.loadUpdate();
  assert.equal(update.updDownloadText.value, disk);
  await update.loadUpdate();
  assert.equal(update.upd.value.last?.error, '发布页拒绝访问');
  assert.equal(update.updDownloadText.value, '');
});

test('匿名更新开关需要明确同意，重复点击只写一次，关闭后仍可手动检查', async t => {
  const writes: unknown[] = [];
  const { update } = mountUpdate(t, async (path, init) => {
    if (path.endsWith('/status')) return status();
    const body = JSON.parse(String(init.body));
    writes.push([path.split('/').at(-1), body]);
    if (path.endsWith('/check')) return Response.json({ ok: true, result: last });
    return Response.json({ ok: true, automatic: body.enabled });
  });
  await settle();
  assert.equal(update.publicUpdates.value, true);
  assert.equal(update.releaseUrl.value, 'https://github.com/offline/project/releases');
  let agree = false, prompts = 0;
  window.confirm = () => { prompts++; return agree; };
  await update.setAutomatic();
  assert.deepEqual(writes, []);
  assert.equal(update.upd.value.automatic, false);
  agree = true;
  await Promise.all([update.setAutomatic(), update.setAutomatic(), update.setAutomatic()]);
  assert.equal(prompts, 2);
  assert.equal(update.upd.value.automatic, true);
  assert.equal(update.upd.value.last?.latestTag, last.latestTag);
  await update.setAutomatic();
  assert.equal(update.upd.value.automatic, false);
  await update.checkUpdate();
  assert.deepEqual(writes, [['automatic', { enabled: true }], ['automatic', { enabled: false }], ['check', {}]]);
});

test('连接旧服务时隐藏旧安装命令，任何检查、下载和自动更新请求都不得发出', async t => {
  const calls: string[] = [];
  const { update } = mountUpdate(t, async path => {
    calls.push(path);
    return Response.json({ ok: true, hasToken: true, platform: 'linux', last, download: done });
  });
  await settle();
  assert.equal(update.publicUpdates.value, false);
  assert.equal(update.updateUnavailable.value, false);
  assert.equal(update.upd.value.last, null);
  assert.equal(update.updCopy.value, undefined);
  await update.checkUpdate();
  await update.downloadUpdate();
  await update.setAutomatic();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/status$/);
});

test('无法确认开关写入时只回读最终状态，不会重复提交设置', async t => {
  let enabled = false;
  const calls: string[] = [];
  const { update } = mountUpdate(t, async path => {
    calls.push(path.split('/').at(-1)!);
    if (path.endsWith('/automatic')) {
      enabled = true;
      throw new Error('offline');
    }
    return Response.json({ ok: true, ...source, automatic: enabled, last: null, download: idle });
  });
  await settle();
  window.confirm = () => true;
  await update.setAutomatic();
  await settle();
  assert.equal(update.upd.value.automatic, true);
  assert.deepEqual(calls, ['status', 'automatic', 'status']);
});

test('macOS 即使误收到可安装的附件，也仅提示选择相应芯片的便携包并保留发布页', async t => {
  const { releaseSummary } = await import('../src/components/useSystemUpdate');
  const calls: string[] = [];
  const { update } = mountUpdate(t, async path => {
    calls.push(path);
    return Response.json({ ok: true, ...source, platform: 'darwin', last, download: done });
  });
  await settle();
  await update.downloadUpdate();
  assert.equal(calls.length, 1);
  assert.equal(update.updCopy.value, undefined);
  assert.match(releaseSummary(last, 'darwin'), /芯片.*macOS.*便携包.*手动升级/);
  assert.match(update.releaseUrl.value, /\/releases$/);
});

test('无法验证来源和含糊的匿名设置不生成链接或触发下载', async t => {
  const invalid: object[] = [{ repo: 'other/../repo' }, { repo: 'project?next=foo' }, { hasToken: true }, { automatic: 'true' }, { channel: 'other' }];
  let attempts = 0;
  const { update } = mountUpdate(t, async () => {
    attempts++;
    return Response.json({ ok: true, ...source, ...invalid.shift(), last, download: idle });
  });
  await settle();
  while (true) {
    assert.equal(update.updateUnavailable.value, true);
    assert.equal(update.releaseUrl.value, '');
    await update.downloadUpdate();
    if (!invalid.length) break;
    await update.loadUpdate();
  }
  assert.equal(attempts, 5);
});
