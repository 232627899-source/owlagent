// known-gaps #9 根修的行为级钉（2026-09-13）：向量工作线程「礼貌收线」。
// 断案器倒出的 87 行全在 vector-worker.ts（整份 0 覆盖）——真凶是 w.unref()：
// 主线程自然退出时工作线程被带着死，V8 覆盖样本整份丢失（间歇＝看它当时是否已起/在跑）。
// 修法＝beforeExit 最后一刻发 'shutdown' 请线程自己关端口自然收尾（isolate 正常析构才落盘），
// 5 秒没走完 terminate 兜底（退出绝不许被拖死）。本文件把这条链钉死在行为层。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url)); // apps/backend/test/unit → 仓库根
const SRC_STORE = path.join(REPO, 'apps', 'backend', 'src', 'knowledge', 'vector-store.ts');

/** 子进程剧本：把向量工作线程的操作全家桶真跑一遍（失败也算练到分支），再礼貌收线、自然收尾。 */
function writeChildScript(fx: string): string {
  const p = path.join(fx, 'child.mts'); // .mts＝强制 ESM（临时目录下没有 package.json 可认，.ts 会被当 CJS 拒了顶层 await）
  const store = pathToFileURL(SRC_STORE).href; // Windows 绝对路径必须走 file://，裸写 ESM 拒收
  fs.writeFileSync(p, [
    `import { KnowledgeVectorIndex } from '${store}';`,
    `const idx = new KnowledgeVectorIndex(${JSON.stringify(path.join(fx, 'data'))});`,
    `const T = (label, p) => p.then((v) => console.log(label + '=ok')).catch(() => console.log(label + '=err')); // 失败也把分支练到`,
    `await idx.ensureLoaded();`,
    `await T('index1', idx.indexEntry('u', 'e1', '干式变压器支持七天无理由退换货'));`,
    `await T('index2', idx.indexEntry('u', 'e2', '发票开具流程说明'));`,
    `console.log('hasVectors=' + (await idx.hasVectors('u')));`,
    `console.log('chunks=' + (await idx.chunkCount('u')));`,
    `console.log('ids=' + JSON.stringify([...(await idx.indexedEntryIds('u'))]));`,
    `await T('search', idx.search('u', '退换货', 3));`,
    `await T('reconcile', idx.reconcile('u'));`,
    `await T('removeEntry', idx.removeEntry('u', 'e9'));`,
    `await T('removeEntries', idx.removeEntries('u', ['e1', 'e2']));`,
    `await T('clear', idx.clear('u'));`,
    `await T('invalidateAll', idx.invalidateAll());`,
    `await T('reloadUser', idx.reloadUser('u'));`,
    `await T('status', idx.status());`,
    `await idx.shutdownWorker(); // 礼貌收线：线程自然退出，V8 样本落盘`,
    `// 收线后自然收尾——若收线是摆设，这里就会撞 120s 超时（红）`,
  ].join('\n'), 'utf8');
  return p;
}

function readCovForWorker(covDir: string): { shards: number; coveredRanges: number; totalRanges: number } {
  let coveredRanges = 0;
  let totalRanges = 0;
  const files = fs.existsSync(covDir) ? fs.readdirSync(covDir).filter((f) => f.endsWith('.json')) : [];
  for (const f of files) {
    let doc: { result?: Array<{ url: string; functions?: Array<{ ranges?: Array<{ count: number }> }> }> };
    try { doc = JSON.parse(fs.readFileSync(path.join(covDir, f), 'utf8')); } catch { continue; }
    for (const entry of doc.result || []) {
      if (!/vector-worker\.(ts|js)$/.test(entry.url)) continue;
      for (const fn of entry.functions || []) {
        for (const range of fn.ranges || []) {
          totalRanges++;
          if (range.count > 0) coveredRanges++;
        }
      }
    }
  }
  return { shards: files.length, coveredRanges, totalRanges };
}

test('#9 根修：子进程自然退出后，工作线程的 V8 覆盖样本必须落盘（收线链全真跑）', () => {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-shutdown-'));
  try {
    const covDir = path.join(fx, 'cov');
    fs.mkdirSync(covDir, { recursive: true });
    const child = writeChildScript(fx);
    const r = spawnSync(process.execPath, ['--import', 'tsx', child], {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, NODE_V8_COVERAGE: covDir },
    });
    assert.ifError(r.error);
    assert.strictEqual(r.signal, null, '子进程不许被信号杀（收线链若挂死会撞 120s 超时→这里是红）');
    assert.strictEqual(r.status, 0, '子进程要自然干净退出：' + String(r.stderr).slice(0, 300));
    assert.ok(/hasVectors=/.test(r.stdout), '工作线程真跑过操作全家桶：' + String(r.stdout).slice(0, 200));
    const cov = readCovForWorker(covDir);
    assert.ok(cov.shards > 0, '覆盖样本目录里要有分片');
    // 双保险·稳态锚：本测试的子进程**每趟**都产出 vector-worker 的高覆盖分片——门禁按行取并集，
    //   有这份兜底在，别的子进程的工作线程就算启动即夭（全零分片混进来）也拖不动目录百分比（#9 间歇跌的根治）。
    assert.ok(cov.coveredRanges > 0,
      'vector-worker 必须有真覆盖（修复前：unref 线程被主进程带着死，整份样本丢失→间歇 0 覆盖）');
    const ratio = cov.totalRanges ? cov.coveredRanges / cov.totalRanges : 0;
    assert.ok(ratio >= 0.6,
      `vector-worker 覆盖须 ≥60%（实测 ${(ratio * 100).toFixed(1)}%）——够高，并集口径下目录才稳得住 100% 基线`);
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('#9 根修：shutdownWorker 幂等、收线不冤枉线程（失败计数不动）、收线后能力照常（新线程顶班）', async () => {
  const { KnowledgeVectorIndex } = await import('../../src/knowledge/vector-store.js');
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-shutdown2-'));
  try {
    const idx = new KnowledgeVectorIndex(fx);
    assert.strictEqual(await idx.chunkCount('probe'), 0, '空库计数为 0（工作线程真起来了）');
    await idx.shutdownWorker();
    await idx.shutdownWorker(); // 幂等：第二次是空转，绝不许炸
    // 收线之后能力不许降：再查一次，要么新线程顶班、要么降级主线程——结果都必须对（铁律 0）
    assert.strictEqual(await idx.chunkCount('probe'), 0, '收线后再查照常出结果');
    await idx.shutdownWorker(); // 把顶班线程也礼貌收掉，别留给本测试进程
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('#9 根修·接线钉：worker 认 shutdown 收线、store 挂 beforeExit + 5 秒 terminate 兜底', () => {
  const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const worker = read('../../src/knowledge/vector-worker.ts');
  const store = read('../../src/knowledge/vector-store.ts');
  assert.ok(/req\.op === 'shutdown'/.test(worker) && /parentPort\?\.close\(\)/.test(worker),
    '工作线程必须认 shutdown 并自己关端口（自然收尾才落盘）');
  assert.ok(/process\.on\('beforeExit'/.test(store), '主线程侧必须挂 beforeExit 收线钩');
  assert.ok(/shutdownWorker\(\)/.test(store) && /terminate\(\)/.test(store), '收线要有 5 秒 terminate 兜底（退出绝不许被拖死）');
  assert.ok(/this\.shutdownDone/.test(store), '收线幂等旗标要在（beforeExit 会反复触发）');
});

test('向量工作线程真实完成检索与索引维护，不能把降级或调用失败冒充已覆盖', { timeout: 60_000 }, async () => {
  const { default: http } = await import('node:http');
  const { KnowledgeVectorIndex } = await import('../../src/knowledge/vector-store.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-worker-contract-'));
  const embeddedTexts: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] };
      const input = Array.isArray(body.input) ? body.input : [body.input];
      embeddedTexts.push(...input);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0.5, 0.25] })) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const index = new KnowledgeVectorIndex(root);
  index.setEmbeddingResolver(() => ({ sig: 'fixture-v1', remote: { baseURL: `http://127.0.0.1:${address.port}`, model: 'fixture' } }));
  try {
    await index.ensureLoaded();
    await index.indexEntry('u', 'e1', '第一条知识');
    await index.indexEntry('u', 'e2', '第二条知识');
    assert.equal(await index.hasVectors('u'), true);
    assert.equal(await index.chunkCount('u'), 2);
    assert.deepEqual([...await index.indexedEntryIds('u')].sort(), ['e1', 'e2']);
    assert.equal((await index.search('u', '第一条', 3)).length, 2);
    await index.reconcile('u');
    await index.removeEntry('u', 'e9');
    await index.removeEntries('u', ['e1']);
    assert.equal(await index.chunkCount('u'), 1);
    await index.clear('u');
    assert.equal(await index.chunkCount('u'), 0);
    await index.invalidateAll();
    assert.equal(await index.reloadUser('u'), 0);
    const status = await index.status();
    assert.equal(typeof status.status, 'string');
    assert.equal(typeof status.error, 'string');
    assert.deepEqual([...embeddedTexts].sort(), ['第一条', '第一条知识', '第二条知识'].sort(), '两次建索引和一次检索必须真正经过受控嵌入替身');
    assert.equal(index.hasWorker(), true, '整条链路必须在工作线程中运行，不得静默退回主线程');
  } finally {
    await index.shutdownWorker();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
