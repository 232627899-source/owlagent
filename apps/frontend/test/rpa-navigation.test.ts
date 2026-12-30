import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSSRApp, h, inject } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createPinia } from 'pinia';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import type { RpaBuilderCtx, RpaFlowListCtx, RpaTopBarCtx } from '../src/components/rpa/ctx';

// 运行真实面板的 setup，通过给子组件的接口操作它。只替换渲染树和网络，不启动浏览器或监听端口。
test('RPA 编排器的延迟响应不能覆盖当前流程或草稿', async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'rpa-navigation-'));
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), plugins: [vue()], cacheDir,
    configFile: false, envDir: false, optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  });
  t.after(async () => {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  });
  let accept = true;
  let prompts = 0;
  for (const [key, value] of Object.entries({
    window: { confirm() { prompts++; return accept; } },
    localStorage: { getItem: () => null, setItem: () => {} },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const Panel = (await server.ssrLoadModule('/src/components/RpaPanel.vue')).default;
  const keys = await server.ssrLoadModule('/src/components/rpa/ctx.ts') as typeof import('../src/components/rpa/ctx');
  let builder!: RpaBuilderCtx;
  let list!: RpaFlowListCtx;
  let top!: RpaTopBarCtx;
  const Probe = {
    setup() {
      builder = inject(keys.RPA_BUILDER_CTX)!;
      list = inject(keys.RPA_FLOW_LIST_CTX)!;
      top = inject(keys.RPA_TOP_BAR_CTX)!;
      return () => null;
    },
  };
  const flows = ['A', 'B', 'C', 'D'].map((id, i, names) => ({
    id, name: id, version: 1, status: 'draft', risk_level: 'low', updated_at: 1,
    steps: [{ id: id + '-1', kind: 'subprocess.call', risk: 'low', params: { flow: names[(i + 1) % names.length] } }],
  }));
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
  const pending = new Map<string, Promise<Response>>();
  function hold(id: string) {
    let release!: (r: Response) => void;
    pending.set(id, new Promise<Response>(resolve => { release = resolve; }));
    return (data: unknown = { flow: flows.find(f => f.id === id) }, status = 200) => {
      assert.equal(pending.has(id), false, '应已发出读取请求 ' + id);
      release(json(data, status));
    };
  }
  let moduleLoads = 0;
  let onModules: (() => void) | undefined;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    const id = path.split('/').at(-1)!;
    const response = pending.get(id);
    pending.delete(id);
    if (id === 'modules') {
      moduleLoads++;
      onModules?.();
    }
    return response || (id === 'modules' ? json({ groups: [] }) : json({ flow: flows.find(f => f.id === id) }));
  });
  const jump = () => builder.viewSubflow(builder.builderSteps.value[0]);
  const check = (id: string, trail = '') => {
    assert.equal(top.builderOpen.value, true);
    assert.equal(builder.builderEditId.value, id);
    assert.equal(builder.builderSteps.value[0].id, id + '-1');
    assert.equal(builder.builderTrail.value.map(f => f.id).join(''), trail);
  };
  t.beforeEach(async () => {
    pending.clear();
    moduleLoads = prompts = 0;
    accept = true;
    onModules = undefined;
    await renderToString(createSSRApp({ ...Panel, ssrRender: undefined, render: () => h(Probe) }).use(createPinia()));
    top.flows.value = flows;
  });

  await t.test('先点 A 再点 B，旧请求最后到也不能把 B 换掉', async () => {
    const release = hold('A');
    const first = list.editFlow(flows[0]);
    await list.editFlow(flows[1]);
    release();
    await first;
    check('B');
    assert.equal(moduleLoads, 1);
  });

  await t.test('多级面包屑逐级截取，收起后迟到的上层不再重开', async () => {
    await list.editFlow(flows[1]);
    await jump();
    await jump();
    check('D', 'BC');
    await builder.jumpTrail(1);
    check('C', 'B');
    const release = hold('B');
    const back = builder.jumpTrail(0);
    assert.equal(builder.closeBuilder(), true);
    release();
    await back;
    assert.equal(top.builderOpen.value, false);
    assert.deepEqual(builder.builderTrail.value, []);
  });

  await t.test('回退失败、空响应或返回了别的流程时保留变量和未保存确认', async () => {
    await list.editFlow(flows[0]);
    await jump();
    builder.addVarTyped();
    builder.builderVars.value[0].name = '保留';
    for (const reply of [json({ error: '读取失败' }, 500), json({}), json({ flow: flows[2] })]) {
      pending.set('A', Promise.resolve(reply));
      await builder.jumpTrail(0);
      check('B', 'A');
      assert.ok(builder.builderErr.value);
      assert.equal(builder.builderVars.value[0].name, '保留');
      accept = false;
      assert.equal(builder.closeBuilder(), false);
      accept = true;
    }
    assert.equal(prompts, 6);
  });

  await t.test('用户已同意切换，但响应到达前又改动了表单', async () => {
    await list.editFlow(flows[0]);
    await jump();
    builder.addVarTyped();
    const release = hold('C');
    const next = jump();
    assert.equal(prompts, 1);
    builder.builderName.value = '刚改的名字';
    builder.builderSteps.value[0].values.flow = 'D';
    release();
    await next;
    check('B', 'A');
    assert.equal(builder.builderName.value, '刚改的名字');
    assert.equal(builder.builderSteps.value[0].values.flow, 'D');
    assert.ok(builder.builderErr.value);
  });

  await t.test('模块目录仍在加载时切换目标，只加载一次并展示最后一次选择的步骤', async () => {
    const requested = new Promise<void>(resolve => { onModules = resolve; });
    const release = hold('modules');
    const first = list.editFlow(flows[0]);
    await requested;
    const second = list.editFlow(flows[1]);
    release({ groups: [] });
    await Promise.all([first, second]);
    check('B');
    assert.equal(moduleLoads, 1);
  });

  await t.test('只改名称也保护草稿，取消跳转和关闭不会清除输入', async () => {
    await list.editFlow(flows[0]);
    builder.builderName.value = '未保存的名称';
    accept = false;
    await jump();
    top.emit('close');
    assert.equal(prompts, 2);
    check('A');
    assert.equal(builder.builderName.value, '未保存的名称');
  });
});
