// 采集仓「临时工作台」→ 真编译产物(dist)端到端自检（rule 7e「build→跑编译后的 dist 代码→真验」）。
//
// 做的真事：抓抖音 / 快手评论时，每抓一批**新内容**就在该任务的**临时文件夹**里存一份「批次-序号.md」+ 实时「进度.md」；
//   按行去重（含同一页里重复出现的一级 / 二级评论）、断点续抓；finalize 汇总成 Word 收尾后**自动删除临时夹、释放磁盘**；
//   长期没人收尾的废弃任务由 TTL 兜底清。这里直接 import 编译后的 dist/browser/harvest.js + routes.js（不是 tsx 跑源码），
//   在系统临时目录里的隔离数据根上真跑：真建 .md、真删夹、真走 /harvest/cleanup 路由处理器（防「加了路由没 build → 404」）。
//   全程不联网、绝不碰用户真实数据根。
//
// 跑法：先 `npm run build`，再 `node test/e2e-harvest.mjs`（已封装成 `npm run e2e:harvest`，内部先 build）。
// 退出码：全过 0；有断言失败 1；环境异常（缺 dist 导出等）2。
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HARVEST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'browser', 'harvest.js');
const ROUTES_ENTRY = path.join(BACKEND_ROOT, 'dist', 'browser', 'routes.js');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const listBatches = (folder) => readdirSync(folder).filter((n) => /^批次-\d+\.md$/.test(n)).sort();

async function main() {
  let HarvestStore, createBrowserRouter;
  try {
    HarvestStore = (await import(pathToFileURL(HARVEST_ENTRY).href)).HarvestStore;
    createBrowserRouter = (await import(pathToFileURL(ROUTES_ENTRY).href)).createBrowserRouter;
  } catch (e) {
    console.error('IMPORT_DIST_FAILED', (e && e.message) || e);
    process.exit(2);
  }
  if (typeof HarvestStore !== 'function' || typeof createBrowserRouter !== 'function') {
    console.error('NO_DIST_EXPORT（先 npm run build）');
    process.exit(2);
  }

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-harvest-'));
  const appData = path.join(dataRoot, 'app');
  const cleanupTmp = () => { try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ } };

  try {
    console.log('\n【采集仓·临时工作台·真 dist】每批存 .md 到临时夹 → 去重/续抓 → 收尾即清 → /cleanup 路由真跑');
    const store = new HarvestStore(appData);
    const task = '抖音评论-真机E2E';

    // ① append 真建 批次-0001.md + 进度.md
    const r1 = store.append('', task, '评论甲\n评论乙\n评论丙');
    ok(r1.added === 3, `① 首批 3 条新评论真存（added=${r1.added}）`);
    const folder = store.status('', task).folder;
    ok(existsSync(folder), '② 任务临时夹真建出来');
    ok(listBatches(folder).length === 1 && listBatches(folder)[0] === '批次-0001.md', '③ 首批真存成 批次-0001.md');
    ok(existsSync(path.join(folder, '进度.md')), '④ 真有实时「进度.md」');

    // ② 去重（含同页重复一二级评论）+ 续批：已抓过的一级(评论甲) + 同页重复二级(二级X×2) + 又一条已抓过的(评论乙) → 只 1 条真新(二级X)
    const r2 = store.append('', task, '评论甲\n二级X\n二级X\n评论乙');
    ok(r2.added === 1, `⑤ 已抓过的 + 同页重复的自动去重、只 1 条真新（added=${r2.added}）`);
    ok(listBatches(folder).length === 2, '⑥ 有新内容才新增一份批次文件（批次-0002.md）');

    // ③ chunk 按序拼回 = 各批次拼接（字节一致·旧单文件行为零回归）
    const ck = store.chunk('', task, 1, 1000000);
    const concat = listBatches(folder).map((n) => readFileSync(path.join(folder, n), 'utf8')).join('');
    // chunk 像旧单文件那样按行重排（内容 / 顺序一致，仅结尾多一个换行——旧单文件行为、零回归），比对时把尾部换行归一。
    ok(ck.text.replace(/\n+$/, '\n') === concat, '⑦ chunk 汇总＝各批次按序原样拼接（与旧单文件行为一致、零回归）');

    // ④ 收尾即清：真走编译产物里的 /harvest/cleanup 路由处理器（证路由已进 dist、非 404）
    const router = createBrowserRouter({}, store);
    const stack = router.stack || [];
    const layer = stack.find((l) => l.route && l.route.path === '/harvest/cleanup');
    ok(!!layer, '⑧ 编译后的 routes 里真有 /harvest/cleanup 路由（防「加了路由没 build → 404」）');
    ok(!!layer && layer.route.methods && layer.route.methods.post === true, '⑨ /harvest/cleanup 确是 POST 方法');
    let cleanupJson = null;
    if (layer) {
      const handler = layer.route.stack[0].handle;
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(o) { cleanupJson = o; return this; } };
      handler({ body: { task }, query: {}, header: () => '' }, res, () => {});
    }
    ok(cleanupJson && cleanupJson.removed === true, `⑩ 走 /cleanup 路由真删本任务临时夹（removed=${cleanupJson && cleanupJson.removed}）`);
    ok(!existsSync(folder), '⑪ 收尾后临时文件夹真的没了、释放磁盘');

    // ⑤ 兜底过期清理真跑：新鲜任务绝不被误清
    store.append('', '新鲜任务', '还在抓');
    const freshFolder = store.status('', '新鲜任务').folder;
    const sw = store.sweepStale(10 * 24 * 3600 * 1000);
    ok(existsSync(freshFolder), `⑫ sweepStale 绝不误清新鲜任务（本次清了 ${sw.removed} 个废弃件）`);

    // ⑬~⑯ 公开模式·按账号隔离（T105）：内部令牌 + X-OwlAgent-Job 头 → 后端反查这轮作业归谁、落到该账号的分区；
    //   换个人的作业号来读同名任务一个字也读不到；查不到归属的内部调用一律 401（绝不猜身份、绝不落进别人的仓）。
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    process.env.OWLAGENT_INTERNAL_TOKEN = 'tok-e2e-t105';
    try {
      const owners = { J1: { username: 'alice', workspaceKey: 'alice' }, J2: { username: 'bob', workspaceKey: 'bob' } };
      const r2 = createBrowserRouter({}, store, { resolveJobWorkspace: (id) => owners[id] || null });
      const pick = (routePath, method) => {
        const l = (r2.stack || []).find((x) => x.route && x.route.path === routePath && x.route.methods[method] === true);
        return l && l.route.stack[l.route.stack.length - 1].handle;
      };
      const reqOf = (job, body, query) => ({
        body: body || {},
        query: query || {},
        header: (n) => {
          const k = String(n).toLowerCase();
          if (k === 'x-owlagent-internal') return 'tok-e2e-t105';
          if (k === 'x-owlagent-job') return job;
          return '';
        },
      });
      const resOf = () => ({ code: 200, body: null, status(c) { this.code = c; return this; }, json(x) { this.body = x; return this; } });
      const task2 = '公开模式-同名任务';
      const aRes = resOf();
      pick('/harvest/append', 'post')(reqOf('J1', { task: task2, text: 'A1\nA2' }), aRes, () => {});
      ok(aRes.body && aRes.body.totalLines === 2, `⑬ 带作业号的内部调用真落到本人分区（totalLines=${aRes.body && aRes.body.totalLines}）`);
      const bRes = resOf();
      pick('/harvest/status', 'get')(reqOf('J2', {}, { task: task2 }), bRes, () => {});
      ok(bRes.body && bRes.body.totalLines === 0, `⑭ 另一账号起同名任务一个字都读不到（totalLines=${bRes.body && bRes.body.totalLines}）`);
      const noRes = resOf();
      pick('/harvest/append', 'post')(reqOf('JX', { task: task2, text: '无主内容' }), noRes, () => {});
      ok(noRes.code === 401, `⑮ 查不到归属的内部调用一律 401（code=${noRes.code}）`);
      ok(store.status('alice', task2).totalLines === 2, '⑯ 那次 401 一个字都没写进别人的仓');
    } finally {
      delete process.env.OWLAGENT_PUBLIC_MODE;
      delete process.env.OWLAGENT_INTERNAL_TOKEN;
    }

    console.log(`\n==== 采集仓临时工作台·真 dist E2E：${pass} 通过 / ${fail} 失败 ====`);
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    cleanupTmp();
    process.exit(fail ? 1 : 0);
  } catch (e) {
    console.error('HARNESS_ERROR', e);
    cleanupTmp();
    process.exit(2);
  }
}

main();
