// 原生弹窗的 Esc：连按、按住、焦点在空白处、输入法拼字、浏览器自己关掉，都不能丢掉弹窗里的内容。
// 弹窗由真的 Vue 挂载和卸载。页面是假的，只照着浏览器的规矩处理 Esc：先发按键，没人拦再发 cancel，还没拦住就关。
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, defineComponent, h, nextTick, onMounted, ref, type Ref } from 'vue';
import { installDialogEsc, useNativeDialog } from '../src/utils/nativeDialog';

class El {
  parentNode: El | null = null;
  childNodes: El[] = [];
  props: Record<string, unknown> = {};
  listeners: (() => void)[] = [];
  open = false;
  value = '';
  readonly tagName: string;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get [Symbol.toStringTag](): string { return 'HTMLElement'; } // 真元素不会被 Vue 变成响应式对象
  get type(): unknown { return this.props.type; }
  get isConnected(): boolean { return this === body || !!this.parentNode?.isConnected; }
  addEventListener(_: string, fn: () => void): void { if (!this.listeners.includes(fn)) this.listeners.push(fn); }
  showModal(): void {
    if (this.open || !this.isConnected) throw new Error('弹窗已经开着，或者已经不在页面上');
    this.open = true;
    topLayer.push(this);
  }
  close(): void {
    if (!this.open) return;
    this.open = false;
    topLayer.splice(topLayer.indexOf(this), 1);
    closed.push(this); // close 事件晚一步才发
  }
}
const body = new El('body');
let topLayer: El[] = [];
let closed: El[] = [];

interface KeyPress { key: string; target: El; repeat: boolean; isComposing: boolean; keyCode: number; defaultPrevented: boolean; preventDefault(): void; stopImmediatePropagation(): void }
type Listener = { fn: (e: KeyPress) => void; capture: boolean };
let listeners: Listener[] = [];
Object.assign(globalThis, {
  window: { addEventListener: (_: string, fn: Listener['fn'], capture = false) => { listeners.push({ fn, capture }); } },
});

const { render } = createRenderer<El, El>({
  createElement: tag => new El(tag),
  createText: () => new El('#text'),
  createComment: () => new El('#comment'),
  setText: () => {},
  setElementText: () => {},
  patchProp: (el, key, _, value) => { el.props[key] = value; },
  insert(child, parent, anchor) {
    child.parentNode = parent;
    parent.childNodes.splice(anchor ? parent.childNodes.indexOf(anchor) : parent.childNodes.length, 0, child);
  },
  remove(node) {
    const siblings = node.parentNode?.childNodes ?? [];
    siblings.splice(siblings.indexOf(node), 1);
    node.parentNode = null;
  },
  parentNode: node => node.parentNode,
  nextSibling: node => node.parentNode?.childNodes[node.parentNode.childNodes.indexOf(node) + 1] ?? null,
});

let touched = true; // 上次拦下关闭以后，用户有没有再点击或打字。按 Esc 不算
/** 浏览器要关掉最上面的弹窗。先发 cancel；没有新的点击或打字，拦了也没用。 */
function browserClose(): void {
  const dialog = topLayer.at(-1);
  if (!dialog) return;
  const cancelable = touched;
  let blocked = false;
  const { onCancel } = dialog.props;
  if (typeof onCancel === 'function') onCancel({ preventDefault: () => { blocked = cancelable; } });
  if (blocked) touched = false;
  else dialog.close();
}
function pressEsc(target: El = body, { repeat = false, ime = false } = {}): void {
  let stopped = false;
  const e: KeyPress = {
    key: 'Escape', target, repeat, isComposing: ime, keyCode: ime ? 229 : 27, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { stopped = true; },
  };
  // 弹窗写了 @keydown.stop，焦点在弹窗里时，页面上的冒泡监听收不到。
  const reached = target === body ? listeners : listeners.filter(one => one.capture);
  for (const one of [...reached].sort((a, b) => Number(b.capture) - Number(a.capture))) {
    if (!stopped) one.fn(e);
  }
  if (e.defaultPrevented || ime) return;
  if (target.type === 'search' && target.value) target.value = '';
  else browserClose();
}
/** 等界面更新完，再把攒着的 close 事件发出去。 */
async function settle(): Promise<void> {
  await nextTick();
  for (const dialog of closed.splice(0)) for (const fn of dialog.listeners) fn();
  await nextTick();
}

let roots: El[] = [];
/** 挂一个弹窗，返回控制它在不在的开关和它里面的输入框。 */
function mountDialog(onEsc: () => void, type = 'text'): { mounted: Ref<boolean>; field: El; dialog: El } {
  const mounted = ref(true);
  const Dialog = defineComponent({
    setup() {
      const dialog = ref<HTMLDialogElement>();
      const { show } = useNativeDialog(dialog, onEsc);
      onMounted(show);
      return () => h('dialog', { ref: dialog, onCancel: (e: Event) => { e.preventDefault(); onEsc(); } }, [h('input', { type })]);
    },
  });
  const root = new El('div');
  root.parentNode = body;
  roots.push(root);
  render(h({ render: () => mounted.value ? h(Dialog) : null }), root);
  const dialog = topLayer[topLayer.length - 1];
  return { mounted, dialog, field: dialog.childNodes[0] };
}
/** 有没保存内容的编辑器：第一下 Esc 问要不要放弃，第二下收起提示。 */
function mountEditor() {
  const asking = ref(false);
  const editor = mountDialog(() => { asking.value = !asking.value; });
  editor.field.value = '还没保存的正文';
  return { ...editor, asking };
}
/** 背后的知识库面板。它也听 Esc，被关掉时里面的编辑器跟着没了。 */
function panelBehind(capture = false): { closes: number } {
  const panel = { closes: 0 };
  listeners.push({ fn: e => { if (e.key === 'Escape' && !e.isComposing) panel.closes++; }, capture });
  return panel;
}

beforeEach(() => {
  for (const root of roots) render(null, root);
  roots = [];
  topLayer = [];
  closed = [];
  listeners = [];
  touched = true;
  installDialogEsc();
});

for (const [place, inside] of [['弹窗里', true], ['弹窗空白处', false]] as const) {
  test(`有没保存的内容，焦点在${place}连按几次 Esc：提示来回切换，弹窗开着，内容还在`, async () => {
    const panels = [panelBehind(), panelBehind(true)];
    const { dialog, field, asking } = mountEditor();
    const seen: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      pressEsc(inside ? field : body);
      await settle();
      seen.push(asking.value);
      assert.ok(dialog.open, `第 ${i + 1} 次 Esc 以后弹窗还开着`);
    }
    assert.deepEqual(seen, [true, false, true, false]);
    assert.equal(field.value, '还没保存的正文');
    assert.deepEqual(panels.map(panel => panel.closes), [0, 0], '背后的面板不能跟着关');
  });

  test(`焦点在${place}按住 Esc 不放：只问一次`, async () => {
    const { dialog, field, asking } = mountEditor();
    const target = inside ? field : body;
    pressEsc(target);
    for (let i = 0; i < 5; i++) pressEsc(target, { repeat: true });
    await settle();
    assert.deepEqual([asking.value, dialog.open], [true, true]);
  });
}

test('没有要保存的内容，按住 Esc 只关弹窗，不会接着关背后的面板；松开再按才轮到面板', async () => {
  const panel = panelBehind();
  const { mounted, dialog } = mountDialog(() => { mounted.value = false; });
  pressEsc();
  await settle();
  assert.equal(dialog.open, false);
  pressEsc(body, { repeat: true });
  pressEsc(body, { repeat: true });
  assert.equal(panel.closes, 0);
  pressEsc();
  assert.equal(panel.closes, 1);
});

test('输入法拼字时按 Esc 只取消候选词，不问也不关', async () => {
  const { dialog, field, asking } = mountEditor();
  pressEsc(field, { ime: true });
  pressEsc(field, { ime: true });
  await settle();
  assert.deepEqual([asking.value, dialog.open, field.value], [false, true, '还没保存的正文']);
});

test('自带的搜索框有字时，Esc 先清空文字，再按一次才关弹窗', async () => {
  let escapes = 0;
  const panel = panelBehind(true);
  const { dialog, field } = mountDialog(() => { escapes++; }, 'search');
  field.value = '售后';
  pressEsc(field);
  pressEsc(field, { repeat: true });
  await settle();
  assert.deepEqual([field.value, escapes, dialog.open, panel.closes], ['', 0, true, 0]);
  pressEsc(field);
  assert.equal(escapes, 1);
});

test('不经过按键、被浏览器直接关掉的弹窗会重新打开，内容还在', async () => {
  const { dialog, field, asking } = mountEditor();
  browserClose(); // 安卓返回手势。这一次拦得住
  assert.deepEqual([asking.value, dialog.open], [true, true]);
  browserClose(); // 紧接着第二次，浏览器不让拦
  assert.equal(dialog.open, false);
  await settle();
  assert.deepEqual([dialog.open, field.value], [true, '还没保存的正文']);
});

test('组件自己关的弹窗不会又弹出来，Esc 也不再归它管', async () => {
  const { mounted, dialog, asking } = mountEditor();
  mounted.value = false;
  await settle();
  await settle();
  assert.deepEqual([dialog.open, topLayer.length], [false, 0]);
  const panel = panelBehind();
  pressEsc();
  assert.deepEqual([asking.value, panel.closes], [false, 1]);
});

test('叠着两个弹窗时，Esc 只归上面那个', async () => {
  const below = mountEditor();
  const above = mountEditor();
  pressEsc();
  assert.deepEqual([below.asking.value, above.asking.value], [false, true]);
  above.mounted.value = false;
  await settle();
  pressEsc();
  assert.equal(below.asking.value, true);
});

test('一直留在页面上的弹窗，收起以后还能再打开', async () => {
  let toggle = { show: () => {}, hide: () => {} };
  const root = new El('div');
  root.parentNode = body;
  roots.push(root);
  render(h(defineComponent({
    setup() {
      const dialog = ref<HTMLDialogElement>();
      toggle = useNativeDialog(dialog, () => toggle.hide());
      return () => h('dialog', { ref: dialog });
    },
  })), root);
  for (let i = 0; i < 2; i++) {
    toggle.show();
    assert.equal(topLayer.length, 1);
    pressEsc();
    await settle();
    assert.equal(topLayer.length, 0);
  }
});
