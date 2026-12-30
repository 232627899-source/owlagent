/**
 * X-04 对话库按会话分片（2026-09-16）的行为测试——全部真读写临时数据根，断言落在「新开实例从盘上读回」与文件存在性 / 修改时刻上。
 *
 * 钉的是这几件事（每一件都对应一个会丢数据或恢复不了的窗口）：
 *  ① 首启迁移：老单文件一次性迁成分片，工作区（含中文、大写键）与顺序、每个会话逐字段一致；原文件改名留底；
 *  ② 只写变了的：改一个会话只重写它自己那份（别的会话文件修改时刻不动）；重启后顺序不乱；删除真删、不留残件；
 *  ③ 崩溃残局：会话文件在、顺序表没来得及写 → 照样读回（接在后面）；删到一半的 .trash → 算已删；坏文件 → 留证跳过、别的照读；
 *  ④ 迁移没成（原数据有重复 id）→ 退回老单文件、原文件一个字节不动、照常读写；
 *  ⑤ 回退过旧版又升回来：旧版写的单文件被并进分片（新的覆盖旧的、多出来的加进来）；
 *  ⑥ 重读：数据根没被整目录换（交接导入）→ 先冲内存里的待落盘改动；被整目录换了（一键恢复）→ 内存旧态绝不写回去；
 *  ⑦ 一键恢复整目录替换：新格式备份恢复＝回到备份那一刻（备份之后新建的对话不留）；老格式备份恢复到分片库＝按老单文件重新迁移；
 *     只带分片目录的包也认得是自家备份；迁移过程件 / 留底件不进备份；
 *  ⑧ 交接：按数据根读两种格式都认；并入只加本机没有的工作区。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConversationStore,
  addConversationUsersToDataRoot,
  readConversationUsersFromDataRoot,
  type StoredConversation,
} from '../../src/chat/conversations.js';
import { shardSeg } from '../../src/core/strbits.js';
import { retryBusySync } from '../../src/core/safe-store.js';
import { copyDirSync } from '../../src/core/copy-dir.js';
import { applyZipToDirectory, backupExcluded, zipDirectoryToChunks } from '../../src/core/zip.js';

const roots: string[] = [];
after(() => {
  for (const r of roots) {
    try {
      fs.rmSync(r, { recursive: true, force: true });
    } catch {
      /* 临时目录清不掉不影响判定 */
    }
  }
});
function tmpRoot(): string {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-convshard-'));
  roots.push(r);
  return r;
}
const conv = (id: string, title: string, updatedAt: number, text = '内容'): StoredConversation => ({
  id,
  title,
  updatedAt,
  messages: [{ role: 'user', content: `${text}·${id}`, at: updatedAt }],
});
const shardFile = (root: string, user: string, id: string): string => path.join(root, 'conversations', shardSeg(user), shardSeg(id) + '.json');
const orderFile = (root: string, user: string): string => path.join(root, 'conversations', shardSeg(user), '_order.json');
const writeLegacy = (root: string, users: Record<string, StoredConversation[]>): void =>
  fs.writeFileSync(path.join(root, 'conversations.json'), JSON.stringify({ users }), 'utf8');
const idsOf = (list: StoredConversation[]): string[] => list.map((c) => c.id);
/** 把一批文件的修改时刻拨到很早以前——之后谁被重写，修改时刻一比就知道（不受同一毫秒影响）。 */
function ageFiles(files: string[]): void {
  const old = new Date(Date.now() - 3600_000);
  for (const f of files) fs.utimesSync(f, old, old);
}

test('分片①：老单文件首启迁移——工作区（中文 / 大写键）、顺序、原字段一致；revision/消息 ID 增量升级且重启稳定', () => {
  const root = tmpRoot();
  const users = {
    用户: [conv('c3', '第三', 3), conv('c1', '第一', 1), conv('c2', '第二', 2)],
    Admin: [conv('a1', '管理员', 5)],
    empty: [],
  };
  const originalFields = (list: StoredConversation[]): StoredConversation[] => list.map((c) => {
    const copy = { ...c, messages: c.messages.map((m) => ({ ...m })) };
    delete copy.revision;
    delete copy.messageTombstones;
    for (const m of copy.messages) delete m.id;
    return copy;
  });
  writeLegacy(root, users);
  const store = new ConversationStore(root);
  const upgraded = store.list('用户');
  assert.deepEqual(idsOf(upgraded), ['c3', 'c1', 'c2'], '顺序与原来数组位置一致（不是按时间重排）');
  assert.deepEqual(originalFields(upgraded), users.用户, '升级前的字段逐字段一致');
  assert.deepEqual(originalFields(store.list('Admin')), users.Admin);
  assert.ok(upgraded.every((c) => c.revision === 0 && c.messages.every((m) => !!m.id)), '读取时补齐 revision 0 与稳定消息 ID');
  const messageIds = upgraded.map((c) => c.messages.map((m) => m.id));
  assert.ok(fs.existsSync(path.join(root, 'conversations', '_format.json')), '格式标记已写');
  assert.ok(fs.existsSync(shardFile(root, '用户', 'c2')), '每个会话一个文件');
  assert.notEqual(shardSeg('Admin'), 'admin', '带大写的键散列，杜绝 Windows 上 Admin / admin 撞进同一个目录');
  assert.equal(fs.existsSync(path.join(root, 'conversations.json')), false, '原文件不再留在原名（不再被当成真源）');
  assert.ok(fs.readdirSync(root).some((f) => f.startsWith('conversations.json.migrated-')), '原文件改名留底、绝不删');
  // 重启读回：原字段保持一致，确定性老消息 ID 不因此前没有整库重写而变化。
  const again = new ConversationStore(root);
  const againList = again.list('用户');
  assert.deepEqual(originalFields(againList), users.用户);
  assert.deepEqual(againList.map((c) => c.messages.map((m) => m.id)), messageIds);
  assert.deepEqual(again.list('empty'), []);
  assert.deepEqual(again.usernames().sort(), ['Admin', 'empty', '用户'].sort());
});

test('分片②：改一个会话只重写它自己；重启后顺序不乱；删除真删、不留残件', () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  for (let i = 1; i <= 5; i++) store.upsert('u', conv(`c${i}`, `标题${i}`, i));
  store.flushNow();
  const files = [1, 2, 3, 4, 5].map((i) => shardFile(root, 'u', `c${i}`));
  ageFiles(files);
  const before = files.map((f) => fs.statSync(f).mtimeMs);
  store.upsert('u', { ...conv('c2', '标题2·改过', 9) });
  store.flushNow();
  const after = files.map((f) => fs.statSync(f).mtimeMs);
  assert.notEqual(after[1], before[1], '改的那个会话被重写了');
  assert.deepEqual([after[0], after[2], after[3], after[4]], [before[0], before[2], before[3], before[4]], '没改的会话文件一个都没被重写');
  const back = new ConversationStore(root);
  assert.deepEqual(idsOf(back.list('u')), ['c2', 'c5', 'c4', 'c3', 'c1'], '重启后顺序＝改动挪到最前的那个顺序');
  assert.equal(back.titleOf('u', 'c2'), '标题2·改过');
  back.remove('u', ['c4']);
  back.flushNow();
  assert.equal(fs.existsSync(shardFile(root, 'u', 'c4')), false, '删掉的会话文件真删了');
  assert.equal(fs.readdirSync(path.dirname(orderFile(root, 'u'))).some((n) => n.endsWith('.trash')), false, '不留删到一半的残件');
  assert.deepEqual(idsOf(new ConversationStore(root).list('u')), ['c2', 'c5', 'c3', 'c1'], '重启后删掉的不再出现');
  // 整批同步只列一个（2026-09-18 起逐条合并·绝不删——原「数组里没了就没了」的整批覆盖会把没列进来的对话连文件抹掉，
  //   见 unit/conv-bulk-sync-safe.test.ts）：列进来的挪到最前、标题照改，其余会话与它们的分片文件原样都在；删会话只走 remove。
  const s3 = new ConversationStore(root);
  s3.replaceAll('u', [conv('c1', '只留一个', 10)]);
  s3.flushNow();
  assert.deepEqual(idsOf(new ConversationStore(root).list('u')), ['c1', 'c2', 'c5', 'c3']);
  assert.equal(fs.existsSync(shardFile(root, 'u', 'c2')), true);
});

test('分片③：崩溃残局——会话写了顺序表没写 → 照样读回；删到一半的 .trash 算已删；坏文件留证跳过、别的照读', () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  store.upsert('u', conv('c1', '一', 1));
  store.upsert('u', conv('c2', '二', 2));
  store.flushNow();
  // 模拟「崩在写完会话文件、写顺序表之前」：直接丢一个顺序表里没有的会话文件进去
  fs.writeFileSync(shardFile(root, 'u', 'c9'), JSON.stringify(conv('c9', '崩溃窗口里新写的', 9)), 'utf8');
  // 模拟「崩在改名成 .trash 之后」：c1 已被挪成 .trash，顺序表还列着它
  retryBusySync(() => fs.renameSync(shardFile(root, 'u', 'c1'), shardFile(root, 'u', 'c1') + '.trash'));
  const back = new ConversationStore(root);
  const ids = idsOf(back.list('u'));
  assert.ok(ids.includes('c9'), '顺序表里没有、文件在的会话绝不丢（接在后面）');
  assert.ok(!ids.includes('c1'), '.trash＝已经删了');
  assert.equal(fs.existsSync(shardFile(root, 'u', 'c1') + '.trash'), false, '读的时候顺手收掉 .trash 残件');
  // 坏文件：留证跳过，别的会话照读
  const bad = shardFile(root, 'u', 'c2');
  fs.writeFileSync(bad, '{ 这不是 JSON', 'utf8');
  const back2 = new ConversationStore(root);
  assert.deepEqual(idsOf(back2.list('u')).sort(), ['c9'], '坏掉的那一个跳过，别的照读');
  assert.ok(fs.readdirSync(path.dirname(bad)).some((n) => n.startsWith(path.basename(bad) + '.corrupt-')), '坏文件原样留证（不删、不当空覆盖）');
});

test('分片④：迁移没成（原数据里有重复 id）→ 退回老单文件，原文件原样、照常读写', () => {
  const root = tmpRoot();
  writeLegacy(root, { u: [conv('dup', '甲', 1), conv('dup', '乙', 2), conv('ok', '丙', 3)] });
  const legacy = path.join(root, 'conversations.json');
  const sizeBefore = fs.statSync(legacy).size;
  const store = new ConversationStore(root);
  assert.equal(store.list('u').length, 3, '三条一条不少（拆开会把重复的合成一条，所以宁可不迁）');
  assert.equal(fs.existsSync(path.join(root, 'conversations', '_format.json')), false, '没有迁成分片');
  assert.equal(fs.statSync(legacy).size, sizeBefore, '原文件一个字节没动');
  store.upsert('u', conv('new', '退回老单文件后照常能写', 9));
  store.flushNow();
  assert.ok(fs.statSync(legacy).size > sizeBefore, '写进了老单文件');
  assert.equal(new ConversationStore(root).titleOf('u', 'new'), '退回老单文件后照常能写', '重启读回');
});

test('分片⑤：回退过旧版又升回来——旧版写的单文件被并进分片（更新的覆盖、多出来的加进来），并完改名留底', () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  store.upsert('u', conv('c1', '分片里的旧标题', 1));
  store.upsert('u', conv('c2', '分片里更新的', 50));
  store.flushNow();
  // 旧版程序（只认单文件）写出：c1 改了标题且更新、c2 还是它看到的老样子、c3 是它新建的
  writeLegacy(root, { u: [conv('c1', '旧版里改过的标题', 20), conv('c2', '旧版里的老样子', 10), conv('c3', '旧版里新建的', 30)] });
  const back = new ConversationStore(root);
  assert.equal(back.titleOf('u', 'c1'), '旧版里改过的标题', '旧版里更新的那份覆盖分片里的旧的');
  assert.equal(back.titleOf('u', 'c2'), '分片里更新的', '分片里更新的不被旧版的老样子盖掉');
  assert.equal(back.titleOf('u', 'c3'), '旧版里新建的', '旧版新建的会话并进来');
  assert.equal(fs.existsSync(path.join(root, 'conversations.json')), false);
  assert.ok(fs.readdirSync(root).some((f) => f.startsWith('conversations.json.merged-')), '并完改名留底');
  assert.equal(new ConversationStore(root).titleOf('u', 'c3'), '旧版里新建的', '并进来的已落盘（重启读回）');
});

test('分片⑥：重读——交接导入没换目录 → 先冲待落盘改动；一键恢复换了目录 → 内存旧态绝不写回去', () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  store.upsert('老用户', conv('c1', '已落盘', 1));
  store.flushNow();
  store.upsert('老用户', conv('c2', '还在防抖窗口里没落盘', 2)); // 不 flush
  addConversationUsersToDataRoot(root, { 新用户: [conv('n1', '交接进来的', 5)] });
  store.invalidate();
  assert.equal(store.titleOf('新用户', 'n1'), '交接进来的', '重读后看得到交接进来的工作区');
  assert.equal(new ConversationStore(root).titleOf('老用户', 'c2'), '还在防抖窗口里没落盘', '交接导入重读前先把别人的待落盘改动冲下去（一条不丢）');

  // 一键恢复：整个分片目录被换成一份「备份那一刻」的
  const snap = tmpRoot();
  const snapStore = new ConversationStore(snap);
  snapStore.upsert('老用户', conv('s1', '备份那一刻的对话', 1));
  snapStore.flushNow();
  store.upsert('老用户', conv('c3', '恢复前内存里的旧态', 3)); // 不 flush
  // 刚写完的分片可能正被杀软/索引扫着（Windows 上目录里有文件被打开就拒绝整目录改名）——与产品同一个退避重试
  retryBusySync(() => fs.renameSync(path.join(root, 'conversations'), path.join(root, 'conversations-aside')));
  copyDirSync(path.join(snap, 'conversations'), path.join(root, 'conversations'));
  fs.utimesSync(path.join(root, 'conversations', '_format.json'), new Date(), new Date(Date.now() + 5000)); // 换目录后格式标记签名必变
  store.invalidate();
  assert.deepEqual(idsOf(store.list('老用户')), ['s1'], '恢复后就是备份那一刻');
  assert.equal(new ConversationStore(root).titleOf('老用户', 'c3'), undefined, '恢复前内存里的旧态没被写回去盖掉恢复结果');
});

test('分片⑦：一键恢复整目录替换——新格式备份回到那一刻；老格式备份恢复到分片库按老单文件重新迁移；只带分片目录的包也认', async () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  store.upsert('u', conv('b1', '备份里有', 1));
  store.upsert('u', conv('b2', '备份里也有', 2));
  store.flushNow();
  fs.writeFileSync(path.join(root, 'models.json'), '{}', 'utf8');
  const chunks: Buffer[] = [];
  await zipDirectoryToChunks(root, (b) => {
    chunks.push(b);
  });
  const backup = Buffer.concat(chunks);
  store.upsert('u', conv('late', '备份之后才新建的', 9));
  store.flushNow();
  await applyZipToDirectory(backup, root, { onCommitStart: () => store.flushNow() });
  store.invalidate();
  assert.deepEqual(idsOf(store.list('u')).sort(), ['b1', 'b2'], '恢复＝回到备份那一刻：备份之后新建的对话不留（与单文件时代语义一致）');
  assert.equal(fs.readdirSync(root).some((f) => f.startsWith('_restore-prev-conversations-')), false, '落位成功后挪开的旧目录已清掉');

  // 老格式备份（只有单文件）恢复到已是分片的数据根
  const oldRoot = tmpRoot();
  writeLegacy(oldRoot, { u: [conv('o1', '老格式备份里的', 1)] });
  fs.writeFileSync(path.join(oldRoot, 'models.json'), '{}', 'utf8');
  const oldChunks: Buffer[] = [];
  await zipDirectoryToChunks(oldRoot, (b) => {
    oldChunks.push(b);
  });
  await applyZipToDirectory(Buffer.concat(oldChunks), root);
  store.invalidate();
  assert.deepEqual(idsOf(store.list('u')), ['o1'], '老格式备份恢复后就是它那一刻（旧分片目录整个换掉、按单文件重新迁移）');
  assert.ok(fs.existsSync(path.join(root, 'conversations', '_format.json')), '重新迁成了分片');

  // 只带分片目录的包（没有 models.json 等其它锚点）也认得是自家备份
  const onlyConv = tmpRoot();
  const s2 = new ConversationStore(onlyConv);
  s2.upsert('u', conv('x1', '只有对话', 1));
  s2.flushNow();
  const c3: Buffer[] = [];
  await zipDirectoryToChunks(onlyConv, (b) => {
    c3.push(b);
  });
  const target = tmpRoot();
  const r = await applyZipToDirectory(Buffer.concat(c3), target);
  assert.ok(r.applied > 0, '只带分片目录的包被认成自家备份并落位');
  assert.equal(new ConversationStore(target).titleOf('u', 'x1'), '只有对话');
});

test('分片⑦b：迁移过程件与留底件不进备份；分片本体照常进', () => {
  assert.equal(backupExcluded('conversations.json.migrated-1780000000000'), true);
  assert.equal(backupExcluded('conversations.json.merged-1780000000000'), true);
  assert.equal(backupExcluded('conversations.migrating-1780000000000/u/c1.json'), true);
  assert.equal(backupExcluded('conversations.incomplete-1780000000000/_format.json'), true);
  assert.equal(backupExcluded('conversations.bak-inline-images-1780000000000/u/c1.json'), true);
  assert.equal(backupExcluded('_restore-prev-conversations-1-2/u/c1.json'), true);
  assert.equal(backupExcluded('conversations/u/c1.json.trash'), true);
  assert.equal(backupExcluded('conversations/_format.json'), false, '格式标记照常进备份');
  assert.equal(backupExcluded('conversations/~abc/_order.json'), false, '顺序表照常进备份');
  assert.equal(backupExcluded('conversations/~abc/c1.json'), false, '会话本体照常进备份');
  assert.equal(backupExcluded('conversations.json'), false, '老格式本体照常进备份（迁移没成的数据根还在用它）');
});

test('分片⑧：交接——按数据根读两种格式都认；并入只加本机没有的工作区、已有的绝不覆盖', () => {
  const legacyRoot = tmpRoot();
  writeLegacy(legacyRoot, { 甲: [conv('l1', '老格式', 1)] });
  assert.equal(readConversationUsersFromDataRoot(legacyRoot).甲[0].title, '老格式', '老单文件照读');
  assert.equal(addConversationUsersToDataRoot(legacyRoot, { 乙: [conv('l2', '并进老格式', 2)] }).length, 1);
  assert.equal(fs.existsSync(path.join(legacyRoot, 'conversations', '_format.json')), false, '老格式数据根照老写法并（不擅自改格式）');
  assert.equal(readConversationUsersFromDataRoot(legacyRoot).乙[0].title, '并进老格式');

  const shardRoot = tmpRoot();
  const store = new ConversationStore(shardRoot);
  store.upsert('甲', conv('s1', '分片里的', 1));
  store.flushNow();
  assert.deepEqual(addConversationUsersToDataRoot(shardRoot, { 甲: [conv('evil', '想盖掉已有工作区', 9)], 丙: [conv('s3', '新工作区', 3)] }), ['丙'], '已有的工作区跳过、只并本机没有的');
  const read = readConversationUsersFromDataRoot(shardRoot);
  assert.deepEqual(idsOf(read.甲), ['s1'], '已有工作区一个字没动');
  assert.equal(read.丙[0].title, '新工作区');
  const fresh = tmpRoot();
  assert.deepEqual(addConversationUsersToDataRoot(fresh, { 丁: [conv('f1', '全新数据根', 1)] }), ['丁']);
  assert.equal(new ConversationStore(fresh).titleOf('丁', 'f1'), '全新数据根', '全新数据根按分片写，对话库照读');

  // 老单文件坏了：与改造前交接的读法逐字一致——留证、抛出来（交接包绝不悄悄少掉全部对话）
  const broken = tmpRoot();
  fs.writeFileSync(path.join(broken, 'conversations.json'), '{"users":{"甲":[', 'utf8');
  assert.throws(() => readConversationUsersFromDataRoot(broken), '坏文件照旧抛，不当空的交出去');
  assert.ok(fs.readdirSync(broken).some((f) => f.startsWith('conversations.json.corrupt-')), '坏文件照旧留证');
});

test('分片⑦c：一键恢复分片格式备份时，盘上留着的老单文件一起挪开——恢复＝备份那一刻，绝不把老单文件当「旧版程序写的」并进来', async () => {
  const src = tmpRoot();
  const s = new ConversationStore(src);
  s.upsert('u', conv('b1', '备份里有', 1));
  s.flushNow();
  fs.writeFileSync(path.join(src, 'models.json'), '{}', 'utf8');
  const chunks: Buffer[] = [];
  await zipDirectoryToChunks(src, (b) => {
    chunks.push(b);
  });
  // 目标数据根还是老单文件（迁移没成的实例），里面有备份里没有的会话
  const target = tmpRoot();
  writeLegacy(target, { u: [conv('stale', '恢复前老单文件里的', 9)] });
  await applyZipToDirectory(Buffer.concat(chunks), target);
  assert.equal(fs.existsSync(path.join(target, 'conversations.json')), false, '老单文件被挪开了');
  assert.deepEqual(idsOf(new ConversationStore(target).list('u')), ['b1'], '恢复后就是备份那一刻，老单文件里的没被并进来');
  assert.equal(fs.readdirSync(target).some((f) => f.startsWith('_restore-prev-')), false, '落位成功后挪开的都清掉了');
});


test('后台刷盘不阻塞其他账号，刷新期间的新编辑、删除、强制冲刷都优先', async (t) => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  store.upsert('u', conv('a', '初始', 1));
  store.upsert('u', conv('b', '保留', 1));
  store.flushNow();
  const original = fs.promises.writeFile;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['edit', 'force', 'delete']) {
    let resume!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const hook = t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof original>) => {
      if (String(args[0]).startsWith(shardFile(root, 'u', 'a') + '.tmp-')) {
        started();
        await gate;
      }
      return original(...args);
    });
    try {
      store.upsert('u', conv('a', '在途版本', 2));
      t.mock.timers.tick(400);
      await entered;
      store.upsert('other', conv('a', '独立账号', 3));
      assert.equal(store.titleOf('other', 'a'), '独立账号');
      if (action === 'delete') store.remove('u', ['a']);
      else store.upsert('u', conv('a', '新版本' + action, 4));
      if (action === 'force') store.flushNow();
      resume();
      // 让真实异步写入和随后的原子替换结束，重新打开磁盘确认结果。
      for (const end = Date.now() + 5000; Date.now() < end;) { // 按时间等：电脑忙的时候，转固定圈数不够
        const disk = new ConversationStore(root);
        if (disk.titleOf('other', 'a') === '独立账号' &&
            (action === 'delete' ? !fs.existsSync(shardFile(root, 'u', 'a')) :
              disk.titleOf('u', 'a') === '新版本' + action)) break;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      const disk = new ConversationStore(root);
      assert.equal(disk.titleOf('other', 'a'), '独立账号');
      assert.equal(disk.titleOf('u', 'b'), '保留');
      if (action === 'delete') assert.equal(fs.existsSync(shardFile(root, 'u', 'a')), false);
      else assert.equal(disk.titleOf('u', 'a'), '新版本' + action);
    } finally {
      resume();
      hook.mock.restore();
    }
  }
});

// 写盘采用临时文件 + 原子替换。核对文件身份与纳秒时间，连“原样重写”也应被发现。
function shardIdentity(file: string) {
  const { ino, mtimeNs, size } = fs.statSync(file, { bigint: true });
  return { ino, mtimeNs, size };
}

test('已交付任务只从磁盘核对目标会话，不扫描或整理旁人的分片', (t) => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  const user = 'r:甲组', id = '同名会话/一';
  for (const other of ['u2', 'u3', user]) {
    store.upsert(other, conv(id, '交接', 1));
    store.upsert(other, conv('older', '历史', 2));
  }
  store.flushNow();
  const bad = shardFile(root, 'u3', 'older');
  const original = fs.readFileSync(bad);
  fs.writeFileSync(bad, '{incomplete');
  const broken = shardIdentity(bad);
  const read = t.mock.method(fs, 'readFileSync');
  const msg = { role: 'assistant' as const, jobId: 'qa-confirm', content: '已核对' };
  assert.equal(store.appendMessageDurable(user, id, msg), true);
  const files = read.mock.calls.map((call) => String(call.arguments[0]));
  read.mock.restore();
  const convFiles = files.filter((f) => f.startsWith(path.join(root, 'conversations') + path.sep) && !path.basename(f).startsWith('_'));
  assert.deepEqual(convFiles, [shardFile(root, user, id)]);
  assert.ok(files.includes(orderFile(root, user)));
  assert.ok(!files.includes(orderFile(root, 'u2')));
  assert.deepEqual(shardIdentity(bad), broken);
  fs.writeFileSync(bad, original);
  const reopened = new ConversationStore(root);
  assert.equal(reopened.getOne(user, id)?.messages.at(-1)?.jobId, msg.jobId);
  assert.equal(reopened.getOne('u2', id)?.messages.length, 1);
});

test('同一作业重复确认不改变版本或会话顺序，后到的正文、来源和附件仍然补齐', () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  const msg = { role: 'assistant' as const, jobId: 'repeat-job', content: '草稿', at: 12 };
  const leadUser = { role: 'user' as const, content: '请出清单', at: 10, id: 'lead-123' };
  assert.ok(store.appendMessageDurable('u', 'c1', msg, { leadUser }));
  store.upsert('u', conv('c2', '最新', 24));
  store.flushNow();
  const before = new ConversationStore(root).getOne('u', 'c1');
  const identity = shardIdentity(shardFile(root, 'u', 'c1'));
  assert.ok(store.appendMessageDurable('u', 'c1', msg, { leadUser }));
  assert.deepEqual(shardIdentity(shardFile(root, 'u', 'c1')), identity);
  const reopened = new ConversationStore(root);
  assert.deepEqual(reopened.getOne('u', 'c1'), before);
  assert.deepEqual(reopened.list('u').map((c) => c.id), ['c2', 'c1']);
  const replyModel = { model: 'same-model', provider: '甲', fallback: true };
  const docs = [{ url: '/doc/1', name: '交接.pdf' }];
  assert.ok(store.appendMessageDurable('u', 'c1', { ...msg, content: '改稿', replyModel }));
  assert.ok(store.appendMessageDurable('u', 'c1', { ...msg, content: '最终交接清单', docs }));
  assert.ok(store.appendMessageDurable('u', 'c1', { ...msg, images: ['/pic'], videos: ['/film'] }));
  const conv1 = new ConversationStore(root).getOne('u', 'c1')!;
  assert.deepEqual(conv1.messages.map((m) => m.content), ['请出清单', '最终交接清单']);
  assert.deepEqual(conv1.messages[1].replyModel, replyModel);
  assert.deepEqual(conv1.messages[1].docs, docs);
  assert.deepEqual(conv1.messages[1].images, ['/pic']);
  assert.deepEqual(conv1.messages[1].videos, ['/film']);
});

test('作业交付须核对磁盘归属、删除标记和实际内容，不能拿缓存或其他用户同名会话作证', () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  const msg = { role: 'assistant' as const, content: '完整答复', jobId: 'same-job', at: 10 };
  for (const user of ['u', 'v']) assert.ok(store.appendMessageDurable(user, 'c', msg));
  const file = shardFile(root, 'u', 'c');
  const order = orderFile(root, 'u');
  const body = fs.readFileSync(file, 'utf8');
  const identity = shardIdentity(file);
  const index = fs.readFileSync(order, 'utf8');
  const confirm = () => store.appendMessageDurable('u', 'c', msg);
  for (const patch of [{ user: 'v' }, { conversationTombstones: [{ id: 'c', revision: 7, deletedAt: 8 }] }]) {
    fs.writeFileSync(order, JSON.stringify({ ...JSON.parse(index), ...patch }));
    assert.equal(confirm(), false);
    assert.deepEqual(shardIdentity(file), identity);
  }
  fs.writeFileSync(order, index);
  for (const patch of [{ id: 'other' }, { messages: [{ ...msg, content: '完整' }] }, { messages: [{ ...msg, role: 'user' }] }]) {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(body), ...patch }));
    assert.equal(confirm(), false);
  }
  fs.writeFileSync(file, '{incomplete');
  const damaged = shardIdentity(file);
  assert.equal(confirm(), false);
  assert.deepEqual(shardIdentity(file), damaged);
  fs.writeFileSync(file, body);
  const marker = path.join(root, 'conversations', '_format.json');
  fs.renameSync(marker, marker + '.pending');
  assert.equal(confirm(), false);
  fs.renameSync(marker + '.pending', marker);
  assert.equal(confirm(), true);
});

test('相同作业确认时能补上迟到的用户原文，也不会恢复已显式删除的会话', () => {
  const root = tmpRoot();
  const store = new ConversationStore(root);
  const msg = { role: 'assistant' as const, jobId: 'late-lead', at: 20, content: '补测满载返航' };
  const leadUser = { role: 'user' as const, at: 10, content: '二号车还缺什么？' };
  assert.ok(store.appendMessageDurable('u', 'c', msg));
  assert.ok(store.appendMessageDurable('u', 'c', msg, { leadUser }));
  assert.ok(store.appendMessageDurable('u', 'c', msg, { leadUser }));
  assert.deepEqual(new ConversationStore(root).getOne('u', 'c')?.messages.map((m) => m.content), [leadUser.content, msg.content]);
  store.remove('u', ['c']);
  store.flushNow();
  assert.ok(store.appendMessageDurable('u', 'c', msg, { leadUser }));
  assert.equal(new ConversationStore(root).getOne('u', 'c'), undefined);
});
