// ★T105 · 采集仓按工作区隔离 + 越权读删拒绝 + 内置浏览器实例占用者约束（公开模式）离线门禁。
//
// 修复前实锤：采集仓是一个**全站共享目录**，任务夹名只按任务名算——公开模式下任何账号只要起一个
//   同名任务（「抖音评论-XXX」这种名字极易撞），就能直接读走别人几十万字的抓取成果、还能一键 cleanup 把它删光；
//   内置浏览器更彻底：全后端只有一个实例，谁在用，它的画面 / 正文 / 可点元素 / 抓包缓冲就都摊给任何有
//   「操作浏览器」权限的人。
//
// 这张门禁把两条线一起钉死，同时钉住**不许因此弱化能力**的那几条（铁律 0）：
//   · 本地 / 桌面模式（ws=''）路径与行为逐字节不变——零迁移、零回归；
//   · 管理员照旧全权（?owner= 接管采集仓、随时接管浏览器实例）；
//   · 越权读走的是「0 字 / 空文本」而不是 404——自家还没存内容的新任务照旧拿得到那句诚实提示；
//   · 浏览器被占时给的是**排队 + 还要等多久**，且占用者空闲满 10 分钟自动释放、只看画面不认领实例——
//     绝不出现「别人挂着面板不动，你就永远干不了活」。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarvestStore } from '../../src/browser/harvest.js';
import { BrowserManager } from '../../src/browser/manager.js';
import { createBrowserRouter } from '../../src/browser/routes.js';
import {
  registerJobWorkspace,
  mintJobWorkspace,
  resolveJobWorkspace,
  unregisterJobWorkspace,
  _resetJobWorkspaceTable,
} from '../../src/runtime/job-workspace.js';

const TOKEN = 'tok-unit-t105';
const LF = String.fromCharCode(10);

function withTmp(fn: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t105-'));
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** 公开模式下跑一段（env 收在 finally 里还，绝不留给别的用例）。 */
function inPublicMode(fn: () => void): void {
  const p = process.env.OWLAGENT_PUBLIC_MODE;
  const t = process.env.OWLAGENT_INTERNAL_TOKEN;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  process.env.OWLAGENT_INTERNAL_TOKEN = TOKEN;
  try {
    fn();
  } finally {
    if (p === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = p;
    if (t === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = t;
  }
}

type Layer = {
  name?: string;
  handle: (req: unknown, res: unknown, next: () => void) => void;
  route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> };
};
const layersOf = (router: unknown): Layer[] => (router as { stack: Layer[] }).stack;

function handlerFor(router: unknown, method: string, routePath: string): Layer['handle'] {
  const l = layersOf(router).find((x) => x.route?.path === routePath && x.route.methods?.[method]);
  assert.ok(l?.route, `路由里应能找到 ${method.toUpperCase()} ${routePath}——找不到说明路由结构变了、本闸需同步`);
  const hs = l!.route!.stack;
  return hs[hs.length - 1]!.handle;
}
/** 取「实例占用者」那道中间件（路由器上唯一一道非 gate 的无路径中间件）。 */
function ownerGate(router: unknown): Layer['handle'] {
  // selfOriginGate＝「本产品界面 AI 只许看」那道闸（2026-09-24 自检 T05·独立一道、按名字跳过）
  const mids = layersOf(router).filter((x) => !x.route && x.handle && x.handle.name !== 'gate' && x.handle.name !== 'selfOriginGate');
  assert.equal(mids.length, 1, 'createBrowserRouter 上应恰好挂一道实例占用者中间件（gate 之外）');
  return mids[0]!.handle;
}

function mkRes(auth?: unknown) {
  const res = {
    locals: { auth },
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    raw: '', // NDJSON 流式路由（/dycrawl）走 end() 写整行，不走 json()
    status(c: number) {
      res.statusCode = c;
      return res;
    },
    json(o: unknown) {
      res.body = o;
      return res;
    },
    setHeader(k: string, v: string) {
      res.headers[k] = v;
    },
    end(s?: string) {
      res.raw += String(s || '');
      return res;
    },
  };
  return res;
}
/** 造一个请求：job 非空＝带内部令牌的引擎调用；job 为 null＝登录会话（内部令牌头为空）。 */
function mkReq(opts: { job?: string | null; forgeJob?: string; body?: unknown; query?: Record<string, unknown>; method?: string; path?: string }) {
  return {
    method: opts.method || 'POST',
    path: opts.path || '/harvest/append',
    body: opts.body || {},
    query: opts.query || {},
    header: (n: string) => {
      const k = String(n).toLowerCase();
      if (k === 'x-owlagent-internal') return typeof opts.job === 'string' ? TOKEN : '';
      if (k === 'x-owlagent-job') return (typeof opts.job === 'string' ? opts.job : opts.forgeJob) || '';
      return '';
    },
  };
}

// —— ① 分区本体 ——

test('T105·两账号同名采集任务互不可见：计数、内容、清理三面各自独立', () => {
  withTmp((root) => {
    const store = new HarvestStore(root);
    const task = '抖音评论-X';
    const r = store.append('alice', task, ['a1', 'a2', 'a3'].join(LF));
    assert.equal(r.added, 3, 'alice 首批 3 条全是新的');

    // 计数：内存缓存也必须按 ws 分键——只按 task 作键时 bob 会直接命中 alice 的计数（内存级越权，比目录级更隐蔽）
    assert.equal(store.status('bob', task).totalLines, 0, 'bob 起同名任务：一条都不该看见');
    assert.equal(store.status('bob', task).totalChars, 0, 'bob 起同名任务：一个字都不该看见');
    assert.equal(store.status('alice', task).totalLines, 3, 'alice 自己照旧看得见 3 条');
    assert.notEqual(store.status('alice', task).folder, store.status('bob', task).folder, '两人的临时夹必须是两个目录');

    // 内容：越权 chunk 读到的是空文本（不是 404——自家空仓照旧要能拿到引擎那句诚实提示）
    const bad = store.chunk('bob', task, 1, 1000000);
    assert.equal(bad.text, '', 'bob 读 alice 的分卷：一个字也过不去');
    assert.equal(bad.totalChars, 0, 'bob 读 alice 的分卷：字数恒 0');
    assert.ok(store.chunk('alice', task, 1, 1000000).text.includes('a1'), 'alice 自己照旧读得到');

    // 清理：越权 cleanup 只清得掉自己那把（空）目录，受害者的仓一条不少
    const cr = store.cleanup('bob', task);
    assert.equal(cr.removed, false, 'bob 清 alice 的同名任务：什么都没删掉');
    assert.ok(fs.existsSync(store.status('alice', task).folder), 'alice 的临时夹必须还在');
    assert.equal(store.status('alice', task).totalLines, 3, 'alice 的内容一条没少');
  });
});

test('T105·目录段靠短哈希拉开：账号 r_x 与角色键 r:x 净化后同名也绝不共用一个仓', () => {
  withTmp((root) => {
    const store = new HarvestStore(root);
    store.append('r_x', 't', '1');
    store.append('r:x', 't', '2');
    const f1 = store.status('r_x', 't').folder;
    const f2 = store.status('r:x', 't').folder;
    assert.notEqual(f1, f2, '净化后同名的两个键必须靠短哈希拉开——否则隔离在真实角色键上就是纸糊的');
    assert.equal(store.status('r_x', 't').totalLines, 1);
    assert.equal(store.status('r:x', 't').totalLines, 1);
  });
});

test('T105·本地模式（ws=空）走原来的裸路径：零迁移、零回归、不多一层目录', () => {
  withTmp((root) => {
    const store = new HarvestStore(root);
    store.append('', '任务甲', 'x');
    const folder = store.status('', '任务甲').folder;
    assert.equal(path.dirname(folder), path.join(root, 'browser-harvest'), '本地模式的任务夹必须直挂采集仓根下（与改造前逐字节同路径）');
    assert.ok(fs.existsSync(folder), '任务夹真建出来了');
  });
});

test('T105·sweepStale 绝不把一整棵工作区树当过期任务夹删掉（分区后最会丢数据的地方）', () => {
  withTmp((root) => {
    const store = new HarvestStore(root);
    store.append('alice', '新鲜', '今天刚抓的');
    const folder = store.status('alice', '新鲜').folder;
    const wsDir = path.dirname(folder);
    assert.notEqual(wsDir, path.join(root, 'browser-harvest'), '公开模式下任务夹应在账号段之下');

    // 工作区夹自身 mtime 倒退 30 天（真实场景：这个账号段目录本身很久没被改过）
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    fs.utimesSync(wsDir, old, old);
    const sw = store.sweepStale(10 * 24 * 3600 * 1000);

    assert.ok(fs.existsSync(folder), '今天刚抓的任务夹必须还在——按工作区夹 mtime 整棵删就是静默删库');
    assert.equal(new HarvestStore(root).status('alice', '新鲜').totalLines, 1, '重开实例从盘上读回来也还是 1 条');
    assert.equal(sw.removed, 0, '这一轮什么都不该被清');
  });
});

test('T105·sweepStale 照旧清得掉工作区下真正过期的废弃任务夹（清理能力一点没减）', () => {
  withTmp((root) => {
    const store = new HarvestStore(root);
    store.append('alice', '废弃', 'x');
    store.append('alice', '新鲜', 'y');
    const dead = store.status('alice', '废弃').folder;
    const alive = store.status('alice', '新鲜').folder;
    fs.writeFileSync(path.join(dead, 'meta.json'), JSON.stringify({ updatedAt: Date.now() - 30 * 24 * 3600 * 1000 }), 'utf8');

    const sw = store.sweepStale(10 * 24 * 3600 * 1000);
    assert.ok(sw.removed >= 1, '过期任务夹应被清');
    assert.ok(!fs.existsSync(dead), '30 天没动静的废弃任务夹应被兜底清理');
    assert.ok(fs.existsSync(alive), '同一账号下的新鲜任务绝不被误清');
  });
});

test('T105·公开模式上线前的旧裸目录：只许管理员认领、且只复制不删；普通账号永不继承', () => {
  withTmp((root) => {
    const task = '历史任务';
    // 造一个「切公开模式之前」留下的裸目录（＝本地模式那条路径写出来的）
    new HarvestStore(root).append('', task, ['老一', '老二'].join(LF));
    const bare = new HarvestStore(root).status('', task).folder;
    assert.ok(fs.existsSync(bare));

    // 普通账号：一个字都不许继承
    const plain = new HarvestStore(root, { isAdminAccount: (n) => n === 'root' });
    assert.equal(plain.status('bob', task).totalLines, 0, '普通账号绝不认领旧裸目录——否则起个同名任务就白捡别人的成果');

    // 管理员：认领（复制），续写只增；旧目录原样留着
    const asAdmin = new HarvestStore(root, { isAdminAccount: (n) => n === 'root' });
    const r = asAdmin.append('root', task, ['老一', '新三'].join(LF));
    assert.equal(r.added, 1, '认领后旧内容照旧参与去重、只新增真新的那条');
    assert.equal(r.totalLines, 3, '行数只增（老二条 + 新一条）');
    assert.ok(fs.existsSync(bare), '旧目录必须原样留在盘上（数据只增不减；到期由 sweepStale 按 TTL 收）');
    assert.notEqual(asAdmin.status('root', task).folder, bare, '认领是复制到新前缀，不是把旧目录搬走');
  });
});

test('T105·不传 isAdminAccount ＝ 谁都不认领旧裸目录（可拍板开关，不是硬编码；安全侧只会更严）', () => {
  withTmp((root) => {
    const task = '历史任务';
    new HarvestStore(root).append('', task, ['老一', '老二'].join(LF));
    const noPredicate = new HarvestStore(root); // 不给「谁是管理员」的判据
    assert.equal(noPredicate.status('root', task).totalLines, 0, '没有判据时连管理员也不认领');
    assert.ok(fs.existsSync(new HarvestStore(root).status('', task).folder), '旧裸目录照旧原样躺在盘上（数据只增不减）');
  });
});

// —— ② 路由级攻击样本 ——

test('T105·公开模式下伪造 X-OwlAgent-Job 的登录会话一律不采信（只有带对内部令牌才认这个头）', () => {
  withTmp((root) => {
    inPublicMode(() => {
      const store = new HarvestStore(root);
      const router = createBrowserRouter({} as never, store as never, {
        resolveJobWorkspace: (id) => (id === 'J-alice' ? { username: 'alice', workspaceKey: 'alice' } : null),
      });
      const append = handlerFor(router, 'post', '/harvest/append');
      const res = mkRes({ username: 'bob', role: 'user', workspaceKey: 'bob', permissions: { browser: true } });
      // bob 是普通登录会话，却在请求头里塞了 alice 那轮作业的号
      append(mkReq({ job: null, forgeJob: 'J-alice', body: { task: 'X', text: '偷渡内容' } }), res, () => {});
      assert.equal(res.statusCode, 200, '本人写自己的仓照旧成功');
      assert.equal(store.status('alice', 'X').totalLines, 0, 'alice 的仓一个字都不许被写进去');
      assert.equal(store.status('bob', 'X').totalLines, 1, '内容落在 bob 自己的分区里');
    });
  });
});

test('T105·公开模式 + 内部令牌但查不到归属 → 401，绝不猜身份也绝不落进别人的仓', () => {
  withTmp((root) => {
    inPublicMode(() => {
      const store = new HarvestStore(root);
      store.append('alice', 'X', '本来就有的');
      const router = createBrowserRouter({} as never, store as never, { resolveJobWorkspace: () => null });
      const res = mkRes();
      handlerFor(router, 'post', '/harvest/append')(mkReq({ job: 'J-unknown', body: { task: 'X', text: '无主内容' } }), res, () => {});
      assert.equal(res.statusCode, 401, '查不到归属＝不认');
      assert.equal(store.status('alice', 'X').totalLines, 1, 'alice 的仓一条没多');
    });
  });
});

test('T105·公开模式：管理员可带 ?owner= 读他人采集仓（T102「管理员全权」不缩水）', () => {
  withTmp((root) => {
    inPublicMode(() => {
      const store = new HarvestStore(root);
      store.append('alice', 'X', ['a1', 'a2'].join(LF));
      const router = createBrowserRouter({} as never, store as never, {});
      const status = handlerFor(router, 'get', '/harvest/status');

      const adminRes = mkRes({ username: 'root', role: 'admin', workspaceKey: 'root', permissions: {} });
      status(mkReq({ job: null, method: 'GET', path: '/harvest/status', query: { task: 'X', owner: 'alice' } }), adminRes, () => {});
      assert.equal((adminRes.body as { totalLines?: number }).totalLines, 2, '管理员接管：照旧读得到');

      const userRes = mkRes({ username: 'bob', role: 'user', workspaceKey: 'bob', permissions: { browser: true } });
      status(mkReq({ job: null, method: 'GET', path: '/harvest/status', query: { task: 'X', owner: 'alice' } }), userRes, () => {});
      assert.equal((userRes.body as { totalLines?: number }).totalLines, 0, '普通同事写个 owner= 一点用没有');
    });
  });
});

test('T105·本地模式：登录态、内部令牌、什么都不带，三种请求全都落同一个裸仓（逐字节零回归）', () => {
  withTmp((root) => {
    const store = new HarvestStore(root);
    const router = createBrowserRouter({} as never, store as never, {});
    const append = handlerFor(router, 'post', '/harvest/append');
    const r1 = mkRes();
    append(mkReq({ job: 'J-whatever', body: { task: 'T', text: '甲' } }), r1, () => {});
    const r2 = mkRes({ username: 'bob', role: 'user', workspaceKey: 'bob', permissions: { browser: true } });
    append(mkReq({ job: null, body: { task: 'T', text: '乙' } }), r2, () => {});
    assert.equal(r1.statusCode, 200, '本地模式没有 401 这一说');
    assert.equal((r2.body as { totalLines?: number }).totalLines, 2, '本地模式所有人共用同一个仓——桌面单机用户永远看得见自己所有的采集件');
    assert.equal(path.dirname(store.status('', 'T').folder), path.join(root, 'browser-harvest'), '路径仍是原来的裸路径');
  });
});

// —— ③ 内置浏览器实例占用者 ——

test('T105·实例占用者：动手才认领、只看画面不认领——挂着面板轮询绝不把别人锁死', () => {
  withTmp((root) => {
    const m = new BrowserManager(root);
    const IDLE = 10 * 60 * 1000;
    // 只看：不认领
    assert.equal(m.isOwnedByOther('bob', IDLE), false, '无主时谁都能看');
    assert.equal(m.ownerInfo().owner, '', '看一眼绝不能把实例占住');
    // 动手：认领
    assert.equal(m.claimOwner('bob', IDLE), true);
    assert.equal(m.ownerInfo().owner, 'bob');
    assert.equal(m.claimOwner('bob', IDLE), true, '同一人续占照旧成');
    assert.equal(m.claimOwner('alice', IDLE), false, '他人正在用：动不了手');
    assert.equal(m.isOwnedByOther('alice', IDLE), true, '他人正在用：也看不到画面');
    assert.equal(m.isOwnedByOther('bob', IDLE), false, '占用者自己照旧看得到');
    // 空闲到点自动让位（传 0 等价于「已空闲够久」）——这条是「别人不动你就永远干不了活」的解药
    assert.equal(m.claimOwner('alice', 0), true, '占用者空闲满门槛后，下一位自动轮到');
    assert.equal(m.ownerInfo().owner, 'alice');
    // 释放
    m.releaseOwner();
    assert.equal(m.ownerInfo().owner, '', '释放后回到无主');
    assert.equal(m.claimOwner('', IDLE), true, '本地模式（段为空）恒放行、且不记占用');
    assert.equal(m.ownerInfo().owner, '', '本地模式绝不留下占用记录');
  });
});

test('T105·占用者中间件：本地模式全放行；公开模式他人占用时截图 409、动作 202 排队（带还要等多久），管理员随时接管', () => {
  withTmp((root) => {
    const m = new BrowserManager(root);
    const router = createBrowserRouter(m as never, new HarvestStore(root) as never, {});
    const mid = ownerGate(router);
    const bob = { username: 'bob', role: 'user', workspaceKey: 'bob', permissions: { browser: true } };
    const alice = { username: 'alice', role: 'user', workspaceKey: 'alice', permissions: { browser: true } };
    const root2 = { username: 'root', role: 'admin', workspaceKey: 'root', permissions: {} };
    const run = (auth: unknown, p: string, method = 'POST') => {
      const res = mkRes(auth);
      let passed = false;
      mid(mkReq({ job: null, method, path: p }), res, () => {
        passed = true;
      });
      return { res, passed };
    };

    // 本地模式：一律直接放行（行为逐字节不变）
    assert.equal(run(bob, '/navigate').passed, true, '本地模式绝不判占用');
    assert.equal(m.ownerInfo().owner, '', '本地模式绝不记占用');

    inPublicMode(() => {
      // bob 动手 → 占住
      assert.equal(run(bob, '/navigate').passed, true);
      assert.equal(m.ownerInfo().owner, 'bob');
      // alice 只想看画面 → 409（前端本就把 409 当「暂无画面」静默跳过）
      const shot = run(alice, '/screenshot', 'GET');
      assert.equal(shot.passed, false);
      assert.equal(shot.res.statusCode, 409);
      // alice 想动手 → 202 排队，且如实告诉她还要等多久
      const act = run(alice, '/type');
      assert.equal(act.passed, false);
      assert.equal(act.res.statusCode, 202, '被别人占着时给的是排队，不是一句冷冰冰的拒绝');
      const body = act.res.body as { queued?: boolean; retryAfterMs?: number; freeInMs?: number; error?: string };
      assert.equal(body.queued, true, '必须带 queued 标识，前端才接得住（202 不是 !res.ok，不接就静默无反应）');
      assert.ok((body.retryAfterMs || 0) > 0, '要给出重试间隔');
      assert.ok((body.freeInMs || 0) > 0, '要给出「还有多久自动轮到你」');
      assert.match(String(body.error), /排队|自动轮到/, '话术要说人话、给出路');
      // 抓取是 NDJSON 流式：排队这句必须按 NDJSON 吐一行（带结尾换行），否则引擎按行读根本读不到
      const crawl = run(alice, '/dycrawl');
      assert.equal(crawl.passed, false);
      assert.equal(crawl.res.statusCode, 202);
      assert.match(crawl.res.headers['Content-Type'] || '', /ndjson/, '/dycrawl 的排队回执要按 NDJSON 发');
      assert.ok(crawl.res.raw.endsWith(String.fromCharCode(10)), 'NDJSON 必须以换行收尾——少这一个字节，引擎那头一个字都读不到');
      const line = JSON.parse(crawl.res.raw.trim()) as { type?: string; error?: string; freeInMs?: number };
      assert.equal(line.type, 'error', '引擎的 NDJSON 读法只认 progress/done/error 三种 type');
      assert.match(String(line.error), /排队/, '要让用户看见「在排队」，而不是一句「没拿到结果」然后空转重试');
      // 不含页面内容的端点照旧放行（谁都能看浏览器开没开）
      assert.equal(run(alice, '/status', 'GET').passed, true, '/status 绝不能被拒——一拒面板就以为浏览器根本没开');
      assert.equal(run(alice, '/mode', 'GET').passed, true, 'GET /mode 只回两个开关位，同样放行');
      assert.equal(run(alice, '/harvest/append').passed, true, '采集仓另有自己的账号分区，不受实例占用约束');
      // 管理员：光看画面恒放行，但**绝不**因此接管（否则管理员开着面板轮询截图会把干活的同事一遍遍踢下来）
      assert.equal(run(root2, '/screenshot', 'GET').passed, true, '管理员看画面恒放行');
      assert.equal(m.ownerInfo().owner, 'bob', '管理员只是看一眼，占用者必须还是 bob');
      // 管理员真动手 → 才接管
      assert.equal(run(root2, '/navigate').passed, true, '管理员恒放行');
      assert.equal(m.ownerInfo().owner, 'root', '管理员真动手才接管');
      // 接管之后原占用者要动手就得排队了（同一把尺，不搞双标）
      assert.equal(run(bob, '/type').res.statusCode, 202);
    });
  });
});

test('T105·GET /status：非占用者照旧知道浏览器开没开，但看不到别人正在办哪一页（只减字段、绝不拒）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t105-st-'));
  const PAGE = 'https://crm.example.com/客户档案/9527';
  const savedMode = process.env.OWLAGENT_PUBLIC_MODE;
  try {
    const m = new BrowserManager(root);
    // 假装浏览器已起在某个页面上（不真开浏览器）：只覆盖这一个方法，其余全是真实例
    (m as unknown as { status: () => Promise<unknown> }).status = async () => ({ up: true, url: PAGE, title: '某客户的档案' });
    const status = handlerFor(createBrowserRouter(m as never, new HarvestStore(root) as never, {}), 'get', '/status');
    const bob = { username: 'bob', role: 'user', workspaceKey: 'bob', permissions: { browser: true } };
    const alice = { username: 'alice', role: 'user', workspaceKey: 'alice', permissions: { browser: true } };
    const admin = { username: 'root', role: 'admin', workspaceKey: 'root', permissions: {} };
    const ask = async (auth: unknown) => {
      const res = mkRes(auth);
      await (status(mkReq({ job: null, method: 'GET', path: '/status' }), res, () => {}) as unknown as Promise<void>);
      return res.body as { up?: boolean; url?: string; title?: string };
    };

    delete process.env.OWLAGENT_PUBLIC_MODE; // 本地模式：一字不减（零回归）
    assert.equal((await ask(bob)).url, PAGE, '本地模式照旧原样回网址');

    process.env.OWLAGENT_PUBLIC_MODE = '1';
    m.claimOwner('bob', 10 * 60 * 1000);
    assert.equal((await ask(bob)).url, PAGE, '占用者自己照旧看得到完整网址');
    const other = await ask(alice);
    assert.equal(other.up, true, '别人仍知道浏览器开着——面板的空态/开态判断一点不受影响');
    assert.equal(other.url, '', '别人正在办哪一页绝不外泄');
    assert.equal(other.title, '', '标题同理（标题一样能看出在办谁家的事）');
    assert.equal((await ask(admin)).url, PAGE, '管理员全权：照旧看得到');
  } finally {
    if (savedMode === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = savedMode;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— ④ 作业身份登记表 ——

test('T105·作业身份登记表：登记得上、查得回、查不到就是 null（绝不猜）', () => {
  _resetJobWorkspaceTable();
  try {
    registerJobWorkspace('job-1', { username: 'alice', workspaceKey: 'r:sales' });
    assert.deepEqual(resolveJobWorkspace('job-1'), { username: 'alice', workspaceKey: 'r:sales' });
    assert.equal(resolveJobWorkspace('job-2'), null, '没登记过的作业号一律查不到');
    assert.equal(resolveJobWorkspace(''), null, '空作业号一律查不到');
    registerJobWorkspace('', { username: 'x', workspaceKey: 'x' });
    assert.equal(resolveJobWorkspace(''), null, '空 id 不许被登记进来');
    // 工作区键缺省回落成账号名（分区键用账号，回落也不会变成空串）
    registerJobWorkspace('job-3', { username: 'bob', workspaceKey: '' });
    assert.deepEqual(resolveJobWorkspace('job-3'), { username: 'bob', workspaceKey: 'bob' });
  } finally {
    _resetJobWorkspaceTable();
  }
});

test('T105·mintJobWorkspace：新作业号可反查归属，注销后立即查不到', () => {
  _resetJobWorkspaceTable();
  try {
    const id = mintJobWorkspace({ username: 'rpa-user', workspaceKey: 'r:rpa' });
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '现起的作业号应是 UUID');
    assert.deepEqual(resolveJobWorkspace(id), { username: 'rpa-user', workspaceKey: 'r:rpa' }, 'mint 必须真的完成登记');
    unregisterJobWorkspace(id);
    assert.equal(resolveJobWorkspace(id), null, '注销后不得再凭旧作业号认领工作区');
  } finally {
    _resetJobWorkspaceTable();
  }
});

test('T105·作业身份表第 2001 项淘汰最早 500 项，后续 1500 项与最新项完整保留', () => {
  _resetJobWorkspaceTable();
  const owner = (i: number) => ({ username: `user-${i}`, workspaceKey: `ws-${i}` });
  try {
    for (let i = 0; i < 2000; i++) registerJobWorkspace(`job-${i}`, owner(i));
    assert.deepEqual(resolveJobWorkspace('job-0'), owner(0), '恰好 2000 项时还不能淘汰最早项');
    assert.deepEqual(resolveJobWorkspace('job-1999'), owner(1999));

    registerJobWorkspace('job-2000', owner(2000));
    for (let i = 0; i <= 2000; i++) {
      const actual = resolveJobWorkspace(`job-${i}`);
      if (i < 500) assert.equal(actual, null, `job-${i} 属于最早的 500 项，应被淘汰`);
      else assert.deepEqual(actual, owner(i), `job-${i} 不在淘汰批次内，归属必须原样保留`);
    }
  } finally {
    _resetJobWorkspaceTable();
  }
});

// —— ⑤ 身份链源码闸（防 D1 那条红线日后被人顺手拆掉） ——

test('T105·身份链不许断：凡下发 allow_browser 的地方，必须同处登记作业归属', () => {
  const srcRoot = new URL('../../src/', import.meta.url);
  const offenders: string[] = [];
  const walk = (dirUrl: URL, rel: string): void => {
    for (const ent of fs.readdirSync(dirUrl, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        walk(new URL(ent.name + '/', dirUrl), rel + ent.name + '/');
        continue;
      }
      if (!ent.name.endsWith('.ts')) continue;
      const src = fs.readFileSync(new URL(ent.name, dirUrl), 'utf8');
      // 只看真正装配引擎负载的地方（下发 allow_browser 才谈得上 tool_harvest / tool_browser 可用）
      if (!src.includes('allow_browser:')) continue;
      // 登记身份的两种正当写法：有现成作业 id 的用 registerJobWorkspace，没有的现起一个用 mintJobWorkspace。
      if (!src.includes('registerJobWorkspace(') && !src.includes('mintJobWorkspace(')) offenders.push(rel + ent.name);
    }
  };
  walk(srcRoot, '');
  assert.deepEqual(
    offenders,
    [],
    'tool_harvest / tool_browser 都是 gated:"browser"：谁哪天给定时任务 / 外部通道开了 allow_browser，'
      + '就必须在同一处把作业身份登记上（registerJobWorkspace），否则公开模式下那条路径的采集仓与浏览器请求会 401：'
      + offenders.join('、'),
  );
});
