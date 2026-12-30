// C25-B 代登切换竞态用例（2026-09-06）——本项目此前 auth store 与 utils/impersonation.ts 两个文件零测试。
//
// 为什么这几条断言值钱：两次「代登」几乎同时点（或代登 A 在途时点了代登 B），两条
// POST /api/admin/impersonate **都带管理员令牌**发出（此刻前端还没切令牌），后端 denyNesting 只看请求里的
// impersonatedBy → 两条都合法、都签发代登令牌。回来跑两遍 beginImpersonation：
//   第一遍 priorToken = 管理员令牌、token = impA；第二遍 priorToken = this.token = **impA**、token = impB。
// → 管理员令牌被永久覆盖（连 localStorage 里的 owlagent.priorToken 一起），此后「退出代登」只退回另一个
//   普通用户身份，管理员再也回不去、必须重新登录。修法＝在 store 里让 priorToken 的暂存**幂等**。
//
// 跑法：node scripts/run-frontend-tests.mjs apps/frontend/test/impersonation.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';

// ── 最小浏览器桩：必须在 useAuthStore() 之前装好 ────────────────────────────────
// auth store 的 state() 里直接读 localStorage（token / priorToken 的持久化真源），Node 下没有这个全局。
// 用 Map 做真存储（不是空壳）——「两个 key 有没有被清干净」正是本卡要钉的东西之一。
const mem = new Map<string, string>();
const localStorageStub = {
  getItem: (k: string): string | null => (mem.has(k) ? mem.get(k)! : null),
  setItem: (k: string, v: string): void => void mem.set(k, String(v)),
  removeItem: (k: string): void => void mem.delete(k),
  clear: (): void => mem.clear(),
  key: (i: number): string | null => [...mem.keys()][i] ?? null,
  get length(): number {
    return mem.size;
  },
};
(globalThis as unknown as { localStorage: typeof localStorageStub }).localStorage = localStorageStub;
// impersonation.ts 的兜底分支会调 location.reload()；不装桩那条分支一跑就 ReferenceError。
let reloadCount = 0;
(globalThis as unknown as { location: { reload: () => void; href: string } }).location = {
  reload: () => void reloadCount++,
  href: 'http://localhost/',
};

const { createPinia, setActivePinia } = await import('pinia');
const { useAuthStore } = await import('../src/stores/auth');
const { exitImpersonationFully } = await import('../src/utils/impersonation');
const { switchUser, PENDING_OPEN_CONV_KEY } = await import('../src/utils/switchUser');

const TOKEN_KEY = 'owlagent.token';
const PRIOR_KEY = 'owlagent.priorToken';

const ADMIN_TOKEN = 'tok-admin-real';
const IMP_A = 'tok-imp-alice';
const IMP_B = 'tok-imp-bob';

type AuthUser = { username: string; role: 'admin' | 'user'; profileDir: string; permissions: Record<string, boolean> };
const admin: AuthUser = { username: 'admin', role: 'admin', profileDir: 'default', permissions: {} };
const alice: AuthUser = { username: 'alice', role: 'user', profileDir: 'u-alice-1234abcd', permissions: {} };
const bob: AuthUser = { username: 'bob', role: 'user', profileDir: 'u-bob-5678efab', permissions: {} };

/** 每条用例一份干净的 pinia + 干净的 localStorage，并以「管理员已登录」为起点。 */
function freshAdminStore() {
  mem.clear();
  mem.set(TOKEN_KEY, ADMIN_TOKEN);
  setActivePinia(createPinia());
  const auth = useAuthStore();
  auth.applyMe(admin);
  return auth;
}

function switchFixture(mock: typeof fetch) {
  const auth = freshAdminStore();
  const routes: string[] = [];
  const router = { push: async (path: unknown) => { routes.push(String(path)); } };
  const oldFetch = globalThis.fetch;
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const session = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key),
  } });
  globalThis.fetch = mock;
  return { auth, router, routes, session, restore: () => {
    globalThis.fetch = oldFetch;
    if (oldStorage) Object.defineProperty(globalThis, 'sessionStorage', oldStorage);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  } };
}

test('切换用户时，普通用户和代登用户都不能请求另一个账号', async t => {
  let requests = 0;
  const { auth, router, restore } = switchFixture(async () => { requests++; return Response.json({}); });
  t.after(restore);
  auth.setSession('ordinary', alice);
  await assert.rejects(switchUser(auth, router, bob.username), /管理员账号/);
  auth.setSession(ADMIN_TOKEN, admin);
  auth.beginImpersonation(IMP_A, alice, admin.username);
  await assert.rejects(switchUser(auth, router, bob.username), /管理员账号/);
  assert.equal(requests, 0);
  assert.equal(auth.priorToken, ADMIN_TOKEN);
});

test('切换响应中账号、凭据或权限不符合请求时保留原身份', async t => {
  const invalid = [
    { token: IMP_B, target: bob }, { token: ADMIN_TOKEN, target: alice },
    { token: ' ', target: alice }, { token: 1, target: alice },
    { token: IMP_A, target: { ...alice, disabled: true } },
    { token: IMP_A, target: { ...alice, permissions: [] } },
  ];
  const { auth, router, restore } = switchFixture(async () => Response.json({ ok: true, ...invalid.shift() }));
  t.after(restore);
  while (invalid.length) {
    await assert.rejects(switchUser(auth, router, alice.username), /保留当前登录/);
    assert.equal(auth.switchingTo, '');
    assert.equal(auth.token, ADMIN_TOKEN);
    assert.equal(auth.priorToken, '');
    assert.equal(auth.identityEpoch, 0);
  }
});

test('两个入口同时切换只发一个请求。切换途中重新登录时丢弃迟到的响应', async t => {
  let requests = 0;
  const { auth, router, restore } = switchFixture(async () => {
    requests++;
    return Response.json({ ok: true, token: IMP_A, target: alice });
  });
  t.after(restore);
  const first = switchUser(auth, router, alice.username);
  const second = switchUser(auth, router, bob.username);
  auth.setSession('new-session', bob);
  await Promise.all([assert.rejects(second, /正在切换/), assert.rejects(first, /登录账号已变化/)]);
  assert.equal(requests, 1);
  assert.equal(auth.token, 'new-session');
  assert.equal(auth.switchingTo, '');
  assert.equal(auth.user?.username, bob.username);
});

test('首次配置优先于打开项目会话，防止跨账号续接', async t => {
  const { auth, router, routes, session, restore } = switchFixture(async input =>
    Response.json(String(input).includes('/api/models/state') ? { hasModel: true, needsOnboarding: true }
      : { ok: true, token: IMP_A, target: alice }));
  t.after(restore);
  await switchUser(auth, router, alice.username, 'existing-conversation');
  assert.deepEqual(routes, ['/setup']);
  assert.equal(session.has(PENDING_OPEN_CONV_KEY), false);
  assert.equal(auth.identityEpoch, 1);
});

test('配置探测慢时仍能返回管理员。迟到的向导结果不会影响当前账号', async t => {
  let started!: () => void;
  let finish!: (result: Response) => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const state = new Promise<Response>(resolve => { finish = resolve; });
  const { auth, router, routes, session, restore } = switchFixture(async input => {
    if (String(input).includes('/api/models/state')) { started(); return state; }
    return Response.json({ ok: true, token: IMP_A, target: alice });
  });
  t.after(restore);
  session.set(PENDING_OPEN_CONV_KEY, 'old-conversation');
  const work = switchUser(auth, router, alice.username);
  await Promise.race([ready, work]);
  assert.equal(auth.token, IMP_A);
  assert.equal(auth.switchingTo, '');
  assert.equal(session.has(PENDING_OPEN_CONV_KEY), false);
  auth.endImpersonation();
  auth.applyMe(admin);
  auth.bumpIdentityEpoch();
  finish(Response.json({ hasModel: false }));
  await work;
  assert.deepEqual(routes, []);
  assert.equal(auth.token, ADMIN_TOKEN);
});

test('代登①单次进入：暂存管理员令牌 → 切代登令牌与目标身份，两个 localStorage 键都对', () => {
  const auth = freshAdminStore();
  assert.equal(auth.token, ADMIN_TOKEN, '起点：当前令牌＝管理员令牌（state 从 localStorage 读出来的）');
  auth.beginImpersonation(IMP_A, alice, 'admin');
  assert.equal(auth.priorToken, ADMIN_TOKEN, 'priorToken 暂存真实管理员令牌');
  assert.equal(auth.token, IMP_A, '当前令牌切成代登令牌');
  assert.equal(auth.user?.username, 'alice', '当前身份切成目标用户');
  assert.equal(auth.impersonatedBy, 'admin', '记住是谁发起的代登');
  assert.equal(auth.isImpersonating, true, 'isImpersonating 为真（前端据此渲染退出入口）');
  assert.equal(mem.get(PRIOR_KEY), ADMIN_TOKEN, '管理员令牌持久化（刷新后仍退得出代登——这份持久化一个字都不许省）');
  assert.equal(mem.get(TOKEN_KEY), IMP_A, '当前令牌持久化成代登令牌');
});

test('代登②竞态·连续两次进入（本卡核心）：priorToken 仍是管理员令牌，绝不被第一枚代登令牌盖掉', () => {
  const auth = freshAdminStore();
  // 真机场景：管理员在「用户管理」点了代登 alice，请求还在途时又在「用户分析」点了跨账号续接 bob。
  // 两条请求都带管理员令牌发出、后端都返回 200，于是 beginImpersonation 被连着调用两遍。
  auth.beginImpersonation(IMP_A, alice, 'admin');
  auth.beginImpersonation(IMP_B, bob, 'admin');
  assert.equal(auth.priorToken, ADMIN_TOKEN, '★管理员令牌绝不被 impA 覆盖（修前这里是 tok-imp-alice ＝管理员回不去了）');
  assert.equal(mem.get(PRIOR_KEY), ADMIN_TOKEN, '★localStorage 里的管理员令牌同样没被覆盖（刷新页面也救得回来）');
  assert.equal(auth.token, IMP_B, '当前令牌照旧切到最后一次代登的目标（换目标的能力一分没减）');
  assert.equal(auth.user?.username, 'bob', '当前身份照旧是最后一次代登的目标');
  // 退出后必须真回到管理员，而不是回到 alice
  auth.endImpersonation();
  assert.equal(auth.token, ADMIN_TOKEN, '退出代登回到真实管理员令牌（修前会停在 impA ＝另一个普通用户身份）');
  assert.equal(mem.get(TOKEN_KEY), ADMIN_TOKEN, '持久化的当前令牌也回到管理员');
});

test('代登③竞态·进出各两轮：begin→end→begin→end 后回到管理员，两个键都清干净', () => {
  const auth = freshAdminStore();
  auth.beginImpersonation(IMP_A, alice, 'admin');
  auth.endImpersonation();
  assert.equal(auth.token, ADMIN_TOKEN, '第一轮退出：回到管理员');
  assert.equal(auth.priorToken, '', '第一轮退出：暂存清空');
  // 第二轮必须还能正常暂存（幂等保护只挡「代登态里再写」，绝不把首次暂存也挡掉——那才是弱化）
  auth.beginImpersonation(IMP_B, bob, 'admin');
  assert.equal(auth.priorToken, ADMIN_TOKEN, '第二轮进入：照常暂存管理员令牌（幂等不等于只准代登一次）');
  auth.endImpersonation();
  assert.equal(auth.token, ADMIN_TOKEN, '第二轮退出：仍回到管理员');
  assert.equal(auth.priorToken, '', '第二轮退出：暂存清空');
  assert.equal(auth.impersonatedBy, '', '代登态清空');
  assert.equal(mem.has(PRIOR_KEY), false, 'localStorage 的 priorToken 键被删干净（不留残渣串台）');
  assert.equal(mem.get(TOKEN_KEY), ADMIN_TOKEN, 'localStorage 的当前令牌回到管理员');
});

test('代登④endImpersonation 连调两次：不抛、不把令牌清空（重复点退出不会把人踢下线）', () => {
  const auth = freshAdminStore();
  auth.beginImpersonation(IMP_A, alice, 'admin');
  auth.endImpersonation();
  assert.doesNotThrow(() => auth.endImpersonation(), '第二次退出不抛');
  assert.equal(auth.token, ADMIN_TOKEN, '第二次退出后令牌仍是管理员令牌（绝不被清成空串＝掉线）');
  assert.equal(mem.get(TOKEN_KEY), ADMIN_TOKEN, '持久化令牌同样没被清');
});

test('代登⑤setSession 在代登态被调用：暂存与代登态一并清干净（重新登录绝不串台）', () => {
  const auth = freshAdminStore();
  auth.beginImpersonation(IMP_A, alice, 'admin');
  auth.setSession('tok-fresh-login', admin);
  assert.equal(auth.token, 'tok-fresh-login', '新会话令牌生效');
  assert.equal(auth.priorToken, '', '残留的代登暂存被清');
  assert.equal(auth.impersonatedBy, '', '代登态被清');
  assert.equal(mem.has(PRIOR_KEY), false, 'localStorage 的暂存键被删');
});

test('代登⑥clear（退出登录）：两个键一起删，绝不留下能被下一个人捡到的管理员令牌', () => {
  const auth = freshAdminStore();
  auth.beginImpersonation(IMP_A, alice, 'admin');
  auth.clear();
  assert.equal(auth.token, '', '令牌清空');
  assert.equal(auth.priorToken, '', '暂存清空');
  assert.equal(mem.has(TOKEN_KEY), false, 'localStorage 当前令牌键被删');
  assert.equal(mem.has(PRIOR_KEY), false, 'localStorage 暂存键被删（残留＝下一个登录的人能捡到管理员令牌）');
});

test('代登⑦exitImpersonationFully 幂等：连调两次只发一次 exit 请求，且令牌稳稳停在管理员', async () => {
  const auth = freshAdminStore();
  auth.beginImpersonation(IMP_A, alice, 'admin');
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
    calls.push(url);
    const body = url.includes('/api/auth/me')
      ? JSON.stringify({ user: admin })
      : JSON.stringify({ ok: true });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  try {
    const ok1 = await exitImpersonationFully(auth);
    assert.equal(ok1, true, '第一次退出成功');
    assert.equal(auth.token, ADMIN_TOKEN, '令牌切回管理员');
    assert.equal(auth.isImpersonating, false, '已不在代登态');
    const exitCalls1 = calls.filter((u) => u.includes('/api/admin/impersonate/exit')).length;
    assert.equal(exitCalls1, 1, '第一次退出只发了一条 exit');

    // 第二次（比如用户手快点了两下退出）：后端会 400「当前不在代登态」，前端不许因此把令牌搞乱
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown) => {
      const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
      calls.push(url);
      if (url.includes('/api/admin/impersonate/exit')) {
        return new Response(JSON.stringify({ error: '当前不在代登态' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ user: admin }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    const ok2 = await exitImpersonationFully(auth);
    assert.equal(ok2, false, '第二次退出如实返回 false（后端说不在代登态），由调用方提示重试');
    assert.equal(auth.token, ADMIN_TOKEN, '★第二次失败绝不动令牌：管理员身份稳稳的，不会被踢成空令牌');
    assert.equal(reloadCount, 0, '正常路径不触发整页刷新兜底');
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = realFetch;
  }
});

// ── 代登确认条的按钮口径（2026-09-06 返工）───────────────────────────────────────
// 复核实测：代登在途期间「取消」按钮也被禁用，网络慢时（api/client.ts 默认 120s 超时）管理员要对着一个
// 既点不了确认、也点不掉的确认条干等两分钟——去重竞态是对的，把「取消」一起锁掉是顺手削掉的一点可用性。
// 这里不是 grep 源码：用 SFC 编译器把模板真解析成 AST，再按「点击处理器是什么」找到那两个按钮、看它们的 disabled 绑定。
// （本仓库没装组件挂载测试的依赖，AST 断言是不引新依赖的前提下能拿到的最强口径；行为侧由上面七条 store 用例覆盖。）
const { parse: parseSfc } = await import('@vue/compiler-sfc');
const fsMod = await import('node:fs');
const pathMod = await import('node:path');
const urlMod = await import('node:url');

interface TplNode { type: number; tag?: string; props?: Array<Record<string, unknown>>; children?: TplNode[] }
const flatten = (n: TplNode | undefined, out: TplNode[] = []): TplNode[] => {
  if (!n) return out;
  if (n.type === 1) out.push(n);
  for (const c of n.children || []) flatten(c, out);
  return out;
};
/** 取一个元素上某个属性的「表达式源码」：静态 attr 返回其值，v-bind 返回表达式，没有则返回 undefined。 */
const bindOf = (el: TplNode, name: string): string | undefined => {
  for (const p of el.props || []) {
    const pr = p as { type: number; name?: string; value?: { content?: string }; arg?: { content?: string }; exp?: { content?: string } };
    if (pr.type === 6 && pr.name === name) return pr.value?.content ?? '';
    if (pr.type === 7 && pr.name === 'bind' && pr.arg?.content === name) return pr.exp?.content ?? '';
    if (pr.type === 7 && pr.name === 'on' && `on${pr.arg?.content}` === name) return pr.exp?.content ?? '';
  }
  return undefined;
};

test('代登⑧确认条：「取消」永不禁用（它一个请求都不发），「确认代登」在途禁用且说得清为什么', () => {
  const vue = pathMod.resolve(pathMod.dirname(urlMod.fileURLToPath(import.meta.url)), '..', 'src', 'components', 'UserManager.vue');
  const sfc = parseSfc(fsMod.readFileSync(vue, 'utf8'));
  assert.ok(sfc.descriptor.template, 'UserManager.vue 有模板块');
  const els = flatten(sfc.descriptor.template!.ast as unknown as TplNode);
  const buttons = els.filter((e) => e.tag === 'button');
  assert.ok(buttons.length > 5, `模板里应解析出多个按钮（实得 ${buttons.length}）——解析失败就别拿它当断言`);

  const cancel = buttons.filter((b) => (bindOf(b, 'onclick') || '').replace(/\s+/g, '') === 'confirmImpUser=null');
  assert.equal(cancel.length, 1, '代登确认条里正好一个「取消」按钮（点它只是把确认条收起来）');
  assert.equal(bindOf(cancel[0]!, 'disabled'), undefined,
    '★「取消」不许有任何 disabled 绑定：它不发请求，禁用它只会让管理员对着确认条干等到超时');

  const confirm = buttons.filter((b) => (bindOf(b, 'onclick') || '').replace(/\s+/g, '') === 'doImpersonate(u)');
  assert.equal(confirm.length, 1, '代登确认条里正好一个「确认代登」按钮');
  assert.equal(bindOf(confirm[0]!, 'disabled'), '!!impBusy',
    '★「确认代登」在途照旧禁用——去重的是「两条代登并发签发、管理员令牌被盖掉」那条真竞态，这条一个字都不许放宽');
  assert.match(bindOf(confirm[0]!, 'title') || '', /impBusy !== u\.username/,
    '★换目标时按钮点不动要说清为什么（灰着不解释＝让人猜坏了没）');
});
