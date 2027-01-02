import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { nextTick, ref } from 'vue';
import { createPinia } from 'pinia';
import { CHAT_THREAD_CTX, WORKBENCH_DOCK_CTX, type ThreadCtx, type WorkbenchDockCtx } from '../src/components/chat/ctx';
import type { GenDoc, ViewMessage } from '../src/utils/conversation';
import { displayDocs, documentName } from '../src/utils/chatfmt';
import { createApp, El, loadVueSfc, settle } from './helpers/vueSfc';

// 挂载实际工作台、输出区、折叠面板和跨站下载按钮，其余分组不参与本测试。
const WorkbenchDock = await loadVueSfc(() => import('../src/components/chat/WorkbenchDock.vue'), [
  'DockEnvironment.vue', 'DockServers.vue', 'DockTasks.vue', 'DockDirectory.vue', 'ModelPreview.vue',
]);

const origin = 'https://app.example:8443';
const remote = { name: '验收报告', ext: 'docx', url: 'https://app.example/原件.docx?v=1' };

function mount(t: TestContext, docs: GenDoc[]) {
  const requests: { url: string; init: RequestInit; respond: (res: Response) => void }[] = [];
  const downloads: { href: string; download: string; target?: string }[] = [];
  const navigation: string[] = [];
  const copy: string[] = [];
  const navigate = (url: string) => { navigation.push(url); };
  const location = { origin, assign: navigate, replace: navigate, set href(url: string) { navigate(url); } };
  const body = new Set<object>();
  const document = {
    body: { appendChild(el: object) { body.add(el); } },
    createElement(tag: string) {
      assert.equal(tag, 'a');
      return {
        href: '', download: '', target: undefined,
        click() {
          assert.ok(body.has(this));
          downloads.push({ href: this.href, download: this.download, target: this.target });
        },
        remove() { body.delete(this); },
      };
    },
  };
  const globals = {
    window: { matchMedia: () => ({ matches: false }), open: navigate, location, document },
    location, document, localStorage: { getItem: () => null },
    navigator: { clipboard: { async writeText(url: string) { copy.push(url); } } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // 故意允许取消后的响应到达，验证界面确实丢弃过期内容。
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) =>
    new Promise<Response>(respond => requests.push({ url, init, respond })));
  const messages = ref<ViewMessage[]>([{ role: 'assistant', content: '', docs }]);
  const currentId = ref('first');
  const root = new El('root');
  const app = createApp(WorkbenchDock, { sessionTitle: '测试', confirmation: false, menuOpen: false });
  app.use(createPinia());
  app.provide(WORKBENCH_DOCK_CTX, { messages, currentId, entered: ref(true), workbenchOpen: ref(true) } as WorkbenchDockCtx);
  app.provide(CHAT_THREAD_CTX, { reduceMotionActive: ref(false) } as ThreadCtx);
  app.mount(root);
  t.after(() => {
    app.unmount();
    for (const d of downloads) URL.revokeObjectURL(d.href);
    assert.equal(body.size, 0);
    assert.deepEqual(navigation, []);
  });
  return { root, messages, currentId, downloads, requests, copy };
}

test('工作台按气泡规则列出文件，展开、切换和收起后只有所选原件可直接下载', async t => {
  const docs = [
    { name: '验收报告', ext: 'docx', url: '/old.docx' },
    { name: '验收报告.docx', ext: 'docx', url: '/files/me/原件.docx?v=2' },
    { name: '完整输出', ext: 'log', url: origin + '/logs?id=2' },
    { name: '设备数据', ext: 'custom', url: '/files/me/original' },
  ];
  const expected = displayDocs({ role: 'assistant', content: '', docs }).map(d => [documentName(d), d.url]);
  assert.equal(expected.length, 3);
  const { root, messages, requests } = mount(t, [
    { name: '伪路径', url: '//other.example/doc' }, { name: '脚本', url: 'javascript:void(0)' },
    ...docs, { name: '重复地址', url: docs[2].url },
  ]);
  const rows = root.find('wb-file');
  assert.deepEqual(rows.map(row => row.one('filename').text), ['验收报告.docx', '完整输出.log', '设备数据.custom']);
  assert.equal(root.find('file-download').length, 0);
  for (const [i, row] of rows.entries()) {
    await row.click();
    assert.equal(row.props['aria-expanded'], true);
    const detail = root.one('output-detail');
    assert.equal(detail.props.id, row.props['aria-controls']);
    const link = detail.one('output-actions').one('file-download');
    assert.equal(link.tag, 'a');
    assert.equal(root.links.length, 1);
    assert.deepEqual([link.props.download, link.props.href], expected[i]);
    assert.equal(link.props.hidden, undefined);
    assert.notEqual(link.style.display, 'none');
    assert.equal(link.props.target, undefined);
    assert.ok(!Object.keys(link.props).some(k => k.startsWith('onClick')));
    const event = await link.click();
    assert.equal(event.defaultPrevented, false);
  }
  await rows[2].click();
  assert.equal(root.find('file-download').length, 0);
  messages.value = [];
  await nextTick();
  assert.equal(root.find('wb-file').length, 0);
  assert.equal(requests.length, 0);
});

test('跨站文件仅在点击后匿名读取，把响应原文交给浏览器保存，延迟释放 Blob', async t => {
  const { root, requests, downloads } = mount(t, [remote]);
  await root.one('wb-file').click();
  assert.equal(root.links.length, 0);
  assert.equal(requests.length, 0);
  await root.one('file-download').click();
  assert.equal(requests.length, 1);
  const { url, init, respond } = requests[0];
  assert.equal(url, remote.url);
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(new Headers(init.headers).has('authorization'), false);
  assert.equal(init.signal?.aborted, false);
  const bytes = Uint8Array.of(0, 255, 42, 7);
  respond(new Response(bytes));
  await settle();
  assert.equal(downloads.length, 1);
  const [d] = downloads;
  assert.equal(d.target, undefined);
  assert.equal(d.download, '验收报告.docx');
  const blob = resolveObjectURL(d.href);
  assert.ok(blob);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
  t.mock.timers.tick(8000);
  assert.equal(resolveObjectURL(d.href), undefined);
});

test('外站出错时留在当前会话，可复制原链接并重试，取消和换会话都不保存迟到响应', async t => {
  const { root, requests, downloads, copy, messages, currentId } = mount(t, [remote]);
  await root.one('wb-file').click();
  const button = root.one('file-download');
  await button.click();
  requests[0].respond(new Response('拒绝', { status: 403 }));
  await settle();
  const failure = root.one('download-error');
  assert.equal(failure.props.role, 'status');
  assert.equal(root.links.length, 0);
  await failure.one('dock-action').click();
  await settle();
  assert.deepEqual(copy, [remote.url]);
  assert.deepEqual(downloads, []);
  await button.click();
  assert.equal(root.find('download-error').length, 0);
  await button.click();
  assert.equal(requests[1].init.signal?.aborted, true);
  await button.click();
  requests[1].respond(new Response('已取消'));
  await settle();
  assert.equal(requests[2].init.signal?.aborted, false);
  currentId.value = 'second';
  messages.value = [{ role: 'assistant', content: '', docs: [{ ...remote, name: '新会话' }] }];
  await nextTick();
  assert.equal(requests[2].init.signal?.aborted, true);
  assert.equal(root.one('filename').text, '新会话.docx');
  assert.equal(root.find('file-download').length, 0);
  requests[2].respond(new Response('旧会话'));
  await settle();
  assert.equal(requests.length, 3);
  assert.deepEqual(downloads, []);
});
