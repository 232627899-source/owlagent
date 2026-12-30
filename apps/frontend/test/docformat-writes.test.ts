import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDocWriteScheduler } from '../src/utils/docWriteScheduler';

interface Format {
  marker: string;
  background: { image: { url: string } | null };
  cover: { image: { url: string } | null };
}
interface Snapshot {
  format: Format;
  customized: boolean;
}
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const initialSnapshot = (): Snapshot => ({
  format: { marker: 'initial', background: { image: null }, cover: { image: null } },
  customized: false,
});
const resetSnapshot = (): Snapshot => ({
  format: { marker: 'reset', background: { image: null }, cover: { image: null } },
  customized: false,
});

interface PendingWrite {
  name: string;
  apply: (state: Snapshot) => Snapshot;
  result: Deferred<Snapshot>;
}

class FakeServer {
  state = initialSnapshot();
  writes: PendingWrite[] = [];
  reads: Array<Deferred<Snapshot>> = [];
  active = 0;
  maxActive = 0;

  async write(name: string, apply: (state: Snapshot) => Snapshot): Promise<Snapshot> {
    const result = deferred<Snapshot>();
    this.writes.push({ name, apply, result });
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      return await result.promise;
    } finally {
      this.active -= 1;
    }
  }

  resolveWrite(index: number): void {
    const request = this.writes[index];
    assert.ok(request, `缺少第 ${index + 1} 个写请求`);
    this.state = clone(request.apply(this.state));
    request.result.resolve(clone(this.state));
  }

  rejectWrite(index: number, message: string): void {
    const request = this.writes[index];
    assert.ok(request, `缺少第 ${index + 1} 个写请求`);
    request.result.reject(new Error(message));
  }

  async readBack(): Promise<Snapshot> {
    const result = deferred<Snapshot>();
    this.reads.push(result);
    return result.promise;
  }

  resolveRead(index: number, snapshot: Snapshot): void {
    const request = this.reads[index];
    assert.ok(request, `缺少第 ${index + 1} 个回读请求`);
    request.resolve(clone(snapshot));
  }
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等不到：${message}`);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function makeHarness() {
  const server = new FakeServer();
  const ui = { ...clone(server.state), error: '', flash: '' };
  let busy = false;
  const busyChanges: boolean[] = [];
  const scheduler = createDocWriteScheduler((value) => {
    busy = value;
    busyChanges.push(value);
  });

  function write(
    name: string,
    message: string,
    customized: boolean,
    apply: (state: Snapshot) => Snapshot,
    options: { beforeRequest?: () => Promise<void>; reloadOnError?: boolean } = {},
  ): Promise<void> {
    return scheduler.enqueue({
      run: async () => {
        ui.error = '';
        await options.beforeRequest?.();
        return server.write(name, apply);
      },
      onSuccess: (result) => {
        ui.format = result.format;
        ui.customized = customized;
        ui.flash = message;
      },
      onError: async (error, generation) => {
        ui.error = (error as Error).message;
        if (!options.reloadOnError) return;
        try {
          const result = await server.readBack();
          if (!scheduler.isCurrent(generation)) return;
          ui.format = result.format;
          ui.customized = result.customized;
        } catch (loadError) {
          if (scheduler.isCurrent(generation)) ui.error = (loadError as Error).message;
        }
      },
    });
  }

  const uploadBackground = (url: string, beforeRequest?: () => Promise<void>) => write(
    'upload:background',
    '背景图已上传',
    true,
    (state) => ({
      format: { ...state.format, marker: 'background-upload', background: { image: { url } } },
      customized: true,
    }),
    { beforeRequest },
  );
  const uploadCover = (url: string, beforeRequest?: () => Promise<void>) => write(
    'upload:cover',
    '封面 LOGO 已更新',
    true,
    (state) => ({
      format: { ...state.format, marker: 'cover-upload', cover: { image: { url } } },
      customized: true,
    }),
    { beforeRequest },
  );
  const reset = () => write('reset', '已恢复出厂版式', false, resetSnapshot);
  const preset = () => write('preset', '已套用标准版式', true, (state) => ({
    format: { ...state.format, marker: 'preset' },
    customized: true,
  }));
  const save = (marker = 'saved') => write('save', '已保存', true, (state) => ({
    format: { ...state.format, marker },
    customized: true,
  }), { reloadOnError: true });
  const removeBackground = () => write('save:background-remove', '背景图已移除', true, (state) => ({
    format: { ...state.format, marker: 'background-removed', background: { image: null } },
    customized: true,
  }));
  const removeCover = () => write('save:cover-remove', '封面 LOGO 已移除，现跟随页眉 LOGO', true, (state) => ({
    format: { ...state.format, marker: 'cover-removed', cover: { image: null } },
    customized: true,
  }));

  return {
    server,
    ui,
    scheduler,
    uploadBackground,
    uploadCover,
    reset,
    preset,
    save,
    removeBackground,
    removeCover,
    get busy() { return busy; },
    busyChanges,
    coverLogoUrl(headerUrl: string) { return ui.format.cover.image?.url || headerUrl; },
  };
}

async function assertUploadThenReset(kind: 'background' | 'cover') {
  const h = makeHarness();
  const upload = kind === 'background' ? h.uploadBackground('/old-bg.png') : h.uploadCover('/old-cover.png');
  const reset = h.reset();
  assert.equal(h.busy, true, '首个写意图入队就进入统一忙态');
  await waitFor(() => h.server.writes.length === 1, '上传请求发出');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(h.server.writes.map((request) => request.name), [`upload:${kind}`], '上传未结束时重置不得提前发到服务端');

  h.server.resolveWrite(0);
  await upload;
  assert.equal(h.ui.format.marker, 'initial', '已有更新重置意图时，旧上传不得回写 format');
  assert.equal(h.ui.customized, false, '旧上传不得回写 customized');
  assert.equal(h.ui.flash, '', '旧上传不得发出成功 flash');
  await waitFor(() => h.server.writes.length === 2, '上传结束后重置才发出');
  assert.equal(h.server.writes[1]?.name, 'reset');
  h.server.resolveWrite(1);
  await reset;

  assert.deepEqual(h.ui.format, resetSnapshot().format);
  assert.equal(h.ui.customized, false);
  assert.equal(h.ui.error, '');
  assert.equal(h.ui.flash, '已恢复出厂版式');
  assert.deepEqual(h.server.state, resetSnapshot(), '服务端最终也必须是重置值');
  assert.equal(h.server.maxActive, 1, '真实网络写请求最大并发必须为 1');
  assert.equal(h.busy, false);
  assert.deepEqual(h.busyChanges, [true, false], '整个排队周期只应有一次忙态起落');
}

test('背景上传→重置排队：真实请求串行，旧上传响应不能撤销重置', async () => {
  await assertUploadThenReset('background');
});

test('封面上传→重置排队：真实请求串行，旧上传响应不能撤销重置', async () => {
  await assertUploadThenReset('cover');
});

async function assertUploadThenWrite(uploadKind: 'background' | 'cover', writeKind: 'preset' | 'save') {
  const h = makeHarness();
  const upload = uploadKind === 'background' ? h.uploadBackground('/old-bg.png') : h.uploadCover('/old-cover.png');
  const latest = writeKind === 'preset' ? h.preset() : h.save();
  await waitFor(() => h.server.writes.length === 1, `${uploadKind} 上传请求发出`);
  assert.equal(h.server.writes[0]?.name, `upload:${uploadKind}`);
  h.server.resolveWrite(0);
  await upload;
  assert.equal(h.ui.format.marker, 'initial');
  assert.equal(h.ui.customized, false);
  assert.equal(h.ui.flash, '');
  await waitFor(() => h.server.writes.length === 2, `${writeKind} 请求排队发出`);
  assert.equal(h.server.writes[1]?.name, writeKind);
  h.server.resolveWrite(1);
  await latest;
  assert.equal(h.ui.format.marker, writeKind === 'preset' ? 'preset' : 'saved');
  assert.equal(h.server.state.format.marker, h.ui.format.marker);
  assert.equal(h.ui.customized, true);
  assert.equal(h.ui.flash, writeKind === 'preset' ? '已套用标准版式' : '已保存');
  assert.equal(h.server.maxActive, 1);
}

test('背景/封面上传→预设排队：旧上传 format/customized/flash 均不得落到新状态', async () => {
  for (const kind of ['background', 'cover'] as const) await assertUploadThenWrite(kind, 'preset');
});

test('背景/封面上传→普通保存排队：最终界面与服务端均为普通保存值', async () => {
  for (const kind of ['background', 'cover'] as const) await assertUploadThenWrite(kind, 'save');
});

test('失败上传→新重置：旧错误和旧 flash 不得覆盖重置状态', async () => {
  for (const kind of ['background', 'cover'] as const) {
    const h = makeHarness();
    const upload = kind === 'background' ? h.uploadBackground('/bad-bg.png') : h.uploadCover('/bad-cover.png');
    const reset = h.reset();
    await waitFor(() => h.server.writes.length === 1, `${kind} 上传请求发出`);
    h.server.rejectWrite(0, `${kind} 上传失败`);
    await upload;
    assert.equal(h.ui.error, '', '已有更新重置意图时，旧上传错误不得回写');
    assert.equal(h.ui.flash, '');
    assert.equal(h.ui.format.marker, 'initial');
    await waitFor(() => h.server.writes.length === 2, '失败上传结束后重置发出');
    h.server.resolveWrite(1);
    await reset;
    assert.equal(h.ui.error, '');
    assert.equal(h.ui.flash, '已恢复出厂版式');
    assert.deepEqual(h.ui.format, resetSnapshot().format);
    assert.deepEqual(h.server.state, resetSnapshot());
    assert.equal(h.server.maxActive, 1);
  }
});

test('FileReader 属于上传任务生命周期：读取未完不发请求、保持 busy，之后仍与重置串行', async () => {
  const h = makeHarness();
  const reader = deferred<void>();
  const upload = h.uploadBackground('/read-bg.png', () => reader.promise);
  const reset = h.reset();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.server.writes.length, 0, '文件尚未读完就不得发上传或后续重置请求');
  assert.equal(h.busy, true);
  reader.resolve();
  await waitFor(() => h.server.writes.length === 1, '读取结束后上传请求发出');
  h.server.resolveWrite(0);
  await upload;
  await waitFor(() => h.server.writes.length === 2, '上传完成后重置请求发出');
  h.server.resolveWrite(1);
  await reset;
  assert.deepEqual(h.server.state, resetSnapshot());
  assert.equal(h.server.maxActive, 1);
  assert.equal(h.busy, false);
});

test('普通保存失败后的回读也过代次闸：回读迟到不得覆盖更新重置意图', async () => {
  const h = makeHarness();
  const save = h.save('will-fail');
  await waitFor(() => h.server.writes.length === 1, '普通保存请求发出');
  h.server.rejectWrite(0, '保存失败');
  await waitFor(() => h.server.reads.length === 1, '失败后回读发出');
  assert.equal(h.ui.error, '保存失败');
  const reset = h.reset();
  h.server.resolveRead(0, {
    format: { marker: 'stale-load', background: { image: { url: '/stale.png' } }, cover: { image: null } },
    customized: true,
  });
  await save;
  await waitFor(() => h.server.writes.length === 2, '回读结束后重置发出');
  assert.equal(h.ui.format.marker, 'initial', '失败回读属于旧代次，不得回写 format');
  assert.equal(h.ui.customized, false, '失败回读属于旧代次，不得回写 customized');
  h.server.resolveWrite(1);
  await reset;
  assert.equal(h.ui.error, '');
  assert.equal(h.ui.flash, '已恢复出厂版式');
  assert.deepEqual(h.ui.format, resetSnapshot().format);
  assert.deepEqual(h.server.state, resetSnapshot());
  assert.equal(h.server.maxActive, 1);
});

test('封面显式移除后回退页眉 LOGO，旧上传不复活，重新上传恢复独立封面', async () => {
  const h = makeHarness();
  const upload = h.uploadCover('/old-cover.png');
  const remove = h.removeCover();
  await waitFor(() => h.server.writes.length === 1, '封面上传发出');
  h.server.resolveWrite(0);
  await upload;
  await waitFor(() => h.server.writes.length === 2, '封面移除排队发出');
  h.server.resolveWrite(1);
  await remove;
  assert.equal(h.ui.format.cover.image, null);
  assert.ok(h.server.state.format.cover.image === null);
  assert.equal(h.coverLogoUrl('/header.png'), '/header.png', '显式移除必须回退页眉 LOGO');

  const reupload = h.uploadCover('/new-cover.png');
  await waitFor(() => h.server.writes.length === 3, '封面重新上传发出');
  h.server.resolveWrite(2);
  await reupload;
  assert.equal(h.coverLogoUrl('/header.png'), '/new-cover.png');
  assert.equal(h.server.state.format.cover.image!.url, '/new-cover.png');
});

test('背景移除后旧上传不复活，重新上传恢复背景', async () => {
  const h = makeHarness();
  const upload = h.uploadBackground('/old-bg.png');
  const remove = h.removeBackground();
  await waitFor(() => h.server.writes.length === 1, '背景上传发出');
  h.server.resolveWrite(0);
  await upload;
  await waitFor(() => h.server.writes.length === 2, '背景移除排队发出');
  h.server.resolveWrite(1);
  await remove;
  assert.equal(h.ui.format.background.image, null);
  assert.ok(h.server.state.format.background.image === null, '移除是最后一个真实写请求，旧上传不能复活背景');

  const reupload = h.uploadBackground('/new-bg.png');
  await waitFor(() => h.server.writes.length === 3, '背景重新上传发出');
  h.server.resolveWrite(2);
  await reupload;
  assert.equal(h.ui.format.background.image!.url, '/new-bg.png');
  assert.equal(h.server.state.format.background.image!.url, '/new-bg.png');
});

const componentSource = readFileSync(new URL('../src/components/DocFormatEditor.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('DocFormatEditor 接线：所有文档写入口共用一个调度器和 docWriteBusy，品牌 logoBusy 不并入', async () => {
  const { parse } = await import('@vue/compiler-sfc');
  const sfc = parse(componentSource);
  assert.ok(sfc.descriptor.template, '必须能解析模板，避免空转断言');
  type CompilerNode = import('@vue/compiler-core').RootNode | import('@vue/compiler-core').TemplateChildNode;
  type ElementNode = import('@vue/compiler-core').ElementNode;
  const flatten = (node: CompilerNode | undefined, out: ElementNode[] = []): ElementNode[] => {
    if (node?.type === 1) out.push(node);
    if (node && 'children' in node) {
      for (const child of node.children) {
        if (typeof child === 'object' && child !== null && 'type' in child && child.type !== 4) flatten(child, out);
      }
    }
    return out;
  };
  const bindOf = (node: ElementNode, name: string): string | undefined => {
    for (const prop of node.props) {
      if (prop.type !== 7) continue;
      const arg = prop.arg?.type === 4 ? prop.arg.content : undefined;
      const exp = prop.exp?.type === 4 ? prop.exp.content : undefined;
      if (prop.name === 'bind' && arg === name) return exp ?? '';
      if (prop.name === 'on' && `on${arg}` === name) return exp ?? '';
    }
    return undefined;
  };
  const buttons = flatten(sfc.descriptor.template.ast).filter((node) => node.tag === 'button');
  for (const handler of ['pickBg', 'removeBg', 'pickCoverLogo', 'removeCoverLogo', 'useStandard', 'resetAll']) {
    const button = buttons.find((node) => (bindOf(node, 'onclick') || '').replace(/\s+/g, '') === handler);
    assert.ok(button, `缺少 ${handler} 按钮`);
    assert.match(bindOf(button, 'disabled') || '', /\bdocWriteBusy\b/, `${handler} 按钮必须受统一文档写忙态约束`);
  }
  assert.ok(componentSource.includes('const docWriteBusy = ref(false)'));
  assert.ok(componentSource.includes('const logoBusy = ref(false)'), '页眉品牌 LOGO 忙态必须保留独立 ref');
  assert.ok(!componentSource.includes('bgBusy'));
  assert.ok(!componentSource.includes('coverLogoBusy'));
  assert.ok(componentSource.includes('if (docWriteBusy.value) return;'), '函数入口必须兜住模板之外的调用');
  assert.equal((componentSource.match(/await scheduleDocWrite\(/g) || []).length, 5, '保存、封面上传、背景上传、预设、重置五个网络入口都必须实际进入调度器');
  const brandUpload = componentSource.slice(componentSource.indexOf('async function onLogoPicked'), componentSource.indexOf('async function removeLogo'));
  assert.ok(brandUpload.includes('logoBusy.value = true'));
  assert.ok(!brandUpload.includes('scheduleDocWrite'), '页眉品牌 LOGO 不进入文档格式写队列');
});

test('DocFormatEditor 保留封面回退与两类显式移除，上传读取位于调度任务内部', () => {
  assert.ok(componentSource.includes("draft.value.cover.image?.url || brandLogos.value[0]?.url || ''"), '封面显式移除后必须继续回退页眉 LOGO');
  assert.ok(componentSource.includes('cover: { ...draft.value.cover, image: null }'));
  assert.ok(componentSource.includes('background: { ...draft.value.background, image: null }'));
  for (const [start, end] of [
    ['async function onCoverLogoPicked', 'async function removeCoverLogo'],
    ['async function onBgPicked', 'async function removeBg'],
  ]) {
    const body = componentSource.slice(componentSource.indexOf(start), componentSource.indexOf(end));
    const scheduleAt = body.indexOf('await scheduleDocWrite(');
    const readAt = body.indexOf('await readDocImage(file)');
    const uploadAt = body.indexOf('await uploadDocFormat');
    assert.ok(scheduleAt >= 0 && readAt > scheduleAt && uploadAt > readAt, `${start} 必须先进入调度任务，再读文件并发上传`);
  }
  assert.ok(componentSource.includes('await load(generation, true)'), '普通保存失败回读必须携带写代次并保留保存错误');
});
