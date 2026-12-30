// 局域网 http 地址下没有剪贴板接口，复制要靠临时输入框。设置这类弹窗用 showModal() 打开后，
// 外面的内容都选不中，输入框得放在弹窗里。页面是假的：只认元素挂在哪、选得中选不中、焦点在谁身上。
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { copyText } from '../src/utils/clipboard';
import { copyImageAsPng, copyMessageRich } from '../src/utils/msgcopy';

class Box {
  children: Field[] = [];
  appendChild(field: Field): void { field.parent = this; this.children.push(field); }
}
class Field {
  parent?: Box;
  value = '';
  innerHTML = '';
  style: Record<string, string> = {};
  get innerText(): string { return this.innerHTML.replace(/<[^>]*>/g, ''); }
  /** 开着模态弹窗时，只有最上面那个弹窗里的内容选得中。 */
  select(): void {
    if (modals.length && this.parent !== modals.at(-1)) return;
    selected = this.value;
    page.activeElement = this;
  }
  remove(): void {
    const siblings = this.parent?.children ?? [];
    if (siblings.includes(this)) siblings.splice(siblings.indexOf(this), 1);
    if (page.activeElement === this) page.activeElement = page.body;
  }
}
const button = { focus(): void { page.activeElement = button; } };
let modals: Box[] = [];
let selected = '';
let copied = '';
let refuse: (() => boolean) | undefined;
const page = {
  body: new Box(),
  activeElement: button as object,
  createElement: () => new Field(),
  querySelectorAll: (selector: string) => selector === 'dialog:modal' ? modals : [],
  execCommand(): boolean {
    if (refuse) return refuse();
    if (!selected) return false;
    copied = selected;
    return true;
  },
};
function setClipboard(clipboard?: { writeText(text: string): Promise<void>; write?(items: Item[]): Promise<void> }): void {
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true });
}
Object.assign(globalThis, { document: page });

type Parts = Record<string, Blob | PromiseLike<Blob>>;
class Item { constructor(readonly parts: Parts) {} }
let clicking = false;
/** 能放图文的剪贴板，返回里面现在的内容。Safari 只准在点击的当下写；老浏览器只收做好的内容。 */
function richClipboard(kind: 'Safari' | '新浏览器' | '老浏览器'): { now: Record<string, string> } {
  const board: { now: Record<string, string> } = { now: {} };
  const allow = () => { if (kind === 'Safari' && !clicking) throw new Error('不是点击的当下'); };
  setClipboard({
    writeText: async text => { allow(); board.now = { 'text/plain': text }; },
    write: async ([item]) => {
      allow();
      const now: Record<string, string> = {};
      for (const [type, part] of Object.entries(item.parts)) now[type] = await (await part).text();
      board.now = now;
    },
  });
  const ClipboardItem = kind !== '老浏览器' ? Item : class extends Item {
    constructor(parts: Parts) {
      if (Object.values(parts).some(part => !(part instanceof Blob))) throw new TypeError('只收 Blob');
      super(parts);
    }
  };
  Object.assign(globalThis, { ClipboardItem }, kind === 'Safari' ? { GestureEvent: class {} } : {});
  return board;
}
/** 点一下按钮：函数第一次等待之前的部分，才算在点击的当下。 */
function click<T>(action: () => Promise<T>): Promise<T> {
  clicking = true;
  try { return action(); } finally { clicking = false; }
}
const picture = 'data:image/png;base64,AA==';
const pictureReply = (ok: boolean) => async () => ok
  ? new Response('图', { headers: { 'Content-Type': 'image/png' } })
  : new Response(null, { status: 404 });

beforeEach(() => {
  Reflect.deleteProperty(globalThis, 'ClipboardItem');
  Reflect.deleteProperty(globalThis, 'GestureEvent');
  page.body = new Box();
  page.activeElement = button;
  modals = [];
  selected = copied = '';
  refuse = undefined;
  setClipboard();
});
/** 临时输入框要收走，焦点要回到刚才点的按钮。 */
function assertClean(): void {
  assert.deepEqual([page.body, ...modals].flatMap(box => box.children), []);
  assert.equal(page.activeElement, button);
}

test('没有弹窗时，在页面上复制', async () => {
  assert.equal(await copyText('sudo owlagentctl upgrade'), true);
  assert.equal(copied, 'sudo owlagentctl upgrade');
  assertClean();
});

test('设置弹窗开着时也能复制；叠着两个弹窗时用最上面那个', async () => {
  for (const count of [1, 2]) {
    modals = Array.from({ length: count }, () => new Box());
    selected = copied = '';
    assert.equal(await copyText('升级命令' + count), true);
    assert.equal(copied, '升级命令' + count);
    assertClean();
  }
});

test('浏览器不让复制就如实返回失败，页面上不留东西', async () => {
  for (const answer of [() => false, () => { throw new Error('不允许'); }]) {
    refuse = answer;
    assert.equal(await copyText('命令'), false);
    assertClean();
  }
});

test('有剪贴板接口就直接用；接口拒绝时再换临时输入框', async () => {
  const written: string[] = [];
  setClipboard({ writeText: async text => { written.push(text); } });
  assert.equal(await copyText('甲'), true);
  assert.deepEqual([written, copied], [['甲'], '']);
  setClipboard({ writeText: async () => { throw new Error('没有权限'); } });
  assert.equal(await copyText('乙'), true);
  assert.equal(copied, '乙');
  assertClean();
});

test('复制整条回复走同一个办法，局域网 http 下也复制得到', async () => {
  assert.equal(await copyMessageRich('**你好**，世界'), true);
  assert.equal(copied, '你好，世界');
  assertClean();
  refuse = () => false;
  assert.equal(await copyMessageRich('你好'), false);
});

test('图片还没转好就先交给剪贴板，Safari 和 Mac 窗口也复制得了图文；老浏览器等转好再写', async (t) => {
  t.mock.method(globalThis, 'fetch', pictureReply(true));
  for (const kind of ['Safari', '新浏览器', '老浏览器'] as const) {
    const board = richClipboard(kind);
    await click(() => copyImageAsPng(picture));
    assert.deepEqual({ ...board.now }, { 'image/png': '图' }, kind); // 拷一份再比：直接比会让类型收窄，下面取不了别的键
    assert.equal(await click(() => copyMessageRich('**你好**', [picture])), true);
    assert.deepEqual(Object.keys(board.now).sort(), ['image/png', 'text/html', 'text/plain'], kind);
    assert.equal(board.now['text/plain'], '你好');
    assert.ok(board.now['text/html'].includes(picture), '粘到文档里图也在');
    Reflect.deleteProperty(globalThis, 'GestureEvent');
  }
});

test('图片转不成：单独复制图片时说清原因，复制整条回复时文字照样进剪贴板', async (t) => {
  t.mock.method(globalThis, 'fetch', pictureReply(false));
  for (const kind of ['Safari', '新浏览器', '老浏览器'] as const) {
    const board = richClipboard(kind);
    await assert.rejects(click(() => copyImageAsPng(picture)), /图片读取或转换失败/, kind);
    assert.equal(await click(() => copyMessageRich('**你好**', [picture])), true, kind);
    assert.equal(board.now['text/plain'], '你好', kind);
    assert.ok(!('image/png' in board.now));
    Reflect.deleteProperty(globalThis, 'GestureEvent');
  }
});

test('剪贴板什么都不让写时，如实返回失败', async (t) => {
  t.mock.method(globalThis, 'fetch', pictureReply(true));
  richClipboard('Safari');
  refuse = () => false;
  assert.equal(await copyMessageRich('你好', [picture]), false);
});
