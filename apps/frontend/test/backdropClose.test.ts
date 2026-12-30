// 弹层叠起来时的焦点和 Esc：Tab 只在最上面那层里转，Esc 一次只关一层，关掉后焦点回到打开它的控件。
// 指令由真的 Vue 挂载和卸载，页面是假的：只有元素树、看不看得见、能不能聚焦，以及浏览器自己处理 Tab 的那一步。
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, h, nextTick, ref, withDirectives, type Directive, type Ref, type VNode } from 'vue';
import { overlayDepth, vBackdropClose, vFocusLayer } from '../src/directives/backdropClose';
import { ESC_PANEL_ORDER, LAYER_PLUGINS, escOwner } from '../src/panels/registry';
import { runEscCloseChain, valueLayer, type EscLayerHooks } from '../src/utils/panelStack';

type KeyEvent = ReturnType<typeof keyEvent>;

/** 假元素。props：fixed 定位在视口上、hidden 不显示、invisible 看不见但占位、inert、disabled、open。 */
class El {
  parentNode: El | null = null;
  childNodes: El[] = [];
  props: Record<string, unknown> = {};
  readonly tagName: string;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }

  /** 自己和所有上级，从近到远。 */
  get lineage(): El[] { return [this, ...(this.parentNode?.lineage ?? [])]; }
  get descendants(): El[] { return this.childNodes.flatMap(child => [child, ...child.descendants]); }
  get isConnected(): boolean { return this.lineage.includes(body); }
  get tabIndex(): number {
    if (typeof this.props.tabindex === 'number') return this.props.tabindex;
    return ['BUTTON', 'INPUT', 'SUMMARY'].includes(this.tagName) ? 0 : -1;
  }
  set tabIndex(value: number) { this.props.tabindex = value; }
  /** 在收起的 details 里，又不是它的标题。 */
  get folded(): boolean {
    return this.lineage.slice(1).some(up => up.tagName === 'DETAILS' && !up.props.open &&
      !up.childNodes.find(child => child.tagName === 'SUMMARY')?.contains(this));
  }
  get focusable(): boolean {
    const modal = body.descendants.find(el => el.matches('dialog[open]'));
    return this.getClientRects().length > 0 && !this.folded && !this.matches(':disabled') && !this.closest('[inert]') &&
      !this.lineage.some(up => up.props.invisible) && (!modal || modal.contains(this)) &&
      (this.tabIndex >= 0 || this.hasAttribute('tabindex'));
  }

  hasAttribute(name: string): boolean { return name in this.props; }
  contains(other: El | null): boolean { return !!other && other.lineage.includes(this); }
  matches(selector: string): boolean {
    return selector.split(',').some(part => {
      switch (part.trim()) {
        case 'button': case 'input': case 'summary': return this.tagName === part.trim().toUpperCase();
        case '[role=dialog]': return this.props.role === 'dialog';
        case ':disabled': return this.lineage.some((up, i) => !!up.props.disabled && (i === 0 || up.tagName === 'FIELDSET'));
        case '[inert]': return !!this.props.inert;
        case '#app': return this === app;
        case 'dialog[open]': return this.tagName === 'DIALOG' && !!this.props.open;
        default: return false;
      }
    });
  }
  closest(selector: string): El | null { return this.lineage.find(el => el.matches(selector)) ?? null; }
  querySelectorAll(selector: string): El[] { return this.descendants.filter(el => el.matches(selector)); }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
  /** 收起的 details 里的元素照样量得到尺寸，这正是要防的坑。 */
  getClientRects(): object[] { return this.isConnected && !this.lineage.some(up => up.props.hidden) ? [{}] : []; }
  checkVisibility(): boolean { return this.getClientRects().length > 0 && !this.folded; }
  compareDocumentPosition(other: El): number {
    const order = body.descendants;
    return order.indexOf(other) > order.indexOf(this) ? 4 : 2;
  }
  focus(): void { if (this.focusable) page.activeElement = this; }
  addEventListener(): void {}
  removeEventListener(): void {}
}
class DialogEl extends El {}

const body = new El('body');
let app = new El('div');
const page = {
  body, activeElement: body,
  querySelectorAll: (selector: string) => body.querySelectorAll(selector),
};
let keydown: ((e: KeyEvent) => void)[] = [];
Object.assign(globalThis, {
  document: page,
  window: {
    addEventListener: (_: string, fn: (e: KeyEvent) => void) => { keydown.push(fn); },
    removeEventListener: (_: string, fn: (e: KeyEvent) => void) => { keydown = keydown.filter(f => f !== fn); },
    matchMedia: () => ({ matches: false }),
  },
  Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
  HTMLDialogElement: DialogEl,
  getComputedStyle: (el: El) => ({
    position: el.props.fixed ? 'fixed' : 'static',
    visibility: el.lineage.some(up => up.props.invisible) ? 'hidden' : 'visible',
  }),
});

function detach(node: El): void {
  const siblings = node.parentNode?.childNodes;
  if (siblings) siblings.splice(siblings.indexOf(node), 1);
  // 焦点所在的元素被移走后，浏览器把焦点放回 body。
  if (node.contains(page.activeElement)) page.activeElement = body;
  node.parentNode = null;
}
const { render } = createRenderer<El, El>({
  createElement: tag => tag === 'dialog' ? new DialogEl(tag) : new El(tag),
  createText: () => new El('#text'),
  createComment: () => new El('#comment'),
  setText: () => {},
  setElementText: () => {},
  patchProp: (el, key, _, value) => { el.props[key] = value; },
  insert(child, parent, anchor) {
    if (child.parentNode) detach(child);
    child.parentNode = parent;
    parent.childNodes.splice(anchor ? parent.childNodes.indexOf(anchor) : parent.childNodes.length, 0, child);
  },
  remove: detach,
  parentNode: node => node.parentNode,
  nextSibling(node) {
    const siblings = node.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(node) + 1] ?? null;
  },
});

function keyEvent(key: string, shiftKey: boolean) {
  return {
    key, shiftKey, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0,
    defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
  };
}
/** 按一个键：先走页面上的监听，没人拦下的 Tab 再由浏览器移到文档里的下一个控件。 */
function press(key: string, shiftKey = false): KeyEvent {
  const e = keyEvent(key, shiftKey);
  for (const listener of [...keydown]) {
    listener(e);
    if (e.stopped) break;
  }
  if (key === 'Tab' && !e.defaultPrevented) {
    const order = body.descendants;
    const from = order.indexOf(page.activeElement);
    const stops = order.filter(el => el.focusable && el.tabIndex >= 0);
    page.activeElement = (shiftKey
      ? stops.filter(el => from < 0 || order.indexOf(el) < from).pop()
      : stops.find(el => order.indexOf(el) > from)) ?? body;
  }
  return e;
}
const focused = (): string => page.activeElement === body ? '页面空白处' : String(page.activeElement.props.id ?? page.activeElement.tagName);
const focus = (id: string): void => body.descendants.find(el => el.props.id === id)!.focus();
async function settle(): Promise<void> {
  await nextTick();
  await new Promise(resolve => setImmediate(resolve));
}

const button = (id: string, props: object = {}) => h('button', { id, ...props });
const layer = (dir: Directive, close: (() => void) | undefined, props: object, children: (VNode | null)[]) =>
  withDirectives(h('div', { fixed: true, ...props }, children), [[dir, close]]);
const panel = (close: () => void, ...children: (VNode | null)[]) =>
  layer(vBackdropClose, close, {}, [h('div', { id: '面板', role: 'dialog' }, children)]);
let roots: El[] = [];
/** 挂一棵组件树。outside 表示挂在 #app 外面，和 Teleport 到 body 的层一样。 */
async function mount(view: () => (VNode | null)[], outside = false): Promise<void> {
  const root = outside ? new El('div') : app;
  if (outside) { root.parentNode = body; body.childNodes.push(root); }
  roots.push(root);
  render(h({ render: view }), root);
  await settle();
}
/** 首页的 Esc 监听。注册得最早，和真页面一样排在指令前面。state 按内容层的 stateKey 或面板的 key 取，有值就是开着。 */
function homeEsc(state: Record<string, Ref<unknown>>, guard?: EscLayerHooks): void {
  const layerOf = (name: string, key: string, hooks?: EscLayerHooks) => state[key] ? [valueLayer<unknown>(name, state[key], null, hooks)] : [];
  const chain = [
    ...LAYER_PLUGINS.filter(p => p.esc).flatMap(p => layerOf(p.key, p.stateKey, p.guarded ? guard : undefined)),
    ...ESC_PANEL_ORDER.flatMap(key => layerOf(key, key)),
  ];
  keydown.push(e => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const owner = escOwner(overlayDepth(), stateKey => !!state[stateKey]?.value);
    if (owner === 'overlay') return;
    if (owner === 'layer') e.preventDefault();
    runEscCloseChain(chain);
  });
}

beforeEach(async () => {
  for (const root of roots) render(null, root);
  await settle();
  roots = [];
  keydown = [];
  app = new El('div');
  app.parentNode = body;
  body.childNodes = [app];
  page.activeElement = body;
});

test('剪辑器盖在录屏面板上：Tab 只在剪辑器里转，关掉后焦点回到打开它的按钮', async () => {
  const editor = ref(false);
  await mount(() => [
    button('背后的对话'),
    panel(() => {}, button('关闭面板'), button('进入剪辑器')),
    editor.value ? layer(vFocusLayer, undefined, { id: '剪辑器', role: 'dialog' }, [h('input', { id: '工程名' }), button('导出')]) : null,
  ]);
  assert.equal(focused(), '面板');
  focus('进入剪辑器');
  editor.value = true;
  await settle();
  assert.equal(focused(), '剪辑器');
  const visited = ['', '', '', ''].map(() => { press('Tab'); return focused(); });
  assert.deepEqual(visited, ['工程名', '导出', '工程名', '导出']);
  focus('工程名');
  press('Tab', true);
  assert.equal(focused(), '导出');

  editor.value = false;
  await settle();
  assert.equal(focused(), '进入剪辑器');
  press('Tab');
  assert.equal(focused(), '关闭面板');
});

test('群聊房间挂在页面外层：打开时焦点进房间，Tab 到得了输入框，不会被下面的面板拉回去', async () => {
  const room = ref(false);
  await mount(() => [panel(() => {}, button('关闭面板'), button('进入群聊'))]);
  await mount(() => [room.value ? layer(vFocusLayer, undefined, { id: '房间', role: 'dialog' }, [button('返回'), h('input', { id: '群聊消息' })]) : null], true);
  focus('进入群聊');
  room.value = true;
  await settle();
  assert.equal(focused(), '房间');
  press('Tab');
  press('Tab');
  assert.equal(focused(), '群聊消息');
  press('Tab');
  assert.equal(focused(), '返回');
  room.value = false;
  await settle();
  assert.equal(focused(), '进入群聊');
});

test('选文件夹时按 Esc 只关选择框，知识库面板和填好的内容留着；再按一次才关面板', async () => {
  const knowledge = ref(true);
  const picker = ref(false);
  homeEsc({ knowledge });
  await mount(() => [knowledge.value ? panel(() => { knowledge.value = false; }, button('浏览'),
    picker.value ? layer(vBackdropClose, () => { picker.value = false; }, {}, [h('div', { id: '选择框', role: 'dialog' }, [button('选这个文件夹')])]) : null) : null]);
  focus('浏览');
  picker.value = true;
  await settle();
  assert.equal(focused(), '选择框');
  press('Tab');
  press('Tab');
  assert.equal(focused(), '选这个文件夹', '选择框开着时，Tab 不走到下面的面板');

  press('Escape');
  await settle();
  assert.deepEqual([picker.value, knowledge.value], [false, true]);
  assert.equal(focused(), '浏览');
  press('Escape');
  await settle();
  assert.equal(knowledge.value, false);
});

for (const [name, under] of [['图片标注', 'canvasSrc'], ['内置浏览器', 'showBrowser'], ['PPT 精修', 'pptEditDoc']]) {
  test(`右侧停着${name}时打开知识库：第一下 Esc 只关知识库，第二下才轮到${name}`, async () => {
    const state: Record<string, Ref<unknown>> = { [under]: ref('没保存的内容'), knowledge: ref(true) };
    let asked = 0;
    homeEsc(state, { canClose: () => false, onCloseRequested: () => { asked++; } });
    await mount(() => [state.knowledge.value ? panel(() => { state.knowledge.value = null; }, button('添加知识')) : null]);
    press('Escape');
    await settle();
    assert.deepEqual([!!state[under].value, !!state.knowledge.value, asked], [true, false, 0]);
    press('Escape');
    // PPT 有没保存的改动，只弹确认条，不关。
    assert.deepEqual([!!state[under].value, asked], under === 'pptEditDoc' ? [true, 1] : [false, 0]);
  });
}

test('通道记录盖在知识库上面：第一下 Esc 只关通道记录，知识库还在', async () => {
  const state: Record<string, Ref<unknown>> = { showChannelRecords: ref(true), knowledge: ref(true) };
  homeEsc(state);
  await mount(() => [state.knowledge.value ? panel(() => { state.knowledge.value = null; }, button('添加知识')) : null]);
  press('Escape');
  await settle();
  assert.deepEqual([!!state.showChannelRecords.value, !!state.knowledge.value], [false, true]);
  press('Escape');
  assert.equal(!!state.knowledge.value, false);
});

test('放映 PPT 时按 Esc 只退出放映，编辑面板留着', async () => {
  const state: Record<string, Ref<unknown>> = { pptEditDoc: ref('稿子') };
  const present = ref(true);
  homeEsc(state);
  await mount(() => [present.value ? layer(vFocusLayer, () => { present.value = false; }, { id: '放映', role: 'dialog' }, [button('退出放映')]) : null]);
  press('Escape');
  await settle();
  assert.deepEqual([present.value, !!state.pptEditDoc.value], [false, true]);
  press('Escape');
  assert.equal(!!state.pptEditDoc.value, false);
});

test('只管焦点的层不抢 Esc：剪辑器开着时按 Esc，仍由下面的面板处理', async () => {
  let closed = 0;
  await mount(() => [
    panel(() => { closed++; }, button('关闭面板')),
    layer(vFocusLayer, undefined, { id: '剪辑器', role: 'dialog' }, [button('导出')]),
  ]);
  assert.equal(overlayDepth(), 1);
  assert.ok(press('Escape').defaultPrevented);
  assert.equal(closed, 1);
});

test('带回调的焦点层自己接住 Esc：编辑表单开着时，下面的面板不会被关掉', async () => {
  const calls: string[] = [];
  await mount(() => [panel(() => { calls.push('面板'); }, button('新建技能'),
    layer(vFocusLayer, () => { calls.push('表单'); }, { id: '表单', role: 'dialog' }, [button('保存')]))]);
  assert.equal(overlayDepth(), 2);
  press('Escape');
  assert.deepEqual(calls, ['表单']);
});

test('别处已经用掉的 Esc 不再关面板', async () => {
  let closed = 0;
  keydown.push(e => { if (e.key === 'Escape') e.preventDefault(); });
  await mount(() => [panel(() => { closed++; }, button('看大图'))]);
  press('Escape');
  assert.equal(closed, 0);
});

test('倒数结束时「开始录制」已经换成别的按钮：焦点落到录屏面板，不留在页面空白处', async () => {
  const stage = ref<'准备' | '倒数' | '录制中'>('准备');
  await mount(() => [
    panel(() => {}, button('关闭面板'), stage.value === '录制中' ? null : button('开始录制')),
    stage.value === '倒数' ? layer(vFocusLayer, undefined, { id: '倒数', role: 'dialog' }, [button('取消')]) : null,
  ]);
  focus('开始录制');
  stage.value = '倒数';
  await settle();
  assert.equal(focused(), '倒数');
  stage.value = '录制中';
  await settle();
  assert.equal(focused(), '面板');
});

test('收起的 details、停用、隐藏和 inert 的控件都不算：Shift+Tab 不卡住，Tab 不跑出弹窗', async () => {
  const open = ref(false);
  await mount(() => [
    panel(() => {}, button('关闭面板'),
      button('没显示', { hidden: true }), button('看不见', { invisible: true }),
      h('div', { inert: true }, [button('点不动')]),
      h('details', { open: open.value }, [h('summary', { id: '管理员设置' }), h('input', { id: '白名单' }), button('保存白名单')]),
      h('fieldset', { disabled: true }, [button('整组停用')])),
    button('背后的按钮'),
  ]);
  focus('关闭面板');
  press('Tab', true);
  assert.equal(focused(), '管理员设置');
  press('Tab');
  assert.equal(focused(), '关闭面板');

  open.value = true;
  await settle();
  press('Tab', true);
  assert.equal(focused(), '保存白名单');
});

test('点过弹窗末尾的空白处再按 Tab，回到第一个控件，不跑到背后的页面', async () => {
  await mount(() => [
    panel(() => {}, h('div', { id: '开头的说明', tabindex: -1 }), button('关闭面板'), h('div', { id: '末尾的说明', tabindex: -1 })),
    button('背后的按钮'),
  ]);
  focus('开头的说明');
  press('Tab');
  assert.equal(focused(), '关闭面板');
  focus('末尾的说明');
  press('Tab');
  assert.equal(focused(), '关闭面板');
});

test('嵌在面板里的组件不算弹层：外层照常圈住 Tab、按 Esc 关闭', async () => {
  let closed = 0;
  await mount(() => [
    panel(() => { closed++; }, button('关闭面板'), layer(vBackdropClose, () => {}, { fixed: false }, [button('试听')])),
    button('背后的按钮'),
  ]);
  assert.equal(overlayDepth(), 1);
  focus('试听');
  press('Tab');
  assert.equal(focused(), '关闭面板');
  press('Escape');
  assert.equal(closed, 1);
});

test('上面开着原生弹窗时不接管 Tab', async () => {
  await mount(() => [
    panel(() => {}, button('关闭面板')),
    h('dialog', { open: true }, [button('批量导入'), button('取消导入')]),
  ]);
  page.activeElement = body;
  assert.equal(press('Tab').defaultPrevented, false);
  assert.equal(focused(), '批量导入');
});
