import assert from 'node:assert/strict';
import { createRenderer, nextTick } from 'vue';
import { registerHooks } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { compileScript, parse } from 'vue/compiler-sfc';

/** 仅在导入组件时安装 Vue 加载器。真实模板、事件和 setup 一起编译，测试可点名替换无关的子组件。 */
export async function loadVueSfc<T>(load: () => Promise<{ default: T }>, stubs: Iterable<string> = []): Promise<T> {
  const skipped = new Set(stubs);
  const hooks = registerHooks({
    load(url, context, next) {
      if (!url.endsWith('.vue')) return next(url, context);
      const filename = fileURLToPath(url);
      const id = basename(filename);
      if (skipped.has(id)) return { format: 'module', shortCircuit: true, source: 'export default () => null' };
      // 交给 Node 的原生加载链取文本，避免 tsx 把尚未编译的 Vue 模板当成 JavaScript。
      const { source } = next(url, { ...context, format: 'text' });
      if (source == null) throw new Error('组件加载失败 ' + id);
      const sfc = typeof source === 'string' ? source : new TextDecoder().decode(source);
      const { descriptor, errors } = parse(sfc, { filename });
      if (errors.length) throw errors[0];
      const script = compileScript(descriptor, { id, inlineTemplate: true });
      const { code } = transformSync(script.content, { loader: 'ts', format: 'esm', sourcefile: filename });
      return { format: 'module', shortCircuit: true, source: code };
    },
  });
  try {
    return (await load()).default;
  } finally {
    hooks.deregister();
  }
}

// 内存宿主让组件测试共用同一套挂载、节点查询与事件冒泡逻辑。
type Match = string | ((el: El) => boolean);
export class El {
  children: El[] = [];
  parent: El | null = null;
  props: Record<string, unknown> = {};
  style: Record<string, string> = { display: '' };
  constructor(public tag: string, public value = '') {}
  get text(): string { return this.value + this.children.map(c => c.text).join(''); }
  has(cls: string) { return String(this.props.class || '').split(/\s+/).includes(cls); }
  find(match: Match): El[] {
    const hit = typeof match === 'string' ? this.has(match) : match(this);
    return [...(hit ? [this] : []), ...this.children.flatMap(c => c.find(match))];
  }
  get links(): El[] { return this.find(el => el.tag === 'a'); }
  one(match: Match) {
    const all = this.find(match);
    assert.equal(all.length, 1, '应当只有一个匹配的渲染节点，当前内容为 ' + this.text);
    return all[0];
  }
  // 只派发点击。无布局的宿主没有需要滚入视口的祖先。
  closest() { return null; }
  async click() {
    if (this.tag !== 'a') {
      assert.equal(this.tag, 'button');
      assert.equal(typeof this.props.onClick, 'function');
    }
    const event = new Event('click', { cancelable: true, bubbles: true });
    Object.defineProperty(event, 'target', { value: this });
    for (let el: El | null = this; el && !event.cancelBubble; el = el.parent) {
      Object.defineProperty(event, 'currentTarget', { configurable: true, value: el });
      if (typeof el.props.onClick === 'function') el.props.onClick(event);
    }
    await nextTick();
    return event;
  }
}

function remove(el: El) {
  if (!el.parent) return;
  const i = el.parent.children.indexOf(el);
  if (i !== -1) el.parent.children.splice(i, 1);
  el.parent = null;
}
export const { render, createApp } = createRenderer<El, El>({
  createElement: tag => new El(tag), createComment: () => new El('#comment'), createText: s => new El('#text', s),
  setText: (el, s) => { el.value = s; },
  setElementText(el, s) { el.children = []; el.value = s; },
  patchProp(el, key, _, next) { el.props[key] = next; },
  insert(el, parent, anchor) {
    remove(el);
    el.parent = parent;
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, el);
  },
  remove, parentNode: el => el.parent,
  nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
});
export const settle = async () => { await new Promise<void>(resolve => setImmediate(resolve)); await nextTick(); };
