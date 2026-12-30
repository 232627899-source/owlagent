// T110 热导入不丢（2026-09-05）：知识库缓存失效钩子 + 向量重载 + 恢复期旗标。
// 病根：一键恢复 / 交接包导入把盘上数据整份换掉后，正在跑的进程手里还攥着旧缓存——
//   刚导进来的知识库查不到、向量还是旧的，只能重启。本支把「导完立刻生效」逐条钉死。
// ★恢复期旗标的红线也在这里钉：只挡写、不挡读、窗口只罩落位那几秒——绝不变成「恢复期间什么都不让干」。
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { kbShardName } from '../../src/knowledge/kb-shards.js';
import * as vecCore from '../../src/knowledge/vector-core.js';
import {
  registerInvalidator,
  registerKeyReloader,
  invalidateAllStores,
  hotReloadWorkspaces,
  _resetInvalidatorsForTest,
  beginRestore,
  endRestore,
  isRestoreInProgress,
  restoreGate,
  RESTORE_BUSY_TEXT,
} from '../../src/storage/invalidate.js';

function tmpRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'owl-t110-'));
}
/** X-04 起知识按工作区分片：某个工作区在盘上就是 knowledge/<段>.json（{ user, knowledge }）。 */
const shardOf = (root: string, ws: string): string => path.join(root, 'knowledge', kbShardName(ws));

/** 跑一次中间件，回报「是否放行」+ 状态码/回执体。 */
function runGate(method: string): { passed: boolean; status: number; body: { error?: string; code?: string } | undefined } {
  let passed = false;
  let status = 0;
  let body: { error?: string; code?: string } | undefined;
  const res = {
    status(n: number) {
      status = n;
      return { json: (b: { error?: string; code?: string }) => { body = b; } };
    },
  };
  restoreGate(
    { method } as unknown as Parameters<typeof restoreGate>[0],
    res as unknown as Parameters<typeof restoreGate>[1],
    (() => { passed = true; }) as unknown as Parameters<typeof restoreGate>[2],
  );
  return { passed, status, body };
}

// ═══ 知识库读缓存 ═══

test('T110-A 知识库读缓存：外部直接改写知识库文件后能读到新内容（不再要重启）', () => {
  const root = tmpRoot();
  const kb = new KnowledgeStore(root);
  assert.ok(kb.create('u', { title: '原有一条', content: '原有正文' }));
  assert.equal(kb.list('u').entries.length, 1);
  // 进程外直写（模拟交接包并入 8 条）——分片之后改的是这个工作区自己那份，原地覆写（不改名、不动目录）
  const file = shardOf(root, 'u');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { user: string; knowledge: { list: Array<Record<string, unknown>> } };
  const importedIds: string[] = [];
  for (let i = 0; i < 8; i++) {
    const id = `imp-${i}`;
    importedIds.push(id);
    raw.knowledge.list.push({ id, title: `导入第 ${i} 条`, content: `导入正文 ${i}`, tags: [], enabled: true, createdAt: Date.now(), updatedAt: Date.now() });
  }
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  // 改造前这里会是 1（缓存到死）——这正是本卡要修的病
  assert.equal(kb.list('u').entries.length, 9, '外部改写后立刻读到 9 条');
  assert.ok(kb.create('u', { title: '热导入后新增', content: '这条是导入之后加的' }));
  const after = kb.list('u').entries;
  assert.equal(after.length, 10, '导入 8 条后再 add 1 条＝10 条');
  for (const id of importedIds) assert.ok(after.some((e) => e.id === id), `导入条目 ${id} 一条没丢`);
});

test('T110-B invalidate() 双保险：mtime/size 都没变也强制回盘重读', () => {
  const root = tmpRoot();
  const kb = new KnowledgeStore(root);
  assert.ok(kb.create('u', { title: 'AAAA', content: 'AAAA' }));
  const file = shardOf(root, 'u');
  const before = fs.statSync(file);
  const raw = fs.readFileSync(file, 'utf8');
  // 等长替换：把标题里的 AAAA 换成 BBBB（字节数一模一样），再把 mtime 拨回原值 → stat 指纹完全一致
  const swapped = raw.replace(/AAAA(?=")/, 'BBBB');
  assert.notEqual(swapped, raw, '等长样本真的替换到了');
  assert.equal(Buffer.byteLength(swapped), Buffer.byteLength(raw), '构造的是等长样本');
  fs.writeFileSync(file, swapped, 'utf8');
  fs.utimesSync(file, before.atime, before.mtime);
  const sameStat = fs.statSync(file);
  if (sameStat.mtimeMs === before.mtimeMs && sameStat.size === before.size) {
    // 指纹撞车：mtime 校验此时确实看不出变化——如实断言这一行为，它正是 invalidate() 存在的理由
    assert.equal(kb.list('u').entries[0].title, 'AAAA', '同 mtime 同字节时 mtime 校验读到的仍是旧的');
  }
  kb.invalidate();
  assert.equal(kb.list('u').entries[0].title, 'BBBB', 'invalidate() 后必定回盘重读');
});

test('T110-C 损坏口径不许被降级：空文件仍抛，绝不静默回空', () => {
  const root = tmpRoot();
  const kb = new KnowledgeStore(root);
  assert.ok(kb.create('u', { title: '一条', content: '正文' }));
  const file = shardOf(root, 'u');
  fs.writeFileSync(file, '', 'utf8');
  kb.invalidate(); // 先失效，逼它回盘（否则可能命中缓存看不到这次事故）
  assert.throws(() => kb.list('u'), /空文件|EmptyFileError/, '空文件当损坏抛错，绝不静默清空知识库');
  assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.startsWith(`${path.basename(file)}.empty-`)), 'RWR-D05 的事故副本照旧留下');
  assert.equal(fs.statSync(file).size, 0, '损坏件原样留在盘上，没被任何一次保存盖掉');
  assert.throws(() => kb.create('u', { title: '想再写一条', content: '正文' }), /空文件|EmptyFileError/, '写也先撞上这次事故，绝不拿空库写回去');
  assert.equal(fs.statSync(file).size, 0);
});

test('T110-C2 老单文件形态（迁移没成 / 原文件读不出来时退回的形态）：空文件照旧抛、事故副本照旧留；修好之后不用重启就读得到', () => {
  const root = tmpRoot();
  const file = path.join(root, 'knowledge.json');
  fs.writeFileSync(file, '', 'utf8');
  const kb = new KnowledgeStore(root);
  assert.throws(() => kb.list('u'), /空文件|EmptyFileError/, '空文件当损坏抛错，绝不静默当空库');
  assert.ok(fs.readdirSync(root).some((f) => f.startsWith('knowledge.json.empty-')), 'RWR-D05 的事故副本照旧留下');
  assert.equal(fs.existsSync(path.join(root, 'knowledge')), false, '读不出来的原文件不迁、不建分片目录');
  // 进程外修好（例如一键恢复把好的 knowledge.json 放回来）
  fs.writeFileSync(file, JSON.stringify({ users: { u: { list: [{ id: 'fixed', title: '修好之后', content: '正文', tags: [], enabled: true, createdAt: 1, updatedAt: 1 }] } } }), 'utf8');
  assert.deepEqual(kb.list('u').entries.map((e) => e.id), ['fixed'], '文件真变了自动重读，不用重启');
});

// ═══ 向量索引热重载 ═══

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
function writeVec(root: string, key: string, entryIds: string[]): void {
  const dir = path.join(root, 'knowledge-vectors');
  fs.mkdirSync(dir, { recursive: true });
  const v = Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer).toString('base64');
  fs.writeFileSync(path.join(dir, `${b64(key)}.json`), JSON.stringify({ sig: 'x', chunks: entryIds.map((e) => ({ e, t: `块 ${e}`, v })) }), 'utf8');
}

test('T110-D 向量索引 reloadUser：外部落文件后当场用上、块数只增不减、只动这一个键', () => {
  const root = tmpRoot();
  const st = vecCore.createState(root);
  vecCore.ensureLoaded(st);
  assert.equal(vecCore.chunkCount(st, 'u'), 0);
  writeVec(root, 'v', ['v1', 'v2']); // 另一个工作区：全程不许被动到
  vecCore.reloadUser(st, 'v');
  writeVec(root, 'u', ['k1', 'k2', 'k3']);
  assert.equal(vecCore.chunkCount(st, 'u'), 0, '不 reload 就还是旧的（病在哪一目了然）');
  assert.equal(vecCore.reloadUser(st, 'u'), 3);
  assert.equal(vecCore.chunkCount(st, 'u'), 3);
  writeVec(root, 'u', ['k1', 'k2', 'k3', 'k4']);
  assert.equal(vecCore.reloadUser(st, 'u'), 4, '再导一批＝只增不减');
  assert.equal(vecCore.chunkCount(st, 'v'), 2, '别人的工作区一字未动');
});

test('T110-E 向量索引 reloadUser：文件不存在＝删掉内存旧值，不留幽灵索引', () => {
  const root = tmpRoot();
  const st = vecCore.createState(root);
  writeVec(root, 'u', ['k1', 'k2', 'k3']);
  assert.equal(vecCore.reloadUser(st, 'u'), 3);
  fs.rmSync(path.join(root, 'knowledge-vectors', `${b64('u')}.json`));
  assert.equal(vecCore.reloadUser(st, 'u'), 0);
  assert.equal(vecCore.chunkCount(st, 'u'), 0);
});

test('T110-F invalidateAll：清 mem/loaded/rebuildFailAt，**在途重建一字不动**（撕了等待者永远悬挂）', async () => {
  const root = tmpRoot();
  const st = vecCore.createState(root);
  writeVec(root, 'u', ['k1', 'k2']);
  vecCore.ensureLoaded(st);
  assert.equal(vecCore.chunkCount(st, 'u'), 2);
  const inflight = Promise.resolve(true);
  st.rebuilding.set('u', inflight);
  st.rebuildFailAt.set('u', 1);
  vecCore.invalidateAll(st);
  assert.equal(st.mem.size, 0);
  assert.equal(st.loaded, false);
  assert.equal(st.rebuildFailAt.size, 0, '换了一批数据，旧的失败冷却不该压着新数据不重建');
  assert.equal(st.rebuilding.get('u'), inflight, '★铁律 0：在途重建的 Promise 原样留着，等待者不会悬挂');
  assert.equal(await inflight, true);
  writeVec(root, 'u', ['k1', 'k2', 'k3']);
  assert.equal(vecCore.chunkCount(st, 'u'), 3, '懒加载生效：下一次使用从盘全量重读');
});

// ═══ 失效登记册 ═══

test('T110-G invalidateAllStores：逐件容错、失败如实返回、绝不假报成功', async () => {
  _resetInvalidatorsForTest();
  let ok1 = 0;
  registerInvalidator({ name: '好件', run: () => { ok1++; } });
  registerInvalidator({ name: '坏件', run: () => { throw new Error('故意坏了'); } });
  const r = await invalidateAllStores('测试');
  assert.deepEqual(r.ran, ['好件']);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].name, '坏件');
  assert.equal(r.failed[0].error, '故意坏了');
  assert.equal(ok1, 1, '一件失败不连累其余');
  // 同名重复登记以最后一次为准（不会越堆越多）
  registerInvalidator({ name: '坏件', run: async () => { /* 这回是好的 */ } });
  const r2 = await invalidateAllStores('测试二');
  assert.equal(r2.failed.length, 0);
  assert.deepEqual(r2.ran, ['好件', '坏件']);
  _resetInvalidatorsForTest();
  const r3 = await invalidateAllStores('清空后');
  assert.deepEqual(r3, { ran: [], failed: [] });
});

test('T110-J hotReloadWorkspaces：逐键刷、单键失败不连累其余、错误原话汇总', async () => {
  _resetInvalidatorsForTest();
  const seen: string[] = [];
  registerKeyReloader({ name: '记录件', run: (k) => { seen.push(k); } });
  registerKeyReloader({ name: '挑食件', run: (k) => { if (k === 'b') throw new Error('这个键刷不动'); } });
  let onceCalls = 0;
  registerKeyReloader({ name: '全量件', oncePerBatch: true, run: () => { onceCalls++; } });
  await assert.rejects(() => hotReloadWorkspaces(['a', 'b']), /挑食件\(b\)：这个键刷不动/);
  assert.deepEqual(seen, ['a', 'b'], '一件失败不连累其余键');
  assert.equal(onceCalls, 1, 'oncePerBatch 的件一批只跑一次（别按键数把整库重扫好几遍）');
  // 同名以最后一次为准
  registerKeyReloader({ name: '挑食件', run: () => { /* 改好了 */ } });
  await hotReloadWorkspaces(['a', 'b']); // 不再抛
  assert.deepEqual(seen, ['a', 'b', 'a', 'b']);
  _resetInvalidatorsForTest();
});

// ═══ 恢复期旗标 ═══

test('T110-H 恢复期旗标：只挡写、不挡读；重入计数；多清一次也不出错', () => {
  assert.equal(isRestoreInProgress(), false, '默认不在恢复期');
  assert.equal(runGate('GET').passed, true, '平时读放行');
  assert.equal(runGate('POST').passed, true, '平时写也放行（旗标没置位就一次都不许拦）');
  beginRestore();
  beginRestore(); // 重入
  const post = runGate('POST');
  assert.equal(post.passed, false);
  assert.equal(post.status, 409);
  assert.equal(post.body?.code, 'restore-in-progress');
  assert.equal(post.body?.error, RESTORE_BUSY_TEXT);
  assert.equal(runGate('GET').passed, true, '★读照常放行——面板不瞎');
  assert.equal(runGate('HEAD').passed, true);
  assert.equal(runGate('OPTIONS').passed, true, '预检不许被 409 卡');
  endRestore();
  assert.equal(isRestoreInProgress(), true, '重入计数：内层的 end 不会提前清掉');
  endRestore();
  assert.equal(isRestoreInProgress(), false);
  endRestore(); // 多清一次
  assert.equal(isRestoreInProgress(), false, '守卫生效，绝不出负数');
  assert.equal(runGate('POST').passed, true);
});

test('T110-I 恢复期并发 5 个写请求 5/5 得 409，清旗标后写入 1/1 放行', () => {
  beginRestore();
  const rs = [0, 1, 2, 3, 4].map(() => runGate('POST'));
  assert.equal(rs.filter((r) => r.status === 409).length, 5, '5 个并发写全部 409');
  for (const r of rs) assert.equal(r.body?.error, RESTORE_BUSY_TEXT, '文案逐条一致');
  endRestore();
  const after = runGate('POST');
  assert.equal(after.passed, true, '恢复完成后写入放行（无需重启）');
  assert.equal(after.status, 0, '零 409');
});

test('T110-K 假 req 无 method 也按读放行（绝不因缺字段把请求错拦成 409）', () => {
  beginRestore();
  let passed = false;
  restoreGate(
    {} as unknown as Parameters<typeof restoreGate>[0],
    { status: () => ({ json: () => undefined }) } as unknown as Parameters<typeof restoreGate>[1],
    (() => { passed = true; }) as unknown as Parameters<typeof restoreGate>[2],
  );
  endRestore();
  assert.equal(passed, true, 'method 缺失按 GET 处理＝放行');
});
