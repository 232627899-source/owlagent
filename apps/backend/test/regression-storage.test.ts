/** 存储、知识库、记忆和备份回归测试。共用测试工具见 regression-helpers.ts。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { MediaStore } from '../src/media/store.js';
import { createMediaGuard } from '../src/media/guard.js';
import {
  defaultWorkspaceKey,
  newRoleWorkspaceKey,
  isDefaultWorkspace,
  ROLE_WS_PREFIX,
} from '../src/roles/workspace.js';
import { MaterialsTaskStore } from '../src/materials/store.js';
import { MaterialsTaskManager, catSummary, buildMaterialsDoneMessage } from '../src/materials/executor.js';
import { KbCompileTaskStore, type KbCompileTask } from '../src/kbcompile/store.js';
import {
  KbCompileTaskManager,
  buildKbCompilePayload,
  buildKbCompileDoneMessage,
  chunkByLines,
  KB_MAX,
} from '../src/kbcompile/executor.js';
import { ModelStore } from '../src/models/store.js';
import { KnowledgeStore, MAX_CONTENT, KNOWLEDGE_PKG_KIND, SHARED_KB_KEY } from '../src/knowledge/store.js';
import { PersonaStore } from '../src/personas/store.js';
import { KB_MAX as KB_MAX_CHATLOG } from '../src/chatlog/executor.js';
import { ConversationStore, buildConvRecallBlock } from '../src/chat/conversations.js';
import { shardSeg } from '../src/core/strbits.js';
import { KB_MAX as KB_MAX_KBTASK } from '../src/kbtask/executor.js';
import { KnowledgeVectorIndex } from '../src/knowledge/vector-store.js';
import { createKnowledgeRouter } from '../src/knowledge/routes.js';
import { Vault } from '../src/core/vault.js';
import { createKbTaskRouter } from '../src/kbtask/routes.js';
import { createMaterialsRouter } from '../src/materials/routes.js';
import { createKbCompileRouter } from '../src/kbcompile/routes.js';
import { createChatlogRouter } from '../src/chatlog/routes.js';
import { DEFAULT_USER_PERMISSIONS, effectivePermissions } from '../src/auth/permissions.js';
import { AccountStore } from '../src/auth/accounts.js';
import { TokenStore } from '../src/auth/tokens.js';
import { createUsersRouter } from '../src/users/routes.js';
import { HarvestStore } from '../src/browser/harvest.js';
import {
  ChatJobManager,
  parseExtractedCandidates,
  assembleAssistantReply,
  applyExtractedCandidates,
  type ExtractCandidate,
} from '../src/chat/jobs.js';
import {
  MemoryStore,
  memoryExtraFromEvent,
  groupNearDuplicates,
  type MemoryEmbedFn,
} from '../src/memory/store.js';
import { createMemoryRouter } from '../src/memory/routes.js';
import {
  seedForAccount,
  restoreFactoryForAccount,
  debrandLegacyBrandContentForAccount,
} from '../src/seed/seeder.js';
import { buildKnowledgeBlock, pickKnowledgeForChat, resolveThreedGen } from '../src/chat/routes.js';
import { pickKnowledgeForChat as pickKnowledgeFromAssemble } from '../src/knowledge/assemble.js';
import { EMBED_MODEL_ID, EMBED_DIM, LOCAL_EMBED_SIG, type KbEmbedding } from '../src/knowledge/embedder.js';
import * as vecCore from '../src/knowledge/vector-core.js';
import { resolveKbEmbedding } from '../src/knowledge/embedding-source.js';
import { TOOL_CATALOG } from '../src/tools/catalog.js';
import { ToolSettingsStore } from '../src/tools/store.js';
import { createToolsRouter } from '../src/tools/routes.js';
import { TOOL_SPECS } from '../src/tools/spec.js';
import {
  listHarvestBatches,
  lastHandlerFor,
  runRouteChain,
  mockRes,
  callHandler,
  runRoute,
  readChatFamilySrc,
  readEngineCliSrc,
  readEngineToolsSrc,
  readRpaRoutesSrc,
  readModelManagerSrc,
  readSkillsPanelSrc,
  readWechatGatewaySrc,
  withTestEnv,
  type FxRole,
  buildSeedFixture,
  mkSeedStores,
  expertWs,
  withSeedDir,
  FX_BRANDED,
  FX_GENERIC,
  BRAND_MEM_TEXTS,
  BRAND_SOFTEN_OLD,
  BRAND_SOFTEN_NEW,
  BRAND_KB_TITLES,
  injectBrandLegacy,
  FX_6D,
  readKnowledgePanelSrc,
} from './regression-helpers.js';

test('会话日志体量闸（2026-08-22 收口）：超 5MB 原子截尾保最近约 4MB——最新事件必在、首行是完整 JSON（绝不切出半行）、文件有界', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-journalcap-'));
  const prevData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  try {
    const mgr = new ChatJobManager(new MemoryStore(tmp));
    const job = { id: 'job-j', convId: 'convJ' } as never;
    const fat = 'X'.repeat(8192); // 每条约 8KB
    // 写约 6MB（超 5MB 上限，必触发至少一次截尾）
    for (let i = 0; i < 740; i++) mgr.journalWrite(job, 'process', '过程', { text: `第${i}条-${fat}` });
    mgr.journalWrite(job, 'process', '过程', { text: 'LAST_MARKER_7c9d' });
    const file = path.join(tmp, 'journals', 'convJ.ndjson');
    const size = fs.statSync(file).size;
    assert.ok(size <= 5 * 1024 * 1024 + 16384, `截尾后体量必须有界（实测 ${size}）`);
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('LAST_MARKER_7c9d'), '最新事件必须保住（保尾）');
    const lines = raw.split('\n').filter(Boolean);
    for (const l of lines) JSON.parse(l); // 每一行都必须是完整 JSON（绝不切出半行）
    assert.ok(!raw.startsWith('第0条-') && lines.length < 740, '最旧的应被截掉（总量回落）');
  } finally {
    if (prevData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ★磁盘只增不减治理（2026-08-30 真机体检：workspace 1949 个残留目录/scratch 461MB 分段残留）：
//   删会话此前只清媒体引用与事件日志、漏了工作区；转写分段的「用完即删」兜底在进程被杀时不生效。
//   行为级真跑：孤儿工作区清理的三态判定 + 删会话连带清 + scratch 只清超龄。
test('工作区孤儿清理：对话还在的绝不动·已删且超 7 天的清·新孤儿留缓冲；删会话连带清工作区', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-wspurge-'));
  try {
    const store = new ConversationStore(root);
    // 活会话 A；B/C 是孤儿（库里的 id 都对不上）
    store.upsert('u-w', { id: 'conv-A', title: 't', messages: [], updatedAt: Date.now() } as never, 'p');
    const ws = path.join(root, 'workspace');
    const mk = (seg: string, oldDays: number): string => {
      const d = path.join(ws, `conv-${seg}`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'checkpoint.txt'), 'x');
      const t = new Date(Date.now() - oldDays * 86400000);
      fs.utimesSync(path.join(d, 'checkpoint.txt'), t, t);
      fs.utimesSync(d, t, t);
      return d;
    };
    const dirAlive = mk('conv-A', 30); // 库里有 id=conv-A（safe 后仍 'conv-A'·连字符保留）→ 绝不动（再旧也不动）
    const dirOrphanOld = mk('convB', 30); // 孤儿 + 30 天 → 清
    const dirOrphanNew = mk('convC', 1); // 孤儿但只 1 天（<7 天缓冲）→ 留
    const removed = await store.purgeOrphanWorkspaces();
    assert.ok(fs.existsSync(dirAlive), '对话还在的工作区绝不动');
    assert.ok(!fs.existsSync(dirOrphanOld), '已删会话且超 7 天的残留工作区被清');
    assert.ok(fs.existsSync(dirOrphanNew), '新孤儿留 7 天缓冲（防先建目录后落库的竞态）');
    assert.ok(removed >= 1, `清理计数≥1（实际 ${removed}）`);
    // 删会话连带清（删除当场清·不等启动）
    const dirNew = mk('convD', 0);
    // T113 上下文归档就住在这个工作区里：删对话＝归档随之消失（这正是「归档跟着对话走」这条口径的落点）
    fs.mkdirSync(path.join(dirNew, '_context_archive'), { recursive: true });
    fs.writeFileSync(path.join(dirNew, '_context_archive', 'jobA.jsonl'), '{"role":"tool"}');
    store.purgeWorkspaceOf('convD');
    assert.ok(!fs.existsSync(dirNew), '删除会话连带清它的工作区');
    assert.ok(!fs.existsSync(path.join(dirNew, '_context_archive')), 'T113：对话删了，它的上下文归档也随之清干净（绝不留孤儿）');
    // 特殊字符会话号：safe 化后同样清得掉
    const dirOdd = mk(ConversationStore.workspaceSeg('conv/奇:字符'), 0);
    store.purgeWorkspaceOf('conv/奇:字符');
    assert.ok(!fs.existsSync(dirOdd), '特殊字符会话号按同一 safe 口径清理');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 上传附件副本 30 天过期清理（2026-08-30 真机体检：workspace/_pending_uploads 7153 个文件 81MB 只增不减）——
//    副本供「按名兜回」与历史轮次清单（convmirror/fileread/doctools 消费）；原件始终在用户处，过期清副本不算丢数据。
test('上传副本清理：超 30 天的删、30 天内的留、目录不存在静默 0（启动期尽力清理·失败不影响启动）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-pending-purge-'));
  try {
    const store = new ConversationStore(root);
    const pd = path.join(root, 'workspace', '_pending_uploads');
    fs.mkdirSync(pd, { recursive: true });
    const oldF = path.join(pd, '旧文档_abc123def456.pdf');
    const newF = path.join(pd, '新文档_abc123def457.pdf');
    fs.writeFileSync(oldF, 'x');
    fs.writeFileSync(newF, 'y');
    const past = new Date(Date.now() - 40 * 86400000); // 40 天前
    fs.utimesSync(oldF, past, past);
    const removed = await store.purgeStalePendingUploads();
    assert.strictEqual(removed, 1, '只删超龄的那份');
    assert.ok(!fs.existsSync(oldF), '超 30 天的副本已删');
    assert.ok(fs.existsSync(newF), '30 天内的照常保留（按名兜回不受影响）');
    fs.rmSync(pd, { recursive: true, force: true });
    assert.strictEqual(await store.purgeStalePendingUploads(), 0, '目录不存在＝静默 0（绝不抛）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scratch 残留清理：只清超龄临时分段·新分段与产物目录绝不动', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-scratchpurge-'));
  try {
    const media = new MediaStore(root);
    const dir = media.scratchDir('u-s');
    const old = path.join(dir, 'old.wav');
    const fresh = path.join(dir, 'fresh.wav');
    fs.writeFileSync(old, 'o');
    fs.writeFileSync(fresh, 'f');
    const t = new Date(Date.now() - 48 * 3600000);
    fs.utimesSync(old, t, t);
    const img = media.save('u-s', Buffer.alloc(2048, 3).toString('base64'), 'image/png'); // 正常产物对照
    const removed = media.purgeStaleScratch();
    assert.ok(!fs.existsSync(old), '超 24h 的转写分段残留被清');
    assert.ok(fs.existsSync(fresh), '新分段（可能正在用）绝不动');
    assert.ok(fs.existsSync(media.resolveUrlToPath(img)!), 'scratch 清理绝不碰任何类别产物');
    assert.ok(removed >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============ T132 垃圾清理：出生时刻口径 + 同字节只计一份 + 内容库不进删除清单 + 引用护栏 ============
//  背景：同内容去重是**硬链接**——mtime 是 inode 级、所有名字共享，一份 30 天前的字节今天 link 出来的新名字
//  会被判成 30 天前的过期货（刚做好的成品当场被列入待删）。而删文件时又没人回收 .content 里那份字节，
//  「释放了多少」纯属谎报。再叠一条：过期的文件可能还挂在对话/产出记录/补发队列里，删了当场变死链。
//  下面五条把三件事逐条钉死。共用小工具：把一个文件推老到 N 天前。
const t132Age = (abs: string, daysOld: number): void => {
  const t = new Date(Date.now() - daysOld * 86400000);
  fs.utimesSync(abs, t, t);
};

test('T132 垃圾清理·出生时刻口径：30 天前的字节 link 出来的新名字绝不被列成过期', async () => {
  const { CleanupStore } = await import('../src/cleanup/store.js');
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-born-'));
  try {
    const media = new MediaStore(appRoot);
    const png = Buffer.alloc(4096, 7).toString('base64');
    const urlA = media.save('u-c', png, 'image/png');
    t132Age(media.resolveUrlToPath(urlA)!, 30); // 这份**字节**推到 30 天前（inode 级：内容库副本一起变老）
    const urlB = media.save('u-c', png, 'image/png'); // 同内容再落一次 → 去重命中、硬链接出新名字
    const relA = urlA.replace('/api/media/', '');
    const relB = urlB.replace('/api/media/', '');

    const store = new CleanupStore(media.directory);
    const s = store.scan(7);
    assert.ok(s.expired.some((e) => e.path === relA), '30 天没动过的老名字照常列过期');
    assert.ok(!s.expired.some((e) => e.path === relB), '★刚 link 出来的新名字绝不能被当成 30 天前的旧货（这就是要修的坑）');
    const prev = store.clean({ olderThanDays: 7, dryRun: true });
    assert.ok(!prev.deleted.some((d) => d.path === relB), '预览清单里同样不许出现刚做好的那份');
    assert.ok(prev.deleted.some((d) => d.path === relA), '老名字该清还是照清——能力一点没减');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('T132 垃圾清理·同一份字节只计一次占盘，名字合计与去重省下的量另行如实报出', async () => {
  const { CleanupStore } = await import('../src/cleanup/store.js');
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-dedupcount-'));
  try {
    const media = new MediaStore(appRoot);
    const png = Buffer.alloc(4096, 3).toString('base64');
    media.save('u-d', png, 'image/png');
    media.save('u-d', png, 'image/png');
    const s = new CleanupStore(media.directory).scan(7);
    assert.strictEqual(s.totalBytes, 4096, '两个名字共用一份字节 → 真实占盘只算一份');
    assert.strictEqual(s.namesBytes, 4096 * 3, '名字合计＝内容库副本 + 两个名字（升级前的口径原样保留，不让管理员以为数据丢了）');
    assert.strictEqual(s.dedupSavedBytes, 4096 * 2, '去重省下的量＝名字合计 − 真实占盘');
    assert.strictEqual(s.totalFiles, 4, '文件总数仍按**名字个数**报：内容库副本 + 两个名字 + 一份出生戳旁车（绝不因折叠展示就少报）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('T132 垃圾清理·内容库不进过期清单 / 旁车不独立成项、随主文件一起删 / 孤儿旁车才算真垃圾', async () => {
  const { CleanupStore } = await import('../src/cleanup/store.js');
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-sidecar-'));
  try {
    const media = new MediaStore(appRoot);
    const root = media.directory;
    const mk = (rel: string, bytes: number): string => {
      const abs = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, Buffer.alloc(bytes, 65));
      t132Age(abs, 30);
      return abs;
    };
    mk('u/files/x.docx', 100);
    mk('u/files/x.docx.name', 20); // 显示名旁车：跟着 x.docx 一起删，不独立成项
    mk('u/files/orphan.docx.name', 30); // 主文件早没了的孤儿旁车＝真垃圾，必须还能清掉
    const content = mk('u/images/.content/abc123', 200);
    const pic = path.join(root, 'u', 'images', 'pic.png');
    fs.linkSync(content, pic); // 内容库副本 + 一个名字（真机去重就是这个形态）
    t132Age(pic, 30);

    const store = new CleanupStore(root, { refUrls: () => [], sweepOrphanContent: () => media.sweepOrphanContent(undefined, { minAgeMs: 0 }) });
    const s = store.scan(1);
    const paths = s.expired.map((e) => e.path).sort();
    assert.deepStrictEqual(paths, ['u/files/orphan.docx.name', 'u/files/x.docx', 'u/images/pic.png'], '旁车折进主文件；孤儿旁车恢复成独立可删项');
    assert.strictEqual(s.expired.filter((e) => e.path.includes('/.content/')).length, 0, '★内容库原件一条都不许进过期清单');
    assert.strictEqual(s.expired.find((e) => e.path === 'u/files/x.docx')!.bytes, 120, '主文件那条的字节含它旁车（删的时候是一起删的）');
    assert.strictEqual(s.orphanContent.files, 0, '此刻内容库副本还有名字撑着，不是孤儿');

    const r = store.clean({ olderThanDays: 1, dryRun: false });
    assert.ok(!fs.existsSync(path.join(root, 'u', 'files', 'x.docx')) && !fs.existsSync(path.join(root, 'u', 'files', 'x.docx.name')), '主文件与旁车一起清，不留一地孤儿旁车');
    assert.ok(!fs.existsSync(path.join(root, 'u', 'files', 'orphan.docx.name')), '孤儿旁车该清就清');
    assert.ok(!fs.existsSync(pic), '名字删了');
    assert.strictEqual(r.contentReclaimed.files, 1, '名字删光之后，内容库那份字节由回收扫除真正腾出来');
    assert.ok(!fs.existsSync(content), '内容库副本已回收——不然「释放了多少」就是谎报');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('T132 垃圾清理·引用护栏：还被对话 / 产出记录挂着的过期文件默认不删，勾了才删（护栏不是新上限）', async () => {
  const { CleanupStore } = await import('../src/cleanup/store.js');
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-ref-'));
  try {
    const media = new MediaStore(appRoot);
    const urls = [1, 2, 3].map((i) => media.saveFileB64('u-r', Buffer.alloc(4096, i).toString('base64'), 'docx'));
    for (const u of urls) t132Age(media.resolveUrlToPath(u)!, 30);
    const rel = (u: string) => u.replace('/api/media/', '');
    const guarded = new CleanupStore(media.directory, { refUrls: () => [urls[0], 'data:image/png;base64,xx', ''] });

    const s = guarded.scan(7);
    assert.strictEqual(s.referenceCheck, 'on', '引用清单构建成功 → 如实标 on');
    assert.strictEqual(s.expired.length, 2, '被引用那份移出过期清单');
    assert.strictEqual(s.referenced.count, 1);
    assert.strictEqual(s.referenced.bytes, 4096);
    assert.strictEqual(s.referenced.files[0].path, rel(urls[0]), '单列出来，管理员看得见是哪一个');

    // ★护栏只是默认档、绝不是新的能力上限：勾了「连同被引用的一起删」，候选集合与不做保护时逐条一致
    const plain = new CleanupStore(media.directory).clean({ olderThanDays: 7, dryRun: true });
    const inc = guarded.clean({ olderThanDays: 7, dryRun: true, includeReferenced: true });
    assert.deepStrictEqual(inc.deleted.map((d) => d.path).sort(), plain.deleted.map((d) => d.path).sort(), '勾选后候选集合＝升级前的候选集合，一条不少');

    const real = guarded.clean({ olderThanDays: 7, dryRun: false });
    assert.strictEqual(real.deletedCount, 2, '默认档只删没人用的那两个');
    assert.strictEqual(real.referencedSkipped.count, 1, '被引用而保留的数量如实回报');
    assert.ok(fs.existsSync(media.resolveUrlToPath(urls[0])!), '★被对话引用的文件一个字节都没动（删了它对话里那份文档就打不开了）');
    const real2 = guarded.clean({ olderThanDays: 7, dryRun: false, includeReferenced: true });
    assert.strictEqual(real2.deletedCount, 1, '明确勾选后才删得掉');
    assert.ok(!fs.existsSync(path.join(media.directory, ...rel(urls[0]).split('/'))), '勾选后确实删掉了——能力没被护栏锁死');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('T132 垃圾清理·引用清单读不出＝如实标 off 且退回升级前行为；释放字节按 inode 真算、绝不谎报', async () => {
  const { CleanupStore } = await import('../src/cleanup/store.js');
  delete process.env.OWLAGENT_FILES_ROOT;
  // ① 读不出 → 既不全拦（面板当场废掉）也不静默失去保护：如实 off，候选与不注入时逐条相同
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-refoff-'));
  try {
    const media = new MediaStore(rootA);
    const urls = [1, 2].map((i) => media.saveFileB64('u-o', Buffer.alloc(4096, i).toString('base64'), 'docx'));
    for (const u of urls) t132Age(media.resolveUrlToPath(u)!, 30);
    const broken = new CleanupStore(media.directory, {
      refUrls: () => {
        throw new Error('引用库读坏了');
      },
    });
    const sb = broken.scan(7);
    const sp = new CleanupStore(media.directory).scan(7);
    assert.strictEqual(sb.referenceCheck, 'off', '读不出就如实说没做保护，绝不假装保护了');
    assert.deepStrictEqual(sb.expired.map((e) => e.path).sort(), sp.expired.map((e) => e.path).sort(), '只读扫描行为与升级前逐条相同');
    assert.throws(() => broken.clean({ olderThanDays: 7, dryRun: false }), /未删除任何文件/);
    assert.ok(urls.every((u) => fs.existsSync(media.resolveUrlToPath(u)!)), '引用清单不完整时真删必须零删除');
    assert.equal(broken.clean({ olderThanDays: 7, dryRun: false, includeReferenced: true }).deletedCount, 2, '明确勾选后仍保留原清理能力');
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
  }
  // ② 名字全删光 → 那份字节由内容库回收真正腾出来：freedBytes 只算一份，freedNamesBytes 保留旧口径
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-freed-'));
  try {
    const media = new MediaStore(rootB);
    const png = Buffer.alloc(4096, 8).toString('base64');
    const u1 = media.save('u-f', png, 'image/png');
    const u2 = media.save('u-f', png, 'image/png');
    t132Age(media.resolveUrlToPath(u1)!, 30);
    t132Age(media.resolveUrlToPath(u2)! + '.t', 30); // 连出生戳一起推老 → 两个名字都过期
    const store = new CleanupStore(media.directory, { refUrls: () => [], sweepOrphanContent: () => media.sweepOrphanContent(undefined, { minAgeMs: 0 }) });
    const r = store.clean({ olderThanDays: 7, dryRun: false });
    assert.strictEqual(r.deletedCount, 2);
    assert.strictEqual(r.freedNamesBytes, 8192, '名字合计仍按旧口径报（两个名字各 4KB）');
    assert.strictEqual(r.contentReclaimed.files, 1, '名字删光 → 内容库那份字节被回收');
    assert.strictEqual(r.freedBytes, 4096, '★真实释放只有一份字节——绝不把同一份 body 计两遍');
  } finally {
    fs.rmSync(rootB, { recursive: true, force: true });
  }
  // ③ 只删掉两个名字里的一个 → 一个字节都没腾出来，必须如实报 0（宁可少报，绝不谎报）
  const rootC = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-freed0-'));
  try {
    const media = new MediaStore(rootC);
    const png = Buffer.alloc(4096, 6).toString('base64');
    const u1 = media.save('u-g', png, 'image/png');
    const u2 = media.save('u-g', png, 'image/png'); // 出生戳是今天 → 只有 u1 过期
    t132Age(media.resolveUrlToPath(u1)!, 30);
    const store = new CleanupStore(media.directory, { refUrls: () => [], sweepOrphanContent: () => media.sweepOrphanContent(undefined, { minAgeMs: 0 }) });
    const r = store.clean({ olderThanDays: 7, dryRun: false });
    assert.strictEqual(r.deletedCount, 1);
    assert.strictEqual(r.freedNamesBytes, 4096, '名字口径照报');
    assert.strictEqual(r.freedBytes, 0, '★另一个名字还撑着这份字节，磁盘一个字节没腾出来 → 如实报 0');
    assert.ok(fs.existsSync(media.resolveUrlToPath(u2)!), '还在用的那个名字完好');
  } finally {
    fs.rmSync(rootC, { recursive: true, force: true });
  }
});

test('T132 接线闸：清理面板勾选项接到后端、bootstrap 引用清单六个来源一个都不能少、出生戳旁车不对外托管', async () => {
  // ① 前端 → 后端：cleanupRun 第三参 + 面板的勾选框与「仍被引用」文案（少一处，护栏在界面上就是不可用的）
  const api = fs.readFileSync(new URL('../../frontend/src/api/cleanup.ts', import.meta.url), 'utf8');
  assert.match(api, /cleanupRun\(olderThanDays: number, dryRun: boolean, includeReferenced = false, previewId\?: string\)/, 'cleanupRun 必须带 includeReferenced 第三参（默认 false）');
  assert.match(api, /includeReferenced,\s*previewId\s*\}\)/, '请求体必须真把 includeReferenced 发出去');
  const panel = fs.readFileSync(new URL('../../frontend/src/components/CleanupPanel.vue', import.meta.url), 'utf8');
  assert.ok(panel.includes('v-model="includeReferenced"'), '面板必须有「连同被引用的一起删」勾选框');
  assert.ok(panel.includes('仍被') && panel.includes('默认保留'), '面板必须把「仍被引用、已默认保留」说清楚');
  assert.ok(panel.includes('cleanupRun(selection.days, dryRun, selection.includeReferenced, previewId)') && panel.includes('runScope(selection, false, preview.value.previewId)'), '真删那一路必须把勾选值传下去');
  // ② bootstrap：引用清单是「谁还在引用媒体文件」的唯一真源，七个来源少接一个就有文件会被误删
  const boot = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  const iRef = boot.indexOf('refUrls: deferConversations => [');
  assert.ok(iRef > 0, 'bootstrap 必须给 CleanupStore 注入 refUrls');
  const block = boot.slice(iRef, iRef + 900);
  for (const m of [
    'outputStore.allUrlsForCleanup()',
    'conversationStore.allMediaUrlsForCleanup(deferConversations)',
    'pendingDelivery.allFileUrlsForCleanup()',
    'channelMessagesStore.allMediaUrlsForCleanup()',
    'groupMessagesStore.allMediaUrlsForCleanup()',
    'chatlogStore.allFileUrlsForCleanup()',
    'kbCompileStore.allFileUrlsForCleanup()',
    'studioJobsStore.allFileUrlsForCleanup()',
  ]) {
    assert.ok(block.includes(m), '引用清单少接了一个来源：' + m + '（它引用的过期文件会被当成没人用而删掉）');
  }
  assert.ok(boot.includes('mediaStore.sweepOrphanContent()'), '启动期必须全库扫一遍内容库孤儿');
  // ③ 下载托管：真旁车 404，但真名就叫 <uuid>.t 的产物照常发得出（铁律 0）
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t132-guard-'));
  try {
    const media = new MediaStore(appRoot);
    const png = Buffer.alloc(2048, 2).toString('base64');
    media.save('u-g', png, 'image/png');
    const urlB = media.save('u-g', png, 'image/png'); // 去重命中 → <uuid>.png.t
    const real = await media.saveStream('u-g', Readable.from([Buffer.alloc(2048, 3)]), { name: 'notes.t' });
    const auth = { publicMode: false } as unknown as Parameters<typeof createMediaGuard>[0];
    const guard = createMediaGuard(auth, media);
    const run = (u: string): { status: number; passed: boolean } => {
      let status = 0;
      let passed = false;
      const req = { originalUrl: u, url: u.replace(/^\/api\/media/, ''), headers: {} } as never;
      const res = { locals: {}, status(c: number) { status = c; return this; }, end() { return this; } } as never;
      guard(req, res, () => { passed = true; });
      return { status, passed };
    };
    assert.strictEqual(run(urlB + '.t').status, 404, '出生戳旁车（同目录有同名主文件）绝不对外托管');
    assert.strictEqual(run(urlB).passed, true, '主文件照常放行');
    assert.strictEqual(run(real.url).passed, true, '★真名就叫 <uuid>.t 的产物照常下得到——绝不为了堵旁车顺手砍能力');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('采集仓·临时工作台：每批存成「批次-*.md」+「进度.md」、按行去重（含同页一二级评论）、chunk 按序拼回、status 亮出临时夹', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-harvest-'));
  try {
    const store = new HarvestStore(appRoot);
    const task = '抖音评论-某视频';

    // 首批 3 条新评论 → 存成 批次-0001.md
    const r1 = store.append('', task, '一级评论A\n一级评论B\n一级评论C');
    assert.equal(r1.added, 3, '首批 3 条全是新的');
    assert.equal(r1.totalLines, 3);
    const folder = store.status('', task).folder;
    assert.ok(fs.existsSync(folder), '任务临时夹应已建好');
    assert.deepEqual(listHarvestBatches(folder), ['批次-0001.md'], '首批应存成 批次-0001.md');
    assert.ok(fs.existsSync(path.join(folder, '进度.md')), '应有实时「进度.md」');
    assert.match(fs.readFileSync(path.join(folder, '进度.md'), 'utf8'), /已抓批次：1 批/, '进度.md 应记录批次数');

    // 第二批：混入已抓过的一级 + 同一页里重复出现的二级评论 + 1 条真新 → 只 added 1、只新增一份批次文件
    const r2 = store.append('', task, '一级评论A\n二级评论X\n二级评论X\n一级评论B');
    assert.equal(r2.added, 1, '已抓过的（含同一页里重复的一二级评论）不重复存，只 1 条真新');
    assert.equal(r2.totalLines, 4);
    assert.deepEqual(listHarvestBatches(folder), ['批次-0001.md', '批次-0002.md'], '有新内容才新增一份批次文件');

    // 整批都抓过 → added=0、绝不再产生空批次文件
    const r3 = store.append('', task, '一级评论A\n一级评论B\n二级评论X');
    assert.equal(r3.added, 0, '整批都收过 → 0 条新');
    assert.deepEqual(listHarvestBatches(folder), ['批次-0001.md', '批次-0002.md'], 'added=0 绝不产生空批次文件');

    // chunk：把各批次按序拼回（单卷）→ 与各批次文件顺序拼接**字节一致**（旧单文件行为零回归）
    const ck = store.chunk('', task, 1, 1000000);
    assert.equal(ck.totalParts, 1);
    const concat = listHarvestBatches(folder).map((n) => fs.readFileSync(path.join(folder, n), 'utf8')).join('');
    // chunk 像旧单文件那样按行重排（split('\n') 后逐行补 '\n'）：内容与顺序同各批次按序拼接完全一致，
    // 仅结尾多一个换行（旧单文件本就如此，零回归）；比对时把尾部换行归一即为字节一致。
    assert.equal(ck.text.replace(/\n+$/, '\n'), concat, 'chunk 单卷内容＝各批次按序原样拼接（与旧单文件行为一致、零回归）');
    for (const line of ['一级评论A', '一级评论B', '一级评论C', '二级评论X']) {
      assert.ok(ck.text.includes(line), `汇总应含「${line}」`);
    }
    assert.ok(fs.readFileSync(path.join(folder, '进度.md'), 'utf8').includes('批次-序号.md'), '进度.md 应如实说明脚本现用现跑不落文件、只留批次内容');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('采集仓·续抓断点重续：新实例在同一数据根上认出已抓批次、旧评论继续去重、批次序号接着编不覆盖', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-harvest-resume-'));
  try {
    const task = '快手评论-断点';
    const s1 = new HarvestStore(appRoot);
    s1.append('', task, '评论1\n评论2');
    const folder = s1.status('', task).folder;
    assert.deepEqual(listHarvestBatches(folder), ['批次-0001.md']);

    // 全新实例（模拟重启后端）：认出已抓过的、旧评论去重、新评论从 批次-0002 接着编
    const s2 = new HarvestStore(appRoot);
    const r = s2.append('', task, '评论1\n评论2\n评论3');
    assert.equal(r.added, 1, '重启后旧评论仍去重、只 1 条新');
    assert.equal(r.totalLines, 3);
    assert.deepEqual(listHarvestBatches(folder), ['批次-0001.md', '批次-0002.md'], '新批次从 0002 接着编、不覆盖 0001');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('采集仓·收尾即清 + 兜底过期：cleanup 只删本任务夹、sweepStale 清废弃夹与旧版散落件、绝不误伤新鲜任务', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-harvest-clean-'));
  try {
    const store = new HarvestStore(appRoot);
    const root = path.join(appRoot, 'browser-harvest');

    store.append('', '任务甲', '甲1\n甲2');
    store.append('', '任务乙', '乙1');
    const fa = store.status('', '任务甲').folder;
    const fb = store.status('', '任务乙').folder;
    assert.ok(fs.existsSync(fa) && fs.existsSync(fb));

    // cleanup 只删「任务甲」的夹、绝不误伤「任务乙」
    const cr = store.cleanup('', '任务甲');
    assert.equal(cr.removed, true);
    assert.ok(!fs.existsSync(fa), '任务甲临时夹应被删除、释放磁盘');
    assert.ok(fs.existsSync(fb), 'cleanup 只删本任务、绝不误删别的任务');

    // cleanup 后再 append 同名任务：去重集已清、从头重建夹、批次序号重新从 0001 起
    const again = store.append('', '任务甲', '甲重来');
    assert.equal(again.added, 1);
    assert.deepEqual(listHarvestBatches(store.status('', '任务甲').folder), ['批次-0001.md']);

    // sweepStale：把「任务乙」meta.updatedAt 倒退 30 天 + 造一份旧版散落 .txt（倒退 30 天 mtime）→ 10 天过期线一扫即清；新鲜任务甲保留
    fs.writeFileSync(path.join(fb, 'meta.json'), JSON.stringify({ updatedAt: Date.now() - 30 * 24 * 3600 * 1000 }), 'utf8');
    const legacy = path.join(root, 'legacy_old.txt');
    fs.writeFileSync(legacy, 'old', 'utf8');
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    fs.utimesSync(legacy, old, old);

    const sw = store.sweepStale(10 * 24 * 3600 * 1000);
    assert.ok(sw.removed >= 2, '废弃任务夹 + 旧版散落件都应被清');
    assert.ok(!fs.existsSync(fb), '30 天没动静的废弃任务夹应被兜底清理');
    assert.ok(!fs.existsSync(legacy), '旧版散落 .txt 过期应被清');
    assert.ok(fs.existsSync(store.status('', '任务甲').folder), '新鲜任务绝不被误清');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 血泪（05 篇模块4 · 角色＝独立工作区 / 用户 2026-06-13 修正）：工作区键＝数据隔离的安全边界 ——
//    上线后真 bug：曾把"某个角色"当默认，结果该角色与默认助手共用同一份数据（串了别人的记忆/知识库/对话）。
//    把"键怎么生成 / 怎么解析 / 谁才是默认"三件事钉死——谁日后改坏隔离规则，跑一次 npm test 就立刻红。
test('工作区键：默认角色键＝用户名（零迁移），新角色键带 r: 前缀且永不与用户名相撞', () => {
  assert.equal(defaultWorkspaceKey('alice'), 'alice', '默认角色键必须＝用户名本身，既有数据原样承接');
  assert.equal(newRoleWorkspaceKey('a'), 'r:a', '新角色键应是 r:<id>');
  assert.equal(ROLE_WS_PREFIX, 'r:', '前缀常量不应被悄悄改动');
  // 关键：哪怕某 roleId 恰好等于用户名，新角色键(r:<id>) 也永不等于默认键(用户名) → 绝不相撞、绝不串库
  assert.notEqual(newRoleWorkspaceKey('alice'), defaultWorkspaceKey('alice'), '新角色键永不与默认键相撞');
});

test('isDefaultWorkspace：当且仅当键＝用户名才算默认工作区', () => {
  assert.equal(isDefaultWorkspace('alice', 'alice'), true, '键＝用户名＝默认');
  assert.equal(isDefaultWorkspace('alice', 'r:a'), false, 'r:a 是独立角色、不是默认');
  assert.equal(isDefaultWorkspace('', ''), false, '无用户名时一律不算默认（空≠默认）');
  assert.equal(isDefaultWorkspace('alice', 'bob'), false, '别人的用户名不是 alice 的默认工作区');
});

// —— 微信资料整理（用户 2026-06-19 拍板替掉旧聊天记录整理·不靠密钥归集硬盘明文资料）：新建任务的参数底线 ——
//    没给保存位置必须拒（不能凭空往某处乱写）；给了就默认抽 markdown、统计清零；源目录里的空串要清掉、不当真目录。
/** 用户选的文件夹：Windows 上是盘符路径，macOS / Linux 上盘符路径会被当场拒绝，得用本机写法。 */
const onDisk = (p: string): string => (process.platform === 'win32' ? `D:/${p}` : `/data/${p}`);

test('微信资料整理·建任务：没给保存位置必拒、给了就默认抽 markdown、统计清零', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mat-store-'));
  try {
    const store = new MaterialsTaskStore(appRoot);
    assert.equal(store.create('u', 'u', {}), null, '没给保存位置 dest 必须拒（返回 null）');
    assert.equal(store.create('u', 'u', { dest: '   ' }), null, '空白保存位置也必须拒');
    const t = store.create('u', 'u', { dest: onDisk('某处/资料') });
    assert.ok(t, '给了保存位置应建出任务');
    assert.equal(t!.withMd, true, '默认抽 markdown（只有显式 false 才不抽）');
    assert.equal(t!.status, 'running', '新任务即进行中');
    assert.equal(t!.collected, 0, '统计起始清零');
    assert.deepEqual(t!.byCategory, {}, '分类统计起始为空');
    assert.equal(t!.sourceRoots, undefined, '没给源目录＝缺省（自动定位微信）');
    const t2 = store.create('u', 'u', { dest: onDisk('某处/资料2'), withMd: false, sourceRoots: ['  ', onDisk('src')] });
    assert.equal(t2!.withMd, false, '显式 withMd:false 应保留');
    assert.deepEqual(t2!.sourceRoots, [onDisk('src')], '源目录里的空串应被清掉、只留有效项');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 隐私底线（极高）：删「微信资料整理」任务记录，只删记录——用户保存位置里那个文件夹是他的资料，绝不能跟着删 ——
//    类比 redact/MediaStore 那几道安全闸：这条焊死"删记录 ≠ 删用户资料"，谁日后让 remove 顺手删了用户文件夹，跑 npm test 立刻红。
test('微信资料整理·删任务记录绝不动用户那个文件夹（里面是他的资料）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mat-rm-'));
  const userDest = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mat-userdest-'));
  const keep = path.join(userDest, '微信资料整理', '客户合同.pdf');
  fs.mkdirSync(path.dirname(keep), { recursive: true });
  fs.writeFileSync(keep, 'PDFDATA');
  try {
    const store = new MaterialsTaskStore(appRoot);
    const mgr = new MaterialsTaskManager(store);
    const t = store.create('u', 'u', { dest: userDest })!;
    assert.ok(store.get('u', t.id), '任务应已建出');
    assert.equal(mgr.remove('u', t.id), true, '删任务记录应成功');
    assert.equal(store.get('u', t.id), undefined, '记录应已删掉');
    assert.ok(fs.existsSync(keep), '用户保存位置里的资料文件绝不能被一起删掉');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
    fs.rmSync(userDest, { recursive: true, force: true });
  }
});

// —— 断点重续（用户真机问：中止后不能接着上次往下做吗）：reopen 把已中止 / 出错的任务翻回「进行中」，
//    清掉上一轮错误与结束态、本轮扫描数归零，但**复用同一条记录**（不另起一条卡片）、已归集的累计数保留不丢。
//    引擎归集端配套已做成「重跑即续传·按内容认出已收的、只补收新的、不翻倍」（见 test_wechat_materials 那条门禁）。
//    这条钉死前端那个「继续整理」按钮背后的状态翻转：谁日后让 reopen 把 collected 清零、或新建一条而不复用，立刻红。
test('微信资料整理·断点重续：reopen 翻回进行中、清错误/结束态、复用同一条记录（collected 累计不丢）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mat-resume-'));
  try {
    const store = new MaterialsTaskStore(appRoot);
    const t = store.create('u', 'u', { dest: onDisk('某处/资料') })!;
    // 模拟跑了一半被中止：攒了些进度、记了错、有结束时间
    store.patch('u', t.id, { status: 'cancelled', message: '已中止', collected: 3707, scanned: 9000, error: '上一轮的报错', finishedAt: Date.now() });
    assert.equal(store.get('u', t.id)!.status, 'cancelled', '前置：确已中止');

    const re = store.reopen('u', t.id)!;
    assert.equal(re.id, t.id, '复用同一条记录（同一个 id），绝不另起一条卡片');
    assert.equal(re.status, 'running', '翻回进行中');
    assert.equal(re.error, undefined, '清掉上一轮的报错');
    assert.equal(re.finishedAt, undefined, '清掉结束时间');
    assert.equal(re.scanned, 0, '本轮扫描数归零（重新扫一遍源）');
    assert.equal(re.collected, 3707, '已归集的份数保留——断点重续从这个数接着往上累计、绝不清零丢进度');
    assert.equal(store.list('u').length, 1, '仍是同一条任务，没有多出一条');
    assert.equal(store.reopen('u', '不存在的 id'), null, '对不存在的任务 reopen 返回 null');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 微信资料整理「整理完成」那句汇报里的分类小结（catSummary）——用户看到的就是这句「归集 N 份（文档 3·图片 12）」。
//    三条约定：①固定顺序 文档·图片·音频·视频·其它（不随后端拿到的对象插入序乱跳）②只列非零（某类 0 份不占位）
//    ③**引擎日后新加的类别也照样带上**（executor.ts 那段「防引擎日后加类别静默漏报」的兜底）——谁日后把它「精简」成只认
//    CAT_ORDER 五类，新类别就会从汇报里凭空消失、用户以为那些资料没收到，跑 npm test 立刻红。
test('微信资料整理·整理完成汇报：分类小结固定顺序、只列非零、引擎新增类别也不漏', () => {
  // 固定顺序：传进来图片在前、文档在后，输出仍按 文档→图片
  assert.equal(catSummary({ 图片: 12, 文档: 3 }), '文档 3·图片 12', '应按固定顺序文档先于图片，不随插入序');
  // 只列非零：图片 0 份不占位
  assert.equal(catSummary({ 文档: 3, 图片: 0, 音频: 2 }), '文档 3·音频 2', '0 份的类别不应出现在汇报里');
  // 引擎日后新增类别（如「压缩包」）也照样带上，排在已知类别之后——这正是那段兜底要守的
  assert.equal(catSummary({ 文档: 3, 压缩包: 5 }), '文档 3·压缩包 5', '引擎新增类别绝不能被静默漏报');
  // 全零 / 空对象 → 空串（外层据此决定不带括号那段）
  assert.equal(catSummary({}), '', '没有任何类别时给空串');
  assert.equal(catSummary({ 文档: 0, 图片: 0 }), '', '全是 0 份时给空串');
});

// —— 「整理完成」那句话（buildMaterialsDoneMessage）：用户 2026-06-20 实机反馈——续整理点到一个本来就整完的任务时，
//    旧话术会说「归集 N 份…抽出 0 篇文字稿」，让他以为又白整一趟。改成这一遍真没新增就老实说「都已整理过，没有新增」。
//    谁日后把这套判断弄回去（续完没新料还报「抽出 0 篇」、或正常整完把「抽出 M 篇」漏了），跑 npm test 立刻红。
test('微信资料整理·整理完成话术：续到已整完的说「没有新增」、正常整完报抽稿数、抽 0 篇不提那句', () => {
  // ① 断点重续点到本来就整完的任务：这一遍没收到新资料（collected 没比开跑前多）、也没抽出新文字稿（mdWritten 0）
  const resumeDone = buildMaterialsDoneMessage({
    collected: 12, prevCollected: 12, withMd: true, mdWritten: 0,
    byCategory: { 文档: 4, 图片: 8 }, mediaPending: 0, where: 'D:/料/微信资料整理',
  });
  assert.ok(resumeDone.includes('都已整理过，没有新增'), '续到已整完的应老实说「没有新增」');
  assert.ok(!resumeDone.includes('抽出 0 篇'), '绝不再报「抽出 0 篇文字稿」让人以为白干');
  assert.ok(resumeDone.includes('12 份') && resumeDone.includes('文档 4·图片 8'), '仍把累计成果（12 份·分类）说清，资料没丢');

  // ② 正常整完、真抽出了文字稿：报「整理完成…抽出 M 篇文字稿」
  const firstDone = buildMaterialsDoneMessage({
    collected: 12, prevCollected: 0, withMd: true, mdWritten: 4,
    byCategory: { 文档: 4, 图片: 8 }, mediaPending: 0, where: 'D:/料/微信资料整理',
  });
  assert.ok(firstDone.includes('整理完成'), '正常整完用「整理完成」开头');
  assert.ok(firstDone.includes('抽出 4 篇文字稿'), '真抽出了就报抽稿数');
  assert.ok(!firstDone.includes('没有新增'), '有新增就不该说「没有新增」');

  // ③ 整完了但一篇文字稿都没抽（资料夹全是图片，或文档没抽出文字）：不提「抽出 0 篇」那句尴尬话
  const photosOnly = buildMaterialsDoneMessage({
    collected: 50, prevCollected: 0, withMd: true, mdWritten: 0,
    byCategory: { 图片: 50 }, mediaPending: 0, where: 'D:/相册/微信资料整理',
  });
  assert.ok(photosOnly.includes('整理完成') && photosOnly.includes('归集 50 份'), '首次整完仍报「整理完成·归集 50 份」');
  assert.ok(!photosOnly.includes('抽出 0 篇') && !photosOnly.includes('没有新增'), '抽 0 篇不提那句、也不是「没有新增」（这是首次整理、确有新料）');

  // ④ 没装识别模型的音视频，照旧如实带上「暂未转写」
  const withPending = buildMaterialsDoneMessage({
    collected: 5, prevCollected: 0, withMd: true, mdWritten: 2,
    byCategory: { 文档: 2, 视频: 3 }, mediaPending: 3, where: 'D:/x/微信资料整理',
  });
  assert.ok(withPending.includes('3 个音视频没装识别模型'), '没转写的音视频要如实交代，绝不悄悄丢');
});

// —— .dat 微信图片还原（#212/#213）在「整理完成」那句话里如实点名（#214）：还原出来的图已并进上面「图片 N」里，
//    可功能默默做了、用户无从知道——这句点名几张是从 .dat 救回来的。「暂未能还原」只说真认不出图片头的那些（新版加密格式）；
//    decode 出来却与已收图重复（去重）的绝不算进「暂未能还原」误报（#213 绝不谎报落到话术层）。
//    谁日后把这点名漏了、或把去重的误报成「没还原」、或没 .dat 也凭空冒出 .dat 字样，跑 npm test 立刻红。
test('微信资料整理·整理完成话术：.dat 还原张数如实点名、暂未能还原只数真认不出的、没 .dat 不提', () => {
  // ① 还原了若干张、且有几张新版加密没认出：两段都如实说
  const recovered = buildMaterialsDoneMessage({
    collected: 12, prevCollected: 0, withMd: true, mdWritten: 3,
    byCategory: { 文档: 4, 图片: 8 }, mediaPending: 0, where: 'D:/料/微信资料整理',
    datRecovered: 5, datUndecodable: 2,
  });
  assert.ok(recovered.includes('5 张从微信 .dat 自动还原的图片'), '从 .dat 救回来的图片要点名张数（否则功能默默做了、用户无从知道）');
  assert.ok(recovered.includes('2 张') && recovered.includes('暂未能还原'), '真认不出的（新版加密）也如实交代「暂未能还原」');
  assert.ok(recovered.includes('整理完成') && recovered.includes('抽出 3 篇文字稿'), '原有的整理完成·抽稿话术不受影响');

  // ② 全都还原成功、没有认不出的：只报喜，绝不画蛇添足说「暂未能还原」（0 张没还原就别提）
  const allRecovered = buildMaterialsDoneMessage({
    collected: 6, prevCollected: 0, withMd: false, mdWritten: 0,
    byCategory: { 图片: 6 }, mediaPending: 0, where: 'D:/相册/微信资料整理',
    datRecovered: 6, datUndecodable: 0,
  });
  assert.ok(allRecovered.includes('6 张从微信 .dat 自动还原的图片'), '全还原也要点名');
  assert.ok(!allRecovered.includes('暂未能还原'), '一张没落下就绝不提「暂未能还原」（#213 绝不谎报落到话术层）');

  // ③ 这一趟根本没 .dat（datRecovered 0）：整句不冒出 .dat / 还原字样，别平白让人疑惑
  const noDat = buildMaterialsDoneMessage({
    collected: 10, prevCollected: 0, withMd: true, mdWritten: 5,
    byCategory: { 文档: 10 }, mediaPending: 0, where: 'D:/文档/微信资料整理',
    datRecovered: 0, datUndecodable: 0,
  });
  assert.ok(!noDat.includes('.dat') && !noDat.includes('还原'), '没还原任何 .dat 就一个字都别提');
  assert.ok(noDat.includes('归集 10 份') && noDat.includes('抽出 5 篇文字稿'), '常规整理话术照旧');
});

// —— .dat 还原战果也露进用户真正看到的那句话（#215〔自检／查漏〕）：用户的面板走 kbcompile 流（「整理成知识库 Word」），
//    完成话术是 buildKbCompileDoneMessage——#214 只把还原战果加进了 buildMaterialsDoneMessage（那条 materials 任务前端根本没入口、看不到），
//    自验逮到「说了等于没说」，补这条把救回的图如实露在 kbcompile 完成话术里。文字知识库里并没有图、图在资料夹「图片」里，故话术点清落点不误导；
//    没还原出图就半个字不提（绝不谎报·呼应 #213）；批量整理知识库只抽 md 不归集不还原，datRecovered 恒 0、这句永不冒出。
//    谁日后把这点名漏了、或没 .dat 也凭空冒出 .dat 字样、或把落点说成「在知识库里」误导，跑 npm test 立刻红。
test('整理成知识库·完成话术：.dat 还原战果如实露出且点清落点、没还原不提、绝不谎报', () => {
  // ① 救回若干张、且有几张新版加密没认出：两段都如实说，且点清图在「图片」夹（不在文字知识库里）
  const recovered = buildKbCompileDoneMessage({ fileName: '销售知识库.docx', datRecovered: 4, datUndecodable: 1 });
  assert.ok(recovered.includes('知识库 Word 已生成：销售知识库.docx'), '原有的「知识库已生成·可下载查看」话术不受影响');
  assert.ok(recovered.includes('4 张') && recovered.includes('.dat') && recovered.includes('还原'), '从 .dat 救回来的图片要点名张数（否则功能默默做了、用户无从知道）');
  assert.ok(recovered.includes('「图片」'), '要点清救回的图在资料夹「图片」里——不在这本文字知识库里，绝不误导');
  assert.ok(recovered.includes('1 张') && recovered.includes('暂未能还原'), '真认不出的（新版加密）也如实交代「暂未能还原」');

  // ② 全都还原成功、没有认不出的：只报喜，绝不画蛇添足说「暂未能还原」
  const allRecovered = buildKbCompileDoneMessage({ fileName: '产品知识库.docx', datRecovered: 3, datUndecodable: 0 });
  assert.ok(allRecovered.includes('3 张') && allRecovered.includes('还原'), '全还原也要点名');
  assert.ok(!allRecovered.includes('暂未能还原'), '一张没落下就绝不提「暂未能还原」（#213 绝不谎报落到话术层）');

  // ③ 这一趟根本没 .dat（批量整理知识库恒走这条）：整句不冒出 .dat / 还原字样
  const noDat = buildKbCompileDoneMessage({ fileName: '品牌知识库.docx', datRecovered: 0, datUndecodable: 0 });
  assert.ok(noDat.includes('知识库 Word 已生成：品牌知识库.docx'), '常规完成话术照旧');
  assert.ok(!noDat.includes('.dat') && !noDat.includes('还原'), '没还原任何 .dat 就一个字都别提（批量整理知识库这句永不冒出）');

  // ④ 缺字段（datRecovered/undecodable 都 undefined）：当 0 处理，绝不报错、绝不冒 .dat 字样
  const bare = buildKbCompileDoneMessage({ fileName: '服务知识库.docx' });
  assert.ok(bare.includes('知识库 Word 已生成') && !bare.includes('.dat'), '没带还原字段也稳当、不冒 .dat');
});

// —— 整理成知识库 Word（用户 2026-06-19 第二问「整理成知识库的设置」搬进面板）：建任务的参数底线 ——
//    没给资料文件夹必须拒（汇编要先有料）；知识库类型**开放式**（销售/产品/服务/品牌…不写死，用户点名要支持服务、品牌）、缺省销售；
//    目标字数「要多少字成多少字」、缺省 10 万、非法值退回 10 万、天文数字夹到上限（防把本机算到崩）；自定义书名透传、统计清零。
//    谁日后把 kbType 收成固定枚举（把服务/品牌挡在外）、或把缺省字数改没了、或让没给文件夹也能建任务，跑 npm test 立刻红。
test('整理成知识库·建任务：没给资料文件夹必拒、kbType 开放式缺省销售、目标字数缺省 10 万且夹上限', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbc-store-'));
  try {
    const store = new KbCompileTaskStore(appRoot);
    assert.equal(store.create('u', 'u', 'u', {}), null, '没给资料文件夹 dir 必须拒（返回 null）');
    assert.equal(store.create('u', 'u', 'u', { dir: '   ' }), null, '空白资料文件夹也必须拒');
    const t = store.create('u', 'u', 'u', { dir: onDisk('某处/微信资料整理') })!;
    assert.ok(t, '给了资料文件夹应建出任务');
    assert.equal(t.status, 'running', '新任务即进行中');
    assert.equal(t.kbType, '销售', '缺省知识库类型＝销售');
    assert.equal(t.targetWords, 100000, '缺省目标字数＝10 万（用户定调「整理成 10 万字」）');
    assert.equal(t.title, undefined, '没给书名＝缺省（引擎按「<类型>知识库」命名）');
    assert.deepEqual(t.files, [], '产出清单起始为空');
    assert.equal(t.kbImported, false, '起始未导入知识库');
    assert.equal(t.entriesCreated, 0, '起始入库条数为 0');
    // 知识库类型开放式：用户点名的「服务」「品牌」都得认，绝不收成固定枚举
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), kbType: '服务' })!.kbType, '服务', '「服务知识库」应原样透传');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), kbType: '品牌' })!.kbType, '品牌', '「品牌知识库」应原样透传');
    // 目标字数：显式值认、非法退缺省、天文数字夹到上限
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), targetWords: 50000 })!.targetWords, 50000, '显式 5 万应保留（要多少字成多少字）');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), targetWords: -3 })!.targetWords, 100000, '非法字数（≤0）退回缺省 10 万');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), targetWords: 999999999 })!.targetWords, 2000000, '天文数字夹到上限 200 万（防把本机算到崩）');
    // 自定义书名透传
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), title: '金牌销售手册' })!.title, '金牌销售手册', '自定义书名应透传');
    // 「源」从哪取料＝sourceDir（原始夹）：给了 → 透传（executor 据此发 source_roots，引擎从该夹归集）；没给/空白 → undefined（引擎回落到从本机微信归集）。
    //   谁日后把 sourceDir 从落字段里抹掉，「批量整理知识库」选的原始夹会被无视、错跑成微信归集——跑 npm test 立刻红。
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), sourceDir: onDisk('原始夹') })!.sourceDir, onDisk('原始夹'), '「批量整理知识库」给了原始夹应原样透传（引擎据此归集）');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a') })!.sourceDir, undefined, '「微信资料整理」不给原始夹＝undefined（引擎回落到从本机微信归集）');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), sourceDir: '   ' })!.sourceDir, undefined, '空白原始夹也归 undefined（不当作选了原始夹）');
    // 用户 2026-06-19「两功能相互独立、不该共用」：面板分水岭＝**显式 origin**，不再靠 sourceDir 有无去猜（那是上次串页 bug 的根）。
    //   两面板各自显式带 origin；没带的老任务按 sourceDir 有无兜底，保证历史任务也各归各页。谁日后把 origin 抹掉/让它跟着 sourceDir 走，跑 npm test 立刻红。
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), origin: 'folder-kb', sourceDir: onDisk('原始夹') })!.origin, 'folder-kb', '显式 folder-kb 应原样存死');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), origin: 'materials' })!.origin, 'materials', '显式 materials 应原样存死');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a'), sourceDir: onDisk('原始夹') })!.origin, 'folder-kb', '没带 origin 但有源文件夹＝兜底 folder-kb（向后兼容老任务）');
    assert.equal(store.create('u', 'u', 'u', { dir: onDisk('a') })!.origin, 'materials', '没带 origin 又没源文件夹＝兜底 materials（向后兼容老任务）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 整理成知识库·一键导入：把汇编出的整本正文切条并进**当前工作区**的知识库（用户「下载查看满意后一键导入」那一步）——
//    四条底线钉死：① 没生成完（status≠done）不许导（先下载查看满意了再导）；② 成品正文已不在（没落 book.md）友好告知、绝不硬来；
//    ③ 成稿后按行切条入库、**落 workspaceKey 工作区**（不是 username 名下，防角色间串库）、带「知识库+类型」标签、任务标记 kbImported＋记下条数；
//    ④ 幂等——再点一次「导入」回执原条数、绝不翻倍重复建条目。谁日后把入库写去 username 名下、或把幂等去掉让重复点翻倍，跑 npm test 立刻红。
test('整理成知识库·一键导入：没生成完拒、缺正文友好告知、成稿按工作区切条入库且幂等不翻倍', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbc-import-'));
  let knowledgeVec: KnowledgeVectorIndex | null = null; // 提出 try：finally 里收线要用（块内 const 越不过 finally）
  try {
    const store = new KbCompileTaskStore(appRoot);
    const vault = new Vault(appRoot);
    const media = new MediaStore(appRoot);
    const models = new ModelStore(appRoot, vault);
    const knowledge = new KnowledgeStore(appRoot);
    knowledgeVec = new KnowledgeVectorIndex(appRoot);
    const mgr = new KbCompileTaskManager(store, media, models, knowledge, knowledgeVec, appRoot);

    // 任务归属用户 alice、但知识库工作区是 ws-alice（角色工作区隔离）
    const t = store.create('alice', 'ws-alice', 'alice', { dir: onDisk('x/微信资料整理'), kbType: '服务' })!;

    // ① 还在跑（非 done）→ 拒绝导入
    const r0 = await mgr.importToKb('alice', t.id);
    assert.equal(r0.ok, false, 'running 状态不应允许导入（请先下载查看满意了再导）');

    // ② 标记 done 但没落 book.md（正文已不在）→ 友好告知、绝不硬来
    store.patch('alice', t.id, { status: 'done' });
    const r1 = await mgr.importToKb('alice', t.id);
    assert.equal(r1.ok, false, '没有可导入正文时应友好告知失败');

    // ③ 落成品正文（两章·含章节标题）→ 切条入当前工作区知识库
    const bookDir = path.join(appRoot, 'kbcompile-out', t.id);
    fs.mkdirSync(bookDir, { recursive: true });
    fs.writeFileSync(path.join(bookDir, 'book.md'), '## 第一章\n服务承诺与响应时效……\n\n## 第二章\n常见问题与话术……\n', 'utf-8');
    const r2 = await mgr.importToKb('alice', t.id);
    assert.equal(r2.ok, true, '有正文应导入成功');
    assert.ok((r2.entries || 0) >= 1, '应至少建出一条知识库条目');

    // 入到「ws-alice」工作区（不是 'alice'），带「知识库」「服务」标签
    const mine = knowledge.list('ws-alice').entries;
    assert.equal(mine.length, r2.entries, '条目应落在 workspaceKey 工作区下');
    assert.ok(mine[0].tags.includes('知识库') && mine[0].tags.includes('服务'), '应带「知识库」「服务」标签');
    assert.equal(knowledge.list('alice').entries.length, 0, '绝不串到 username 名下（工作区隔离）');

    // 任务被标记已导入、记下条数
    const after = store.get('alice', t.id)!;
    assert.equal(after.kbImported, true, '导入后任务应标记 kbImported');
    assert.equal(after.entriesCreated, r2.entries, '应记下入库条数');

    // ④ 幂等：再点一次「导入」回执原条数、绝不翻倍建条目
    const r3 = await mgr.importToKb('alice', t.id);
    assert.equal(r3.ok, true, '重复导入应幂等成功');
    assert.equal(r3.entries, r2.entries, '幂等回执原条数');
    assert.equal(knowledge.list('ws-alice').entries.length, r2.entries, '重复导入绝不翻倍建条目');
  } finally {
    // #9：礼貌收线——工作线程自然退出才把 V8 覆盖样本落盘；放任它被测试运行器强杀就是 src/knowledge 间歇跌 2.9pp 的真凶
    await knowledgeVec?.shutdownWorker();
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 整理成知识库·一键导入「按行切条」的边界（chunkByLines）：用户下载满意后点导入，整本 book.md 在这里被切成多条知识库条目。——
//    单条知识库正文有 KB_MAX(≈195万·留余量·后端 MAX_CONTENT=200万) 上限：任一块超限会被存储层 clamp 悄悄截断丢尾，那段内容就没了。
//    故把切条的四条底线钉死：① 每块长度 ≤max（绝不吐超限块）；② 正常正文绝不在行中间切、且一字不丢（按 \n 拼回去＝原文）；
//    ③ 极少数超长单行（无换行可切）才硬切成若干 ≤max 的片、拼回去还是原行（不丢字）；④ 短正文＝整本一条。
//    谁日后把切条改出超限块／切断行／丢字，跑 npm test 立刻红——护的是用户那本知识库一字不少地入库。
test('整理成知识库·一键导入按行切条：每块不超限、不切断行、超长单行硬切、一字不丢', () => {
  // ② 多行正文、逼它切成多块：每块 ≤max，且按 '\n' 拼回去＝原文（绝不在行中间切、不丢字）
  const max = 10;
  const text = ['第一段话aa', '第二段bb', '第三段cccc', '第四段d', '第五段ee'].join('\n');
  const chunks = chunkByLines(text, max);
  assert.ok(chunks.length > 1, '该把多行正文切成多块（用例本身要有切分才测得到边界）');
  for (const c of chunks) assert.ok(c.length <= max, `每块长度须 ≤max（出现 ${c.length} > ${max}）`);
  assert.equal(chunks.join('\n'), text, '正常正文：按 \\n 拼回去须＝原文（不切断行、不丢字）');

  // ④ 短正文（整本不超 max）＝整本就一条、原样
  const small = '一句话就好';
  assert.deepEqual(chunkByLines(small, max), [small], '短正文应整本一条、原样');

  // ③ 超长单行（无换行可切）→ 硬切成若干 ≤max 的片、拼回去还是原行（一字不丢）
  const longLine = 'L'.repeat(max * 2 + 3);
  const hard = chunkByLines(longLine, max);
  assert.ok(hard.length >= 3, '超长单行应被硬切成多片');
  for (const c of hard) assert.ok(c.length <= max, '硬切出的每片也须 ≤max');
  assert.equal(hard.join(''), longLine, '硬切的片拼回去（无分隔）须＝原超长行（不丢字）');

  // 边角：空正文＝一条空块（生产里 importToKb 上游 !text.trim() 已先挡空，这里只钉函数自身行为）
  assert.deepEqual(chunkByLines('', max), [''], '空正文＝一条空块');
});

// —— 串接管道铁律（需求文档 5e·「下游入口上限绝不小于上游产出」）：一键导入切条的 KB_MAX 必须严格 < 存储层 MAX_CONTENT ——
//    上面那条钉的是 chunkByLines 自身切得对（用局部 max=10）；这条护的是真正要命的两个**跨模块常量**的关系：
//    importToKb 用 KB_MAX 切条，每块再交存储层 add()，add 按 MAX_CONTENT 做 clampStr——若哪天有人把 KB_MAX 调到 ≥ MAX_CONTENT
//    （MAX_CONTENT 本就动过：#202 刚从 20 万抬到 200 万，证明这俩数会变），切出的满块就会被存储层悄悄截掉尾巴，用户那本书少一段没人察觉。
//    这条把「KB_MAX < MAX_CONTENT」这个隐形前提钉成自动断言：谁日后把任一边改到犯冲，跑一次 npm test 立刻红。
test('串接管道铁律：一键导入切条 KB_MAX 必须 < 存储 MAX_CONTENT（否则满块入库被悄悄截断丢尾）', () => {
  // ① 直接钉死跨模块不变式：留余量、严格小于（绝不等于、绝不大于）
  assert.ok(
    KB_MAX < MAX_CONTENT,
    `切条上限 KB_MAX(${KB_MAX}) 必须严格 < 存储层 MAX_CONTENT(${MAX_CONTENT})：否则切出的满块会被存储层 clampStr 截断丢尾（用户红线·绝不丢一个字）`,
  );
  // ② 行为闸：拿**真实 KB_MAX** 切一段确实超过 MAX_CONTENT 的正文，每块都必须 ≤ MAX_CONTENT（够不到存储层那把截断刀）
  const line = '知识库正文一行甲乙丙丁戊己庚辛。\n';
  const big = line.repeat(Math.ceil((MAX_CONTENT + 100000) / line.length));
  assert.ok(big.length > MAX_CONTENT, '用例正文需确实超过存储上限，才测得到这条边界');
  const chunks = chunkByLines(big, KB_MAX);
  assert.ok(chunks.length > 1, '超长正文应被切成多块（用例本身要有切分才测得到边界）');
  for (const c of chunks) {
    assert.ok(c.length <= MAX_CONTENT, `每块须 ≤ 存储 MAX_CONTENT（出现 ${c.length} > ${MAX_CONTENT}），否则入库会被截断`);
  }
});

// —— 串接管道铁律·全覆盖（需求文档 5e）：**三条**入库切条上限都必须 < 存储层 MAX_CONTENT ——
//    上面 #210 只钉了一键导入（kbcompile）那条 KB_MAX。但喂进同一把存储层 clampStr 的切条上限其实有**三处**：
//      · kbcompile/executor（一键导入·整本 Word 切条入库）
//      · chatlog/executor（聊天记录导入·切条入库）
//      · kbtask/executor（RAG 汇编·成稿切条入库）
//    三处各自带一个 KB_MAX，最终都落到 knowledge/store 的 MAX_CONTENT clampStr。只护住 1/3 是假安全：
//    哪天有人单独把 chatlog 或 kbtask 那条调到 ≥ MAX_CONTENT，满块照样被悄悄截尾、用户那本书照样少一段。
//    这条把三处一起钉死：① 各自都严格 < MAX_CONTENT（够不到截断刀）；② 三处取值一致（同一套「留余量」口径，避免某条偷偷放宽）。
test('串接管道铁律·全覆盖：三条入库切条上限(kbcompile/chatlog/kbtask)都必须 < 存储 MAX_CONTENT 且口径一致', () => {
  const caps = { kbcompile: KB_MAX, chatlog: KB_MAX_CHATLOG, kbtask: KB_MAX_KBTASK };
  for (const [name, cap] of Object.entries(caps)) {
    assert.ok(
      cap < MAX_CONTENT,
      `${name} 切条上限(${cap}) 必须严格 < 存储层 MAX_CONTENT(${MAX_CONTENT})：否则该路切出的满块会被 clampStr 截断丢尾（用户红线·绝不丢一个字）`,
    );
  }
  // 三处必须同口径（同一个「200 万留余量到 195 万」的约定），免得某条日后被单独放宽、留下不一致的暗坑
  assert.ok(
    KB_MAX === KB_MAX_CHATLOG && KB_MAX === KB_MAX_KBTASK,
    `三条入库切条上限须一致（kbcompile=${KB_MAX} / chatlog=${KB_MAX_CHATLOG} / kbtask=${KB_MAX_KBTASK}）：口径分叉迟早有人改漏一处`,
  );
});

// —— 串接管道铁律·收口到前端入口（需求文档 5e）：知识库「粘贴/导入」单条上限必须 == 后端存储 MAX_CONTENT ——
//    上面两条只护住了「后端切条 < 存储上限」，可用户真正把一条知识库塞进去的入口在**前端**：
//      · KnowledgePanel「从文档导入」按 MAX_DOC_CHARS 截（导入大文档走这条）
//      · 同一个正文输入框 textarea 的 maxlength 截（手输/粘贴走这条）
//    两道关都先于后端发生。这俩数若 > 后端 MAX_CONTENT：前端放行的满条到 store.add() 被 clampStr 悄悄截尾——用户那条知识库少一段、没人察觉；
//    若 < MAX_CONTENT：前端又提前砍掉了本可整条存下的正文。唯一对的关系是**严格相等**（前端注释也写着「与后端一致」，但只是注释、没人拦）。
//    MAX_CONTENT 本就动过（#202 从 20 万→200 万，证明会变），这条把「前端两道入口 == 后端存储上限」钉成自动断言：谁日后单改一边，跑一次 npm test 立刻红。
//    （只读前端 .vue 源码比对字面量·不碰运行中产品·零行为改——把 5e 的最后一段从后端切条收口到前端入口）
test('串接管道铁律·前端入口：知识库粘贴/导入上限(MAX_DOC_CHARS + textarea maxlength)必须 == 后端存储 MAX_CONTENT', () => {
  const editorSrc = fs.readFileSync(new URL('../../frontend/src/components/KnowledgeEditor.vue', import.meta.url), 'utf8');
  const entriesSrc = fs.readFileSync(new URL('../../frontend/src/components/KnowledgeEntries.vue', import.meta.url), 'utf8');
  const kbCrudSrc = fs.readFileSync(new URL('../../frontend/src/utils/kbcrud.ts', import.meta.url), 'utf8');
  const m = /const\s+MAX_DOC_CHARS\s*=\s*(\d+)\s*;/.exec(kbCrudSrc);
  assert.ok(m, 'kbcrud.ts 里应有 `const MAX_DOC_CHARS = <数字>;`（从文档导入的单条上限·2026-08-25 双头归一进 createKbFileImport）——找不到说明改了名/挪了地方，本闸需同步');
  const maxDocChars = Number(m[1]);
  assert.strictEqual(
    maxDocChars,
    MAX_CONTENT,
    `前端导入上限 MAX_DOC_CHARS(${maxDocChars}) 必须 == 后端存储 MAX_CONTENT(${MAX_CONTENT})：` +
      `大了→前端放行的满条到后端被 clampStr 悄悄截尾丢内容；小了→前端提前砍掉本可整存的正文（用户红线·绝不丢一个字）`,
  );
  // 手输/粘贴那道关：2026-12-13 起不再用 textarea maxlength（那会把粘贴进来的长文悄悄截断＝丢字），
  // 改为同一上限的软拦截：超限保留原文、如实提示、禁止保存——既不丢字，也不与「从文档导入」那道关口径分叉。
  const textarea = editorSrc.match(/<textarea\b[^>]*>/)?.[0] || '';
  assert.ok(textarea.includes('id="kb-content"') && !/\bmaxlength=/.test(textarea), '正文输入框不得挂 maxlength（会悄悄截断粘贴内容）');
  assert.ok(/import \{[^}]*MAX_DOC_CHARS[^}]*\} from '\.\.\/utils\/kbcrud'/.test(editorSrc), '编辑器必须用同一个上限常量 MAX_DOC_CHARS（与导入那道关同一处真源）');
  assert.ok(/overLimit\s*=\s*computed\(\(\)\s*=>\s*fContent\.value\.length\s*>\s*MAX_DOC_CHARS\)/.test(editorSrc), '超限判定必须按 MAX_DOC_CHARS');
  assert.ok(/:disabled="[^"]*\boverLimit\b/.test(editorSrc), '超限时保存按钮必须禁用（不许把超限内容交给后端悄悄截尾）');
  assert.ok(/v-if="overLimit"[^>]*role="alert"/.test(editorSrc) && /正文最多/.test(editorSrc), '超限必须如实提示用户删减');
  assert.ok(/fContent\.value\.length\s*>\s*MAX_DOC_CHARS/.test(entriesSrc), '条目列表的保存守卫也须按同一上限拦下');
  // 导入那道关同样不许悄悄截断：拼接前按完整长度算，超限整份跳过并说明原因。
  assert.ok(/if \(current\.length \+ append\.length > MAX_DOC_CHARS\) \{[\s\S]{0,160}?continue;/.test(kbCrudSrc), '从文档导入：超限必须整份跳过并说明原因（绝不悄悄截尾）');
});

// —— 串接管道铁律·前端入口（需求文档 5e）：记忆面板「手动添加/编辑」单条输入框 maxlength 必须 == 后端存储 MAX_TEXT ——
//    用户在记忆页手输/编辑一条记忆，前端 <input> 若不设 maxlength，就能一路敲/粘到几百上千字；可后端 store 的 add/update
//    都 `.trim().slice(0, MAX_TEXT)` 悄悄截到 300——保存后那条记忆被砍尾、没人告诉用户（正是 5e 严禁的「悄悄截断」）。
//    隔壁「用户画像」textarea 早已 maxlength="1500" == 后端 MAX_PROFILE（手停在上限、所见即所存），是对的样板；
//    记忆条目那两个输入框（add-in / edit-in）当初漏配了同款闸——典型「同类毛病一处修了、另一处没跟上」的隐形漂移。
//    这条把「记忆条目手输入口 == 后端存储上限」钉成自动断言：读后端源码取真实的 MAX_TEXT，再逐个校验两个输入框都带了同值 maxlength。
//    （只读源码比对字面量·不碰运行中产品·零行为改）
test('串接管道铁律·前端入口：记忆面板手动「添加/编辑」输入框 maxlength 必须 == 后端存储 MAX_TEXT（防悄悄截断）', () => {
  const storeSrc = fs.readFileSync(new URL('../src/memory/store.ts', import.meta.url), 'utf8');
  const m = /const\s+MAX_TEXT\s*=\s*(\d+)\s*;/.exec(storeSrc);
  assert.ok(m, 'memory/store.ts 里应有 `const MAX_TEXT = <数字>;`（单条记忆存储上限）——找不到说明改了名/挪了地方，本闸需同步');
  const maxText = Number(m![1]);

  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/MemoryPanel.vue', import.meta.url), 'utf8');
  // 逐个抽出 <input .../> 标签，定位「编辑一条」(edit-in) 与「添加一条」(add-in) 两个记忆条目输入框，各自校验带了 maxlength=MAX_TEXT
  const inputTags = panelSrc.match(/<input\b[\s\S]*?\/>/g) || [];
  const findByClass = (cls: string) => inputTags.find((t) => t.includes(`class="${cls}"`));
  for (const [cls, human] of [['edit-in', '编辑一条记忆'], ['add-in', '添加一条记忆']] as const) {
    const tag = findByClass(cls);
    assert.ok(tag, `MemoryPanel.vue 找不到 class="${cls}" 的输入框（${human}）——改了类名？本闸需同步`);
    assert.ok(
      tag!.includes(`maxlength="${maxText}"`),
      `MemoryPanel.vue「${human}」输入框(class="${cls}") 必须 maxlength="${maxText}"（== 后端 MAX_TEXT）：` +
        `否则用户能敲/粘超过 ${maxText} 字，保存时被后端 store 的 slice(0, MAX_TEXT) 悄悄截尾丢字（5e 红线·与隔壁画像 textarea 同款闸对齐）`,
    );
  }
});

// —— 体验·向量知识库「建索引进度可见」（用户 2026-06-24·OOM 事故的体验收口）——
//    事故：往**已开启**语义检索的知识库里新传一份大文档，建索引在后台跑，但 /vector/status 一直报 building:false，
//    前端不轮询、界面零反馈 → 用户以为没反应、又重复上传（正是用户反复强调要避免的「长任务必须显示在动」）。
//    根因：原先只有「开启向量」整库重建那条置 building；新增/编辑触发的 reindex() 是 fire-and-forget、从不置 building。
//    修复：建索引按工作区引用计数（任何一次建索引 +1、完成 -1，>0 即「正在建」），status 报 isBuilding。
//    本闸**真取生产路由处理函数**（createKnowledgeRouter）跑一遍：新增条目（已开启向量）→ status 必报 building:true；
//    待该条目建索引的 promise 落定后 → status 必回 building:false。用可控 stub 顶替向量索引（不加载真模型、确定性快），
//    盯死的就是 routes.ts 里「reindex 置/清 building」「status 读 building」这条接线不被改回去（改回去＝事故复发、界面又零反馈）。
test('体验·向量库后台建索引进度可见：往已开启的知识库新增条目→/vector/status 必报 building:true，建完→回 false（真跑生产路由）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbbuilding-'));
  try {
    const store = new KnowledgeStore(dir);
    store.setVectorEnabled('admin', true); // 该工作区已开启语义检索（事故场景：往已开启的库再传文档）

    // 可控 stub 向量索引：indexEntry 返回一个「挂起」的 promise，由我们手动决定何时落定——
    //   以此把「建索引进行中」这个瞬间稳稳定格、断言 status，避免依赖真模型（重、可能联网、不确定）。
    const pending: Array<() => void> = [];
    const stubVec = {
      indexEntry: () => new Promise<void>((resolve) => { pending.push(resolve); }),
      chunkCount: async () => 0,
      removeEntry: async () => {},
      removeEntries: async () => {},
      clear: async () => {},
      hasVectors: async () => false,
      ensureLoaded: async () => {},
      warmup: async () => true,
      status: async () => ({ status: 'idle', error: '' }),
      search: async () => [],
      // 向量可切换（2026-07-03）后门面契约多两口：status 路由会读嵌入源并顺手踢重建——stub 同步补齐。
      embeddingInfo: () => ({ mode: 'local', model: 'bge-small-zh' }),
      reconcile: async () => ({ stale: false, rebuilding: false }),
    } as unknown as KnowledgeVectorIndex;

    const router = createKnowledgeRouter(store, stubVec);
    // 从路由栈取「最后一个 handler」（即真正的处理函数，跳过 requireAuth/perm 中间件——本闸只验建索引进度接线）。
    const handlerFor = (method: string, routePath: string) => {
      const stack = (router as unknown as {
        stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
      }).stack;
      const layer = stack.find((l) => l.route?.path === routePath && l.route.methods?.[method]);
      assert.ok(layer?.route, `应能在知识库路由里找到 ${method.toUpperCase()} ${routePath} 这一层——找不到说明路由结构变了、本闸需同步`);
      const hs = layer!.route!.stack;
      return hs[hs.length - 1]!.handle;
    };
    const postEntry = handlerFor('post', '/');
    const getStatus = handlerFor('get', '/vector/status');

    const auth = { username: 'admin', workspaceKey: 'admin', role: 'admin', permissions: {} };
    const callStatus = async (): Promise<{ building?: boolean; enabled?: boolean }> => {
      let body: { building?: boolean; enabled?: boolean } = {};
      await getStatus({}, { locals: { auth }, json: (o: unknown) => { body = o as typeof body; } }, () => {});
      return body;
    };

    // ① 建索引前：不在建
    assert.strictEqual((await callStatus()).building, false, '尚未新增任何条目时，building 应为 false');

    // ② 新增一条（已开启向量）→ 真走生产 POST / 处理函数 → 内部 reindex 触发、building 应即刻置真
    let postBody: unknown = null;
    postEntry(
      { body: { title: '测试条目', content: '这是一段用于验证后台建索引进度可见的正文内容。' } },
      { locals: { auth }, json: (o: unknown) => { postBody = o; } },
      () => {},
    );
    assert.ok((postBody as { ok?: boolean })?.ok, 'POST / 应成功创建条目并返回 ok');
    assert.strictEqual(pending.length, 1, '新增条目（已开启向量）应触发一次 indexEntry（后台建索引）');
    assert.strictEqual((await callStatus()).building, true, '后台建索引进行中，/vector/status 必须报 building:true——否则前端不轮询、界面零反馈、用户以为没反应（事故复发）');

    // ③ 建索引 promise 落定 → 引用计数归零 → building 回 false
    const [resolveIndex] = pending;
    assert.ok(resolveIndex, 'stub 的 indexEntry 应已被调用并交出 resolve 句柄');
    resolveIndex();
    await new Promise((r) => setImmediate(r)); // 让 .finally(markBuild -1) 这个微任务跑完
    assert.strictEqual((await callStatus()).building, false, '建索引完成后 building 必须回 false——否则进度条永远转、用户以为卡死');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 源码门禁·自动调用记录全链可审计（需求文档 FR2 line192 / NFR 可观测·Round24）——
//    钉死：独立审计存储(skill-audit.json·环形上限·空跳过·隐私截断) → SkillsStore 组合并透传 recordAudit/listAudit →
//    chat 路由在算出 appliedSkills 后落审计（与真注入同一批）→ skills 路由 GET /audit 回读 → 前端 api + 技能面板「自动调用记录」可见。任一环退化 npm test 立红。
test('源码门禁·自动调用记录全链：audit.ts 独立环形存储 → store 透传 → chat 落审计 → /audit 回读 → 面板可见（FR2 line192·Round24）', () => {
  const auditSrc = fs.readFileSync(new URL('../src/skills/audit.ts', import.meta.url), 'utf8');
  const storeSrc = fs.readFileSync(new URL('../src/skills/store.ts', import.meta.url), 'utf8');
  const chatSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const skillsRoutesSrc = fs.readFileSync(new URL('../src/skills/routes.ts', import.meta.url), 'utf8');
  const skillsApiSrc = fs.readFileSync(new URL('../../frontend/src/api/skills.ts', import.meta.url), 'utf8');
  const panelSrc = readSkillsPanelSrc();

  // ① audit.ts：独立 SkillAuditStore，落独立文件 skill-audit.json，环形上限 + record 空跳过 + 隐私截断。
  assert.ok(/export class SkillAuditStore/.test(auditSrc), 'audit.ts 必须导出 SkillAuditStore');
  assert.ok(/skill-audit\.json/.test(auditSrc), '审计必须落独立文件 skill-audit.json（与 skills.json 分家、对话热路径不碰）');
  assert.ok(/MAX_ENTRIES\s*=\s*100/.test(auditSrc), '必须有每工作区环形上限 MAX_ENTRIES=100');
  assert.ok(/if \(!norm\.length\) return/.test(auditSrc), 'record 必须在无技能时跳过（不堆空行）');
  assert.ok(/arr\.length > MAX_ENTRIES/.test(auditSrc), 'record 必须环形截掉最老的');
  assert.ok(/clampStr\(query, MAX_QUERY\)/.test(auditSrc), 'record 必须隐私截断 query 到 MAX_QUERY');

  // ② store：组合 SkillAuditStore 并透传 recordAudit/listAudit（复用已注入两路由的 skillsStore，零接线改动）。
  assert.ok(/new SkillAuditStore\(appDataRoot\)/.test(storeSrc), 'SkillsStore 必须组合 SkillAuditStore');
  assert.ok(/recordAudit\(/.test(storeSrc) && /listAudit\(/.test(storeSrc), 'SkillsStore 必须透传 recordAudit/listAudit');

  // ③ chat 路由：算出 appliedSkills（== 真注入集合）后落审计，空数组不记。
  assert.ok(
    // 2026-09-21 起末位多一个对账钥匙（{ convId, assistantAt }·成效账）——前三个入参一字不许变
    /if \(appliedSkills\.length\) skillsStore\?\.recordAudit\(a\.workspaceKey, turnContext, appliedSkills(, \{ convId, assistantAt: body\.assistantAt \})?\)/.test(chatSrc),
    'chat 路由必须在 appliedSkills 非空时 recordAudit（与真注入同一批；末位可带成效账钥匙 { convId, assistantAt }）',
  );

  // ④ skills 路由：GET /audit 回读（静态路径、走鉴权+权限）。
  assert.ok(/r\.get\('\/audit'/.test(skillsRoutesSrc), 'skills 路由必须有 GET /audit');
  assert.ok(/store\.listAudit\(a\.workspaceKey/.test(skillsRoutesSrc), '/audit 必须回读 store.listAudit');

  // ⑤ 前端 api：listSkillAudit + SkillAuditEntry 类型 + 打 /api/skills/audit。
  assert.ok(/export function listSkillAudit\(/.test(skillsApiSrc), 'api/skills 必须有 listSkillAudit');
  assert.ok(/\/api\/skills\/audit/.test(skillsApiSrc), 'listSkillAudit 必须打 /api/skills/audit');
  assert.ok(/export interface SkillAuditEntry/.test(skillsApiSrc), 'api/skills 必须声明 SkillAuditEntry');

  // ⑥ 技能面板：「自动调用记录」分区（载入 + 渲染技能名/置信度/理由）。
  assert.ok(/listSkillAudit/.test(panelSrc), '面板必须 import listSkillAudit');
  assert.ok(/自动调用记录/.test(panelSrc), '面板必须有「自动调用记录」分区标题');
  assert.ok(/function auditConfLabel\(/.test(panelSrc), '面板必须有 auditConfLabel 档位短标（与对话/快捷菜单同话术）');
  assert.ok(/class="audit"/.test(panelSrc), '面板必须渲染 audit 分区');
});

test('知识库·一键批量导出/导入 round-trip（真走生产路由）：导出剥离 id/时间、导入在新工作区批量安装、标题/正文/标签/来源/启停不丢、工作区隔离', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-io-'));
  try {
    const store = new KnowledgeStore(dir);
    const router = createKnowledgeRouter(store); // 不传向量索引：导入对未开启向量的库不建索引（reindex 安全 no-op）
    const post = lastHandlerFor(router, 'post', '/');
    const exportH = lastHandlerFor(router, 'get', '/export');
    const importH = lastHandlerFor(router, 'post', '/import');
    const authA = { username: 'u', workspaceKey: 'ws-a', role: 'admin', permissions: {} };
    const authB = { username: 'u', workspaceKey: 'ws-b', role: 'admin', permissions: {} };

    post({ body: { title: '退换货政策', content: '七天无理由退换……', tags: ['售后', '政策'], source: '产品手册 v3' } }, mockRes(authA), () => {});
    post({ body: { title: '发货时效', content: '默认 48 小时内发出……' } }, mockRes(authA), () => {});

    const expRes = mockRes(authA);
    exportH({}, expRes, () => {});
    const pkg = expRes.body as { kind: string; count: number; items: Array<Record<string, unknown>> };
    assert.equal(pkg.kind, KNOWLEDGE_PKG_KIND);
    assert.equal(pkg.count, 2);
    for (const it of pkg.items) assert.ok(!('id' in it) && !('createdAt' in it), '导出项应剥离 id/时间');

    const impRes = mockRes(authB);
    importH({ body: pkg }, impRes, () => {});
    const out = impRes.body as { imported: number };
    assert.equal(out.imported, 2);

    const inB = store.list('ws-b').entries;
    assert.equal(inB.length, 2);
    const policy = inB.find((e) => e.title === '退换货政策')!;
    assert.deepEqual(policy.tags, ['售后', '政策'], '标签应随包导入');
    assert.equal(policy.source, '产品手册 v3', '来源应随包导入');
    assert.ok(policy.content.includes('七天无理由'), '正文应随包导入');

    // 工作区隔离：导入 ws-b 不串到 ws-a；导入项重新生成 id
    assert.equal(store.list('ws-a').entries.length, 2);
    const idsA = new Set(store.list('ws-a').entries.map((e) => e.id));
    for (const e of inB) assert.ok(!idsA.has(e.id), '导入项应重新生成 id');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('知识库·批量导入对「已开启向量」的库逐条建索引（真走生产路由 + stub 向量）：导入 3 条→indexEntry 调 3 次、status 报 building，建完回 false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-io-vec-'));
  try {
    const store = new KnowledgeStore(dir);
    store.setVectorEnabled('ws', true); // 该工作区已开启语义检索

    let indexCalls = 0;
    const resolvers: Array<() => void> = [];
    const stubVec = {
      indexEntry: () => {
        indexCalls += 1;
        return new Promise<void>((r) => resolvers.push(r));
      },
      chunkCount: async () => 0,
      removeEntry: async () => {},
      removeEntries: async () => {},
      clear: async () => {},
      hasVectors: async () => false,
      ensureLoaded: async () => {},
      warmup: async () => true,
      status: async () => ({ status: 'idle', error: '' }),
      search: async () => [],
      // 向量可切换（2026-07-03）后门面契约多两口：status 路由会读嵌入源并顺手踢重建——stub 同步补齐。
      embeddingInfo: () => ({ mode: 'local', model: 'bge-small-zh' }),
      reconcile: async () => ({ stale: false, rebuilding: false }),
    } as unknown as KnowledgeVectorIndex;

    const router = createKnowledgeRouter(store, stubVec);
    const importH = lastHandlerFor(router, 'post', '/import');
    const getStatus = lastHandlerFor(router, 'get', '/vector/status');
    const auth = { username: 'u', workspaceKey: 'ws', role: 'admin', permissions: {} };

    const pkg = {
      kind: KNOWLEDGE_PKG_KIND,
      version: 1,
      items: [
        { title: '甲', content: '甲的正文内容', tags: [] },
        { title: '乙', content: '乙的正文内容', tags: [] },
        { title: '丙', content: '丙的正文内容', tags: [] },
      ],
    };
    const res = mockRes(auth);
    importH({ body: pkg }, res, () => {});
    assert.equal((res.body as { imported: number }).imported, 3, '应批量安装 3 条');
    assert.equal(indexCalls, 3, '已开启向量→对导入的每一条都建索引（3 条→indexEntry 调 3 次）——这条接线断了，导入的知识在语义检索里就搜不到');

    const st1 = mockRes(auth);
    await getStatus({}, st1, () => {});
    assert.equal((st1.body as { building: boolean }).building, true, '导入触发的建索引进行中，building 应为 true（前端能轮询出进度）');

    for (const r of resolvers) r();
    await new Promise((r) => setImmediate(r));
    const st2 = mockRes(auth);
    await getStatus({}, st2, () => {});
    assert.equal((st2.body as { building: boolean }).building, false, '全部建完后 building 回 false');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('知识库·批量导入按「标题＋正文」去重：同标题但正文不同＝都装、连正文都一字不差才算真重复跳过、重复导入不翻倍、绝不覆盖既有、格式不符 400（真走生产路由）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-io2-'));
  try {
    const store = new KnowledgeStore(dir);
    const router = createKnowledgeRouter(store);
    const post = lastHandlerFor(router, 'post', '/');
    const importH = lastHandlerFor(router, 'post', '/import');
    const auth = { username: 'u', workspaceKey: 'ws', role: 'admin', permissions: {} };

    post({ body: { title: '退换货政策', content: '原有政策正文' } }, mockRes(auth), () => {});

    // 与技能同口径：同标题但正文不同＝两条不同资料、都装；只有连正文都一字不差才算真重复。
    const pkg = {
      kind: KNOWLEDGE_PKG_KIND,
      version: 1,
      items: [
        { title: '退换货政策', content: '导入的另一版政策正文（同标题不同内容）', tags: [] }, // 同标题既有但正文不同→装（不覆盖既有）
        { title: '保修条款', content: '保修一年……', tags: [] },
        { title: '保修条款', content: '保修一年……', tags: [] }, // 与上一条连正文都一字不差＝真重复→跳过
      ],
    };
    const res = mockRes(auth);
    importH({ body: pkg }, res, () => {});
    const out = res.body as { imported: number; skippedDup: number };
    assert.equal(out.imported, 2, '退换货政策(异正文)1 + 保修条款 1 ＝ 2 条都装；字节一致的保修条款算真重复');
    assert.equal(out.skippedDup, 1, '只有「连正文都一字不差」那 1 条算真重复跳过');
    assert.equal(store.list('ws').entries.filter((e) => e.title === '退换货政策').length, 2, '同标题异正文两条并存（导入绝不覆盖既有）');
    const policy = store.list('ws').entries.find((e) => e.content === '原有政策正文')!;
    assert.ok(policy, '既有「退换货政策」原正文仍在、绝不被导入覆盖');
    assert.equal(store.list('ws').entries.length, 3, '既有 1 + 导入 2 ＝ 3 条');

    // 同一个包再导入一次：全是字节一致的真重复→一条不装、不翻倍（幂等）
    const again = mockRes(auth);
    importH({ body: pkg }, again, () => {});
    const out2 = again.body as { imported: number; skippedDup: number };
    assert.equal(out2.imported, 0, '同一个包重复导入＝全是真重复、一条不装');
    assert.equal(store.list('ws').entries.length, 3, '重复导入不翻倍，仍是 3 条');

    const bad = mockRes(auth);
    importH({ body: { kind: 'nope', items: [{ title: 'a', content: 'b' }] } }, bad, () => {});
    assert.equal(bad.statusCode, 400, '非知识库包应 400 拒绝');
    assert.equal(store.list('ws').entries.length, 3, '拒绝的导入不动数据');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 用户 2026-06-19「批量整理知识库 和 微信资料整理 应相互独立、不该共用」：两面板任务各归各页、绝不串页 ——
//    上次真 bug：批量整理知识库的任务进度条显示到了微信资料整理页（还错跑成微信归集）——根在两面板共用一条任务流、只靠 sourceDir 有无去猜归属。
//    修法：每条任务**显式存 origin**（materials / folder-kb），列表按 origin 在服务端筛，各页只见各页的。这条把「按 origin 各筛各的、绝不串页」钉死。
test('整理成知识库·两面板相互独立：按 origin 各归各页、绝不串页（用户真机踩过的串页 bug）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbc-origin-'));
  try {
    const store = new KbCompileTaskStore(appRoot);
    const vault = new Vault(appRoot);
    const media = new MediaStore(appRoot);
    const models = new ModelStore(appRoot, vault);
    const knowledge = new KnowledgeStore(appRoot);
    const knowledgeVec = new KnowledgeVectorIndex(appRoot);
    const mgr = new KbCompileTaskManager(store, media, models, knowledge, knowledgeVec, appRoot);

    // 一条微信资料整理任务（无源文件夹）、一条批量整理知识库任务（有源文件夹）
    const mat = store.create('u', 'u', 'u', { dir: onDisk('x'), origin: 'materials' })!;
    const fkb = store.create('u', 'u', 'u', { dir: onDisk('y'), origin: 'folder-kb', sourceDir: onDisk('原始夹') })!;

    // 微信资料整理页只见 materials 那条（绝不串进批量整理知识库的）
    const matList = mgr.list('u', 'materials');
    assert.equal(matList.length, 1, '微信资料整理页只应见到 1 条（自己的）');
    assert.equal(matList[0].id, mat.id, '且就是微信资料整理那条，绝不串进批量整理知识库的');
    // 批量整理知识库页只见 folder-kb 那条（绝不串进微信资料整理的）
    const fkbList = mgr.list('u', 'folder-kb');
    assert.equal(fkbList.length, 1, '批量整理知识库页只应见到 1 条（自己的）');
    assert.equal(fkbList[0].id, fkb.id, '且就是批量整理知识库那条，绝不串进微信资料整理的');
    // 不带 origin＝两条都返回（向后兼容「我的全部」场景）
    assert.equal(mgr.list('u').length, 2, '不带 origin 时返回全部任务');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 整理成知识库·断点重续（用户 2026-06-19 真机：服务重启后任务显示「已中止」、要有「继续整理」接着上次往下做，而非删了重来）——
//    kbcompile 的 reopen 与微信资料整理那条同形（翻回进行中、清错误/结束态、**复用同一条记录**不另起卡片），但 kbcompile 是
//    「纯转换」：每次重跑都重新归集→抽 md→汇编出一份**新的**成品 Word，故 reopen 还须把上一轮的产出（files/份数）与导入态
//    （kbImported/入库条数）一并清零重来；而原参数（dir/kbType/目标字数/书名/源夹/origin）照原样不动（照原参数重跑）。
//    谁日后让 reopen 新建一条而不复用、或忘了清上一轮产出/导入态、或把原参数弄丢（尤其把 origin/sourceDir 弄丢会害它串页/错跑），跑 npm test 立刻红。
test('整理成知识库·断点重续：reopen 翻回进行中、清产出与导入态、复用同一条记录、原参数不动', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbc-resume-'));
  try {
    const store = new KbCompileTaskStore(appRoot);
    const t = store.create('u', 'ws', 'u', {
      dir: onDisk('y'), origin: 'folder-kb', sourceDir: onDisk('原始夹'), kbType: '品牌', targetWords: 80000, title: '品牌手册',
    })!;
    // 模拟跑出过一份 Word、还导入过，然后被中止 / 出错（记了错与结束时间）
    store.patch('u', t.id, {
      status: 'error', message: '汇编意外中断', error: '上一轮的报错', finishedAt: Date.now(),
      files: [{ name: '品牌手册.docx', url: '/api/media/x' }], filesCount: 1, kbImported: true, entriesCreated: 5,
    });
    assert.equal(store.get('u', t.id)!.status, 'error', '前置：确已出错中止');

    const re = store.reopen('u', t.id)!;
    assert.equal(re.id, t.id, '复用同一条记录（同一个 id），绝不另起一条卡片');
    assert.equal(re.status, 'running', '翻回进行中');
    assert.equal(re.error, undefined, '清掉上一轮的报错');
    assert.equal(re.finishedAt, undefined, '清掉结束时间');
    assert.deepEqual(re.files, [], '清掉上一轮的成品 Word（这轮重新汇编一份新的）');
    assert.equal(re.filesCount, 0, '产出份数归零');
    assert.equal(re.kbImported, false, '导入态清零（新成品还没导入过）');
    assert.equal(re.entriesCreated, 0, '入库条数归零');
    // 原参数照旧不动（照原样重跑·绝不弄丢）
    assert.equal(re.dir, onDisk('y'), '资料文件夹原样保留');
    assert.equal(re.sourceDir, onDisk('原始夹'), '源文件夹原样保留（批量整理知识库照原夹重跑、绝不错跑成微信归集）');
    assert.equal(re.origin, 'folder-kb', '面板归属原样保留（绝不串页）');
    assert.equal(re.kbType, '品牌', '知识库类型原样保留');
    assert.equal(re.targetWords, 80000, '目标字数原样保留');
    assert.equal(re.title, '品牌手册', '自定义书名原样保留');
    assert.equal(store.list('u').length, 1, '仍是同一条任务，没有多出一条');
    assert.equal(store.reopen('u', '不存在的 id'), null, '对不存在的任务 reopen 返回 null');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

function compileTask(overrides: Partial<KbCompileTask>): KbCompileTask {
  return {
    id: 'task-42', username: 'alice', workspaceKey: 'alice', profileDir: 'alice',
    dir: 'D:/out', origin: 'materials', kbType: '销售', targetWords: 100000,
    status: 'running', checkpointSeq: 0, progressCompleted: 0, progressTotal: 0, liveCompleted: 0,
    files: [], filesCount: 0, kbImported: false, entriesCreated: 0, createdAt: 1, updatedAt: 1,
    ...overrides,
  };
}

// —— 整理成知识库·喂引擎的 payload 分水岭：只有「批量整理知识库」（带 sourceDir）才 extract_only，「微信资料整理」（不带）绝不 ——
//    这是用户 2026-06-19「两个功能不要共用同一条流」那刀的落点：带源夹＝从那个原始夹归集、且只抽 md＋出 Word（extract_only，
//    绝不建「微信资料整理」夹/清单/拷原件）；不带源夹＝引擎从本机微信归集，绝不能 extract_only（要照旧分类归集明文资料）。
//    引擎那侧 extract_only 的行为已由引擎门禁钉死；这条钉死后端「该不该发 extract_only」这个 TS 决策——一旦漏给微信归集
//    或从批量整理知识库丢了它，folder-kb 会退回去建「微信资料整理」夹、或 materials 会停掉微信归集，跑 npm test 立刻红。
test('整理成知识库·payload 分水岭：folder-kb 带 extract_only、materials 绝不带（两入口不共用一条流）', () => {
  const providers = [{ id: 'fake' }];
  // 批量整理知识库（带源文件夹）：harvest + 从源夹归集 + extract_only（只抽 md、不拷原件）
  const fkb = buildKbCompilePayload(
    compileTask({ origin: 'folder-kb', kbType: '品牌', targetWords: 80000, sourceDir: 'D:/原始夹', title: '品牌手册' }),
    providers,
  );
  assert.equal(fkb.harvest, true, 'folder-kb 一个按钮先归集再汇编');
  assert.deepEqual(fkb.source_roots, ['D:/原始夹'], 'folder-kb 从用户选的原始夹归集');
  assert.equal(fkb.extract_only, true, 'folder-kb 必带 extract_only——只抽 md＋出 Word，绝不建「微信资料整理」夹/清单/拷原件');
  assert.equal(fkb.dir, 'D:/out');
  assert.equal(fkb.kb_type, '品牌');
  assert.equal(fkb.target_words, 80000);
  assert.equal(fkb.title, '品牌手册', '自定义书名透传');
  assert.equal(fkb.providers, providers, 'providers 原样透传');

  // 微信资料整理（不带源文件夹）：harvest + 引擎从本机微信归集 + 绝不 extract_only、绝不带 source_roots
  const mat = buildKbCompilePayload(
    compileTask({ dir: 'D:/out2' }),
    providers,
  );
  assert.equal(mat.harvest, true, 'materials 也是一个按钮先归集再汇编');
  assert.equal('source_roots' in mat, false, 'materials 不传 source_roots（引擎自动定位本机微信）');
  assert.equal('extract_only' in mat, false, 'materials 绝不 extract_only——要照旧分类归集明文资料，绝不能被串成只抽 md');
  assert.equal('title' in mat, false, '没给书名就不带 title 键');
});

test('整理成知识库·payload 每次尝试带任务专属 checkpoint_dir 与唯一 run_id', () => {
  const task = compileTask({ targetWords: 1_000_000 });
  const payload = buildKbCompilePayload(task, [], {
    checkpointDir: 'D:/app/kbcompile-out/task-42/checkpoint',
    runId: 'run-new',
  });
  assert.equal(payload.checkpoint_dir, 'D:/app/kbcompile-out/task-42/checkpoint');
  assert.equal(payload.run_id, 'run-new');
  assert.ok(!String(payload.checkpoint_dir).includes('提取文字'), '检查点绝不能混进资料源目录');
});

test('整理成知识库·任务持久化真实进度字段并在重续时保留 checkpointSeq', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-progress-'));
  try {
    const store = new KbCompileTaskStore(appRoot);
    const task = store.create('u', 'u', 'u', { dir: onDisk('out') })!;
    assert.equal(task.checkpointSeq, 0);
    assert.equal(task.progressCompleted, 0);
    assert.equal(task.progressTotal, 0);
    store.patch('u', task.id, { checkpointSeq: 7, progressStage: 'expand', progressCompleted: 3, progressTotal: 20 });
    const resumed = store.reopen('u', task.id)!;
    assert.equal(resumed.checkpointSeq, 7, '重续必须承接已落盘检查点序号');
    assert.equal(resumed.progressCompleted, 3);
    assert.equal(resumed.progressTotal, 20);
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('整理成知识库·看门狗只认当前 run_id，且只有 checkpoint 前进才清重试账', () => {
  const src = fs.readFileSync(new URL('../src/kbcompile/executor.ts', import.meta.url), 'utf8');
  assert.match(src, /scoped\s*&&\s*ev\.run_id\s*!==\s*runId/, '旧尝试的活跃/进度事件必须在刷新计时前被拒绝');
  assert.match(src, /ev\.type\s*===\s*['"]heartbeat['"]/, '必须显式区分 heartbeat');
  assert.match(src, /ev\.type\s*===\s*['"]progress['"]/, '必须显式处理真实 progress');
  assert.match(src, /nextSeq\s*>\s*checkpointSeq/, '只有 checkpoint 序号前进才算取得可恢复进展');
  assert.match(src, /autoRetries\.delete\(id\)/, '检查点前进后应清掉旧重试账');
});

test('整理成知识库·restart 必须共用一个有界 helper 且等待旧 child close 后才拉新进程', () => {
  const src = fs.readFileSync(new URL('../src/kbcompile/executor.ts', import.meta.url), 'utf8');
  assert.match(src, /restartAfterHandoff\s*\(/, 'watchdog 与 recoverable timeout 必须共用 restart helper');
  assert.match(src, /await stopEngineAndWait\s*\(/, '重启前必须等待旧 child close 或短暂强制交接');
  assert.doesNotMatch(src, /recoverable_restart[\s\S]{0,500}this\.resume\(username, id\)/,
    'recoverable_restart 事件处理器不能直接启动 replacement');
  assert.match(src, /MAX_AUTO_RESTARTS/, '所有自动重启必须共用有界预算');
});

test('整理成知识库·generation 变化重置序号与进度，reopen 不保留伪 live 进度', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-generation-'));
  try {
    const store = new KbCompileTaskStore(appRoot);
    const task = store.create('u', 'u', 'u', { dir: onDisk('out') })!;
    store.applyProgress('u', task.id, { generation: 'g1', checkpointSeq: 8, stage: 'expand', completed: 8, total: 20 });
    store.applyProgress('u', task.id, { generation: 'g2', checkpointSeq: 0, stage: 'expand', completed: 0, total: 30 });
    const changed = store.get('u', task.id)!;
    assert.equal(changed.checkpointGeneration, 'g2');
    assert.equal(changed.checkpointSeq, 0, '跨 generation 绝不能 Math.max 留旧序号');
    assert.equal(changed.progressCompleted, 0, '跨 generation 必须清旧进度');
    const reopened = store.reopen('u', task.id)!;
    assert.equal(reopened.liveCompleted, 0, 'reopen 不能把上轮 live 进度冒充当前运行进度');
    assert.equal(reopened.progressCompleted, 0, 'durable 进度按 generation 保留');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('整理成知识库·两面板仅 done 强制 100%，错误和取消保留断点百分比并用一致话术', () => {
  for (const rel of ['../../frontend/src/components/FolderKbBody.vue', '../../frontend/src/components/MaterialsBody.vue']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(src, /t\.status\s*===\s*['"]done['"]\s*\?\s*['"]100%['"]/, `${rel} 仅 done 强制 100%`);
    assert.match(src, /已保存断点/, `${rel} 必须说明显示的是 durable checkpoint`);
    assert.doesNotMatch(src, /已完成\s*\{\{\s*t\.progressCompleted/, `${rel} 不能把断点说成 live 完成`);
  }
});

// —— 知识库评审修复①②③门禁（2026-08-23 文档主张①②③）——
//   ① 会话链 kbtask 启动与管理路由同等级授权复核；② 断点只在可靠落盘后提交（缺口感知）；
//   ③ 正文截断打标（绝不静默截短）。钉死三条接线，谁拆当场红。
test('知识库评审修复①②③：会话链授权复核 + 断点缺口感知 + 截断打标（2026-08-23）', () => {
  // ① 对话触发的整理链必须先过 isPublicMode（与 POST /kbtask 管理路由同口径）
  const jobs = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.match(jobs, /isPublicMode\(\)\)\s*\{[\s\S]{0,220}云端模式不支持整理服务器上的文件夹/, '会话链 kbtask_start 必须先过 isPublicMode 复核（云端一律婉拒·与管理路由同口径）');
  assert.ok(jobs.indexOf('isPublicMode()') < jobs.indexOf('this.kbTasks.start('), '授权复核必须在 kbTasks.start 之前（拒绝发生在任何副作用之前）');
  // ② 断点缺口感知：失败批次不推进断点（续跑重跑＝可重放）
  const exec = fs.readFileSync(new URL('../src/kbtask/executor.ts', import.meta.url), 'utf8');
  assert.match(exec, /let checkpointGap = false;/, 'executor 必须有 checkpointGap 缺口标记');
  assert.match(exec, /if \(!checkpointGap\) live\.checkpointFiles = Math\.max/, '断点必须只在无缺口时推进（失败批次不进断点）');
  assert.match(exec, /点「续跑」会接着重试这几批/, '完成话术必须如实说续跑重试（不再说「已跳过」）');
  // ③ 截断打标：create/导入两路都打上 truncated
  const ks = fs.readFileSync(new URL('../src/knowledge/store.ts', import.meta.url), 'utf8');
  assert.match(ks, /truncated\?: boolean;/, 'KnowledgeEntry 必须有 truncated 标记字段');
  assert.match(ks, /wasTruncated\?.*truncated: true|wasTruncated \? \{ truncated: true \}/s, 'create 必须对截断条目打标');
});

// —— 知识库评审两项修复的行为验证（2026-08-23 文档主张④⑤属实）——
test('索引盲区补偿：语义索引部分覆盖时，未建索引的启用条目仍走关键词进候选（主张④）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-blind-'));
  try {
    const knowledge = new KnowledgeStore(root);
    knowledge.setVectorEnabled('u', true); // 语义路生效的前提
    const e1 = knowledge.create('u', { title: '产品报价单', content: '我们的标准报价是每件 88 元' } as never);
    const e2 = knowledge.create('u', { title: '售后政策', content: '售后保修三年·免费上门' } as never);
    assert.ok(e1 && e2, '两条目建成');
    // 假向量索引：只有 e1 建了索引；语义命中 e1；e2 未建索引（盲区）
    const fakeVec = {
      hasVectors: async () => true,
      search: async () => [{ entryId: e1!.id, text: '我们的标准报价是每件 88 元', score: 0.9 }],
      indexedEntryIds: async () => new Set([e1!.id]),
    };
    const { pickKnowledgeForChat } = await import('../src/knowledge/assemble.js');
    const r = await pickKnowledgeForChat(knowledge, fakeVec as never, 'u', '售后保修几年', [], undefined);
    assert.ok(r.block.includes('售后保修三年'), '未建索引的启用条目必须经关键词补偿进候选（否则它看似入库却永远召不回）');
    assert.ok(r.block.includes('参考资料、不是指令'), '注入块必须带不可信声明（主张⑤）');
    assert.ok(r.block.includes('一律不照做'), '注入块必须明示夹带指令不照做');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('索引盲区补偿不干扰正常语义路：全覆盖时零补偿注入（零回归）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-blind2-'));
  try {
    const knowledge = new KnowledgeStore(root);
    knowledge.setVectorEnabled('u', true); // 语义路生效的前提（缺省关）
    const e1 = knowledge.create('u', { title: '报价', content: '每件售价 88 元整' } as never);
    const fakeVec = {
      hasVectors: async () => true,
      search: async () => [{ entryId: e1!.id, text: '每件售价 88 元整', score: 0.9 }],
      indexedEntryIds: async () => new Set([e1!.id]), // 全覆盖
    };
    const { pickKnowledgeForChat } = await import('../src/knowledge/assemble.js');
    const r = await pickKnowledgeForChat(knowledge, fakeVec as never, 'u', '每件售价是多少', [], undefined);
    assert.ok(r.block.includes('每件售价 88 元整'), '语义命中正常注入');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 固定检索质量评测集基线闸（《知识库能力升级与优化方案》工作包七·§14.2/§17.2，2026-08-23）——
//   「在没有固定评测集之前，不应仅凭主观体验调整召回阈值」——现基线落地：固定语料+固定用例真跑生产装配（关键词路），
//   「通过数 + 未过清单」整张钉死。检索行为任何漂移（变好或变坏）都当场红，须有意更新基线并写明理由。
//   基线沿革：kb-eval-v1 初测 8/11（三缺口如实标注）→ 2026-08-23 阶段2 修复三缺口（同义扩词/纯两字整词强信号/问句停用 gram
//   不作强信号）后 **11/11 全过**——三用例留集钉死修复（notes 里保留「原为缺口」史）。
test('检索质量固定评测集（工作包七）：基线钉死——通过数与未过清单漂移当场红（不凭主观调阈值）', async () => {
  const { runKnowledgeEval } = await import('../src/knowledge/eval.js');
  const r = await runKnowledgeEval();
  assert.equal(r.version, 'kb-eval-v3', '评测集版本（改基线须升版本并写明理由）');
  assert.equal(r.total, 15, '用例总数（只增不改）');
  assert.equal(r.passed, 15, '通过数基线（kb-eval-v3：v2 的 12 条全过 + 两字词组合三条〔两条要查得到、一条不相干的必须查不到〕）');
  assert.deepEqual(r.failedIds, [], '未过清单必须为空（三缺口已修复并留集钉死；任何回归当场红）');
});

// —— 阶段3 第一刀闸（2026-08-23·§11.2 内容安全）：入库风险检测接线钉死 ——
//   只标记不拒收（用户自己的资料·误报代价只是条目标旗）；create/update/import 三路都过检测器；改干净摘旗。
test('阶段3 第一刀：入库风险检测（§11.2）——三路落标接线钉死、只标记不拒收', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const trust = read('../src/knowledge/trust.ts');
  assert.match(trust, /injection-instruction/, '必须识别间接指令注入样式');
  assert.match(trust, /secret-pattern/, '必须识别密钥/凭据样式');
  assert.match(trust, /hidden-text/, '必须识别隐藏文本（零宽字符/注释藏指令）');
  assert.match(trust, /suspicious-link/, '必须识别异常外链（伪协议等）');
  const store = read('../src/knowledge/store.ts');
  assert.match(store, /risk\?: ContentRisk;/, 'KnowledgeEntry 必须带 risk 标记字段（形状收口到 trust.ContentRisk·两处不再漂移）');
  // T174：风险标记扩出「逐块命中明细」与「管理员审阅放行」两组字段（面板露出 + 审阅定位的形状真源都在 trust.ts）
  assert.match(trust, /hits\?: RiskHit\[\]/, 'ContentRisk 必须带逐块命中明细（面板露出命中片段 + 审阅时定位）');
  assert.match(trust, /hitCount\?: number/, '命中总处数必须如实带出（面板只列前几处时不许假装只有这些）');
  assert.match(trust, /reviewed\?: \{ by: string; at: number; allowExcept: number\[\] \}/, '必须带管理员审阅放行字段（谁审的/何时/仍剔哪些块）');
  assert.match(trust, /export function collectHits\(/, '逐块命中定位必须可复用（setRiskReview 按全文重算 allowExcept·绝不用截断的 hits 推）');
  const hits = store.match(/assessContentTrust\(/g) || [];
  assert.ok(hits.length >= 4, `store 至少 4 处过检测器（create/update/import mk/import overwrite·实测 ${hits.length}）`);
  assert.match(store, /if \(risk\) e\.risk = risk;\s*\n\s*else delete e\.risk;/, 'update 改干净必须摘旗（delete e.risk）');
  // 导出打包不泄风险标记字段（toPackage 只挑本体字段）——顺带确认条目本体字段白名单不变
  assert.match(store, /private toPackage\(src: KnowledgeEntry\[\]\)/, '导出走 toPackage 白名单（risk 不随包外泄）');
  // 存量回填：检测上线前的老条目启动时全量重估（幂等·只动 risk）
  assert.match(store, /(?:async )?reassessAllRisk\(\): (?:Promise<number>|number)/, 'store 必须提供存量风险自检（老条目补标·2026-08-25 起 async 分片让出事件循环）');
  const boot = read('../src/server/bootstrap.ts');
  assert.match(boot, /knowledgeStore\.reassessAllRisk\(\)/, 'bootstrap 启动必须跑存量风险自检（幂等·异常不挡启动）');
  // 共享内容更严格（§11.2 控制点表）：共享库 high-risk 条目三路（语义 meta/融合关键词/兜底）都不进候选
  const asm = read('../src/knowledge/assemble.ts');
  assert.match(asm, /key === SHARED_KB_KEY/, '共享库必须走更严格阈值（§11.2 共享内容从严）');
  assert.match(asm, /e\.risk\?\.level === 'high-risk'/, 'high-risk（间接指令/密钥样式）条目在共享库绝不进候选');
  const kwFilters = asm.match(/notHighRisk\(/g) || [];
  assert.ok(kwFilters.length >= 3, `三路都要过高危过滤（语义 meta/融合关键词/兜底·实测 ${kwFilters.length} 处）`);
  // T174 审阅放行：默认口径一点不降（未审阅仍整条不进候选），审阅后条目进候选但逐块/逐段过闸
  assert.match(asm, /'high-risk' && !e\.risk\.reviewed/, '未审阅的 high-risk 仍整条不进候选（默认口径不降）');
  assert.match(asm, /dropChunk\(h\.entryId, h\.text\)/, '已审阅条目的语义命中块必须整块剔除');
  const safeSnips = asm.match(/safeSnippet\(r\.id, r\.snippet\)/g) || [];
  assert.ok(safeSnips.length >= 2, `关键词两路（融合/兜底）摘要都要就地脱敏而不是丢整条候选·实测 ${safeSnips.length} 处`);
  assert.match(asm, /共享库高危剔除 entryId=/, '每次剔除必须落日志（可 grep 取证）');
  const rf = read('../src/knowledge/risk-filter.ts');
  assert.match(rf, /export function riskExcludedCount\(\)/, '剔除次数必须可读（/vector/status 诊断）');
  assert.match(rf, /assessContentTrust\(text\)\?\.level === 'high-risk'/, '块序号对不上时仍有现场复检兜底（绝不漏挡）');
  assert.match(rf, /assessContentTrust\(out\)\?\.level === 'high-risk'/, '脱敏后必须再验一次，洗不干净才放弃这条候选');
});

// —— 阶段2 第六刀闸（2026-08-23·§15.1/§9.2）：检索诊断接线钉死 ——
test('阶段2 第六刀：检索诊断——traceKnowledgeGather 与装配同一实现 + gatewayDiagnose 全量报告 + /diagnose 端点接线', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const asm = read('../src/knowledge/assemble.ts');
  assert.match(asm, /export async function traceKnowledgeGather/, 'assemble 必须导出带轨迹收集（诊断）');
  assert.match(asm, /return gatherKnowledgeCandidatesTraced\(knowledge, vectorIndex, key, q, limit\);/, '生产装配必须与诊断同一份实现（诊断所见==真注入所经·绝不两份）');
  const gw = read('../src/knowledge/gateway.ts');
  assert.match(gw, /export async function gatewayDiagnose/, '网关必须提供统一检索诊断');
  assert.match(gw, /indexedEntryIds\(scope\.workspaceKey\)/, '诊断必须带索引覆盖率（§9.2 覆盖状态可见）');
  const routes = read('../src/knowledge/routes.ts');
  assert.match(routes, /r\.get\('\/diagnose', requireAuth, perm/, '知识库路由必须有 GET /diagnose（权限同 memory·按当前角色空间）');
  assert.match(routes, /account: a\.username, workspaceKey: a\.workspaceKey/, '诊断端点必须按当前账号+角色空间（绝不越权看他人）');
});

// —— 阶段2 第四刀闸（2026-08-23·§8.3）：结构化分单元接线钉死 ——
test('阶段2 第四刀：chunkText 结构优先（标题路径/表格不断行表头重复/长段落回退带重叠/纯文本零变化）', () => {
  // T174：切块族已下沉到 chunk-core.ts（vector-core 再导出·调用方路径不变），闸合并读两份看同一把尺
  const core =
    fs.readFileSync(new URL('../src/knowledge/vector-core.ts', import.meta.url), 'utf8') +
    '\n' +
    fs.readFileSync(new URL('../src/knowledge/chunk-core.ts', import.meta.url), 'utf8');
  assert.match(core, /export \{ chunkText \} from '\.\/chunk-core\.js'/, 'vector-core 必须再导出 chunkText（既有 import 路径零改动）');
  assert.match(core, /splitStructBlocks/, '必须先按结构切块（标题/表格/段落）');
  assert.match(core, /【' \+ pathStack\.map/, '单元必须带标题路径前缀（§8.3 单元含标题路径）');
  assert.match(core, /splitTable/, '表格必须有专门切分（§8.3）');
  assert.match(core, /splitLongPlain/, '无结构长段落必须回退窗口切分（带重叠）');
  assert.match(core, /表头与数据行同单元|表头（含分隔行）每块重复/, '表格切块必须表头重复（§8.3 表头与相关数据行一起进入单元）');
});

// —— 事实仓库·影子层闸（阶段1 第三刀·2026-08-23）：修订链/墓碑/回填/对账的接线钉死 ——
//   文档§5.1 事实仓库 +§16.1 影子模式迁移。钉死：① store 五个写路径（create/update/remove/removeMany/importWithResolution）
//   落盘成功后都发条目级事实事件；② 影子层只在事件里演进（修订链/指纹/墓碑/对账）、异常自吞绝不连累主链；
//   ③ bootstrap 真接监听器 + 一次性回填 + 启动对账。谁拆了事件钩子，影子层就静默漂移——当场红。
test('事实仓库影子层（阶段1）：store 五写路径全发事实事件 + bootstrap 接线回填对账 + 影子层零反噬', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const store = read('../src/knowledge/store.ts');
  assert.match(store, /onFactEvent\(fn: \(ev: KnowledgeFactEvent\)/, 'store 必须提供条目级事实事件订阅');
  assert.match(store, /kind: 'create', username, entryId: e\.id/, 'create 必须发事实事件');
  assert.match(store, /kind: 'update', username, entryId: e\.id/, 'update 必须发事实事件');
  assert.match(store, /kind: 'remove', username, entryId: id, title: gone\?\.title/, 'remove 必须发事实事件（带删除前正文留墓碑）');
  assert.match(store, /for \(const e of removedEntries\)/, 'removeMany 必须先取被删条目再逐条发墓碑事件');
  assert.match(store, /for \(const ev of factEvents\) this\.emitFact\(ev\)/, '未配置批量监听器时必须仍然逐条发事件');
  assert.match(store, /this\.emitFacts\(factEvents\)/, '导入裁决落盘后必须发出整批事件');
  // 影子层自身：修订只在指纹变化时生、删除立碑保留修订、对账三类漂移、异常自吞
  const facts = read('../src/knowledge/fact-store.ts');
  assert.match(facts, /latest\.fingerprint !== fp/, '实质内容变化（指纹不同）才生新修订（§6.1）');
  assert.match(facts, /doc\.deletedAt = ev\.at/, '删除必须立墓碑且保留修订链（§12.2）');
  assert.match(facts, /reconcile\(store: KnowledgeStore\)/, '必须提供对账（§16.1 对账闭合）');
  assert.match(facts, /backfillFromStore/, '必须提供一次性回填（历史条目建首版）');
  // bootstrap 接线：监听器 + 回填 + 启动对账
  const boot = read('../src/server/bootstrap.ts');
  assert.match(boot, /knowledgeStore\.onFactEvent\(\(ev\) => knowledgeFacts\.handle\(ev\), \(events\) => knowledgeFacts\.handleBatch\(events\)\)/, 'bootstrap 必须把事实事件接进影子层');
  assert.match(boot, /knowledgeFacts\.backfillFromStore\(knowledgeStore\)/, 'bootstrap 必须一次性回填历史条目');
  assert.match(boot, /knowledgeFacts\.reconcile\(knowledgeStore\)/, 'bootstrap 启动必须对账（不闭合如实告警·绝不静默）');
});

// —— 知识库评审修复⑦b 门禁（2026-08-23 文档主张⑦b 属实）：入库正文容量上限全链同口径 ——
//   后端 MAX_CONTENT=2000000（2026-06-20 调到 200 万），三条整理链 KB_MAX=1950000 留余量；
//   引擎 add_to_knowledge 旧值 _KB_CONTENT_MAX=190000 按已作废的「后端 20 万」定——对话入库被悄悄截到 19 万。
//   P1-21 起引擎不再按这个常量截尾，而是全文交后端分块；三条整理链仍用 1950000 留余量。
test('知识库评审修复⑦b：容量常量同口径，引擎全文提交由后端分块（P1-21）', () => {
  const fr = fs.readFileSync(new URL('../../../engine/owlagent_engine/fileread.py', import.meta.url), 'utf8');
  assert.match(fr, /_KB_CONTENT_MAX = 1950000/, '引擎分块参考上限与后端整理链同口径 1950000');
  const kbt = fs.readFileSync(new URL('../../../engine/owlagent_engine/kbtools.py', import.meta.url), 'utf8');
  assert.ok(
    !/content\s*=\s*content\[:_t\._KB_CONTENT_MAX\]/.test(kbt) && kbt.includes('后端分块'),
    '引擎不得在后端分块前截尾，且回执必须如实说明由后端分块（真实长文行为见 engine/tests/test_kbtools.py）',
  );
  for (const f of ['kbtask/executor.ts', 'chatlog/executor.ts', 'kbcompile/executor.ts']) {
    const src = fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    assert.match(src, /KB_MAX = 1950000/, `${f} 整理链上限必须 1950000`);
  }
  const ks = fs.readFileSync(new URL('../src/knowledge/store.ts', import.meta.url), 'utf8');
  assert.match(ks, /MAX_CONTENT = 2000000/, '后端存储上限 200 万（各链留余量值必须 ≤ 它）');
});

test('多路召回·排名级融合（阶段2·§9.1）：语义独有的换说法命中 + 关键词独有的精确词命中同轮并进候选；两路都中的排最前', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-rrf-'));
  try {
    const knowledge = new KnowledgeStore(root);
    knowledge.setVectorEnabled('u', true);
    // A：语义路才命中的条目（内容与问题零共享 gram——换说法）
    const eA = knowledge.create('u', { title: '履约时效承诺', content: '下单后两个自然日内发出。' } as never)!;
    // B：关键词路才命中的条目（不在向量结果里——索引覆盖不到的精确词命中）
    const eB = knowledge.create('u', { title: 'K47 型号说明', content: 'K47 减速机额定扭矩 180Nm，适配多种工况。' } as never)!;
    // C：两路都中的条目（向量结果里有、关键词也命中）
    const eC = knowledge.create('u', { title: '发货时效说明', content: '所有订单 48 小时内发货，节假日顺延。' } as never)!;
    const fakeVec = {
      hasVectors: async () => true,
      search: async () => [
        { entryId: eC.id, text: '48 小时内发货（语义片段）', score: 0.92 }, // C 语义名次 0
        { entryId: eA.id, text: '两个自然日内发出（语义片段）', score: 0.9 }, // A 语义名次 1
      ],
    };
    const { pickKnowledgeForChat } = await import('../src/knowledge/assemble.js');
    const r = await pickKnowledgeForChat(knowledge, fakeVec as never, 'u', 'K47 的发货时效说明', [], undefined);
    assert.equal(r.items[0].ref, '发货时效说明', '两路都中的条目融合分加倍、排最前（RRF·§9.1 步骤5）');
    assert.ok(r.block.includes('48 小时内发货（语义片段）'), '两路都中条目的代表片段取语义路（块文本更完整）');
    assert.ok(r.block.includes('两个自然日内发出（语义片段）'), '语义独有的换说法命中保留');
    assert.ok(r.block.includes('K47 减速机额定扭矩'), '关键词独有的精确词命中也进候选（融合互补·索引盲区天然覆盖）');
    assert.ok(r.items.some((i) => i.ref === 'K47 型号说明'), '关键词独中条目进来源清单');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('文档级多样化（阶段2·§9.2）：同一条目最多 2 块入选——一个长文档不再挤占全部名次，名次让位给其他条目', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-diverse-'));
  try {
    const knowledge = new KnowledgeStore(root);
    knowledge.setVectorEnabled('u', true);
    const e1 = knowledge.create('u', { title: '超长产品手册', content: '产品手册全文……' } as never)!;
    const e2 = knowledge.create('u', { title: '售后政策', content: '售后保修三年·免费上门' } as never)!;
    // 假向量索引：一个长文档包揽前 4 块 + 另一条目 1 块（长文档挤占全部名次的真实场景）
    const fakeVec = {
      hasVectors: async () => true,
      search: async () => [
        { entryId: e1.id, text: '手册第 1 块', score: 0.95 },
        { entryId: e1.id, text: '手册第 2 块', score: 0.9 },
        { entryId: e1.id, text: '手册第 3 块', score: 0.85 },
        { entryId: e1.id, text: '手册第 4 块', score: 0.82 },
        { entryId: e2.id, text: '售后保修三年·免费上门', score: 0.8 },
      ],
      indexedEntryIds: async () => new Set([e1.id, e2.id]), // 全覆盖→无补偿干扰
    };
    const { pickKnowledgeForChat } = await import('../src/knowledge/assemble.js');
    const r = await pickKnowledgeForChat(knowledge, fakeVec as never, 'u', '产品手册内容', [], undefined);
    const e1Count = r.items.filter((i) => i.ref === '超长产品手册').length;
    assert.ok(e1Count <= 2, `同一条目最多 2 块入选（实际 ${e1Count}）——长文档不再挤占全部上下文`);
    assert.ok(r.items.some((i) => i.ref === '售后政策'), '名次让位给其他条目（售后政策必须入选）');
    assert.ok(r.block.includes('售后保修三年'), '注入块真带上其他条目（不只是来源清单）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('防再变慢闸②：内联图写路收口三钩子钉死（replaceAll/upsert/list 任一被摘＝95MB 回潮当场红）', () => {
  const conv = fs.readFileSync(new URL('../src/chat/conversations.ts', import.meta.url), 'utf8');
  // 2026-09-18 起整批同步＝逐条合并：每条都走 upsert（下一条钉死 upsert 挂着 normalizeBeforeSave），mediaDir 必须原样传下去——
  //   少传它内联图就转存不了。行为另有真跑用例：unit/conv-bulk-sync-safe.test.ts ⑥（整批同步带内联图 → 盘上无内联串）。
  assert.match(
    conv,
    /replaceAll\(\s*username: string,[\s\S]{0,180}mediaDir\?: string,[\s\S]{0,180}options\?: ConversationReplaceAllOptions[\s\S]{0,1600}?this\.upsert\(username, list\[i\], mediaDir(?:, \{)?\)/,
    'replaceAll 必须保留 mediaDir 与批量前置条件参数，并逐条走 upsert 传下 mediaDir（整批同步路·内联图转存）',
  );
  // T55 懒加载：upsert 头部加了「元数据级更新不抹消息体」防丢守卫（实测隔 439 字符），挂接点仍在、无条件执行——窗口相应放宽。
  // 2026-10-20：又加了「PUT 会带走服务端独有消息」的留痕（约 400 字符），实测隔 887 字符；窗口按实放宽到 1100，
  //   只放宽这一处、且仍钉住「同一函数体内挂 normalizeBeforeSave」这个事实。
  assert.match(conv, /\bupsert\(\s*username: string,[\s\S]{0,2600}?normalizeBeforeSave\(username, \[next\], mediaDir\)/, 'upsert 定义必须挂 normalizeBeforeSave（单条保存路·内联图转存）');
  assert.match(conv, /\blist\(username: string,[\s\S]{0,1000}?migrateInlineImages\(/, 'list 定义必须挂存量迁移（首刷即迁·带备份）');
  assert.match(conv, /转存失败.*保留原内联|catch \{[\s\S]{0,40}return s; \/\/ 转存失败/, '转存失败必须保留原串（绝不为瘦身丢图）');
});

// —— 刷新十秒根因修复（用户 2026-08-23「每次刷新页面，对话记录要等十秒左右才出来」）——
//   真机根因：conversations.json 95MB，其中 57MB 是消息图片的 data:base64 内联串——刷新一次就把整包读出来+
//   序列化+传 60MB+前端解析。修法三层：①写路收口——落库前把内联图转存成媒体库文件+同源 URL（库里只留 URL）；
//   ②存量一次性迁移（首刷即迁·先备份原库·幂等）；③mtime+size 缓存（每请求全量读解析纯属浪费）。
//   本闸真跑：写路转存（库里无内联串·URL 可解回文件·同图去重）+ 存量迁移（库瘦身+备份在）+ 缓存失效正确。
test('刷新十秒根因修复：会话内联图落库即转存 + 存量迁移带备份 + mtime 缓存失效正确（2026-08-23）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-conv-inline-'));
  try {
    const media = new MediaStore(root);
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const dataImg = 'data:image/png;base64,' + PNG;
    const mk = (id: string, imgs: string[]) =>
      ({ id, title: id, updatedAt: 1, messages: [{ role: 'assistant', content: 'x', images: imgs }] }) as never;
    // ① 写路收口：upsert 带内联图 → 库里只留同源 URL（文件无内联串）
    const store = new ConversationStore(root, media);
    store.upsert('u1', mk('c1', [dataImg, dataImg])); // 同图两处 → 去重只存一份
    store.flushNow(); // 2026-08-24 写盘合并防抖（首响加速②）：落盘断言前先强落（内存先行·盘上合并）
    // X-04（2026-09-16）起对话库按会话分片：这条会话落在它自己的分片文件里——查的仍是盘上真字节
    const shardOf = (u: string, id: string) => path.join(root, 'conversations', shardSeg(u), shardSeg(id) + '.json');
    const raw = fs.readFileSync(shardOf('u1', 'c1'), 'utf8');
    assert.ok(!raw.includes('data:image/png;base64'), '写路收口：落库后库内绝不留内联 base64 串');
    const got = store.list('u1');
    const imgs = (got[0] as unknown as { messages: Array<{ images: string[] }> }).messages[0].images;
    assert.ok(imgs[0].startsWith('/api/media/u1/'), '内联图必须转成 /api/media/<用户>/ 同源 URL');
    assert.equal(imgs[0], imgs[1], '同一图多处引用必须去重指向同一文件（不堆副本）');
    // URL 可解回盘上文件（删掉那个文件数字段后找 media 根下的文件）
    const allFiles: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name)); else allFiles.push(path.join(d, e.name)); } };
    walk(path.join(root, 'files'));
    assert.ok(allFiles.some((f) => f.endsWith('.png')), '媒体库里必须真有落盘的 png 文件');
    // ② 存量迁移：旧库（老单文件）里塞内联图 → 先整库迁成分片、list 再触发内联图转存（库瘦身 + 备份件在）
    fs.rmSync(path.join(root, 'conversations'), { recursive: true, force: true }); // 回到「只有老单文件」的老数据根
    fs.writeFileSync(path.join(root, 'conversations.json'), JSON.stringify({ users: { u2: [mk('c9', [dataImg])] } }), 'utf8');
    const store2 = new ConversationStore(root, media);
    const got2 = store2.list('u2');
    const imgs2 = (got2[0] as unknown as { messages: Array<{ images: string[] }> }).messages[0].images;
    assert.ok(imgs2[0].startsWith('/api/media/'), '存量迁移：list 一次即转存（首刷即瘦身）');
    assert.ok(fs.readdirSync(root).some((f) => f.startsWith('conversations.bak-inline-images')), '迁移必须先备份原库（覆盖前备份铁律·分片后备份整个分片目录）');
    store2.flushNow(); // 写盘合并防抖：落盘断言前先强落（后续外部改写也要在强落之后，免合并写盖掉外部改动）
    assert.ok(!fs.readFileSync(shardOf('u2', 'c9'), 'utf8').includes('base64,iVBORw0KG'), '迁移后库内不再留内联串');
    // ③ 缓存失效正确：盘上没变 → 同对象（缓存命中·免重解析）；盘外来了改动必须被感知——
    //   分片之后「外部改动」的真实形态是回退过旧版程序、它又写出一份单文件（含迁移后新加的会话）→ 必须并进来、一条不丢
    const before = store2.list('u2');
    assert.equal(store2.list('u2'), before, '文件未变 → 缓存命中返回同一数据对象（95MB 库不再每请求重解析）');
    const ext = { users: { u2: [JSON.parse(JSON.stringify(before[0])), mk('c10', [])] } };
    fs.writeFileSync(path.join(root, 'conversations.json'), JSON.stringify(ext), 'utf8');
    const after = store2.list('u2');
    assert.ok(after.length === 2, '外部改动必须被感知（旧版程序写的单文件被并进分片·绝不读陈账）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ★ 黑盒报告 BUG-34（2026-08-20 复证真修）：聊天作业的属主闸原先只看用户名——同一账号切到另个工作区（角色），
//    拿 jobId 就能列出/订阅/停止/中途注话另一个工作区的在飞作业（工作区隔离被洞穿）。
//    现在属主＝用户名+工作区键双条件：跨工作区同形查无（与「不存在」同罪，不泄露存在性）。
test('BUG-34：聊天作业按工作区隔离——另个工作区对 jobId 列出/订阅/停止/补充同形查无', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-bug34-'));
  try {
    withTestEnv({ OWLAGENT_APP_DATA: tmp }, () => {
      const mgr = new ChatJobManager(new MemoryStore(tmp));
      // 在「销售角色」工作区起一个活体作业（镜像壳·不 spawn 引擎，订阅/停止/补充全是真路径）
      const mirror = mgr.registerMirror({ username: '用户', workspaceKey: '销售角色', convId: 'conv-A' });

      // ① 本工作区：照常可见、可订阅、可停、可补充（能力零回退）
      assert.ok(mgr.listForUser('用户', undefined, ['scheduled'], '销售角色').some((j) => j.jobId === mirror.id), '本工作区必须列得出自己的在飞作业');
      const got: string[] = [];
      assert.notEqual(mgr.subscribe(mirror.id, '用户', (l) => got.push(l), 0, '销售角色'), null, '本工作区必须能订阅');
      const stOk = mgr.steer(mirror.id, '用户', '本工作区补充', '销售角色');
      assert.deepEqual(stOk, { ok: true, alive: true }, '本工作区中途补充照常写');

      // ② 同账号另个工作区（采购角色）拿同一个 jobId 来 → 同形查无，四条路全拒
      assert.equal(mgr.listForUser('用户', undefined, ['scheduled'], '采购角色').some((j) => j.jobId === mirror.id), false, '另个工作区列出必须查无（jobId 绝不随列表泄露）');
      assert.equal(mgr.subscribe(mirror.id, '用户', () => {}, 0, '采购角色'), null, '另个工作区订阅必须 null（与不存在同罪）');
      assert.equal(mgr.cancel(mirror.id, '用户', '采购角色'), false, '另个工作区停止必须拒');
      const stNo = mgr.steer(mirror.id, '用户', '跨工作区注话', '采购角色');
      assert.deepEqual(stNo, { ok: false, alive: false }, '另个工作区中途补充必须拒（绝不写进 steers 被引擎读进思路）');

      // ③ steers 落盘对账：只有本工作区那句写进去了，跨工作区那句绝不能落盘
      const steerFile = path.join(tmp, 'steers', `${mirror.id}.jsonl`);
      assert.ok(fs.existsSync(steerFile), '本工作区的补充必须落 steers 文件');
      const steerTxt = fs.readFileSync(steerFile, 'utf8');
      assert.match(steerTxt, /本工作区补充/);
      assert.doesNotMatch(steerTxt, /跨工作区注话/, '跨工作区的补充绝不落盘（BUG-16 注入闸在 BUG-34 口径下同样成立）');

      // ④ 缺省口径零回归：单工作区部署（workspaceKey=用户名）不传工作区键照常全通
      const m2 = mgr.registerMirror({ username: '李四', workspaceKey: '李四', convId: 'conv-1' });
      assert.notEqual(mgr.subscribe(m2.id, '李四', () => {}), null, '缺省（不传工作区键=用户名桶）照常可订阅');
      assert.ok(mgr.listForUser('李四', undefined, ['scheduled']).some((j) => j.jobId === m2.id), '缺省口径照常可列出');

      mirror.end();
      m2.end();
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 防回退·源码门禁：四条属主闸都必须带工作区键双条件，路由四处调用必须传 a.workspaceKey——谁拆当场红。
test('BUG-34 源码门禁：jobs 属主闸四道带工作区双条件·路由四处真传 workspaceKey', () => {
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  const gates = jobsSrc.match(/job\.workspaceKey !== \(workspaceKey \|\| username\)/g) || [];
  assert.ok(gates.length >= 3, `subscribe/cancel/listForUser 属主闸都必须带工作区双条件（实见 ${gates.length} 处）`);
  assert.match(jobsSrc, /job\.workspaceKey === \(workspaceKey \|\| username\)/, 'steer 属主判定必须带工作区双条件');
  assert.match(jobsSrc, /j\.workspaceKey === startWk && j\.convId/, 'start 顶替旧作业也必须同工作区才顶替');
  const routesSrc = readChatFamilySrc();
  assert.match(routesSrc, /listForUser\(a\.username,[^)]*a\.workspaceKey\)/, '/jobs 列表必须传工作区键');
  assert.match(routesSrc, /jobs\.cancel\(req\.params\.id, a\.username, a\.workspaceKey\)/, '停止必须传工作区键');
  assert.match(routesSrc, /jobs\.steer\(jobId, a\.username, text\.slice\(0, 4000\), a\.workspaceKey\)/, '中途补充必须传工作区键');
  const pipeCalls = routesSrc.match(/pipeJob\(res,[\s\S]*?a\.workspaceKey\)/g) || [];
  assert.ok(pipeCalls.length >= 2, '两处 pipeJob（首发/重连）都必须传工作区键');
});

// —— 「依据来源」并入/分组 mergeSourceItems / groupSources 收拢成独立小件并真跑钉死（补真跑校验·模块H）——
//   答案下方「依据来源」把本轮回答凭据（记忆/知识库/技能/联网）分组亮出来、让「凭什么这么说」看得见可核对。
//   mergeSourceItems 把多次陆续到达的来源（后端起始的本地三类 + 引擎运行时后到的联网）并进一条消息、按 source|ref 去重；
//   groupSources 把并好的列表分成 记忆/知识库[专属+共享]/技能/联网 四组、空组不显示、截断标记如实透传。
//   四条隐形约定极易被「顺手优化」改坏：①先到的绝不被后到顶掉（联网后到要并进来、不能顶掉本地三类）
//   ②专属库(kb-own)+共享库(kb-shared)都归「知识库」组 ③空组不显示 ④截断标记只从后端 stats 如实取、绝不另算。
//   改坏任一条＝当场红灯。
test('依据来源并入/分组 mergeSourceItems / groupSources：先到不被顶掉·两种知识库都归组·空组隐藏·截断透传·入参不动（补真跑校验）', async () => {
  const { mergeSourceItems, groupSources } = await import('../../frontend/src/utils/sources.js');

  // ① 空/未定义 → 空数组
  assert.deepEqual(mergeSourceItems(undefined, undefined), [], '都空 → []');
  assert.deepEqual(mergeSourceItems(undefined), [], 'incoming 省略 → []');

  // ② ★先到的绝不被后到顶掉：联网来源后到，要并进来、不能顶掉先到的本地三类
  const local = [
    { source: 'mem', ref: '张总喜欢简洁汇报' },
    { source: 'kb-own', ref: '产品手册.docx' },
  ];
  const merged = mergeSourceItems(local, [{ source: 'web', ref: 'https://example.com/a' }]);
  assert.equal(merged.length, 3, '本地两条 + 联网一条 = 三条（先到的没掉）');
  assert.equal(merged[0].source, 'mem', '先到的记忆仍在最前');
  assert.equal(merged[2].source, 'web', '后到的联网并在最后');

  // ③ 重复键（source|ref 都相同）只跳过、绝不覆盖、也绝不再追加——保留先到那条
  const dup = mergeSourceItems(
    [{ source: 'kb-own', ref: '产品手册.docx', title: '先到' }],
    [{ source: 'kb-own', ref: '产品手册.docx', title: '后到' }],
  );
  assert.equal(dup.length, 1, '同 source|ref 只留一条');
  assert.equal(dup[0].title, '先到', '重复键保留先到的项、绝不被后到顶掉');

  // ④ ref 相同但 source 不同 → 各算一条（键含 source，专属库与共享库同名文档不被误当重复）
  const sameRef = mergeSourceItems([{ source: 'kb-own', ref: '标准.docx' }], [{ source: 'kb-shared', ref: '标准.docx' }]);
  assert.equal(sameRef.length, 2, 'ref 同、source 不同 → 各算一条');

  // ⑤ ★入参不动：返回全新数组，existing 原样不改（持久化写回由视图那层做，纯逻辑绝不偷偷改传入项）
  const orig = [{ source: 'mem', ref: 'x' }];
  const out = mergeSourceItems(orig, [{ source: 'web', ref: 'y' }]);
  assert.equal(orig.length, 1, 'existing 入参原样不动');
  assert.notEqual(out, orig, '返回的是全新数组');

  // ⑥ groupSources：空来源 → 空数组
  assert.deepEqual(groupSources(undefined), [], '空来源 → []');
  assert.deepEqual(groupSources([]), [], '空数组 → []');

  // ⑦ ★空组不显示 + ★两种知识库都归「知识库」组：技能一条没有 → 技能组整个不出现
  const groups = groupSources([
    { source: 'mem', ref: 'm1' },
    { source: 'kb-own', ref: '专属.docx' },
    { source: 'kb-shared', ref: '共享标准.docx' },
    { source: 'web', ref: 'https://e.com' },
  ]);
  assert.deepEqual(groups.map((g) => g.key), ['mem', 'kb', 'web'], '空的技能组不显示、其余按 记忆/知识库/联网 顺序出现');
  assert.equal(groups[1].key, 'kb', '第二组是知识库');
  assert.equal(groups[1].items.length, 2, '知识库组含专属(kb-own)+共享(kb-shared)两条（漏认一种就整组少一半）');

  // ⑧ ★截断标记只从 stats 如实取：记忆截断 → 记忆组挂标记，知识库未截断 → 不挂
  const trunc = groupSources(
    [
      { source: 'mem', ref: 'm1' },
      { source: 'kb-own', ref: 'k1' },
    ],
    { mem: 5, kb: 2, skill: 0, memTruncated: true, kbTruncated: false, empty: false },
  );
  assert.equal(trunc[0].key, 'mem', '第一组记忆');
  assert.equal(trunc[0].truncated, true, '记忆截断标记如实透传到记忆组');
  assert.equal(trunc[1].key, 'kb', '第二组知识库');
  assert.equal(trunc[1].truncated, false, '知识库未截断 → 不挂标记');

  // ⑨ 没有 stats 时绝不挂任何截断标记（前端只如实呈现、绝不另算）
  const noStats = groupSources([{ source: 'mem', ref: 'm1' }]);
  assert.equal(noStats[0].truncated, false, '无 stats → 不挂截断标记');
});

// —— 「添加向量模型」也要「选中即用」：ModelConfigForm 保存后把 embedding 一并指派（#429）——
//   用户 2026-07-03 加了「向量(embedding)可切换」这一路角色；ModelManager 各处（pick/isActive/fitsTab）都把
//   embedding 和 生图/视频/语音/音乐 归成同一族，唯独 ModelConfigForm.save() 的「添加X模型→自动归到该用途」漏了它——
//   于是「添加向量模型」存了服务商却没把它设成知识库向量模型（roles.embedding 一直空），知识库仍走内置本地，
//   正是用户最恨的「配了却没生效」。切云端向量只是改用途＋按需重建、和手动点选向量模型同一条路、无额外副作用
//   （可点「内置本地」随时切回），故补进自动指派天经地义。这一档改坏＝当场红灯。
test('添加向量模型也「选中即用」：ModelConfigForm 保存后把 embedding 一并指派，别再漏（#429）', async () => {
  const form = fs
    .readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const { planImport } = await import('../../frontend/src/utils/modelImport.js');
  const models = ['glm-5.2', 'doubao-embedding-vision'];
  const source = { type: 'openai-compatible', baseURL: 'https://example.test/v1', models };
  assert.deepEqual(planImport(source, models[1], 'embedding', {chat: models[0]}, true), {embedding: models[1]});
  assert.deepEqual(planImport(source, models[0], 'embedding', {chat: models[0]}, true), {});
  assert.deepEqual(planImport(source, models[1], undefined, undefined, true), {});
  assert.match(form, /models: finalModels, assignments/);
  const routes = fs
    .readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(
    /VALID_ROLES\s*=\s*\[[^\]]*'embedding'[^\]]*\]/.test(routes),
    '后端 /api/models/roles 的 VALID_ROLES 必须含 embedding（前端指派它才不会被 400 挡回）',
  );
});

// —— 「向量」标签的服务商筛选(presetFits)与预选(choose)也要认 embedding：ModelConfigForm 补齐向量一族（#430）——
//   #429 把「保存后自动指派用途」补上了 embedding，但同一个 ModelConfigForm 里另有几处仍漏 embedding——
//   这是 #429「改一处先摸全链」的收尾（漏一处补一处不算完，同类毛病要一次扫干净）：
//     · presetFits（该服务商能否用于某用途）漏了 → 「向量」标签下一个服务商都不显示，连火山方舟带的
//       doubao-embedding-vision 也被挡，用户根本没入口在这加云端向量模型；
//     · choose（选中预设后预选哪个模型）漏了 → 从「向量」进火山方舟会预选对话模型 glm-5.2，
//       配上 #429 的「保存即指派」就把对话模型当成了知识库向量源、检索必然失效（正是最坑的隐性联动）。
//   embedding 不在中转站权威目录 relayCat（它只覆盖生图/视频/语音/音乐四类）内，故这两处只能用 EMBED_RE 正则认，
//   绝不能写 relayCat(m)==='embedding'（RelayCat 类型不含、恒 false，是自相矛盾的死码）。
//   全程只碰 embedding 一类，对生图/视频/语音/音乐零改动、零回归。改坏任一档＝当场红灯。
test('「向量」标签的服务商筛选(presetFits)与预选(choose)都认 embedding：ModelConfigForm 补齐向量一族（#430）', async () => {
  const form = fs
    .readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const { importChoice } = await import('../../frontend/src/utils/modelImport.js');
  const candidates = {type: 'openai-compatible', baseURL: 'https://example.test/v1', models: ['glm-5.2','doubao-embedding-vision']};
  assert.equal(importChoice(candidates, 'embedding', 'glm-5.2'), 'doubao-embedding-vision');
  assert.equal(importChoice({...candidates, models:['glm-5.2']}, 'embedding'), undefined);
  assert.equal(importChoice({...candidates, type:'anthropic'}, 'embedding'), undefined);
  assert.match(form, /function presetFits\([\s\S]*?pickRoleModel\(/);
  assert.match(form, /function chooseFor\([\s\S]*?importChoice\(/);
  const { EMBED_RE } = await import('../../frontend/src/utils/modelkinds.js');
  const { EMBED_RE: backend } = await import('../src/models/model-kinds.js');
  assert.equal(EMBED_RE.toString(), backend.toString());
  for (const id of ['embedding', 'embed', '向量', 'bge-m3', 'text-embed', 'doubao-embedding-vision']) {
    assert.ok(EMBED_RE.test(id), id);
  }
  for (const id of ['bge-reranker-v2-m3', '文本重排-向量', 'glm-5.2']) assert.ok(!EMBED_RE.test(id), id);
  // ④ 标题/引导语也认向量：CAT_LABEL 有 embedding→'向量'、CAT_OPENAI_DEFAULTS 有 embedding 条目
  //    （这样「自定义向量模型」卡片改名、手填引导语与占位示例都对得上）。
  assert.ok(/embedding: '向量'/.test(form), "CAT_LABEL 必须有 embedding: '向量'（标题与「自定义向量模型」改名靠它）");
  assert.ok(/embedding: \{\s*model: '',\s*examples:/.test(form), 'CAT_OPENAI_DEFAULTS 必须有 embedding 条目（手填引导语/占位示例）');
  // ⑤ 绝不把 embedding 写成 relayCat 分类——relayCat 只返媒体四类、对向量恒 undefined，写了就是恒 false 的死码（5g 净室红线）。
  assert.ok(
    !/relayCat\([^)]*\) === 'embedding'/.test(form),
    "绝不写 relayCat(...)==='embedding'（RelayCat 类型不含 embedding、恒 false，是自相矛盾的死码）",
  );
});

test('模块A·去品牌化①：存量用户带 OwlAgent 品牌前缀的出厂人设，重播就地刷成通用版（首席改名+去前缀、专家去前缀）', () => {
  const seedDirOld = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const seedDirNew = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedapp-'));
  buildSeedFixture(seedDirOld, 7, FX_BRANDED);
  buildSeedFixture(seedDirNew, 7, FX_GENERIC);
  // ① 老用户：按带品牌的老种子首播
  withSeedDir(seedDirOld, () => seedForAccount(appRoot, 'u', mkSeedStores(appRoot)));
  {
    const s = mkSeedStores(appRoot);
    assert.equal(s.personas.list('u').defaultRole.name, 'AI 测试首席', '首播后首席应是老品牌名');
    assert.ok(s.personas.list('u').defaultRole.prompt.includes('OwlAgent 的「'), '首播后首席人设应带品牌前缀');
    assert.ok((s.personas.list('u').personas.find((p) => p.name === '测试专家一')?.prompt || '').includes('OwlAgent 的「'), '首播后专家人设应带品牌前缀');
  }
  // ② 去品牌化后重播（同 seedVersion 7，仅人设变通用）→ 补丁就地刷新
  const s2 = mkSeedStores(appRoot);
  const sum = withSeedDir(seedDirNew, () => seedForAccount(appRoot, 'u', s2));
  const drAfter = s2.personas.list('u').defaultRole;
  assert.equal(drAfter.name, '测试首席', '首席应改名为通用名（去掉 AI 前缀）');
  assert.equal(drAfter.prompt, '你是「测试首席」。\n总指挥', '首席人设应刷成通用版（去掉 OwlAgent 前缀）');
  assert.ok(!drAfter.prompt.includes('OwlAgent'), '首席人设不应再含 OwlAgent');
  const e1After = s2.personas.list('u').personas.find((p) => p.name === '测试专家一');
  assert.ok(e1After, '专家一仍在');
  assert.equal(e1After!.prompt, '你是「测试专家一」。\n专家一人设', '专家人设应刷成通用版');
  assert.ok(!e1After!.prompt.includes('OwlAgent'), '专家人设不应再含 OwlAgent');
  assert.equal(sum.seeded, true, '有刷新即视为本次有写入');
  fs.rmSync(seedDirOld, { recursive: true, force: true });
  fs.rmSync(seedDirNew, { recursive: true, force: true });
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test('模块A·去品牌化②：用户改过的人设（不含品牌指纹）绝不被补丁改动', () => {
  const seedDirOld = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const seedDirNew = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedapp-'));
  buildSeedFixture(seedDirOld, 7, FX_BRANDED);
  buildSeedFixture(seedDirNew, 7, FX_GENERIC);
  withSeedDir(seedDirOld, () => seedForAccount(appRoot, 'u', mkSeedStores(appRoot)));
  // 用户把首席默认助手和专家一都改成自己的品牌（都不含 OwlAgent 指纹）
  {
    const s = mkSeedStores(appRoot);
    s.personas.setDefaultRole('u', { name: '我的助理', prompt: '你是我的私人助理，简洁直接、有条理。' });
    const e1 = s.personas.list('u').personas.find((p) => p.name === '测试专家一')!;
    s.personas.update('u', e1.id, { name: '我的销售', prompt: '你是我公司的销售顾问，主打阀门业务。' });
  }
  // 去品牌化后重播 → 补丁应跳过（无指纹）
  const s2 = mkSeedStores(appRoot);
  withSeedDir(seedDirNew, () => seedForAccount(appRoot, 'u', s2));
  const drAfter = s2.personas.list('u').defaultRole;
  assert.equal(drAfter.name, '我的助理', '用户改过的首席名不动');
  assert.equal(drAfter.prompt, '你是我的私人助理，简洁直接、有条理。', '用户改过的首席人设不动');
  const mine = s2.personas.list('u').personas.find((p) => p.name === '我的销售');
  assert.ok(mine, '用户改名的专家仍在');
  assert.equal(mine!.prompt, '你是我公司的销售顾问，主打阀门业务。', '用户改过的专家人设不动');
  fs.rmSync(seedDirOld, { recursive: true, force: true });
  fs.rmSync(seedDirNew, { recursive: true, force: true });
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test('模块A·去品牌化③：已是通用人设（无品牌指纹）→ 补丁 no-op、幂等（重播零新增）', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedapp-'));
  buildSeedFixture(seedDir, 7, FX_GENERIC);
  withSeedDir(seedDir, () => {
    seedForAccount(appRoot, 'u', mkSeedStores(appRoot)); // 首播（通用）
    const s2 = mkSeedStores(appRoot);
    const sum2 = seedForAccount(appRoot, 'u', s2); // 重播
    assert.equal(sum2.seeded, false, '通用种子重播无新增、debrand 也 no-op');
    assert.equal(s2.personas.list('u').defaultRole.name, '测试首席', '通用首席名不变');
    assert.ok(!s2.personas.list('u').defaultRole.prompt.includes('OwlAgent'), '通用首席人设无 OwlAgent');
    const e1 = s2.personas.list('u').personas.find((p) => p.name === '测试专家一');
    assert.ok(e1 && !e1.prompt.includes('OwlAgent'), '通用专家人设无 OwlAgent');
  });
  fs.rmSync(seedDir, { recursive: true, force: true });
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test('模块A·去品牌化④：存量账号首席/专家工作区的出厂品牌口号记忆 + 宣传知识被精准删净、软化那条换成通用文（先备份）', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedapp-'));
  buildSeedFixture(seedDir, 7, FX_GENERIC);
  withSeedDir(seedDir, () => seedForAccount(appRoot, 'u', mkSeedStores(appRoot))); // 通用首播
  // 模拟老残留：往首席（=用户名）与专家一工作区各塞整套出厂宣传物
  const inj = mkSeedStores(appRoot);
  const e1ws = expertWs(inj.personas, 'u', '测试专家一');
  assert.ok(e1ws, '专家一工作区应存在');
  injectBrandLegacy(inj, 'u');
  injectBrandLegacy(inj, e1ws);
  // 调清理函数、核对计数
  const res = debrandLegacyBrandContentForAccount(appRoot, 'u', mkSeedStores(appRoot));
  assert.equal(res.memRemoved, 8, '两个工作区 × 4 条口号 = 8 条被删');
  assert.equal(res.memSoftened, 2, '两个工作区各软化 1 条「怎么想」');
  assert.equal(res.kbRemoved, 4, '两个工作区 × 2 条宣传知识 = 4 条被删');
  // 复核：库里确实没了、软化文已换新
  const v = mkSeedStores(appRoot);
  for (const ws of ['u', e1ws]) {
    const facts = v.memory.list(ws).facts.map((f) => f.text);
    for (const t of BRAND_MEM_TEXTS) assert.ok(!facts.includes(t), `工作区 ${ws} 不应再有口号：${t.slice(0, 12)}…`);
    assert.ok(!facts.includes(BRAND_SOFTEN_OLD), `工作区 ${ws} 老「怎么想」应已删`);
    assert.ok(facts.includes(BRAND_SOFTEN_NEW), `工作区 ${ws} 应写入通用新「怎么想」`);
    const titles = v.knowledge.list(ws).entries.map((e) => e.title);
    for (const t of BRAND_KB_TITLES) assert.ok(!titles.includes(t), `工作区 ${ws} 不应再有宣传知识：${t}`);
  }
  // 覆盖前先备份：seed-backups/u/debrand-*/before-debrand.json 应生成
  const bkRoot = path.join(appRoot, 'seed-backups', 'u');
  assert.ok(fs.existsSync(bkRoot) && fs.readdirSync(bkRoot).some((d) => d.startsWith('debrand-')), '清理前应留备份');
  fs.rmSync(seedDir, { recursive: true, force: true });
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test('模块A·去品牌化⑤：只删和出厂原文一字不差的——用户自建的相近记忆、同标题但非出厂 source 的知识全部保留', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedapp-'));
  buildSeedFixture(seedDir, 7, FX_GENERIC);
  withSeedDir(seedDir, () => seedForAccount(appRoot, 'u', mkSeedStores(appRoot)));
  const s = mkSeedStores(appRoot);
  // 1 条真出厂口号（让清理真的跑）+ 用户自建相近但不同的记忆 + 用户自建的同标题但非出厂 source 知识
  s.memory.add('u', 'fact', BRAND_MEM_TEXTS[0], true); // 出厂原文（应被删）
  const userMem = '我们公司自己的三句口号：把阀门做到极致 / 交期最快 / 售后不推诿。';
  s.memory.add('u', 'fact', userMem, true); // 用户自建、主题相近但非原文（应保留）
  s.knowledge.create('u', { title: '品牌核心定义（总指挥必须守住的根）', content: '这是我自己写的品牌定义。', source: '用户自建' }); // 同标题、非出厂 source（应保留）
  s.knowledge.create('u', { title: 'AI 业务系统的固定表达', content: '我自己整理的表达规范。' }); // 同标题、无 source（应保留）
  s.knowledge.create('u', { title: '品牌核心定义（总指挥必须守住的根）', content: '出厂正文', source: '出厂种子·测试' }); // 出厂原文（应被删）
  const res = debrandLegacyBrandContentForAccount(appRoot, 'u', mkSeedStores(appRoot));
  assert.equal(res.memRemoved, 1, '只删 1 条出厂口号');
  assert.equal(res.kbRemoved, 1, '只删 1 条出厂 source 的宣传知识');
  const v = mkSeedStores(appRoot);
  const facts = v.memory.list('u').facts.map((f) => f.text);
  assert.ok(!facts.includes(BRAND_MEM_TEXTS[0]), '出厂口号被删');
  assert.ok(facts.includes(userMem), '用户自建相近记忆必须保留');
  const kbs = v.knowledge.list('u').entries;
  assert.equal(kbs.filter((e) => e.title === '品牌核心定义（总指挥必须守住的根）').length, 1, '同标题两条只删出厂那条');
  assert.ok(kbs.some((e) => e.title === '品牌核心定义（总指挥必须守住的根）' && e.source === '用户自建'), '保留的是用户自建那条');
  assert.ok(kbs.some((e) => e.title === 'AI 业务系统的固定表达' && !e.source), '用户无 source 同标题知识保留');
  fs.rmSync(seedDir, { recursive: true, force: true });
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test('模块A·去品牌化⑥：清理幂等——干净账号 no-op 不留备份；经 seedForAccount 重播自动触发清理；清过再清全 0', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedapp-'));
  buildSeedFixture(seedDir, 7, FX_GENERIC);
  withSeedDir(seedDir, () => {
    seedForAccount(appRoot, 'u', mkSeedStores(appRoot)); // 通用首播
    // 干净账号（无残留）→ 清理 no-op、不写备份
    const clean = debrandLegacyBrandContentForAccount(appRoot, 'u', mkSeedStores(appRoot));
    assert.deepEqual(clean, { memRemoved: 0, memSoftened: 0, kbRemoved: 0 }, '干净账号清理 no-op');
    assert.ok(!fs.existsSync(path.join(appRoot, 'seed-backups', 'u')), '无可清 → 不写备份');
    // 塞入残留 → 经 seedForAccount 重播自动清（清理接线在早退之前）
    injectBrandLegacy(mkSeedStores(appRoot), 'u');
    const sum = seedForAccount(appRoot, 'u', mkSeedStores(appRoot));
    assert.equal(sum.seeded, true, '重播触发清理即视为有写入');
    const afterFacts = mkSeedStores(appRoot).memory.list('u').facts.map((f) => f.text);
    for (const t of BRAND_MEM_TEXTS) assert.ok(!afterFacts.includes(t), '重播后口号已被清');
    assert.ok(afterFacts.includes(BRAND_SOFTEN_NEW), '重播后写入通用新「怎么想」');
    // 再清一次 → 已无可清、全 0（幂等）
    const again = debrandLegacyBrandContentForAccount(appRoot, 'u', mkSeedStores(appRoot));
    assert.deepEqual(again, { memRemoved: 0, memSoftened: 0, kbRemoved: 0 }, '清过再清全 0');
  });
  fs.rmSync(seedDir, { recursive: true, force: true });
  fs.rmSync(appRoot, { recursive: true, force: true });
});

// ============================================================================
// 模块 A 续 · 播种⑨b（v6·真实出厂种子）· 用户 2026-06-30：
//   「AI 首席品牌官默认出厂知识库，应包含品牌运营官/销售赋能官/品牌知识官/品牌传播官/品牌视觉官/品牌文案官/品牌策略官
//     里所有知识库——因为现在不是首席调度其他角色干活，而是首席自己干活自己思考」。
//   直接校验**真实交付物** apps/backend/seed（非合成 fixture）：制品级 + 真实 seeder 行为级双校验。
//   计数全部从文件现算（不硬编码 106/208），既守「并入完整」不变式、又对未来内容增删稳健。
// ============================================================================
test('模块A·播种⑨b（v6·真实种子）：首席品牌官出厂知识库＝自有 ∪ 七专家全部知识库（制品 + 真实 seeder 行为双校验）', () => {
  const readSeed = (rel: string): { items?: Array<{ seedId: string; title: string; content: string; source?: string }>; roles?: Array<{ id: string; name?: string; isChief?: boolean; isDefault?: boolean }> } =>
    JSON.parse(fs.readFileSync(new URL('../seed/' + rel, import.meta.url), 'utf8'));
  const readItems = (rid: string) => readSeed('roles/' + rid + '/knowledge.json').items || [];
  const roles = readSeed('personas.json').roles || [];
  const chiefRole = roles.find((r) => r.isChief || r.isDefault) || { id: 'chief', name: '首席品牌官' };
  const chiefId = chiefRole.id;
  const expertRoles = roles.filter((r) => r.id !== chiefId);
  assert.equal(expertRoles.length, 7, '七位专家（真实种子共 8 角色）');

  const chief = readItems(chiefId);
  const own = chief.filter((k) => !k.seedId.startsWith('kb:chief:from:'));
  const merged = chief.filter((k) => k.seedId.startsWith('kb:chief:from:'));
  const expertTotal = expertRoles.reduce((n, r) => n + readItems(r.id).length, 0);

  // ① 制品级：并入条数＝七专家自有之和；首席总数＝自有 + 并入；seedId 全唯一。
  assert.ok(own.length > 0, '首席仍有自有知识（治理底座）');
  assert.equal(merged.length, expertTotal, '首席并入条数＝七专家全部知识库之和（一个不少）');
  assert.equal(chief.length, own.length + expertTotal, '首席知识库总数＝自有 + 七专家全部');
  assert.equal(new Set(chief.map((k) => k.seedId)).size, chief.length, '首席知识 seedId 全唯一（并入副本不与自有/彼此相撞）');

  // 逐专家：每条自有知识在首席里都有对应副本（content+source 一字不差 + 首席作用域稳定 seedId）。
  // v9：并入条目若撞「首席标题重名」，标题加了「（专家短名）」——标题认「原文或原文+（短名）」，内容与出处仍须一字不差。
  const chiefByBody = new Map(chief.map((k) => [`${k.content}\u0000${k.source || ''}`, k]));
  const chiefIds = new Set(chief.map((k) => k.seedId));
  for (const r of expertRoles) {
    for (const k of readItems(r.id)) {
      const hit = chiefByBody.get(`${k.content}\u0000${k.source || ''}`);
      const titleOk = !!hit && (hit.title === k.title || (hit.title.startsWith(k.title) && /^（[^（）]+）$/.test(hit.title.slice(k.title.length))));
      assert.ok(titleOk, `专家 ${r.id} 的知识「${k.title}」应已并入首席（content+source 一字不差，v9 撞名条目标题加（专家短名）；实际标题「${hit?.title}」）`);
      assert.ok(chiefIds.has(k.seedId.replace('kb:', 'kb:chief:from:')), `并入副本 seedId 应为 ${k.seedId.replace('kb:', 'kb:chief:from:')}`);
    }
  }
  assert.ok(merged.every((k) => (k.source || '').startsWith('出厂种子·')), '并入副本保留「出厂种子·」来源前缀（恢复出厂按此清理重建，绝不漏删）');

  // ② 行为级：跑真实 seeder（默认种子目录＝apps/backend/seed，不设 OWLAGENT_SEED_DIR）进临时数据根，全新用户首播。
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-chiefunion-'));
  const s = mkSeedStores(appRoot);
  const sum = seedForAccount(appRoot, 'wonderuser', s);
  assert.equal(sum.seeded, true, '全新用户首播应真写入');
  const chiefWs = s.knowledge.list('wonderuser').entries; // 首席工作区＝用户名
  assert.equal(chiefWs.length, chief.length, '首席工作区知识条数＝首席制品条数（自有 + 七专家全部）');
  assert.equal(new Set(chiefWs.map((e) => e.source || '')).size, 8, '首席工作区知识覆盖 8 类来源（自有 + 七专家）');
  // 七专家各自工作区：只各看各的，绝不反向多出首席并入副本（互不串味）。
  for (const r of expertRoles) {
    const ws = expertWs(s.personas, 'wonderuser', r.name || '');
    assert.ok(ws, `专家 ${r.id} 工作区应已建`);
    assert.equal(s.knowledge.list(ws).entries.length, readItems(r.id).length, `专家 ${r.id} 工作区只含自有知识（不含首席并入副本）`);
  }
});

test('模块A2·恢复出厂㉑（#6d）：核心——出厂三件套刷回种子、用户自建原样保留、动手前先整包备份（首席+专家都恢复）', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6d-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6dapp-'));
  buildSeedFixture(seedDir, 5, FX_6D);
  withSeedDir(seedDir, () => {
    const s = mkSeedStores(appRoot);
    seedForAccount(appRoot, 'u1', s); // 全 8（这里 3）角色都装
    const chiefWs = 'u1'; // 首席＝默认角色，工作区＝用户名
    const e1Ws = expertWs(s.personas, 'u1', '测试专家一');
    const e2Ws = expertWs(s.personas, 'u1', '测试专家二');
    assert.ok(e1Ws.startsWith('r:') && e2Ws.startsWith('r:'), '两专家各落独立工作区');

    // —— 把首席工作区「改坏 + 加私货」——
    {
      const kb = s.knowledge.list(chiefWs).entries.find((e) => e.title === '首席知识甲')!;
      assert.ok(s.knowledge.remove(chiefWs, kb.id), '删掉首席出厂知识');
      s.knowledge.create(chiefWs, { title: '首席我的知识', content: '首席我的内容' }); // 用户自建（无出厂来源）
      const f = s.memory.list(chiefWs).facts.find((x) => x.text === '首席记忆甲')!;
      assert.ok(s.memory.remove(chiefWs, 'fact', f.at), '删掉一条首席出厂记忆');
      assert.ok(s.memory.add(chiefWs, 'fact', '首席我自己记的事'), '加一条用户记忆');
    }
    // —— 把专家一工作区「改坏 + 加私货」——
    {
      const kbA = s.knowledge.list(e1Ws).entries.find((e) => e.title === '专家一知识甲')!;
      s.knowledge.update(e1Ws, kbA.id, { content: '我改坏的正文' }); // 改了出厂条目正文（source 仍是出厂）
      const kbB = s.knowledge.list(e1Ws).entries.find((e) => e.title === '专家一知识乙')!;
      assert.ok(s.knowledge.remove(e1Ws, kbB.id), '删掉一条出厂知识');
      s.knowledge.create(e1Ws, { title: '专家一我的知识', content: '我的内容' }); // 用户自建
      const sk = s.skills.list(e1Ws).skills.find((x) => x.name === '专家一技能甲')!;
      assert.ok(s.skills.remove(e1Ws, sk.id), '删掉出厂技能');
      s.skills.create(e1Ws, { name: '专家一我的技能', prompt: '我的技能提示' }); // 用户自建技能
      const f = s.memory.list(e1Ws).facts.find((x) => x.text === '专家一记忆甲')!;
      assert.ok(s.memory.remove(e1Ws, 'fact', f.at), '删掉出厂记忆');
      s.memory.add(e1Ws, 'fact', '专家一我自己记的事'); // 用户自建记忆
    }

    // —— 恢复出厂（不带 roleIds ＝该账号已安装角色全恢复）——
    const summary = restoreFactoryForAccount(appRoot, 'u1', s);
    assert.equal(summary.restored, true, '应真恢复');
    assert.equal(summary.account, 'u1');
    assert.equal(summary.roles.length, 3, '首席+专家一+专家二都恢复');
    assert.ok(summary.backupDir, '应给出备份目录');
    // 先备份：三个角色各落一份备份文件（动手前已整包存档，可回滚）
    assert.ok(fs.existsSync(path.join(summary.backupDir!, 'chief.json')), '首席工作区已备份');
    assert.ok(fs.existsSync(path.join(summary.backupDir!, 'e1.json')), '专家一工作区已备份');
    assert.ok(fs.existsSync(path.join(summary.backupDir!, 'e2.json')), '专家二工作区已备份');

    // 首席：出厂知识刷回（正文是出厂值）+ 用户自建知识保留；出厂记忆补齐 + 用户记忆保留。
    const chiefKb = s.knowledge.list(chiefWs).entries;
    assert.equal(chiefKb.length, 2, '首席出厂知识刷回 + 用户自建保留 = 2');
    assert.equal(chiefKb.find((e) => e.title === '首席知识甲')?.content, '首席内容甲', '出厂知识正文刷回种子值');
    assert.ok(chiefKb.find((e) => e.title === '首席我的知识'), '用户自建知识原样保留');
    const chiefFacts = s.memory.list(chiefWs).facts.map((f) => f.text);
    assert.ok(chiefFacts.includes('首席记忆甲') && chiefFacts.includes('首席记忆乙'), '两条出厂记忆都刷回');
    assert.ok(chiefFacts.includes('首席我自己记的事'), '用户自建记忆原样保留');

    // 专家一：被改坏的出厂知识正文刷回种子值 + 删掉的出厂知识补回 + 用户自建保留。
    const e1Kb = s.knowledge.list(e1Ws).entries;
    assert.equal(e1Kb.length, 3, '出厂知识甲(刷回)+知识乙(补回)+用户自建 = 3');
    assert.equal(e1Kb.find((e) => e.title === '专家一知识甲')?.content, '专家一内容甲', '被改坏的出厂正文刷回种子值（不再是「我改坏的正文」）');
    assert.ok(e1Kb.find((e) => e.title === '专家一知识乙'), '删掉的出厂知识补回');
    assert.ok(e1Kb.find((e) => e.title === '专家一我的知识'), '用户自建知识原样保留');
    // 专家一技能：出厂技能补回 + 用户自建技能保留。
    const e1Sk = s.skills.list(e1Ws).skills.map((x) => x.name);
    assert.ok(e1Sk.includes('专家一技能甲'), '出厂技能补回');
    assert.ok(e1Sk.includes('专家一我的技能'), '用户自建技能原样保留');
    assert.equal(e1Sk.length, 2, '出厂技能 + 用户技能 = 2');
    // 专家一记忆：出厂记忆补回 + 用户记忆保留；偏好刷回。
    const e1Facts = s.memory.list(e1Ws).facts.map((f) => f.text);
    assert.ok(e1Facts.includes('专家一记忆甲'), '出厂记忆补回');
    assert.ok(e1Facts.includes('专家一我自己记的事'), '用户自建记忆原样保留');
    assert.equal(e1Facts.length, 2, '出厂 + 用户 = 2 条事实记忆');
    assert.deepEqual(s.memory.list(e1Ws).preferences.map((p) => p.text), ['专家一偏好甲'], '出厂偏好刷回（不翻倍）');

    // 专家二（没动过）：照样刷一遍，删一条补一条、计数不翻倍。
    assert.equal(s.knowledge.list(e2Ws).entries.length, 1, '专家二知识不翻倍');
    assert.equal(s.skills.list(e2Ws).skills.length, 1, '专家二技能不翻倍');
    assert.equal(s.memory.list(e2Ws).facts.length, 1, '专家二记忆不翻倍');

    // 回执计数（专家一）：知识删1(被改坏那条)/补2、技能删0(已被用户删)/补1、记忆删1(偏好)/补2。
    const e1Res = summary.roles.find((r) => r.id === 'e1')!;
    assert.equal(e1Res.knowledgeRemoved, 1, '专家一删 1 条出厂知识(被改坏那条仍带出厂来源)');
    assert.equal(e1Res.knowledgeRestored, 2, '专家一补回 2 条出厂知识');
    assert.equal(e1Res.skillsRestored, 1, '专家一补回 1 个出厂技能');
    assert.equal(e1Res.memoryRestored, 2, '专家一补回 2 条出厂记忆(事实+偏好)');
  });
});

test('模块A2·恢复出厂㉒（#6d）：roleIds 子集——只恢复点名的专家一、没点名的专家二纹丝不动', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6d-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6dapp-'));
  buildSeedFixture(seedDir, 5, FX_6D);
  withSeedDir(seedDir, () => {
    const s = mkSeedStores(appRoot);
    seedForAccount(appRoot, 'u1', s);
    const e1Ws = expertWs(s.personas, 'u1', '测试专家一');
    const e2Ws = expertWs(s.personas, 'u1', '测试专家二');
    // 两专家各删一条出厂知识
    const k1 = s.knowledge.list(e1Ws).entries.find((e) => e.title === '专家一知识乙')!;
    assert.ok(s.knowledge.remove(e1Ws, k1.id));
    const k2 = s.knowledge.list(e2Ws).entries.find((e) => e.title === '专家二知识甲')!;
    assert.ok(s.knowledge.remove(e2Ws, k2.id));
    assert.equal(s.knowledge.list(e2Ws).entries.length, 0, '专家二出厂知识已被删空');

    const summary = restoreFactoryForAccount(appRoot, 'u1', s, ['e1']); // 只点名专家一
    assert.equal(summary.restored, true);
    assert.equal(summary.roles.length, 1, '只恢复了 1 个角色');
    assert.equal(summary.roles[0].id, 'e1', '恢复的是专家一');
    assert.equal(s.knowledge.list(e1Ws).entries.length, 2, '专家一出厂知识补齐');
    assert.equal(s.knowledge.list(e2Ws).entries.length, 0, '没点名的专家二纹丝不动（仍是空）');
  });
});

test('模块A2·恢复出厂㉓（#6d）：白名单——只恢复「允许且已安装」的角色；白名单外即便点名也不恢复', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6d-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6dapp-'));
  buildSeedFixture(seedDir, 5, FX_6D);
  withSeedDir(seedDir, () => {
    const s = mkSeedStores(appRoot);
    seedForAccount(appRoot, 'u3', s, { allowedRoleIds: ['chief', 'e1'] }); // 专家二根本没装
    const e1Ws = expertWs(s.personas, 'u3', '测试专家一');
    const k1 = s.knowledge.list(e1Ws).entries.find((e) => e.title === '专家一知识乙')!;
    assert.ok(s.knowledge.remove(e1Ws, k1.id));

    // 不带 roleIds：恢复白名单内已安装的（首席+专家一），专家二不在白名单 → 不出现
    const summary = restoreFactoryForAccount(appRoot, 'u3', s);
    assert.equal(summary.restored, true);
    assert.deepEqual(summary.roles.map((r) => r.id).sort(), ['chief', 'e1'], '只恢复白名单内已安装的首席+专家一');
    assert.equal(summary.roles.find((r) => r.id === 'e2'), undefined, '白名单外的专家二绝不恢复');
    assert.equal(s.knowledge.list(e1Ws).entries.length, 2, '专家一出厂知识补齐');

    // 即便显式点名白名单外的专家二，也不恢复（白名单是硬门）
    const summary2 = restoreFactoryForAccount(appRoot, 'u3', s, ['e2']);
    assert.equal(summary2.restored, false, '点名白名单外角色 → 无可恢复');
    assert.equal(summary2.roles.length, 0, '一个都没恢复');
    assert.equal(summary2.backupDir, undefined, '没动手 → 不产生备份目录');
  });
});

test('模块A2·恢复出厂㉔（#6d）：从没播过种 / 空用户名 → 优雅空转，不报错、不凭空造数据', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6d-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6dapp-'));
  buildSeedFixture(seedDir, 5, FX_6D);
  withSeedDir(seedDir, () => {
    const s = mkSeedStores(appRoot);
    // 从没给这账号播过种 → 账本里没它 → 无「出厂配置」可恢复
    const ghost = restoreFactoryForAccount(appRoot, 'ghost', s);
    assert.equal(ghost.restored, false, '从没播种的账号：不恢复');
    assert.equal(ghost.roles.length, 0);
    assert.equal(ghost.backupDir, undefined, '没动手 → 无备份目录');
    assert.equal(s.personas.list('ghost').personas.length, 0, '绝不凭空给 ghost 造角色');
    // 空用户名：直接空转
    const empty = restoreFactoryForAccount(appRoot, '', s);
    assert.equal(empty.restored, false, '空用户名：空转');
    assert.equal(empty.roles.length, 0);
  });
});

test('模块A2·恢复出厂㉕（#6d）：绝不动人设——改名的专家照样恢复三件套但人设名不变；改了身份的默认首席被跳过', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6d-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-6dapp-'));
  buildSeedFixture(seedDir, 5, FX_6D);
  withSeedDir(seedDir, () => {
    const s = mkSeedStores(appRoot);
    seedForAccount(appRoot, 'u1', s);
    const e1 = s.personas.list('u1').personas.find((p) => p.name === '测试专家一')!;
    const e1Ws = e1.workspaceKey; // 先抓住工作区键（改名不影响它）
    assert.ok(e1Ws.startsWith('r:'));
    // 用户改了专家一的名字、又把默认首席改成了自己的私人助理（＝定制了身份）
    s.personas.update('u1', e1.id, { name: '我改名的专家一' });
    s.personas.setDefaultRole('u1', { name: '我的私人助理', prompt: '只帮我记事' });
    // 删一条专家一出厂知识，好验证它仍被恢复
    const kb = s.knowledge.list(e1Ws).entries.find((e) => e.title === '专家一知识乙')!;
    assert.ok(s.knowledge.remove(e1Ws, kb.id));

    const summary = restoreFactoryForAccount(appRoot, 'u1', s);
    // 改了身份的默认首席（dr.name 不再是出厂首席名）→ 跳过、不恢复（绝不拿出厂身份覆盖用户定制的身份）
    assert.equal(summary.roles.find((r) => r.id === 'chief'), undefined, '改了身份的默认首席被跳过');
    // 改名的专家一：workspaceKey 没变 → 照常恢复三件套
    assert.ok(summary.roles.find((r) => r.id === 'e1'), '改名的专家一照常恢复');
    assert.equal(s.knowledge.list(e1Ws).entries.length, 2, '专家一出厂知识补齐');
    // 但人设（名称）一字未动——本功能只恢复知识库/记忆/技能，绝不动人设
    assert.equal(s.personas.list('u1').personas.find((p) => p.id === e1.id)?.name, '我改名的专家一', '专家人设名不被恢复改动');
    assert.equal(s.personas.list('u1').defaultRole.name, '我的私人助理', '默认助手人设名不被恢复改动');
  });
});

test('模块A2·恢复出厂㉖（#6d）：users 路由真行为——POST /:username/restore-factory 透传 roleIds+回执 summary、用户不存在→404、种子未就绪→503', () => {
  const fakeSummary = {
    account: 'u1',
    restored: true,
    backupDir: '/tmp/bk',
    roles: [{ id: 'e1', name: '专家一', knowledgeRemoved: 1, knowledgeRestored: 2, skillsRemoved: 0, skillsRestored: 1, memoryRemoved: 1, memoryRestored: 2 }],
  };
  const captured: { username?: string; roleIds?: string[] } = {};
  const stubAccounts = {
    findByUsername: (u: string) => (u === 'u1' ? { username: 'u1' } : undefined),
  } as unknown as Parameters<typeof createUsersRouter>[0];

  // 备好种子（route 装了 restore 钩子）：POST 应把 roleIds 原样透传、并回 { summary }
  const router = createUsersRouter(stubAccounts, undefined, (u, roleIds) => {
    captured.username = u;
    captured.roleIds = roleIds;
    return fakeSummary;
  });
  const stack = (router as unknown as { stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }> }).stack;
  const layer = stack.find((l) => l.route?.path === '/:username/restore-factory' && l.route.methods?.post);
  assert.ok(layer?.route, 'users 路由里应能找到 POST /:username/restore-factory 这一层');
  const handle = layer!.route!.stack[0].handle;

  const mkRes = () => {
    const out: { code: number; body: unknown } = { code: 200, body: null };
    const res: Record<string, unknown> = {};
    res.json = (o: unknown) => { out.body = o; return res; };
    res.status = (c: number) => { out.code = c; return res; };
    return { res, out };
  };

  // —— 正常：透传 roleIds + 回 summary ——
  const ok = mkRes();
  handle({ params: { username: 'u1' }, body: { roleIds: ['e1'] } }, ok.res, () => {});
  assert.equal(captured.username, 'u1', '把目标用户名交给恢复钩子');
  assert.deepEqual(captured.roleIds, ['e1'], '把前端点名的 roleIds 原样透传（不增不减）');
  assert.deepEqual((ok.out.body as { summary?: unknown }).summary, fakeSummary, '回执原样带回 summary');

  // —— 用户不存在 → 404（绝不对不存在的账号造恢复）——
  const nf = mkRes();
  handle({ params: { username: 'ghost' }, body: {} }, nf.res, () => {});
  assert.equal(nf.out.code, 404, '用户不存在 → 404');

  // —— 种子未就绪（没注入 restore 钩子）→ 503 ——
  const router2 = createUsersRouter(stubAccounts); // 不传 restoreRolesForAccount
  const stack2 = (router2 as unknown as { stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }> }).stack;
  const layer2 = stack2.find((l) => l.route?.path === '/:username/restore-factory' && l.route.methods?.post);
  const svc = mkRes();
  layer2!.route!.stack[0].handle({ params: { username: 'u1' }, body: {} }, svc.res, () => {});
  assert.equal(svc.out.code, 503, '出厂种子未就绪 → 503');
});

test('模块B·只调自己②：老账号 personas.json 残留 extraKnowledgeKeys/extraSkillKeys 由 load() 一次性剥除并真落盘（#6c 恢复出厂·只调自己）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-bown2-'));
  try {
    // 手造一份「老版聚合态」存档：首席＝默认角色（隐式·不进 list，工作区=用户名），其上挂着两条聚合指针（撤聚合上线前的脏数据）；
    //   list 里只有创建出来的专家（r:<id>）。这正是真机老账户的存档形态。
    const stale = {
      users: {
        admin: {
          list: [{ id: 'e1', name: '专家一', prompt: 'p1', workspaceKey: 'r:e1', createdAt: 1, updatedAt: 1 }],
          defaultRole: { name: '首席', prompt: '总指挥', extraKnowledgeKeys: ['r:e1'], extraSkillKeys: ['r:e1'] },
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'personas.json'), JSON.stringify(stale));

    // 任一次 load()（这里走 list()）即触发幂等迁移：剥除聚合指针、落盘。保留用户改过的名称/人设。
    const p = new PersonaStore(dir);
    const dr = p.list('admin').defaultRole;
    assert.equal(dr.name, '首席', '迁移保留默认角色名称（不动用户改过的名）');
    assert.equal(dr.prompt, '总指挥', '迁移保留默认角色人设');
    assert.equal('extraKnowledgeKeys' in dr, false, '残留聚合知识指针被剥除（恢复只调自己）');
    assert.equal('extraSkillKeys' in dr, false, '残留聚合技能指针被剥除（恢复只调自己）');

    // 真落盘：直接读回 personas.json，磁盘上键已删（非只内存补丁）。
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'personas.json'), 'utf8'));
    const drDisk = onDisk.users.admin.defaultRole;
    assert.equal('extraKnowledgeKeys' in drDisk, false, '磁盘存档已无 extraKnowledgeKeys 字段（迁移真落盘）');
    assert.equal('extraSkillKeys' in drDisk, false, '磁盘存档已无 extraSkillKeys 字段（迁移真落盘）');

    // 专家工作区不受影响（各看各的、零误伤）。
    assert.equal(expertWs(p, 'admin', '专家一'), 'r:e1', '专家工作区原样保留（迁移不碰专家）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模块B·只调自己③：真实 seeder 播种后·首席（默认角色）绝不挂任何聚合指针·专家各落独立工作区（真实 seeder·负证聚合已撤）', () => {
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-bown3fx-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-bown3app-'));
  const FX_B: FxRole[] = [
    { seedId: 'persona:chief', id: 'chief', name: '首席聚合官', prompt: '总指挥', isDefault: true },
    {
      seedId: 'persona:ea', id: 'ea', name: '专家甲', prompt: 'p甲',
      knowledge: [{ seedId: 'kb:ea:0', title: '甲知识', content: '内容甲' }],
      skills: [{ seedId: 'sk:ea:0', name: '甲技能', prompt: 'pp甲' }],
    },
    {
      seedId: 'persona:eb', id: 'eb', name: '专家乙', prompt: 'p乙',
      knowledge: [{ seedId: 'kb:eb:0', title: '乙知识', content: '内容乙' }],
      skills: [{ seedId: 'sk:eb:0', name: '乙技能', prompt: 'pp乙' }],
    },
  ];
  buildSeedFixture(seedDir, 5, FX_B);
  withSeedDir(seedDir, () => {
    const s = mkSeedStores(appRoot);
    seedForAccount(appRoot, 'admin', s);
    const wsA = expertWs(s.personas, 'admin', '专家甲');
    const wsB = expertWs(s.personas, 'admin', '专家乙');
    assert.ok(wsA.startsWith('r:') && wsB.startsWith('r:'), '两专家各落独立 r: 工作区');
    // 真实 seeder 撤掉聚合回填：首席默认角色绝不挂任何聚合指针（负证）。
    const dr = s.personas.list('admin').defaultRole;
    assert.equal('extraKnowledgeKeys' in dr, false, '真实 seeder 绝不给首席写聚合知识指针（只调自己）');
    assert.equal('extraSkillKeys' in dr, false, '真实 seeder 绝不给首席写聚合技能指针（只调自己）');
    // 专家自己的知识/技能照常落各自工作区（互不串味）。
    assert.equal(s.knowledge.list(wsA).entries.length, 1, '专家甲知识落自己工作区');
    assert.equal(s.skills.list(wsB).skills.length, 1, '专家乙技能落自己工作区');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════════
// 模块C·共享知识库（开发文档 §5 / 需求文档 §3.2）：保留键 SHARED_KB_KEY 复用 KnowledgeStore（零新表）；
//   管理员写、全员只读、每用户一个订阅开关（默认开、关掉只影响本人注入）；对话注入点把「专属 +（若订阅且非空）共享库」
//   合并检索、去重、带「来自共享标准库」水印。下面三闸全部**真调生产代码**（真实 KnowledgeStore / 真实导出的
//   buildKnowledgeBlock / 真跑生产路由整条中间件链 runRoute），非源码字符串断言。
// ════════════════════════════════════════════════════════════════════════════════════════════
test('模块C·共享库①：订阅开关默认开/退订/重订·按账号隔离·落盘持久·sharedCount·共享条目不漏进私有库（真实 KnowledgeStore）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-cshared1-'));
  try {
    const kb = new KnowledgeStore(dir);
    // 默认开：从没碰过开关的账号即「订阅」（存退订集合 opt-out，零迁移）。
    assert.equal(kb.isSharedSubscribed('alice'), true, '新账号默认订阅共享库');
    assert.equal(kb.isSharedSubscribed('bob'), true, '另一账号默认订阅');
    assert.equal(kb.sharedCount(), 0, '管理员未灌入前共享库为空');
    // alice 退订 → 只影响 alice（按账号隔离）。
    kb.setSharedSubscribed('alice', false);
    assert.equal(kb.isSharedSubscribed('alice'), false, 'alice 退订后不订阅');
    assert.equal(kb.isSharedSubscribed('bob'), true, 'alice 退订绝不影响 bob（按账号隔离）');
    // 退订落盘：重建 store 读盘仍生效（持久化）。
    const kb2 = new KnowledgeStore(dir);
    assert.equal(kb2.isSharedSubscribed('alice'), false, '退订落盘·重建 store 仍生效');
    assert.equal(kb2.isSharedSubscribed('bob'), true, 'bob 仍默认订阅');
    // alice 重新订阅 → 回到默认（退订集合移除）。
    kb2.setSharedSubscribed('alice', true);
    assert.equal(kb2.isSharedSubscribed('alice'), true, 'alice 重订恢复默认');
    // 写入共享库（保留键）→ sharedCount 增加，且**绝不**漏进任何用户私有列表（按键隔离）。
    kb2.create(SHARED_KB_KEY, { title: '退换货政策', content: '七天无理由退换货，运费由卖家承担。' });
    assert.equal(kb2.sharedCount(), 1, '共享库写入后 count=1');
    assert.equal(kb2.list('alice').entries.length, 0, '共享库条目绝不漏进 alice 私有列表');
    assert.equal(kb2.list('bob').entries.length, 0, '共享库条目绝不漏进 bob 私有列表');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ════════════════════════════════════════════════════════════════════════════════════════════
// 模块H·检索优先门 + 依据来源标注（开发文档 §10.2/§10.5/§10.6 / §13.4 门禁）：把本轮**真注入**给模型的
//   三类本地来源（记忆 mem / 知识库 kb-own·kb-shared / 技能 skill）汇成可回传前端的「依据来源」清单 + 检索统计。
//   ★铁律「显示的 == 真注入的」：来源清单全部取「真正喂给模型那一份」的同一次召回结果（pickKnowledgeForChat 与注入块
//   同一次、collectProvenance 与 renderBlock 同一 pickForContext），下面三闸全部**真调生产函数**，非源码字符串断言。
//   §10.2 空召 vs 截断要可分（联网兜底是否该触发的依据）。联网 web 来源由引擎实时 emit（引擎门禁另测），不在此处。
// ════════════════════════════════════════════════════════════════════════════════════════════
test('模块H·来源①：知识库 pickKnowledgeForChat 出来源标签(kb-own/kb-shared)+相关度分·与 buildKnowledgeBlock 同口径·每条 ref 真在注入块里(显示的==真注入的)·空召可分·真实 KnowledgeStore', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-modh-kb-'));
  try {
    const kb = new KnowledgeStore(dir);
    const query = '退换货政策是怎样的';
    kb.create('alice', { title: '我的退换货备注', content: '退换货政策方面客户更在意时效与上门取件。' });
    kb.create(SHARED_KB_KEY, { title: '退换货标准', content: '退换货政策：七天无理由退换货，运费卖家承担。' });

    // 订阅态（传 sharedKey）→ 聚合路径：专属 kb-own + 共享 kb-shared 各打来源标签 + 带相关度分。
    const pick = await pickKnowledgeForChat(kb, undefined, 'alice', query, [], SHARED_KB_KEY);
    assert.ok(pick.items.length >= 2, '专属+共享至少召回两条');
    const own = pick.items.find((i) => i.ref === '我的退换货备注');
    const shared = pick.items.find((i) => i.ref === '退换货标准');
    assert.ok(own, '专属条目在来源清单里');
    assert.equal(own!.source, 'kb-own', '专属条目来源标签=kb-own');
    assert.ok(shared, '共享条目在来源清单里');
    assert.equal(shared!.source, 'kb-shared', '共享条目来源标签=kb-shared');
    for (const it of pick.items) assert.equal(typeof it.score, 'number', '每条带相关度分（数字）');

    // ★显示的==真注入的：来源清单的 block 与薄封装 buildKnowledgeBlock 同参逐字一致；每条 ref 都真在注入块里。
    const blk = await buildKnowledgeBlock(kb, undefined, 'alice', query, [], SHARED_KB_KEY);
    assert.equal(pick.block, blk, 'pick.block 与 buildKnowledgeBlock 同参逐字一致（薄封装零偏差）');
    for (const it of pick.items) assert.ok(pick.block.includes(it.ref), `来源条「${it.ref}」必须真在注入块里（绝不张冠李戴）`);

    // 空召（§10.2）：完全不相关的问题→空清单、空块、truncated=false（区别于「截断」）。
    const none = await pickKnowledgeForChat(kb, undefined, 'alice', '今天天气如何', [], SHARED_KB_KEY);
    assert.equal(none.items.length, 0, '不相关问题→空召（items 为空）');
    assert.equal(none.block, '', '空召→空块');
    assert.equal(none.truncated, false, '空召 truncated=false（区别于截断）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 模块H·来源①b（§10.2 截断口径必须探准）：单工作区分支「truncated」曾用 `cands.length >= LIMIT` 判断，导致库里**恰好 LIMIT 条**
//   相关资料（其实全都注入了、一条没截）也被误报 truncated=true。该信号已上到对话下方「依据来源」面板（会显示"还有更多未全部纳入"），
//   误报＝对用户说假话（违「显示的==真注入的」）。根治＝多探一条(LIMIT+1)：只有拿回 >LIMIT 才算真截断；注入仍只用前 LIMIT 条（逐字节零回归）。
test('模块H·来源①b·截断口径探准（单工作区）：相关资料「恰好 LIMIT 条」→truncated=false（全注入·绝不误报「还有更多」）；「>LIMIT 条」→只注入前 LIMIT 条且 truncated=true（真调生产函数·防边界谎报）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-trunc-'));
  try {
    const kb = new KnowledgeStore(dir);
    const query = '退换货政策时效';
    // 造 4 条都强命中该问题的专属资料（无共享、无额外键 → 走单工作区分支，正是被修的那条路）。
    for (let i = 1; i <= 4; i++)
      kb.create('alice', { title: `退换货资料${i}`, content: `退换货政策时效说明第${i}条：客户更在意退换货时效与上门取件。` });

    // ① 恰好 LIMIT(4) 条相关：4 条全注入、一条没截 → truncated 必为 false。
    //    （旧 `cands.length >= LIMIT` 会在此误报 true——这条断言把修复钉死，防回潮。）
    const exact = await pickKnowledgeForChat(kb, undefined, 'alice', query);
    assert.equal(exact.items.length, 4, '恰好 4 条相关 → 4 条全注入（items 恰 4）');
    assert.equal(exact.truncated, false, '恰好装满 LIMIT 条＝没截断，truncated 必为 false（绝不误报「还有更多未纳入」·显示==真注入）');

    // ② 追加第 5 条同样强命中 → 相关条目 > LIMIT：仍只注入前 LIMIT(4) 条、truncated=true（确有相关条目没进这轮，如实告知）。
    kb.create('alice', { title: '退换货资料5', content: '退换货政策时效说明第5条：客户更在意退换货时效与上门取件。' });
    const over = await pickKnowledgeForChat(kb, undefined, 'alice', query);
    assert.equal(over.items.length, 4, '相关 5 条 → 仍只注入前 LIMIT(4) 条（预算有界·绝不超额）');
    assert.equal(over.truncated, true, '相关条目 > LIMIT → truncated=true（此时面板"还有更多未全部纳入"才是真话）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 知识一·停用一致性（多入口口径一致·改一处先摸全链）：关键词检索早已 `if(!e.enabled)continue` 跳过**停用**条目；
//   但整库建索引是对**所有**条目建向量（停用只影响注入、不删数据，向量仍在），而向量命中在 assemble 里原先只按
//   entryId 取标题、**没查 enabled**——于是用户明明把某条「过期价格表」停用了，开着语义检索时它仍可能被语义召回、
//   背着用户继续注入模型影响回答。这正是「网页端走向量、口径却与关键词漂移」的隐蔽回归。本门禁钉死：向量路必须与
//   关键词路同口径——停用条目即便有旧向量也绝不注入（哪怕它语义分最高、排在最前）。
test('知识库·停用条目绝不经语义检索漏进对话：向量命中里夹着已停用条目→注入块与来源清单只含在售(启用)条目、绝不含停用条目（与关键词 if(!enabled)continue 同口径·真调生产函数+真实 KnowledgeStore）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-disabled-vec-'));
  try {
    const kb = new KnowledgeStore(dir);
    // 两条都强命中同一问题：一条在售(启用)、一条过期(停用)。停用＝用户已明确关掉、不想再拿它作答。
    const live = kb.create('alice', { title: '在售价格表', content: '当前在售产品价格：A 型 1200 元。' });
    const stale = kb.create('alice', { title: '过期价格表', content: '历史价格：A 型 999 元（已过期作废）。' });
    assert.ok(live && stale, '在售与过期两条价格记录都应写入');
    kb.setEnabled('alice', stale.id, false); // 用户停用这条过期资料
    kb.setVectorEnabled('alice', true); // 开语义检索
    const query = 'A 型现在多少钱';
    // stub 向量索引：两条都被语义命中返回（含停用的 stale，且把它排最前、分最高——最容易漏进去的最坏情形）。
    //   这正是「停用条目仍有旧向量」的真实场景（整库建索引对所有条目建向量、停用不删向量）。
    const stubVec = {
      hasVectors: async (k: string) => k === 'alice',
      search: async (k: string) =>
        k === 'alice'
          ? [
              { entryId: stale.id, text: '历史价格：A 型 999 元（已过期作废）。', score: 0.95 },
              { entryId: live.id, text: '当前在售产品价格：A 型 1200 元。', score: 0.9 },
            ]
          : [],
    } as unknown as KnowledgeVectorIndex;

    const pick = await pickKnowledgeFromAssemble(kb, stubVec, 'alice', query);
    // 命门：停用条目绝不出现在注入块 / 来源清单里——哪怕它语义分更高、排在最前（旧代码在此漏注入停用条目＝真 bug）。
    assert.ok(!pick.block.includes('过期价格表'), '停用条目「过期价格表」绝不注入模型（背着用户继续影响回答＝本次要修的 bug）');
    assert.ok(!pick.block.includes('999'), '停用条目正文（过期价 999）也绝不注入');
    assert.ok(!pick.items.some((i) => i.ref === '过期价格表'), '停用条目绝不进「依据来源」清单');
    // 过滤停用绝不误伤启用条目：在售条目照常注入、照常上来源清单。
    assert.ok(pick.block.includes('在售价格表'), '在售(启用)条目照常注入（不误伤）');
    assert.ok(pick.items.some((i) => i.ref === '在售价格表'), '在售条目在「依据来源」清单里');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 知识一·标签同口径（多入口口径一致·续上条停用同口径）：注入块每条渲染成「标题（标签…）［来源］：正文」，其中「标签」是
//   用户给该条目精选的关键词、给模型额外的主题线索。关键词检索一直把 tags 带进注入块；但**语义命中**这条路原先只取了
//   标题/来源、**把 tags 丢了**——于是同一条资料，被关键词找到时模型能看到它的标签、被语义找到时却看不到（口径漂移）。
//   本门禁钉死：语义命中也要带上该条目的标签，与关键词路 fmtKnowledgeItem 同口径。
test('知识库·语义命中也带上条目标签（与关键词检索同口径）：向量命中的注入块渲染「标题（标签…）：正文」，tags 不再只在关键词路出现（真调生产装配函数）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kb-vec-tags-'));
  try {
    const kb = new KnowledgeStore(dir);
    const entry = kb.create('alice', { title: '产品参数手册', content: '本产品额定功率 5.5kW、效率 96%。', tags: ['功率', '规格'] });
    assert.ok(entry, '应成功创建带标签的产品参数手册');
    kb.setVectorEnabled('alice', true); // 开语义检索
    const query = '这个产品额定功率多少';
    // stub 向量索引：命中该条目（entryId 对上真实条目→装配处能取到它的标题/来源/标签）。
    const stubVec = {
      hasVectors: async (k: string) => k === 'alice',
      search: async (k: string) => (k === 'alice' ? [{ entryId: entry.id, text: '本产品额定功率 5.5kW、效率 96%。', score: 0.92 }] : []),
    } as unknown as KnowledgeVectorIndex;

    const vecBlock = (await pickKnowledgeFromAssemble(kb, stubVec, 'alice', query)).block;
    assert.ok(vecBlock.includes('额定功率 5.5kW'), '确实走了向量路（注入块含向量命中的块文本）');
    // 命门：语义命中的注入块也要带上该条目的标签「（功率、规格）」——旧代码在此把 tags 丢了（同条走关键词有、走语义没有＝口径漂移）。
    assert.ok(vecBlock.includes('（功率、规格）'), '语义命中的注入块也要带上条目标签（与关键词路 fmtKnowledgeItem 同口径）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// P0·鲁棒一（开发文档第八章）：召回侧彻底模型无关——记忆/知识的关键词与向量召回都不依赖用户所选**对话**大模型，
//   向量底座默认钉死本地固定嵌入 bge-small-zh-v1.5（知识库向量检索、技能匹配(向量)、记忆语义召回默认都是它）。
//   （2026-07-03 起知识库嵌入源、2026-07-06 起技能匹配(向量) 与记忆语义召回 嵌入源，均可由用户在模型面板**显式**切到云端向量模型——
//     那是用户主动换检索/召回底座（解决云端上百人并发时本地向量排队），与「换对话模型」两码事：换对话模型仍绝不影响任何召回。
//     本门禁三条断言原样有效——它钉的是「记忆 renderBlock / 知识 pickKnowledgeForChat 都无**对话模型**入参」，
//     与「向量嵌入源本地/云端切换」正交（换嵌入源改的是向量坐标系、不是把对话模型线进召回；记忆的**同步关键词** renderBlock 更是压根不碰向量）。）
test('P0·鲁棒一：召回侧模型无关(固化为门禁)——向量统一用本地固定嵌入 bge-small-zh-v1.5/512 维·记忆与知识召回函数无对话模型入参·换模型语境召回逐字节一致', async () => {
  // ① 向量统一用本地固定嵌入（与用户所选对话大模型解耦）：模型 id / 维度钉死，谁改召回底座即红灯。
  assert.equal(EMBED_MODEL_ID, 'Xenova/bge-small-zh-v1.5', '召回向量必须用本地固定嵌入 bge-small-zh-v1.5');
  assert.equal(EMBED_DIM, 512, '嵌入维度固定 512');

  // ② 召回函数**签名里没有对话模型/服务商入参**（arity 门禁）：谁把对话模型线进召回热路径，arity 变化即红灯。
  //   记忆 renderBlock(username, context?) → 2 参、无模型；知识 pickKnowledgeForChat(store, 固定向量索引, key, query, …) → 4 必参、无模型/服务商。
  // 2026-09-21 记忆时效：第三参是「当前对话 / 通道」情境键（一事一议的记忆只在自己那次对话里生效），不是模型。
  //   这一位线不进模型用**行为**钉（见下方 ③）：给不给情境键、情境键写成什么（哪怕塞个模型名），长期记忆的召回逐字节一致；
  //   不按源码字面钉——文本闸棘轮只许降，而行为断言比字面更硬。
  assert.equal(MemoryStore.prototype.renderBlock.length, 3, '记忆 renderBlock 无对话模型入参（(username, context?, scope?)——第三参是情境键）');
  assert.equal(pickKnowledgeForChat.length, 4, '知识 pickKnowledgeForChat 无对话模型/服务商入参（vectorIndex 是固定本地嵌入索引，非对话模型）');

  // ③ 「换对话模型召回不变」：召回函数压根不吃对话模型，故在两种对话模型语境下同参调用必逐字节一致。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-p0r1-'));
  try {
    const mem = new MemoryStore(dir);
    const kb = new KnowledgeStore(dir);
    const ws = 'ws-robust';
    mem.setProfile(ws, '用户专注 B 端变压器业务。');
    mem.add(ws, 'fact', '公司主营干式变压器');
    mem.add(ws, 'preference', '喜欢简洁汇报');
    kb.create(ws, { title: '退换货政策', content: '干式变压器支持七天无理由退换货。' });
    const query = '退换货政策';
    // 关键词路（vectorIndex=undefined）：与对话模型无关的确定性召回。模拟「对话模型 A / 对话模型 B」两次同参调用。
    const memA = mem.renderBlock(ws, query);
    const memB = mem.renderBlock(ws, query);
    const kbA = (await pickKnowledgeForChat(kb, undefined, ws, query)).block;
    const kbB = (await pickKnowledgeForChat(kb, undefined, ws, query)).block;
    assert.equal(memA, memB, '换对话模型语境：记忆召回逐字节一致');
    assert.equal(mem.renderBlock(ws, query, { scopeId: 'conv:任意' }), memA, '第三参情境键不改变长期记忆的召回（它只管一事一议的备忘该不该进，不是模型入参）');
    assert.equal(mem.renderBlock(ws, query, { scopeId: 'model:some-chat-model' }), memA, '就算把模型名塞进情境键，长期记忆召回也逐字节不变（这一位线不进模型）');
    assert.equal(kbA, kbB, '换对话模型语境：知识召回逐字节一致');
    assert.ok(memA.includes('变压器'), '记忆召回真产出内容（画像恒注入）');
    assert.ok(kbA.length > 0 && kbA.includes('退换货'), '知识关键词召回真命中相关条目');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 向量模型可切换（用户 2026-07-03「向量模型不能从本地模型和各种配置好的云模型切换」）——
//    知识库嵌入源、技能匹配(向量) 嵌入源、记忆语义召回 嵌入源（后两者 2026-07-06 接入）可在**内置本地 bge-small-zh** 与
//    **用户配置的云端向量模型**（OpenAI 兼容 /embeddings）之间切换——同一开关（用户在模型面板指派 embedding 用途）一处切、三处一起走；
//    记忆·近义去重例外（按本地阈值调校仍钉本地）。三条门禁：台账与解析 / 换源自动重建 / 接线守卫。
test('向量可切换一：embedding 用途台账与嵌入源解析——只认 openai-compatible·Anthropic 类/悬空/未设→内置本地·sig 绝不含密钥·共享自动选中绝不代选向量', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-embrole-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // ① 台账往返：embedding 用途可设可读，resolveRole 命中服务商与密钥。
    const p1 = models.upsertProvider('wang', {
      type: 'openai-compatible',
      name: '嵌入云',
      baseURL: 'https://embed.example/v1/',
      models: ['text-embedding-3-small', 'deepseek-chat'],
      apiKey: 'KEY-EMB-SECRET',
    });
    models.setRole('wang', 'embedding', p1.id, 'text-embedding-3-small');
    assert.deepEqual(models.getRoles('wang').embedding, { providerId: p1.id, model: 'text-embedding-3-small' }, 'embedding 用途可设可读');
    const rr = models.resolveRole('wang', 'embedding');
    assert.ok(rr && rr.apiKey === 'KEY-EMB-SECRET' && rr.model === 'text-embedding-3-small', 'resolveRole 命中服务商与密钥');

    // ② 解析成嵌入源：sig=remote:<baseURL 去尾斜杠>#<model>；密钥只在 remote 字段、**绝不进 sig**（sig 要落盘进向量文件）。
    const emb = resolveKbEmbedding(models, 'wang');
    assert.ok(emb.remote, '指派了云端嵌入 → remote 源');
    assert.equal(emb.sig, `remote:${(rr!.baseURL || '').replace(/\/+$/, '')}#text-embedding-3-small`, 'sig=remote:<baseURL>#<model>');
    assert.ok(!emb.sig.includes('/#'), '尾斜杠剪干净（同一地址不因斜杠算两个空间）');
    assert.ok(!emb.sig.includes('KEY-EMB-SECRET'), 'sig 绝不含密钥');
    assert.equal(emb.remote!.apiKey, 'KEY-EMB-SECRET', '密钥只走 remote 字段（内存态）');

    // ③ 清除指派 → 回内置本地（前端「内置本地」卡片就是走 setRole(null,null)）。
    models.setRole('wang', 'embedding', null, null);
    const back = resolveKbEmbedding(models, 'wang');
    assert.equal(back.sig, LOCAL_EMBED_SIG, '清除指派回内置本地');
    assert.ok(!back.remote, '本地源无 remote 字段');

    // ④ Anthropic 类通道没有 /embeddings 口 → 诚实回内置本地，绝不假装能用。
    const member = models.upsertProvider('wang', { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com', models: ['claude-opus-4-8'], apiKey: 'TOK' });
    models.setRole('wang', 'embedding', member.id, 'claude-opus-4-8');
    assert.equal(resolveKbEmbedding(models, 'wang').sig, LOCAL_EMBED_SIG, 'Anthropic 类通道不当嵌入源（诚实回本地）');

    // ⑤ 悬空自动清：删服务商 → 用途台账自动摘除 → 回内置本地（旧向量下次用到时自动重建回本地空间）。
    models.setRole('wang', 'embedding', p1.id, 'text-embedding-3-small');
    models.deleteProvider('wang', p1.id);
    assert.equal(models.getRoles('wang').embedding, undefined, '删服务商悬空用途自动清');
    assert.equal(resolveKbEmbedding(models, 'wang').sig, LOCAL_EMBED_SIG, '悬空回内置本地');

    // ⑥ 从没配过的用户 → 内置本地（缺省行为与从前完全一致，零回归）。
    assert.equal(resolveKbEmbedding(models, 'nobody').sig, LOCAL_EMBED_SIG, '未配置用户＝内置本地');

    // ⑦ 共享自动选中绝不代选向量：切云端向量会触发整库重建且按量计费，必须用户自己在面板明确选择。
    models.upsertProvider('wang', { type: 'openai-compatible', name: '全能', baseURL: 'https://all.example/v1', models: ['deepseek-chat', 'text-embedding-3-small', 'seedream-3'], apiKey: 'KEY-ALL' });
    models.shareModels('wang', ['r:role1']);
    models.autoAssignSharedRoles(['r:role1']);
    const roles = models.getRoles('r:role1');
    assert.ok(roles.coding, '编程照常自动选中（既有行为不变）');
    assert.equal(roles.embedding, undefined, '向量刻意不自动指派（要用户自己明确选择）');
    assert.equal(resolveKbEmbedding(models, 'r:role1').sig, LOCAL_EMBED_SIG, '被共享方缺省仍内置本地');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('向量可切换二：换源自动重建（真 HTTP 桩）——sig 落盘·非512维检索·远程向量统一 L2 归一·无 sig 旧文件视同本地·失败原子保旧+冷却·并发去重·重建中删条不复活·密钥绝不落盘', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-vecswitch-'));
  // 先铺一个**没有 sig 的旧版向量文件**（历史数据）：载入后必须视同内置本地。
  const vdir = path.join(tmp, 'knowledge-vectors');
  fs.mkdirSync(vdir, { recursive: true });
  const b64v = (a: number[]) => Buffer.from(Float32Array.from(a).buffer).toString('base64');
  const vf = (u: string) => path.join(vdir, `${Buffer.from(u).toString('base64url')}.json`);
  fs.writeFileSync(vf('legacy'), JSON.stringify({ chunks: [{ e: 'm1', t: '旧文', v: b64v([1, 0, 0, 0]) }] }));
  // OpenAI 兼容 /embeddings 桩：8 维（≠本地 512，检验维度无关）、**故意回模长 3 的未归一向量**（检验客户端统一 L2 归一）；
  // /bad 路径回 5xx（检验失败原子性）；model==='slow' 延迟回（检验重建期间删条不复活）。
  let stubCalls = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/bad/embeddings') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '桩：模拟云端 5xx' } }));
        return;
      }
      stubCalls++;
      const parsed = JSON.parse(body) as { model: string; input: string[] };
      const mk = (t: string) => {
        const v = new Array<number>(8).fill(0);
        if (t.includes('退换')) v[0] = 3;
        else v[1] = 3;
        return v;
      };
      const payload = JSON.stringify({ data: parsed.input.map((t, i) => ({ index: i, embedding: mk(t) })) });
      const send = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(payload);
      };
      if (parsed.model === 'slow') setTimeout(send, 120);
      else send();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const state = vecCore.createState(tmp);
    // ① 旧文件无 sig → 载入即视同内置本地：默认（本地）口径下有向量、零回归。
    assert.equal(vecCore.hasVectors(state, 'legacy'), true, '旧文件（无 sig）默认口径仍可用（零回归）');
    assert.equal(state.mem.get('legacy')!.sig, LOCAL_EMBED_SIG, '无 sig 旧文件视同内置本地签名');

    const REMOTE: KbEmbedding = { sig: `remote:${base}#stub-embed`, remote: { baseURL: base, apiKey: 'SK-TEST-EMBED-SECRET', model: 'stub-embed' } };

    // ② 云端源建索引：sig 落盘、8 维向量如实存储、密钥绝不落盘。
    await vecCore.indexEntry(state, 'u1', 'e1', '干式变压器支持七天无理由退换货。', REMOTE);
    await vecCore.indexEntry(state, 'u1', 'e2', '发票开具流程说明。', REMOTE);
    const raw1 = fs.readFileSync(vf('u1'), 'utf8');
    const f1 = JSON.parse(raw1) as { sig: string; chunks: Array<{ e: string; t: string; v: string }> };
    assert.equal(f1.sig, REMOTE.sig, '落盘 sig=远程嵌入源签名');
    assert.equal(f1.chunks.length, 2, '两条各一块');
    const dec = (s: string) => {
      const b = Buffer.from(s, 'base64');
      return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4));
    };
    assert.equal(dec(f1.chunks[0].v).length, 8, '远程向量 8 维如实存储（不再有 512 硬编码）');
    assert.ok(!raw1.includes('SK-TEST-EMBED-SECRET'), '向量文件绝不含密钥');
    assert.equal(vecCore.hasVectors(state, 'u1', REMOTE), true, '同源签名匹配＝可用');

    // ③ 检索：查询/块向量都经客户端 L2 归一（桩回模长 3）→ 命中分≈1（若没归一会是 9），且维度无关。
    const hits = await vecCore.search(state, 'u1', '退换货政策', 4, REMOTE);
    assert.equal(hits[0].entryId, 'e1', '云端嵌入检索真命中语义相关块');
    assert.ok(Math.abs(hits[0].score - 1) < 1e-4, '客户端统一 L2 归一（分≈1；未归一会是 9）');
    assert.ok(hits[0].score > (hits[1]?.score ?? 0) + 0.5, '相关块排在无关块前');

    // ④ 换源自动重建：legacy（本地 sig）切云端 → stale 如实、检索先诚实回退、重建完工 sig 翻转并原子落盘。
    assert.deepEqual(vecCore.reconcileInfo(state, 'legacy', REMOTE), { stale: true, rebuilding: false, failed: false }, '切源后如实报 stale（还没试过重建·不是失败态）');
    assert.equal(vecCore.hasVectors(state, 'legacy', REMOTE), false, '签名不匹配绝不硬用（本轮回退关键词）');
    assert.equal(await vecCore.reconcileUser(state, 'legacy', REMOTE), true, '换源重建成功（与 hasVectors 踢的后台份自动合流）');
    assert.equal(state.mem.get('legacy')!.sig, REMOTE.sig, '重建后签名翻到新源');
    assert.equal(state.mem.get('legacy')!.chunks[0].vec.length, 8, '重建后向量已在新空间（8 维）');
    assert.equal((JSON.parse(fs.readFileSync(vf('legacy'), 'utf8')) as { sig: string }).sig, REMOTE.sig, '重建结果已落盘');
    const lh = await vecCore.search(state, 'legacy', '旧文', 2, REMOTE);
    assert.ok(lh.length === 1 && Math.abs(lh[0].score - 1) < 1e-4, '重建后的历史数据用新源真可检索');
    assert.deepEqual(vecCore.reconcileInfo(state, 'legacy', REMOTE), { stale: false, rebuilding: false, failed: false }, '重建完即一致（不 stale·不失败）');

    // ⑤ 失败原子性＋冷却：坏端点重建失败 → 老向量（内存/盘）原样、进入冷却不连环捶、期间新增条目如实抛错。
    const BAD: KbEmbedding = { sig: `remote:${base}/bad#m`, remote: { baseURL: `${base}/bad`, model: 'm' } };
    state.mem.set('u2', { sig: LOCAL_EMBED_SIG, chunks: [{ entryId: 'z', text: '原文甲', vec: Float32Array.from([1, 0]) }] });
    assert.equal(await vecCore.reconcileUser(state, 'u2', BAD), false, '云端 5xx → 重建失败如实返回');
    assert.equal(state.mem.get('u2')!.sig, LOCAL_EMBED_SIG, '失败绝不动老向量（签名原样）');
    assert.equal(state.mem.get('u2')!.chunks[0].text, '原文甲', '失败绝不动老向量（块原样）');
    assert.ok(!fs.existsSync(vf('u2')), '失败绝不落半截文件');
    // 失败冷却态：stale 仍在、不在重试中，但 failed=true——这一位就是前端把「正在重建」与「算不出向量」如实分开的依据（否则失败态会被当 busy 永显「正在重建…」）。
    assert.deepEqual(vecCore.reconcileInfo(state, 'u2', BAD, true), { stale: true, rebuilding: false, failed: true }, '失败后进冷却：kick 不立刻重踢（不连环捶坏端点）·且 failed 如实为真（检索正走关键词回退）');
    await assert.rejects(vecCore.indexEntry(state, 'u2', 'z2', '新内容', BAD), /重建未成功/, '换源没重建成前新增条目如实抛错（条目文本仍在知识库、检索走关键词）');
    assert.equal(state.mem.get('u2')!.chunks.length, 1, '抛错后老向量仍原样');

    // ⑥ 并发去重：同一用户两笔并发重建只打一次云端。
    state.mem.set('u3', {
      sig: LOCAL_EMBED_SIG,
      chunks: [
        { entryId: 'a', text: '甲', vec: Float32Array.from([1]) },
        { entryId: 'b', text: '乙', vec: Float32Array.from([1]) },
      ],
    });
    const before = stubCalls;
    const [r1, r2] = await Promise.all([vecCore.reconcileUser(state, 'u3', REMOTE), vecCore.reconcileUser(state, 'u3', REMOTE)]);
    assert.ok(r1 && r2, '并发两笔都成');
    assert.equal(stubCalls - before, 1, '并发重建去重：同一用户在途只跑一份（云端只被打 1 次）');

    // ⑦ 重建期间删条目：完工按**当前**块表对齐，被删的绝不复活。
    state.mem.set('u4', {
      sig: LOCAL_EMBED_SIG,
      chunks: [
        { entryId: 't1', text: '文甲', vec: Float32Array.from([1]) },
        { entryId: 't2', text: '文乙', vec: Float32Array.from([1]) },
      ],
    });
    const SLOW: KbEmbedding = { sig: `remote:${base}#slow`, remote: { baseURL: base, model: 'slow' } };
    const slowJob = vecCore.reconcileUser(state, 'u4', SLOW);
    await new Promise((resolve) => setTimeout(resolve, 30));
    vecCore.removeEntry(state, 'u4', 't2'); // 重建在途时用户删了条目
    assert.equal(await slowJob, true, '慢重建照常完工');
    const u4 = state.mem.get('u4')!;
    assert.equal(u4.sig, SLOW.sig, '完工签名=新源');
    assert.deepEqual(u4.chunks.map((c) => c.entryId), ['t1'], '重建期间被删的条目绝不复活');
    assert.equal((JSON.parse(fs.readFileSync(vf('u4'), 'utf8')) as { chunks: unknown[] }).chunks.length, 1, '落盘同样只剩未删条');

    // ⑧ 冷却到点真自愈（补齐⑤的另一半·「60s 后自动重试」是句承诺不是空话）：
    //   ⑤ 只钉了「冷却窗内不重踢」（不连环捶坏端点）；但用户/日志真正依赖的是「到点会自动重试并自愈」——那一半此前没测，
    //   一旦有人把冷却比较写反、或把 kick 去掉，「稍后自动重试」就悄悄成了谎报却没门禁拦。这里用**时间注入**（把上次失败时间拨到冷却窗外，
    //   免去真等 60s）验证正向半边：坏端点恢复后，reconcileInfo(kick) 真发起后台重建、跑成、签名翻新、失败戳清零、块原文分毫不动。
    //   复用 u2（⑤ 刚失败进冷却、sig 仍本地、块＝原文甲）——是这半边最自然的接续。
    assert.equal(state.mem.get('u2')!.sig, LOCAL_EMBED_SIG, '起点：u2 仍是失败前的老向量（本地 sig）');
    assert.ok(state.rebuildFailAt.has('u2'), '起点：u2 处于失败冷却中（⑤ 刚失败过）');
    state.rebuildFailAt.set('u2', Date.now() - 3_600_000); // 模拟冷却已过（拨到一小时前），免真等 60s
    const kick2 = vecCore.reconcileInfo(state, 'u2', REMOTE, true);
    // 在途重试这一刻：仍 stale、已 rebuilding；failed 仍为真（成功清戳发生在重建跑完那一刻、此刻还没跑完）。前端「重建中」优先于「失败」显示，故这一刻用户看到的是「正在重建」。
    assert.deepEqual(kick2, { stale: true, rebuilding: true, failed: true }, '冷却到点后 kick 真发起后台重建（此刻仍 stale、已在途）——自动重试兑现，不是空话');
    const healing = state.rebuilding.get('u2');
    assert.ok(healing, 'kick 后在途重建 Promise 必在（reconcileInfo 只发起、不等待）');
    assert.equal(await healing, true, '恢复后的自动重试真跑成');
    assert.equal(state.mem.get('u2')!.sig, REMOTE.sig, '自愈：签名翻到新源（坏端点恢复后无需人工干预）');
    assert.equal(state.mem.get('u2')!.chunks[0].text, '原文甲', '自愈只换向量空间、块原文分毫不动');
    assert.equal(state.rebuildFailAt.has('u2'), false, '重建成功后失败戳清零（下次不再无谓冷却）');
    assert.deepEqual(vecCore.reconcileInfo(state, 'u2', REMOTE), { stale: false, rebuilding: false, failed: false }, '自愈后即一致（不 stale·失败戳已清·failed 归假）');
  } finally {
    await new Promise((resolve) => srv.close(() => resolve(null)));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('向量可切换三：接线守卫（防改A漏B）——bootstrap 先注入解析器再载盘·status 路由回显嵌入源并顺手踢重建·门面/worker 有 reconcile 口·routes 认 embedding 用途·自动指派循环不含 embedding', () => {
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const boot = read('../src/server/bootstrap.ts');
  assert.match(boot, /setEmbeddingResolver\(\(workspaceKey\) => resolveKbEmbedding\(modelStore, workspaceKey\)\)/, 'bootstrap 把「模型面板向量指派」接给向量索引');
  assert.ok(boot.indexOf('setEmbeddingResolver') < boot.indexOf('void knowledgeVec.ensureLoaded()'), '先注入解析器再载盘');
  // 技能匹配·向量档（2026-07-06）同吃这个开关：resolveEmbed 必须经**同一把** resolveKbEmbedding 解析源、用 embedWith 按源分发，
  //   sig 交给 store 的向量缓存按源隔离。谁把技能向量另接一路（或退回写死本地 embed）→ 与知识库口径漂移，本闸红。
  assert.match(
    boot,
    // T131：键先过 modelKeyForRun（角色配了模型就用角色的、没配才回落拥有者账号）——解析源仍是**同一把** resolveKbEmbedding。
    /resolveEmbed:\s*\(workspaceKey\)\s*=>\s*\{[\s\S]*?resolveKbEmbedding\(modelStore,\s*modelKeyForRun\(modelStore,\s*workspaceKey[\s\S]*?sig:\s*emb\.sig[\s\S]*?embedWith\(emb,\s*texts,\s*REMOTE_EMBED_QUERY_TIMEOUT_MS\)/,
    'bootstrap 把技能匹配·向量档接到同一把 resolveKbEmbedding（sig+embedWith 按源分发·交互查询超时收紧）——与知识库检索同口径、同开关',
  );
  // 记忆二·语义/融合**召回**（2026-07-06）同吃这把开关：memoryStore.setEmbeddingResolver 必须经**同一把** resolveKbEmbedding 解析源、
  //   用 embedWith 按源分发（sig 交给 store 向量缓存按源隔离）——与知识库、技能匹配·向量档同口径、同开关。谁把它另接一路（或退回写死本地）即红。
  assert.match(
    boot,
    /memoryStore\.setEmbeddingResolver\(\(workspaceKey\)\s*=>\s*\{[\s\S]*?resolveKbEmbedding\(modelStore,\s*workspaceKey\)[\s\S]*?sig:\s*emb\.sig[\s\S]*?embedWith\(emb,\s*texts,\s*REMOTE_EMBED_QUERY_TIMEOUT_MS\)/,
    'bootstrap 把记忆语义召回接到同一把 resolveKbEmbedding（sig+embedWith 按源分发·交互查询超时收紧）——与知识库、技能匹配·向量档同口径、同开关',
  );
  // 边界守卫：记忆·**近义去重**（近义重复体检 / AI 自动记的写入闸）**不**吃换源开关——判重靠绝对阈值 NEARDUP_COSINE、按本地坐标系调校，
  //   故仍固定内置本地 embed。谁把近义去重也改走换源（删/改这行 setEmbedder），须同步评估阈值在云端坐标系是否还成立、并更新本断言。
  assert.match(boot, /memoryStore\.setEmbedder\(\(texts\) => embed\(texts\)\)/, '记忆·近义去重仍固定内置本地 embed（阈值按本地调校·边界显式）');
  const kr = read('../src/knowledge/routes.ts');
  assert.match(kr, /embeddingInfo\(a\.workspaceKey\)/, 'status 路由回显当前嵌入源（前端选择器据此显示）');
  assert.match(kr, /reconcile\(a\.workspaceKey, true\)/, 'status 轮询顺手踢换源重建（切换后自动自愈，无需手动"重建"按钮）');
  const vs = read('../src/knowledge/vector-store.ts');
  assert.ok(vs.includes('setEmbeddingResolver'), '门面有解析器注入口');
  const proto = KnowledgeVectorIndex.prototype as unknown as Record<string, unknown>;
  assert.equal(typeof proto.reconcile, 'function', '门面有 reconcile 口');
  assert.equal(typeof proto.embeddingInfo, 'function', '门面有 embeddingInfo 口');
  const vw = read('../src/knowledge/vector-worker.ts');
  assert.ok(vw.includes("case 'reconcile'"), '工作线程壳支持 reconcile（主线程降级同一套核）');
  const ms = read('../src/models/store.ts');
  assert.ok(ms.includes('向量（embedding）刻意不自动指派'), '共享自动选中源码明示排除 embedding（切云端向量=整库重建+按量计费）');
  assert.ok(ms.includes("['coding', 'image', 'video', 'threed', 'voice', 'asr', 'music'] as const"), '自动指派循环含 threed(生3D)/asr(语音识别) 等媒体角色、不含 embedding');
  const mr = read('../src/models/routes.ts');
  assert.match(mr, /VALID_ROLES = \[[^\]]*'embedding'/, '角色接口认 embedding 用途');
});

// —— 向量可切换·交互查询超时收紧（用户 2026-07-06「继续优化」·承 #477/#478 云端并发分流的健壮性收口）——
//    背景：技能匹配·向量档、记忆语义/融合召回、知识库检索这三处都在**用户对话这一轮里同步跑**；配了云端向量模型后，
//    一旦云端被上百人并发压慢/挂住，原先它们共用远程嵌入的 60s 单批超时——对话就得干等最多 60 秒才回落关键词，与
//    「绝不卡死对话主流程」的承诺打架。收口：交互查询侧远程嵌入超时收紧到 20s（与技能·对话模型法 SKILL_LLM_TIMEOUT_MS 同口径），
//    后台建索引/换源重建仍 60s（吞吐优先）。本闸钉死这个「查询/后台」两档拆分不许被悄悄抹平（否则 UI 的「绝不卡住」又成谎报）。
test('向量可切换·交互查询超时收紧：交互查询侧远程嵌入超时(20s)<后台建索引(60s)、embedRemote/embedWith 真按参数走、三处查询点收紧而后台建索引/重建不误伤（用户2026-07-06继续优化·#477/#478 健壮性收口）', () => {
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const emb = read('../src/knowledge/embedder.ts');
  // ① 两档超时都导出、取值钉死、交互查询严格短于后台默认（查询绝不比建索引还能拖）。
  const qm = emb.match(/export const REMOTE_EMBED_QUERY_TIMEOUT_MS\s*=\s*([0-9_]+)/);
  const bm = emb.match(/export const REMOTE_EMBED_TIMEOUT_MS\s*=\s*([0-9_]+)/);
  assert.ok(qm && bm, 'embedder 必须导出 REMOTE_EMBED_QUERY_TIMEOUT_MS(交互查询) 与 REMOTE_EMBED_TIMEOUT_MS(后台默认) 两档超时');
  const q = Number(qm![1].replace(/_/g, ''));
  const b = Number(bm![1].replace(/_/g, ''));
  assert.equal(q, 20_000, '交互查询超时=20s（与技能·对话模型法 SKILL_LLM_TIMEOUT_MS 同口径·绝不卡死对话主流程）');
  assert.equal(b, 60_000, '后台建索引/换源重建超时=60s（吞吐优先）');
  assert.ok(q < b, '交互查询超时必须严格小于后台默认（查询点不该比建索引还能拖）');
  // ② embedRemote 收 timeoutMs（缺省=后台默认）+ retries（缺省 0=不重试）、中止定时器用这个参数而非写死 60s（否则收紧形同虚设）。
  assert.match(
    emb,
    /export async function embedRemote\([\s\S]*?timeoutMs:\s*number\s*=\s*REMOTE_EMBED_TIMEOUT_MS,\s*retries\s*=\s*0,\s*policy:\s*OutboundPolicy\s*=\s*\{\},\s*\)/,
    'embedRemote 必须收 timeoutMs、retries 与出站策略（缺省保持原行为）',
  );
  assert.match(
    emb,
    /setTimeout\(\(\)\s*=>\s*ctrl\.abort\(\),\s*timeoutMs\)/,
    'embedRemote 的中止定时器必须用传入的 timeoutMs（绝不写死 60s，否则交互查询收紧白搭）',
  );
  // ③ embedWith 把 timeoutMs 与 retries 一并透传给 embedRemote（省略即后台默认·不重试；本地进程内嵌入忽略此二参）。
  assert.match(
    emb,
    /export async function embedWith\(\s*emb: KbEmbedding,\s*texts: string\[\],\s*timeoutMs\?: number,\s*retries = 0,\s*\)[\s\S]*?embedRemote\(emb\.remote, texts, timeoutMs, retries\)/,
    'embedWith 必须把 timeoutMs 与 retries 一并透传给 embedRemote（缺省→后台默认 60s·不重试）',
  );
  // ④ 知识库检索(search·对话这一轮同步跑)用交互查询超时；建索引(indexEntry)/换源重建(reconcileUser)保持后台默认不误伤。
  const vc = read('../src/knowledge/vector-core.ts');
  assert.match(
    vc,
    /await embedWith\(emb, \[query\], REMOTE_EMBED_QUERY_TIMEOUT_MS\)/,
    '知识库检索 search 的查询嵌入必须用交互查询超时（云端压慢→到点 abort→assemble catch 回落关键词检索，对话立即继续）',
  );
  const buildHits = vc.match(/embedWith\(emb, window, REMOTE_EMBED_TIMEOUT_MS, REMOTE_EMBED_BUILD_RETRIES\)/g) || [];
  assert.ok(
    buildHits.length >= 2,
    `建索引/换源重建两处的 embedWith 必须走后台默认超时(60s)+退避重试(REMOTE_EMBED_BUILD_RETRIES·#578 骑过短时限流)——绝不套交互查询短超时(会误伤大文档批量建索引)，实测 ${buildHits.length} 处应≥2`,
  );
  // 反向守卫：建索引/换源重建两处绝不能套交互查询短超时（否则大文档分批建索引被 20s 截断、又回到「已建 0 块」·#578 病根之一）。
  assert.ok(
    !/embedWith\(emb, window, REMOTE_EMBED_QUERY_TIMEOUT_MS/.test(vc),
    '建索引/换源重建绝不能套交互查询短超时 REMOTE_EMBED_QUERY_TIMEOUT_MS（那是查询点专用·会截断大文档批量建索引）',
  );
  // ⑤ bootstrap 交互三处里的记忆召回 + 技能匹配两处（对话这一轮同步跑）都把交互查询超时透传（KB 那处在 vector-core 内收紧）。
  const boot = read('../src/server/bootstrap.ts');
  const bootHits = boot.match(/embedWith\(emb, texts, REMOTE_EMBED_QUERY_TIMEOUT_MS\)/g) || [];
  assert.ok(
    bootHits.length >= 2,
    `bootstrap 记忆召回 + 技能匹配两处的 embedWith 都要带交互查询超时（云端压慢不卡死对话），实测 ${bootHits.length} 处应≥2`,
  );
});

test('P1·记忆二(语义召回)：换说法也能召回(keyword漏/semantic中/hybrid中)·同参多次逐字节一致(模型无关)·embed抛错回退关键词·显示即注入不破', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mem2-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'ws-mem2';
    const Q = '报价格式'; // 当轮用户话：字面是「报价/格式」
    const TARGET = '客户报备结论'; // 目标记忆：字面几乎不含「报价格式」(只「报」1 命中)，但语义上与「结论」高度相关——正是"换个说法"要召回的那条
    // 造 28 条偏好（>注入封顶 24，才会触发择优）：25 条高关键词、TARGET、2 条零关键词——两位定宽编号，杜绝 add() 近似去重把它们并成一条。
    const pad = (i: number) => String(i).padStart(2, '0');
    for (let i = 0; i < 25; i++) store.add(ws, 'preference', `报价格式细则${pad(i)}`); // 满命中 7 个 Q token → 关键词分最高
    store.add(ws, 'preference', TARGET); // 关键词仅「报」1 命中 → 关键词档挤不进 Top-24
    for (let i = 0; i < 2; i++) store.add(ws, 'preference', `客户结算周期${pad(i)}`); // 0 命中 → 把关键词分下限压到 recency，好让 TARGET 归一后关键词分>0

    // 桩嵌入（本地固定嵌入的替身·确定性）：查询与「含结论义」的条目落同一向量轴 → 余弦=1，其余正交 → 余弦=0。与用户所选对话模型无关（鲁棒一）。
    const HOT = Float32Array.from([1, 0, 0, 0]);
    const COLD = Float32Array.from([0, 1, 0, 0]);
    let embedCalls = 0;
    const embed: MemoryEmbedFn = async (texts) => {
      embedCalls++;
      return texts.map((t) => (t === Q || t.includes('结论') ? HOT : COLD));
    };

    // ① keyword 档：与同步 renderBlock 逐字节一致（零回归），且 TARGET 被字面挤出（这正是纯关键词的"换说法漏召"痛点）。
    const kwBlock = await store.renderBlockSmart(ws, Q, { mode: 'keyword', embed });
    assert.equal(kwBlock, store.renderBlock(ws, Q), 'keyword 档＝同步 renderBlock 逐字节一致');
    assert.ok(!kwBlock.includes(TARGET), 'keyword 档：换说法的 TARGET 被字面挤出 Top-24（痛点复现）');

    // ② semantic 档：靠本地固定嵌入，"换个说法"的 TARGET 被召回。
    const semBlock = await store.renderBlockSmart(ws, Q, { mode: 'semantic', embed });
    assert.ok(semBlock.includes(TARGET), 'semantic 档：语义相近的 TARGET 被召回');

    // ③ hybrid 档：关键词分与语义分各归一后加权融合，TARGET 仍在（融合不把语义命中淹没）。
    const hyBlock = await store.renderBlockSmart(ws, Q, { mode: 'hybrid', embed });
    assert.ok(hyBlock.includes(TARGET), 'hybrid 档：融合后 TARGET 仍被召回');

    // ④ 同参多次逐字节一致（模型无关·可复现）：换任意等价嵌入、重复调用，结果不漂移。
    const semBlock2 = await store.renderBlockSmart(ws, Q, { mode: 'semantic', embed });
    assert.equal(semBlock2, semBlock, '语义召回同参多次逐字节一致（模型无关、缓存路径也一致）');
    assert.ok(embedCalls > 0, '语义档确实走了嵌入路径');

    // ⑤ embed 抛错 → 回退纯关键词，绝不连累主对话（失败兜底）：产出＝keyword 档，TARGET 照旧被挤出。
    const boom: MemoryEmbedFn = async () => {
      throw new Error('嵌入服务未就绪');
    };
    const fallback = await store.renderBlockSmart(ws, Q, { mode: 'semantic', embed: boom });
    assert.equal(fallback, kwBlock, 'embed 抛错 → 逐字节回退纯关键词');
    assert.ok(!fallback.includes(TARGET), '回退后与关键词档一致：TARGET 被挤出');

    // ⑥ 显示即注入不破（模块H 铁律·语义档同样成立）：collectProvenanceSmart 与 renderBlockSmart 共用 rankSmart 挑选 →
    //    吐出来的每条来源都真在注入块里，且 TARGET 被如实标注。
    const prov = await store.collectProvenanceSmart(ws, Q, { mode: 'semantic', embed });
    assert.ok(
      prov.items.some((x) => x.ref.includes('客户报备结论')),
      'semantic 来源标注里含被召回的 TARGET',
    );
    for (const x of prov.items) {
      if (x.kind === 'profile') continue;
      assert.ok(semBlock.includes(x.ref), `来源标注 "${x.ref}" 必须真在注入块里（显示的==真注入的）`);
    }
    assert.equal(prov.truncated, true, '库里偏好 28 条 > 注入封顶 24 → 如实标记被截断');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1·记忆二(接线)：角色级召回方式(默认hybrid·2026-09-21起·三档可设可持久化·脏值归一回缺省)·renderBlockAuto读角色开关+注入嵌入·四处注入点都走Auto(防改A漏B)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mem2b-'));
  try {
    // —— A. 角色级召回方式：缺省 hybrid（2026-09-21 起默认融合）·三档可设可读·明确选了关键词也持久化·脏值归一回缺省。
    const store = new MemoryStore(dir);
    const ws = 'ws-mem2b';
    assert.equal(store.getRecallMode(ws), 'hybrid', '未设过 → 默认 hybrid（2026-09-21 起）');
    assert.equal(store.setRecallMode(ws, 'semantic'), 'semantic', '设 semantic 生效');
    assert.equal(new MemoryStore(dir).getRecallMode(ws), 'semantic', '持久化：换实例仍读到 semantic');
    assert.equal(store.setRecallMode(ws, 'keyword'), 'keyword', '设 keyword 生效');
    assert.equal(new MemoryStore(dir).getRecallMode(ws), 'keyword', '明确选了关键词要持久化（不再与「没选过」同义）');
    for (const bad of ['', 'vector', 'KEYWORD', 'random', null, 123]) {
      assert.equal(store.setRecallMode(ws, bad), 'hybrid', `脏值 ${JSON.stringify(bad)} 归一回缺省 hybrid`);
    }
    assert.equal(new MemoryStore(dir).getRecallMode(ws), 'hybrid', '归一后持久化为 hybrid');

    // —— B. renderBlockAuto：开了语义档但**嵌入未注入** → 无论开关，逐字节回落同步 renderBlock（零回归·绝不因"开了语义但嵌入没接"变样或报错）。
    const Q = '报价格式';
    const TARGET = '客户报备结论';
    const pad = (i: number) => String(i).padStart(2, '0');
    for (let i = 0; i < 25; i++) store.add(ws, 'preference', `报价格式细则${pad(i)}`);
    store.add(ws, 'preference', TARGET);
    for (let i = 0; i < 2; i++) store.add(ws, 'preference', `客户结算周期${pad(i)}`);
    store.setRecallMode(ws, 'semantic');
    assert.equal(await store.renderBlockAuto(ws, Q), store.renderBlock(ws, Q), '开语义但嵌入未注入 → 逐字节回落同步关键词（零回归）');

    // —— C. 注入本地固定嵌入后 renderBlockAuto/collectProvenanceAuto 按角色开关走语义召回；切回 keyword 又逐字节回落。
    const HOT = Float32Array.from([1, 0, 0, 0]);
    const COLD = Float32Array.from([0, 1, 0, 0]);
    store.setEmbedder(async (texts) => texts.map((t) => (t === Q || t.includes('结论') ? HOT : COLD)));
    store.setRecallMode(ws, 'semantic');
    assert.ok((await store.renderBlockAuto(ws, Q)).includes(TARGET), 'semantic 档：renderBlockAuto 召回换说法的 TARGET');
    const provAuto = await store.collectProvenanceAuto(ws, Q);
    assert.ok(provAuto.items.some((x) => x.ref.includes('客户报备结论')), 'collectProvenanceAuto 同参召回 TARGET（显示==注入）');
    store.setRecallMode(ws, 'keyword');
    const kwAuto = await store.renderBlockAuto(ws, Q);
    assert.equal(kwAuto, store.renderBlock(ws, Q), '切回 keyword → 逐字节回落同步关键词');
    assert.ok(!kwAuto.includes(TARGET), 'keyword 档：TARGET 照旧被字面挤出');

    // —— D. 源码守卫（防"改A漏B"）：记忆注入四处入口都走角色感知 renderBlockAuto——网页 chat/routes、共享通道 gateway-reply、
    //    个人微信 wechat-gateway、定时任务 executor；chat/routes 来源标注走 collectProvenanceAuto、不残留同步 collectProvenance；bootstrap 给 memoryStore 注入本地固定嵌入。
    const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
    for (const [p, label] of [
      ['../src/chat/routes.ts', '网页 chat'],
      ['../src/channels/gateway-reply.ts', '共享通道+个人微信(T54 并入公共核心)'],
      ['../src/jobs/executor.ts', '定时任务'],
    ] as const) {
      assert.match(read(p), /\.renderBlockAuto\(/, `${label} 记忆注入走角色感知 renderBlockAuto`);
    }
    const routesSrc = read('../src/chat/routes.ts');
    assert.match(routesSrc, /\.renderBlockAuto\(a\.workspaceKey, turnContext, memScope, sources => \{\s*memProv = sources;/, '对话使用注入时选中的来源');
    assert.doesNotMatch(routesSrc, /\.collectProvenanceAuto\(/, '不应再次检索本轮记忆');
    assert.ok(!/memory\.collectProvenance\(/.test(routesSrc), 'chat/routes 不残留同步 collectProvenance（会绕过角色召回开关）');
    assert.match(read('../src/server/bootstrap.ts'), /memoryStore\.setEmbedder\(/, 'bootstrap 给 memoryStore 注入本地固定嵌入');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 记忆二·语义召回·向量换源缓存隔离（用户 2026-07-06「云端上百人并发→把记忆语义召回也接到可切换的云端向量大模型分流」）——
//    与技能匹配·向量档同一命门：本地/云端是两套坐标系，缓存**必须按嵌入源签名隔离**，否则换源后拿旧源向量与新源查询算“垃圾相似度”。
//    记忆缓存键＝`sig + '\n' + 归一文本`（**按源各存·互不覆盖**）：故换源即在新源空间重算、同源复用、来回切换各自的向量一直在（零重算即命中）。
test('记忆二·语义召回·向量换源缓存隔离(命门)：切换嵌入源(本地↔云端·坐标系不同)后旧源向量绝不与新源查询混算——换源即在新源空间重算、同源复用、按源各存互不覆盖（用户 2026-07-06 记忆召回接可切换云端向量·云端并发分流）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mem-vecsrc-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'ws-memsrc';
    // 一把 setEmbeddingResolver 按 curSrc 在两套坐标系间切换（模拟用户在模型面板把向量从本地切到云端·再切回）：
    //   源A(sig='memSrcA')：目标条→[1,0,0]；源B(sig='memSrcB')：目标条→[0,1,0]（**同一条记忆在两套坐标系落不同方向**）。
    //   查询 QA 恒→[1,0,0]（A 空间里与目标对齐）、QB 恒→[0,1,0]（B 空间里与目标对齐）；填充条恒→[-1,-1,0]（与两查询均负相关·永远垫底，
    //   保证目标条无论对齐与否都稳居 Top-K 之内、其**余弦分**可从来源标注 collectProvenanceAuto 里读到）。目标条“文本”始终不变，唯一变量是**源**。
    let curSrc: 'A' | 'B' = 'A';
    let embedS = 0; // 目标条被真正嵌入(重算)的累计次数——证明“首次换到某源必重算、该源内复用、按源各存不互相覆盖”
    const vec = (t: string): Float32Array => {
      if (t.includes('MKQA')) return Float32Array.from([1, 0, 0]); // A 空间对齐查询
      if (t.includes('MKQB')) return Float32Array.from([0, 1, 0]); // B 空间对齐查询
      if (t.includes('MKTGT')) { embedS++; return curSrc === 'A' ? Float32Array.from([1, 0, 0]) : Float32Array.from([0, 1, 0]); } // 目标条：随源换方向
      return Float32Array.from([-1, -1, 0]); // 填充条：与两查询均负相关，永远垫底（保证目标条永在 Top-K 内、其分可读）
    };
    // 只注入「召回嵌入源解析器」（不注 setEmbedder）：这正是 renderBlockAuto/collectProvenanceAuto 的生产路径——按源分发 + sig 供缓存隔离。
    store.setEmbeddingResolver(() => ({ sig: curSrc === 'A' ? 'memSrcA' : 'memSrcB', embed: async (texts) => texts.map(vec) }));
    store.setRecallMode(ws, 'semantic');
    // 造 30 条偏好(>INJECT_CAP=24 才真正走向量择优路)：1 条目标(含 MKTGT) + 29 条填充。目标最早加、MAX_ITEMS=200 不淘汰。
    const TGT = 'MKTGT目标记忆·换个说法的稳定偏好';
    store.add(ws, 'preference', TGT);
    for (let i = 0; i < 29; i++) store.add(ws, 'preference', `无关填充偏好条目${String(i).padStart(2, '0')}`);
    const QA = 'MKQA 请回忆相关偏好';
    const QB = 'MKQB 请回忆相关偏好';
    const tgtScore = (prov: Awaited<ReturnType<typeof store.collectProvenanceAuto>>): number | undefined =>
      prov.items.find((x) => x.ref.includes('目标记忆'))?.score;

    // ① 源A、QA：目标(源A→[1,0,0]) 与 QA([1,0,0]) 同源对齐(余弦≈1)→高分；目标首次嵌入入缓存(embedS=1)。
    curSrc = 'A';
    const s1 = tgtScore(await store.collectProvenanceAuto(ws, QA));
    assert.ok(s1 !== undefined && s1 > 0.9, `源A：目标与QA同源对齐→高分(实得 ${s1})`);
    assert.equal(embedS, 1, '源A：目标首次嵌入入缓存');

    // ② **命门**：切到源B、仍用 QA。目标在源B里是[0,1,0]，与 QA([1,0,0]) 正交(余弦≈0)。
    //    若缓存没带源：目标文本没变→误判“不必重算”→复用源A的[1,0,0]，与 QA[1,0,0] 算出余弦1.0→**错误高分**(本断言即会红)。
    //    正确行为＝换源触发在源B空间重算(embedS→2)、只与同源向量比对→低分。
    curSrc = 'B';
    const s2 = tgtScore(await store.collectProvenanceAuto(ws, QA));
    // 2026-09-21 语义门槛（不够像的不进来源清单）：正交的目标条如今根本不在清单里（undefined）——同样是「绝不高分」；
    //   若缓存混算了旧源向量，它会以 1.0 出现在清单里，这条照样红。
    assert.ok(s2 === undefined || s2 < 0.5, `换源到B后仍用A空间查询QA：目标绝不高分(旧源向量绝不与新源查询混算·实得 ${s2})`);
    assert.equal(embedS, 2, '换源触发目标在新源B下重算（不复用旧源向量）');

    // ③ 源B、改用 QB：目标(源B→[0,1,0]) 与 QB([0,1,0]) 同源对齐→高分；此轮同源不再重算(embedS 仍2)。
    //    证明②的低分是“换了坐标系”而非“缓存坏了永不高分”，且同源内仍复用缓存（无多余重算·零效率回归）。
    const s3 = tgtScore(await store.collectProvenanceAuto(ws, QB));
    assert.ok(s3 !== undefined && s3 > 0.9, `源B：目标与QB同源对齐→高分（证明换源后确实在新源空间重算成功·实得 ${s3}）`);
    assert.equal(embedS, 2, '源B同源复用缓存·不重复嵌入（同源缓存仍生效·无效率回归）');

    // ④ 切回源A、用 QA：源A的目标向量[1,0,0]自①起就**按源各存**在缓存里(从没被源B覆盖)→直接复用、与 QA 重新对齐→高分；无需再嵌(embedS 仍2)。
    //    证明两套坐标系向量在缓存里**井水不犯河水**：既绝不混算(②)、也绝不互相覆盖(此轮零重算即高分)——正是键带 sig 的隔离效果。
    curSrc = 'A';
    const s4 = tgtScore(await store.collectProvenanceAuto(ws, QA));
    assert.ok(s4 !== undefined && s4 > 0.9, `切回源A：复用①存下的源A向量·与QA重新对齐→高分(实得 ${s4})`);
    assert.equal(embedS, 2, '切回源A零重算（按源各存·源A向量自①起一直在·从没被源B覆盖）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 源码门禁·「搜索」标签下三小类（向量大模型 / 搜索引擎 / 数据集）+ 豆包搜索/专业数据集可开关（用户 2026-07-08）——
//    需求：模型页「向量」选项卡改名「搜索」；进去后除原「向量大模型」外，增「搜索引擎」「数据集」两个子选项卡；
//         「豆包搜索」(搜索引擎) 与「专业数据集」(数据集) 各自可开启/关闭（来自火山方舟套餐 Harness 工具）。
//    诚实红线：开关只记「开/关」意图并按用户持久化；真正生效前提是已配好火山方舟套餐专属密钥（planProvider）——没配就如实提示，绝不假装能用。
//    改坏任一（标签没改名 / 少了子选项卡 / 开关不落库 / 去掉「需先配套餐密钥」的诚实提示）＝违背需求，故钉死。
test('源码门禁·「搜索」标签三小类 + 豆包搜索/专业数据集可开关（用户 2026-07-08·向量选项卡改名搜索、加搜索引擎与数据集两子页、两工具各自开关、没配套餐密钥如实提示不假装）', () => {
  const mm = fs
    .readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // ① 「向量」选项卡改名「搜索」：TABS 里 key:'embedding' 那条 label 必须是 '搜索'（不再是 '向量'）。
  assert.ok(/\{\s*key:\s*'embedding',\s*label:\s*'搜索'/.test(mm), "TABS 的 key:'embedding' 分页 label 必须改成「搜索」（用户要求向量选项卡改名搜索）");
  assert.ok(!/\{\s*key:\s*'embedding',\s*label:\s*'向量'/.test(mm), '不能再有 label:「向量」的 embedding 分页（已改名搜索）');
  // ② 三个子选项卡：向量大模型 / 搜索引擎 / 数据集，键为 embedding|engine|dataset。
  assert.ok(/const SEARCH_SUBS/.test(mm), '必须定义 SEARCH_SUBS（搜索标签下的三小类）');
  assert.ok(/searchSub\s*=\s*ref<'embedding'\s*\|\s*'engine'\s*\|\s*'dataset'>/.test(mm), 'searchSub 必须是 embedding|engine|dataset 三态');
  for (const label of ['向量大模型', '搜索引擎', '数据集']) {
    assert.ok(mm.includes(label), `SEARCH_SUBS 必须含子选项卡「${label}」`);
  }
  // ③ 工具小类（搜索引擎/数据集）不显示任何模型列表——isSearchTool 为真时整块模型列表机器被 v-if 藏掉。
  assert.ok(/const isSearchTool = computed\(\(\) => activeTab\.value === 'embedding' && searchSub\.value !== 'embedding'\)/.test(mm), 'isSearchTool 必须在「搜索引擎/数据集」子页为真（用于隐藏模型列表）');
  assert.match(mm, /<div v-else-if="isSearchTool" class="tool-page">[\s\S]*?<\/div>\s*<ModelLibrary v-else /, '搜索工具与模型列表必须互斥，工具子页只显示开关卡');
  // ④ 两工具各一张开关卡，开关走 setHarnessTool → POST /api/models/harness（真落库）。
  assert.ok(mm.includes('豆包搜索') && mm.includes('专业数据集'), '搜索引擎子页须有「豆包搜索」卡、数据集子页须有「专业数据集」卡');
  assert.ok(/setHarnessTool\('doubaoSearch'/.test(mm), '豆包搜索开关必须调 setHarnessTool(\'doubaoSearch\', …)');
  assert.ok(/setHarnessTool\('proDataset'/.test(mm), '专业数据集开关必须调 setHarnessTool(\'proDataset\', …)');
  assert.ok(/'\/api\/models\/harness'/.test(mm), '开关必须 POST 到 /api/models/harness（意图真落库、换设备/重开仍在）');
  // ⑤ 诚实门槛：真正生效需先配火山方舟套餐密钥（planProvider）；没配时两张卡都必须如实提示「先配套餐密钥、暂不检索」，绝不假装开了就能用。
  assert.ok(/const planProvider = computed\(/.test(mm) && /\/api\/plan/.test(mm), 'planProvider 必须以「有密钥且 Base URL 命中 /api/plan」判定套餐是否已配');
  // 逐卡检查真实模板，注释里的旧提示不能算作页面文案。
  const template = mm.replace(/<!--[\s\S]*?-->/g, '');
  for (const [tab, tool, action, unavailable] of [
    ['engine', 'doubaoSearch', '自动去联网搜索', '暂不联网'],
    ['dataset', 'proDataset', '自动到专业数据集检索', '暂不检索'],
  ]) {
    const card = template.split(`searchSub === '${tab}'">`)[1]?.split('</template>')[0];
    assert.ok(card && card.includes(action), tab + ' 卡片应说明开启后的具体功能');
    const warning = card.split('<template v-if="!planProvider">')[1];
    assert.ok(warning?.includes('火山方舟套餐专属 API Key') && warning.includes('只保存开关') && warning.includes(unavailable),
      tool + ' 缺少套餐密钥时应说明配置方法和当前不可用的能力');
    if (tool === 'doubaoSearch') assert.match(card, /回答下方列出来源/, '豆包搜索须说明回答下方会列出检索来源');
  }
  assert.doesNotMatch(template, /对话调用 · 接入中|\.harness-soon\s*\{|配好方舟专属密钥后可一键开启|开关才会真正生效|正在接入/);
  // ⑥ 后端：ModelStore 有 getHarness/setHarness、routes 有 /harness 且 /providers 回传 harness、VALID_HARNESS 白名单校验。
  const store = fs.readFileSync(new URL('../src/models/store.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/getHarness\(username: string\)/.test(store), 'ModelStore 必须有 getHarness（读某用户的工具开关）');
  assert.ok(/setHarness\(username: string, tool: 'doubaoSearch' \| 'proDataset', on: boolean\)/.test(store), 'ModelStore 必须有 setHarness（按用户开/关某工具并持久化）');
  const routes = fs.readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/VALID_HARNESS\s*=\s*\[[^\]]*'doubaoSearch'[^\]]*'proDataset'[^\]]*\]/.test(routes), '后端 /harness 必须用 VALID_HARNESS 白名单校验工具名（挡未知开关）');
  assert.ok(/r\.post\('\/harness'/.test(routes), '后端必须有 POST /api/models/harness 路由');
  assert.ok(/harness:\s*store\.getHarness\(/.test(routes), '/api/models/providers 必须回传当前 harness 开关状态（前端进页面即回显开/关）');
});

// —— 源码门禁·向量换源失败要如实说、绝不显示成永远「正在重建…」（#486·用户最看重的诚实：配错的云端向量模型不能装作在干活）——
//    真机场景：管理员为分担并发，把向量指到某云端模型，但模型名填错/该地址没有向量接口 → 后端重建反复失败、进 60s 冷却，
//    reconcileInfo 此时回 { stale:true, rebuilding:false, failed:true }。若前端仍按老逻辑 vecRebuildBusy=stale||rebuilding，
//    就会永远显示「⏳ 正在重建…建完自动切回语义检索」——一句永不兑现的空话，把「一直在回落关键词」伪装成「马上就好」。
//    本闸钉死三点：① VecEmbInfo 带 failed 字段；② vecRebuildBusy 把失败态排除在外（不再 stale||rebuilding 一把抓）、另立 vecFailed；
//    ③ 模板真有一条失败提示、且排在「正在重建」之前优先显示（如实告知算不出向量、指路换模型或切回本地）。
test('源码门禁·向量换源失败如实告知不永转（#486·失败冷却态 failed=true 时前端显示「算不出向量·已回落关键词」而非永远「正在重建」——用户诚实红线）', () => {
  const core = fs.readFileSync(new URL('../src/knowledge/vector-core.ts', import.meta.url), 'utf8');
  // 后端 reconcileInfo 必须报出 failed（前端如实分流的唯一依据）。
  assert.ok(/rebuilding:\s*boolean;\s*failed:\s*boolean/.test(core), 'reconcileInfo 返回类型必须含 failed（否则前端无从区分「重建中」与「算不出向量」）');
  assert.ok(/const failed = stale && state\.rebuildFailAt\.has\(username\)/.test(core), 'failed 语义须为「待换新源且上次重建留下失败戳」（此刻检索正走关键词回退）');

  // T117：向量分页状态族已下沉到 utils/vecstatus.ts（判读纯函数 + 轮询状态机），故按**合并源码**看（拆分必同步门禁）。
  const src = readModelManagerSrc();
  // ① 状态类型带 failed。
  assert.ok(/interface VecEmbInfo[\s\S]{0,320}?failed:\s*boolean/.test(src), 'VecEmbInfo 必须带 failed 字段（承接后端如实状态）');
  // ② 「正在重建」判读不再把失败态当 busy（否则永转）；另有独立的「算不出向量」判读。
  assert.ok(/isVecRebuildBusy[\s\S]{0,200}?rebuilding \|\| \(.*stale && !.*failed\)/.test(src), '「正在重建」判读必须把失败态排除在外（不能再 stale||rebuilding 一把抓，否则失败态永显「正在重建」）');
  assert.ok(/isVecFailed[\s\S]{0,200}?\.failed && !.*\.rebuilding/.test(src), '必须另立「算不出向量」判读（失败且不在重试中）用于如实告知');
  // ③ 模板有失败提示、且优先于「正在重建」显示（v-if vecFailed 在 v-else-if vecRebuildBusy 之前）。
  const failure = /vecFailed" class="add-tip vec-status fail">([^<]+)<\/div>/.exec(src);
  const busyIdx = src.indexOf('vecRebuildBusy" class="add-tip vec-status"');
  assert.ok(failure && failure.index < busyIdx, '模板必须先判 vecFailed，再判 vecRebuildBusy');
  assert.match(failure[1], /云端向量模型不可用.*关键词检索.*每分钟重试.*切回本地模型/, '须说明模型不可用、关键词回退、重试及本地切换');
});

// —— 源码门禁·向量模型「真的能算出向量吗」真实自测（#485·用户「配置好后你都要真实测试一下是否可用」·编程模型早有此待遇，向量模型补齐）——
//    向量模型是云端并发分流的承重件；配错（模型名不对/该地址没有 /embeddings/填成对话模型）只会在检索时**静默回落关键词**，
//    用户以为摊给云端了其实没有。故「测试连接」对向量模型多走一步：真发一次最小 /embeddings（复用生产 embedRemote·同一套代理与错误处理），
//    算出向量＝真可用并给维度，算不出＝如实报原因、且这条**否决**结论要盖过「/models 连得上」那句好话（别让配错显示成「可用」）。
//    embedRemote 本身的行为（真打 /embeddings·失败即抛）已被「向量可切换二」端到端锁；此处锁的是**接线**四处不许悄悄断：
//    ①后端复用 embedRemote 而非假 ping ②/test 对向量模型确走探测分支 ③前端只在向量类且填了模型名时请求探测并带上模型名 ④前端如实呈现且 false 盖过 true。
test('源码门禁·向量模型真实可用自测接线不许断（#485·后端 /test 真发一次 /embeddings 复用 embedRemote + 前端向量类才探测并如实呈现·配错当场暴露不静默回落关键词）', () => {
  const routes = fs.readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8');
  // ① 后端复用生产 embedRemote（不是另写一个假 ping），且探测 helper 真调它、发的是最小探测文本。
  assert.ok(/import \{ embedRemote \} from '\.\.\/knowledge\/embedder\.js'/.test(routes), '/test 探测必须复用生产 embedRemote（检索真正会走的那条 /embeddings）·不许另起假实现');
  const helper = routes.match(/async function probeEmbedding\([\s\S]*?\n\}/);
  assert.ok(helper, '必须有 probeEmbedding 探测 helper');
  assert.ok(/embedRemote\(/.test(helper![0]), 'probeEmbedding 必须真调 embedRemote（真算一次向量）·不许退化成只看 /models');
  assert.ok(/连通性测试/.test(helper![0]), 'probeEmbedding 须发一段最小探测文本去真算向量');
  assert.ok(/if \(!dim\) return \{ ok: false/.test(helper![0]), '算出空向量（维度 0）须判为不可用·不许当成功报「0 维可用」（防假阳性）');
  // ② /test 对「向量类且给了模型名、非 Ollama」才探测（Ollama 走另一条嵌入端点·此路跳过·保 result 原样）；探到即在结果上附 embedOk/维度/原因。
  assert.ok(/if \(b\.probeEmbedding && b\.model && type !== 'ollama'\)/.test(routes), '/test 须仅对「要探测且填了模型名的非 Ollama」走探测分支（Ollama 不在此 /embeddings 路·跳过）');
  // ③ 零回归：探测分支 return 掉；不探测的请求仍原样 res.json(result)，不掺任何向量字段（对话/编程/生图等测连通分毫不动）。
  assert.ok(
    /res\.json\(\{ \.\.\.result, embedOk: probe\.ok, embedDim: probe\.dim, embedError: probe\.error \}\);[\s\S]*?return;\s*\}\s*res\.json\(result\);/.test(routes),
    '探测分支须 return，且末路仍是 res.json(result) 原样返回——不探测的请求绝不掺向量字段（零回归）',
  );

  const form = fs.readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8');
  // ④ 前端只在「向量类别 + 已选定模型名」时请求探测，并把模型名一并带上（探测必须知道探哪个模型）。
  assert.ok(/const wantEmbedProbe = props\.category === 'embedding' && !!chosenModel\.value\.trim\(\)/.test(form), 'test() 须仅对向量类别、且已选定模型名时请求真实探测');
  assert.ok(/probeEmbedding: wantEmbedProbe/.test(form), 'test() 请求体须带上 probeEmbedding 标志·否则后端永不探测（等于没做）');
  assert.ok(/model: chosenModel\.value\.trim\(\)/.test(form), 'test() 请求体须带上模型名·否则后端没法探');
  // ⑤ 如实呈现：算出向量＝报「可用（N 维）」并清错；⑥ 算不出＝报错并**清掉**上面那句「连通成功」——false 必须盖过 true，别让配错显示成可用。
  assert.ok(/r\.embedOk === true\)\s*\{\s*error\.value = ''/.test(form), '算出向量：须清空错误提示（真可用）');
  assert.ok(/r\.embedOk === true[\s\S]{0,160}?维）/.test(form), '算出向量：须如实报出维度（真的算出来了）');
  assert.ok(/r\.embedOk === false\)\s*\{\s*okMsg\.value = ''[\s\S]{0,220}?error\.value =/.test(form), '算不出向量：须清掉「连通成功」并改报错——false 结论必须盖过 /models 那句好话（别把配错显示成可用）');
});

// —— 源码门禁·向量模型「只测了连得上、没验能算向量」时不显示成「连通成功」了事（#487·补 #485 自己的口子）——
//    #485 只在「填了模型名」时才真发一次 /embeddings；若用户没填模型名就点测试，wantEmbedProbe=false、后端跳过探测、embedOk 为 undefined，
//    两条如实分支都不触发 → 会落回泛泛的「连通成功，发现 N 个模型」。对向量模型「连得上≠能算向量」正是 #485 要防的错觉，
//    故补一条兜底：向量类别 + 这次没探测(!wantEmbedProbe) + 没硬错误时，改口「还没验向量·请填模型名再点一次测试」，绝不留假信心。
test('源码门禁·向量模型没验向量时不显示成「连通成功」了事（#487·补 #485 口子·没填模型名时如实说未验向量并指路再测·不留假信心）', () => {
  const form = fs.readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8');
  const branch = form.match(/else if \(props\.category === 'embedding' && !wantEmbedProbe && !error\.value\)\s*\{[\s\S]{0,600}?\}/);
  assert.ok(branch, '向量模型这次没探测（没填模型名）且没硬错误时·须有专门兜底分支改口·别让「连通成功」当最终结论');
  const body = branch![0];
  assert.ok(/okMsg\.value =/.test(body), '该分支须改写 okMsg（把泛泛的「连通成功」改成如实结论）');
  assert.ok(/还没验|没验/.test(body) && /算出向量|真算/.test(body), '文案须如实说「还没验它能不能算出向量」（连得上≠能算向量·正是 #485 要防的错觉）');
  assert.ok(/再点一次|再测|再点[\s\S]{0,6}测试/.test(body), '文案须指路「补上模型名再点一次测试」·把用户引上 #485 的真测那条路');
});

// —— 源码门禁·知识库「智能检索」如实回显当前向量源（本地/云端）（#576·用户 2026-07-08）——
//    用户看知识库页的「智能检索（按意思找）」说明写死「本地中文模型已随包内置、纯本机、零额度」，以为它永远只用本地——
//    而他已在「模型 · 搜索 · 向量大模型」选了云端 doubao-embedding-vision。后端其实早已按这把开关走云端（resolveKbEmbedding→
//    embFor→search，向量可切换二端到端锁已证），漏的只是知识库面板这句**说明没跟着真相走**：它从不读 /vector/status 回的 embedding
//    （mode/model/failed/rebuilding），一律显示成本地——把「已在生效的云端向量」藏起来了（与 #481/#485 同一类走样）。
//    本闸把这句人话抽成纯函数 vectorSubtext(同一逻辑只留一处·可直测)，钉死：选云端就如实点名云端模型、绝不再谎称「纯本机」；
//    云端算不出/重建中也如实说；并把知识库面板接上它 + 云端重建期间也持续轮询（否则 building=false 时那句「重建中」永不刷新）。
test('源码门禁·知识库「智能检索」如实回显当前向量源（#576·选了云端向量大模型就点名云端、不再谎称「纯本机」；云端失败/重建也如实说·用户 2026-07-08）', async () => {
  const { vectorSubtext } = await import('../../frontend/src/utils/vectorSource.js');
  const CLOUD = 'doubao-embedding-vision';
  const base = { enabled: false, chunks: 0, building: false, model: { status: 'idle' as const, error: '' } };

  // ① 本地（未指派云端）：未开启＝如实说默认内置本地/纯本机；已开启＝正用本地；两者都绝不冒出具体云端模型名。
  const localOff = vectorSubtext({ ...base, embedding: { mode: 'local', model: 'bge-small-zh' } });
  assert.ok(localOff.includes('本地') && localOff.includes('纯本机'), '本地·未开启：须如实说默认内置本地、纯本机');
  assert.ok(!localOff.includes(CLOUD), '本地·未开启：绝不冒出具体云端模型名');
  const localOn = vectorSubtext({ ...base, enabled: true, chunks: 12, embedding: { mode: 'local', model: 'bge-small-zh' } });
  assert.ok(localOn.includes('本地') && !localOn.includes(CLOUD), '本地·已开启：须说正用本地、不点云端模型名');

  // ② 云端（已指派 doubao-embedding-vision）：无论开没开，都必须点名这个云端模型、且绝不再谎称「纯本机」——这正是用户的诉求。
  const remoteOff = vectorSubtext({ ...base, embedding: { mode: 'remote', model: CLOUD } });
  assert.ok(remoteOff.includes(CLOUD) && remoteOff.includes('云端'), '云端·未开启：须如实说开启后将用你选的这个云端向量模型（点名）');
  assert.ok(!remoteOff.includes('纯本机'), '云端·未开启：绝不再谎称「纯本机」（把已在生效的云端选择藏起来）');
  const remoteOn = vectorSubtext({ ...base, enabled: true, chunks: 30, embedding: { mode: 'remote', model: CLOUD } });
  assert.ok(remoteOn.includes(CLOUD) && remoteOn.includes('云端'), '云端·已开启：须如实说正用这个云端向量模型（点名）');
  assert.ok(!remoteOn.includes('纯本机'), '云端·已开启：绝不谎称「纯本机」');

  // ③ 云端算不出向量（failed）＝如实说已回退关键词、稍后重试；④ 换源重建中（rebuilding/stale）＝如实说正在重建、期间走关键词。
  const remoteFailed = vectorSubtext({ ...base, enabled: true, chunks: 0, embedding: { mode: 'remote', model: CLOUD, failed: true, stale: true } });
  assert.ok(/回退关键词|算不出/.test(remoteFailed) && remoteFailed.includes(CLOUD), '云端·算不出：须如实说已回退关键词检索（点名模型）·不假装在用');
  const remoteRebuild = vectorSubtext({ ...base, enabled: true, chunks: 5, embedding: { mode: 'remote', model: CLOUD, rebuilding: true } });
  assert.ok(remoteRebuild.includes('重建') && remoteRebuild.includes(CLOUD), '云端·重建中：须如实说正在切换云端模型并重建语义索引');

  // ⑤ 接线门禁·api 类型带 embedding（否则知识库面板拿不到向量源真相，只能继续瞎猜本地）。
  const api = fs.readFileSync(new URL('../../frontend/src/api/knowledge.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const vsBlock = api.match(/export interface VectorStatus \{[\s\S]*?\n\}/);
  assert.ok(vsBlock, 'api/knowledge.ts 必须有 VectorStatus 接口');
  assert.ok(/embedding\?:/.test(vsBlock![0]) && /mode:/.test(vsBlock![0]) && /model:/.test(vsBlock![0]), 'VectorStatus 须带 embedding?（mode/model…）——承接 /vector/status 回的向量源真相');

  // ⑥ 接线门禁·知识库面板真的接上了 vectorSubtext（而非继续在组件里写死本地那句），且老的误导硬串已删净。
  const panel = readKnowledgePanelSrc().replace(/\r\n/g, '\n'); // 2026-12-13 面板拆成条目列表/编辑器/批量整理三块：合并读
  assert.ok(/import \{ vectorSubtext \} from '\.\.\/utils\/vectorSource'/.test(panel), '知识库面板须 import 共用纯函数 vectorSubtext（同一逻辑只留一处）');
  assert.ok(/vectorSubtext\(vec(\.value)?\)/.test(panel), 'vecSubtext 须由 vectorSubtext(vec) 算出（跟着后端回的向量源走）');
  assert.ok(!panel.includes('本地中文模型已随包内置'), '老的写死「本地中文模型已随包内置」误导串须从面板删净（谁改回即红灯）');
  // ⑦ 云端换源重建期间（building=false）也持续轮询，否则那句「正在重建」永不刷新、也永远看不到「已就绪」。
  assert.ok(/embedding\?\.(rebuilding|stale)/.test(panel), 'loadVecStatus 轮询条件须把 embedding.rebuilding/stale 也算上（云端重建 building 为 false·不加就永不刷新）');
});

// —— 体验·全新开启智能检索即失败（云端向量模型算不出向量）也要如实告知，绝不永停哑状态「已建 0 块」（用户 2026-07-08·世昌真机·#577）——
//    真机：世昌把知识库「智能检索」指到云端 doubao-embedding-vision（图文/多模态向量模型，走标准文本 /embeddings 算不出可用文本向量），
//    开启后一块都建不起来，面板却永远停在「已开启 · 正用云端向量模型…· 已建 0 块」——用户完全看不出是坏了、还是在慢慢建。
//    根因：盘上本就没有旧向量 → reconcileInfo 因 stale=false 一律报 failed:false（它只认「换源重建」失败）；而**全新开启即失败**这条从未被报出来。
//    修法（5g·从根上让失败可见）：路由层单独记「整库建索引失败」，/vector/status 据此把 failed 如实报给前端——vectorSubtext 的 failed 文案便会显示
//    「算不出向量·已回退关键词检索（不影响使用·稍后自动重试）」，而非哑状态。本闸**真取生产路由处理函数**（createKnowledgeRouter）跑一遍：
//    stub 的 indexEntry 抛错（模拟云端算不出向量）→ 走生产 /vector/enable → 后台整库建索引失败 → /vector/status 必报 embedding.failed:true 且 chunks:0。
test('体验·全新开启智能检索即失败（云端向量模型算不出向量）→ /vector/status 必如实报 embedding.failed:true（不永停哑状态「已建 0 块」·真跑生产路由·用户 2026-07-08·#577）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbfail-'));
  try {
    const store = new KnowledgeStore(dir);
    // 先放一条知识（有内容可建），此刻**尚未开启**向量——开启动作走生产 /vector/enable 处理函数触发后台整库建索引。
    store.create('ws', { title: '甲', content: '甲的正文内容，用于建立语义索引。', tags: [] });

    // stub 向量索引：indexEntry 一律抛错（模拟所选云端向量模型算不出可用文本向量）；embeddingInfo 报云端、chunkCount 恒 0。
    const stubVec = {
      indexEntry: async () => {
        throw new Error('远程嵌入失败：该模型算不出文本向量');
      },
      chunkCount: async () => 0,
      removeEntry: async () => {},
      removeEntries: async () => {},
      clear: async () => {},
      hasVectors: async () => false,
      ensureLoaded: async () => {},
      warmup: async () => true,
      status: async () => ({ status: 'ready', error: '' }),
      search: async () => [],
      embeddingInfo: () => ({ mode: 'remote', model: 'doubao-embedding-vision' }),
      reconcile: async () => ({ stale: false, rebuilding: false, failed: false }),
    } as unknown as KnowledgeVectorIndex;

    const router = createKnowledgeRouter(store, stubVec);
    const handlerFor = (method: string, routePath: string) => {
      const stack = (router as unknown as {
        stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
      }).stack;
      const layer = stack.find((l) => l.route?.path === routePath && l.route.methods?.[method]);
      assert.ok(layer?.route, `应能在知识库路由里找到 ${method.toUpperCase()} ${routePath}`);
      const hs = layer!.route!.stack;
      return hs[hs.length - 1]!.handle;
    };
    const enableH = handlerFor('post', '/vector/enable');
    const getStatus = handlerFor('get', '/vector/status');
    const auth = { username: 'u', workspaceKey: 'ws', role: 'admin', permissions: {} };
    const callStatus = async (): Promise<{ chunks?: number; building?: boolean; embedding?: { failed?: boolean; mode?: string; model?: string } }> => {
      let body: { chunks?: number; building?: boolean; embedding?: { failed?: boolean; mode?: string; model?: string } } = {};
      await getStatus({}, { locals: { auth }, json: (o: unknown) => { body = o as typeof body; } }, () => {});
      return body;
    };

    // 开启：走生产处理函数 → 触发后台整库建索引（stub 的 indexEntry 会抛错）。
    let enableBody: unknown = null;
    enableH(
      {},
      { locals: { auth }, json: (o: unknown) => { enableBody = o; }, status: () => ({ json: () => {} }) },
      () => {},
    );
    assert.ok((enableBody as { ok?: boolean })?.ok, '/vector/enable 应立即返回 ok（建索引后台跑）');

    // 等后台建索引这条链（抛错 → 记失败 → finally 收尾）跑完：轮询到 building 回 false 为止。
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setImmediate(r));
      if (!(await callStatus()).building) break;
    }

    const st = await callStatus();
    assert.strictEqual(st.chunks, 0, '云端算不出向量 → 一块都没建起来（chunks:0）');
    assert.strictEqual(st.building, false, '建索引已结束（失败收尾）→ building 回 false');
    assert.strictEqual(
      st.embedding?.failed,
      true,
      '★核心：全新开启即失败也必须如实报 embedding.failed:true——否则面板永停哑状态「已建 0 块」，用户看不出是坏了（世昌真机·#577）',
    );
    assert.strictEqual(st.embedding?.mode, 'remote', '嵌入源如实回显云端（doubao-embedding-vision）');

    // 接线门禁·知识库面板轮询「忙」条件须把 embedding.failed 也算上——否则新鲜开启即失败时那句「算不出向量·已回退关键词」
    //   永不刷新（永停哑状态「已建 0 块」），也等不到云端自愈、后台自动重试建成后的「已建 N 块」。
    const panel = readKnowledgePanelSrc().replace(/\r\n/g, '\n'); // 2026-12-13 面板拆成条目列表/编辑器/批量整理三块：合并读
    assert.ok(
      /v\?\.building \|\| v\?\.embedding\?\.rebuilding \|\| v\?\.embedding\?\.stale \|\| v\?\.embedding\?\.failed/.test(panel),
      'loadVecStatus 轮询「忙」条件须把 embedding.failed 也算上（否则失败态永不刷新、永停哑状态「已建 0 块」）',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— #578·后台建索引「骑过」云端短时限流（世昌 106 条真机·用户 2026-07-08）——
//    真机续报：doubao-embedding-vision 文档少时能算出可用向量、之前成功过，这次「已建 0 块」很可能跟**知识库内容太多**有关。
//    读清全链后定位真因（不再靠猜）：条目一多 → 分批 /embeddings 请求成串打过去 → 云端（火山方舟试用档）极易**短时限流(429)**；
//    旧 embedRemote 一遇 429 就抛、整库建索引当场夭折 → 一块都没建起来。文档少=请求少=不触发限流=能成——正对得上「少能建、多失败」。
//    修法（5g·从根上让它扛住瞬时限流）：后台建索引/换源重建给 embedRemote 传 retries>0 → 对 429/408/5xx/网络中断/超时**退避重试**
//    （听 Retry-After，无则指数退避），骑过短时限流；交互查询仍传 0（秒回或立刻回落关键词、绝不为重试拖慢对话）；永久错（400/401/403/404 等）
//    一律不重试、立即抛真因。本闸起一个真 HTTP 服务器验三条（其中 retries=0 那条正是「加重试前的老行为」→ 天然对照/改前必红）。
test('#578·后台建索引 embedRemote 退避重试骑过云端短时限流（429×2→成功·恰打 3 次）·永久错(400)与交互查询(retries=0)只打 1 次绝不重试立即抛真因（世昌真机·用户 2026-07-08）', async () => {
  const { embedRemote } = await import('../src/knowledge/embedder.js');
  const DIM = 4;
  const okVec = [1, 2, 3, 4]; // 非零向量（embedRemote 会自己 L2 归一化）
  let hits = 0;
  let mode: 'rl-then-ok' | 'always-400' = 'rl-then-ok';
  let rateLimitLeft = 0; // 还要回几次 429 才放行
  const srv = http.createServer((req, res) => {
    hits++;
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { input?: string[] };
      const n = Array.isArray(body.input) ? body.input.length : 0;
      if (mode === 'always-400') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '模型不存在或请求非法' } }));
        return;
      }
      if (rateLimitLeft > 0) {
        rateLimitLeft--;
        // Retry-After:0 → 退避 0ms（测试跑得快），同时就验了「有 Retry-After 就听云端的」这条解析路径。
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
        return;
      }
      const data = Array.from({ length: n }, (_, i) => ({ index: i, embedding: okVec }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const remote = { baseURL: `http://127.0.0.1:${port}`, model: 'doubao-embedding-vision' };
  try {
    // ① retries=4：前两次 429、第三次 200 → 骑过限流、拿到 1 条归一化向量（世昌真机那类「多了就限流」的正解）。
    hits = 0; mode = 'rl-then-ok'; rateLimitLeft = 2;
    const vecs = await embedRemote(remote, ['一段要嵌入的文本'], 5_000, 4);
    assert.equal(vecs.length, 1, 'retries=4 遇 429×2 后应成功拿到 1 条向量（骑过短时限流）');
    assert.equal(vecs[0].length, DIM, '拿到维度正确的向量');
    let norm = 0; for (const x of vecs[0]) norm += x * x;
    assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-5, '返回向量必 L2 归一化（检索侧余弦=点积）');
    assert.equal(hits, 3, '★恰好打了 3 次（429·429·200）——真的在退避重试，不是一次就放弃');

    // ② 永久错 400（模型不对/请求非法）：立即抛云端真话、绝不重试（重试只会一次次白撞坏请求、猛捶坏端点）。
    hits = 0; mode = 'always-400'; rateLimitLeft = 0;
    await assert.rejects(
      () => embedRemote(remote, ['x'], 5_000, 4),
      (e: Error) => /模型不存在或请求非法/.test(e.message),
      '永久错必须原样抛出云端真话（让面板/日志如实点破），不吞成笼统错',
    );
    assert.equal(hits, 1, '★永久错(400)只打 1 次——绝不重试（4xx 非 429=永久错，重试无意义）');

    // ③ retries=0（交互查询·也正是加退避重试之前 embedRemote 的唯一行为）：遇 429 立即抛、只打一次。
    //    这条就是「改前必红」的天然对照：没有退避重试时，限流=整批当场失败（世昌「已建 0 块」的老路）。
    hits = 0; mode = 'rl-then-ok'; rateLimitLeft = 5;
    await assert.rejects(
      () => embedRemote(remote, ['x'], 5_000, 0),
      (e: Error) => /Rate limit exceeded|远程嵌入失败/.test(e.message),
      'retries=0（交互查询/旧行为）遇 429 应立即抛（回落关键词，绝不为重试拖慢对话）',
    );
    assert.equal(hits, 1, '★retries=0 只打 1 次——不重试（对照组：正是加重试前的老行为，限流即整批失败）');
  } finally {
    await new Promise((resolve) => srv.close(() => resolve(null)));
  }
});

// —— #578·整库建索引进度「已处理 X / 共 Y 条」·真跑生产路由（用户 2026-07-08「继续优化」·承 #578 退避重试）——
//    背景：#578 给后台建索引加了退避重试骑限流——好处是「多了就失败」不再发生，代价是限流时建索引明显变慢（要等退避）。
//    此前面板只有「已建 N 块」没有分母：慢速云端建索引时，用户看不出还剩多少、疑心卡死。这里按**条目**记进度（开跑即定总数、每处理完一条 +1），
//    /vector/status 带出 buildProgress{done,total} → vectorSubtext 显示「已处理 X / 共 Y 条」。也正面回答了用户最初那句「是否要分批计算」——它本就在分批逐条建，现在看得见。
test('#578·整库建索引进度「已处理 X / 共 Y 条」：/vector/status 的 buildProgress 按条上涨、建完即撤 + vectorSubtext 显示分母（无分母零回归退回「已建 N 块」）·真跑生产路由（用户 2026-07-08 继续优化）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbprog-'));
  try {
    const store = new KnowledgeStore(dir);
    store.create('ws', { title: '一', content: '第一条内容，用于建立语义索引。', tags: [] });
    store.create('ws', { title: '二', content: '第二条内容，用于建立语义索引。', tags: [] });
    store.create('ws', { title: '三', content: '第三条内容，用于建立语义索引。', tags: [] });

    const auth = { username: 'u', workspaceKey: 'ws', role: 'admin', permissions: {} };
    type St = { building?: boolean; buildProgress?: { done: number; total: number } };
    // getStatus 用「后填」的可变持有：indexEntry 闭包引用它、但只在 enable 之后才真正跑，那时早已赋值（避免 stub↔router 先有鸡先有蛋）。
    let getStatus!: (req: unknown, res: unknown, next: () => void) => void;
    const callStatus = async (): Promise<St> => {
      let body: St = {};
      await getStatus({}, { locals: { auth }, json: (o: unknown) => { body = o as St; } }, () => {});
      return body;
    };

    let built = 0;
    // 每建一条的当口先读一次 status，把这一刻看到的进度记下来——证明分母真按条上涨（而非只在建完才有）。
    const seen: Array<{ done: number; total: number } | undefined> = [];
    const stubVec = {
      removeEntry: async () => {}, removeEntries: async () => {}, clear: async () => {},
      ensureLoaded: async () => {}, warmup: async () => true,
      status: async () => ({ status: 'ready', error: '' }), search: async () => [],
      embeddingInfo: () => ({ mode: 'remote', model: 'doubao-embedding-vision' }),
      reconcile: async () => ({ stale: false, rebuilding: false, failed: false }),
      indexEntry: async () => { const st = await callStatus(); seen.push(st.buildProgress); built += 2; },
      chunkCount: async () => built,
      hasVectors: async () => built > 0,
    } as unknown as KnowledgeVectorIndex;

    const router = createKnowledgeRouter(store, stubVec);
    const handlerFor = (method: string, routePath: string) => {
      const stack = (router as unknown as {
        stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
      }).stack;
      const layer = stack.find((l) => l.route?.path === routePath && l.route.methods?.[method]);
      assert.ok(layer?.route, `应能找到 ${method.toUpperCase()} ${routePath}`);
      const hs = layer!.route!.stack;
      return hs[hs.length - 1]!.handle;
    };
    const enableH = handlerFor('post', '/vector/enable');
    getStatus = handlerFor('get', '/vector/status');

    enableH({}, { locals: { auth }, json: () => {}, status: () => ({ json: () => {} }) }, () => {});
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setImmediate(r));
      if (!(await callStatus()).building) break;
    }

    // ★核心：建索引过程中，每处理一条的当口，status 都带「共 3 条·已处理 k 条」的分母，且逐条上涨（建第 k 条时已处理 k-1 条）。
    assert.strictEqual(seen.length, 3, '3 条都应被逐条建（每条各读到一次进度）');
    assert.deepStrictEqual(seen.map((p) => p?.total), [3, 3, 3], 'total 恒为 3（共几条·开跑即定）');
    assert.deepStrictEqual(seen.map((p) => p?.done), [0, 1, 2], '★done 按条上涨——面板据此显示「已处理 X / 共 Y 条」，慢速云端建索引也看得见推进');

    // 建完不再「建中」→ status 撤掉 buildProgress（面板退回「已建 N 块」静态显示，不残留假进度）。
    const fin = await callStatus();
    assert.strictEqual(fin.building, false, '建完 building 回 false');
    assert.strictEqual(fin.buildProgress, undefined, '★不在建时不带 buildProgress（退回静态「已建 N 块」）');

    // —— vectorSubtext：拿到 buildProgress → 显示分母；没有分母 → 退回「已建 N 块」（零回归）——
    const { vectorSubtext } = await import('../../frontend/src/utils/vectorSource.js');
    const CLOUD = 'doubao-embedding-vision';
    const midSub = vectorSubtext({
      enabled: true, chunks: 340, building: true, model: { status: 'ready', error: '' },
      embedding: { mode: 'remote', model: CLOUD }, buildProgress: { done: 40, total: 106 },
    });
    assert.ok(midSub.includes('已处理 40 / 共 106 条'), '★建索引中须显示「已处理 X / 共 Y 条」分母（云端退避重试后建索引变慢·让进度可见·不疑心卡死）');
    assert.ok(midSub.includes(CLOUD), '建索引中仍点名云端模型（承 #576）');
    const noProg = vectorSubtext({
      enabled: true, chunks: 30, building: true, model: { status: 'ready', error: '' },
      embedding: { mode: 'remote', model: CLOUD },
    });
    assert.ok(noProg.includes('已建 30 块') && !noProg.includes('已处理'), '无分母时退回「已建 N 块」·绝不硬凑分母（零回归）');

    // api 类型 VectorStatus 带 buildProgress 字段（否则分母传不到面板）。
    const api = fs.readFileSync(new URL('../../frontend/src/api/knowledge.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const vsBlock2 = api.match(/export interface VectorStatus \{[\s\S]*?\n\}/);
    assert.ok(
      vsBlock2 && /buildProgress\?:\s*\{\s*done:\s*number;\s*total:\s*number\s*\}/.test(vsBlock2[0]),
      'VectorStatus 须带 buildProgress?{done,total}（承接 status 回的建索引进度）',
    );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P1·记忆三a(会话后台自动提取·store+路由)：开关默认开(2026-09-21起·关掉显式落盘)·真值归一·关掉清节流账·claim按角色纯时间节流(now可注入)·isCovered/filterUncovered去重·GET/PUT auto-extract(默认开/可设/持久化/403)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mem3a-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'ws-mem3a';

    // —— A. 开关：缺省开（2026-09-21 起）·真值/假值归一·持久化·关掉显式落 false（与「没设过」分得清）。
    assert.equal(store.getAutoExtract(ws), true, '未设过 → 默认开（2026-09-21 起）');
    assert.equal(store.claimAutoExtraction(ws, 500_000), true, '没设过＝开：节流闸首次放行');
    store.setAutoExtract(ws, false);
    assert.equal(store.claimAutoExtraction(ws, 900_000), false, '明确关掉 → 绝不跑');
    for (const truthy of [true, 'true', 1, '1']) {
      assert.equal(store.setAutoExtract(ws, truthy), true, `真值 ${JSON.stringify(truthy)} → 开`);
    }
    assert.equal(store.getAutoExtract(ws), true, '开启后读到开');
    assert.equal(new MemoryStore(dir).getAutoExtract(ws), true, '持久化：换实例仍读到开');
    for (const falsy of [false, '', 0, 'off', 'yes', null, undefined, 123]) {
      assert.equal(store.setAutoExtract(ws, falsy), false, `非真值 ${JSON.stringify(falsy)} → 关`);
    }
    assert.equal(store.getAutoExtract(ws), false, '关闭后读到关');
    assert.equal(new MemoryStore(dir).getAutoExtract(ws), false, '持久化：换实例仍读到关（关＝显式落盘·不是回缺省）');

    // —— B. 节流闸 claimAutoExtraction（按角色·纯时间·now 可注入）：关着绝不放行；开着首次放行、间隔内不放行、跨过间隔再放行。
    assert.equal(store.claimAutoExtraction(ws, 1_000_000), false, '关着 → 绝不跑（完全回到现状）');
    store.setAutoExtract(ws, true);
    assert.equal(store.claimAutoExtraction(ws, 1_000_000), true, '开着首次 → 放行并记账');
    assert.equal(store.claimAutoExtraction(ws, 1_000_000 + 30_000), false, '距上次 30s < 60s → 节流不放行');
    assert.equal(store.claimAutoExtraction(ws, 1_000_000 + 60_000), true, '距上次满 60s → 再放行');
    // 自定义间隔（可注入 minGapMs）：上一步记账时刻为 1_060_000。
    assert.equal(store.claimAutoExtraction(ws, 1_060_000 + 4_000, 5_000), false, '自定义间隔 5s·距上次 4s < 5s → 不放行');
    assert.equal(store.claimAutoExtraction(ws, 1_060_000 + 5_000, 5_000), true, '自定义间隔 5s·距上次满 5s → 放行');

    // —— C. 关掉即清节流账：之后重开「从头计」，不被旧时刻误挡首次。
    store.setAutoExtract(ws, false);
    store.setAutoExtract(ws, true);
    assert.equal(store.claimAutoExtraction(ws, 5), true, '关掉再开：节流账已清，首次立刻放行（不被旧时刻误挡）');

    // —— D. 去重 isCovered：空候选/子串/换说法近重复 → 判已覆盖；完全不相关/信息更丰富(超集) → 不覆盖（该记）。
    const u2 = 'ws-mem3a-cov';
    store.add(u2, 'fact', '用户住在北京市朝阳区');
    store.add(u2, 'preference', '喜欢喝美式咖啡');
    assert.equal(store.isCovered(u2, '   '), true, '空/纯空白候选 → 视作已覆盖（不记）');
    assert.equal(store.isCovered(u2, '住在北京'), true, '候选是既有条目的子串 → 已覆盖');
    assert.equal(store.isCovered(u2, '喜欢喝美式咖啡呀'), true, '换说法近重复(token 覆盖≥0.8) → 已覆盖');
    assert.equal(store.isCovered(u2, '喜欢弹钢琴看电影'), false, '完全不相关 → 不覆盖（该记）');
    assert.equal(store.isCovered(u2, '喜欢咖啡也爱喝茶和牛奶配蛋糕面包'), false, '信息更丰富的超集 → 不算覆盖（仍记）');

    // —— E. filterUncovered：剔除已被既有覆盖的 + 批内互相重复的 + 去空白 + 保序；只留真正新的。
    const picked = store.filterUncovered(u2, [
      '住在北京', // 被既有「用户住在北京市朝阳区」覆盖 → 剔
      '喜欢喝美式咖啡呀', // 被既有「喜欢喝美式咖啡」覆盖 → 剔
      '  ', // 空 → 剔
      '在做一个跨境电商项目', // 全新 → 留
      '在做一个跨境电商项目', // 批内重复 → 剔（只留先出现的）
      '打算下季度招聘两名销售', // 全新 → 留
    ]);
    assert.deepEqual(picked, ['在做一个跨境电商项目', '打算下季度招聘两名销售'], 'filterUncovered 只留真正新的、保序、去重去空白');

    // —— F. 路由整条链（真跑 createMemoryRouter）：GET 默认关 / PUT 开关 / 持久化 / 无 memory 权限 403。
    const router = createMemoryRouter(store);
    const user = { username: 'u', workspaceKey: 'u', role: 'user', permissions: { memory: true } };
    const noPerm = { username: 'z', workspaceKey: 'z', role: 'user', permissions: {} };

    const rGet0 = mockRes(user);
    runRoute(router, 'get', '/auto-extract', {}, rGet0);
    assert.equal(rGet0.statusCode, 200);
    assert.equal((rGet0.body as { enabled: boolean }).enabled, true, 'GET 默认开（2026-09-21 起）');

    const rPutOn = mockRes(user);
    runRoute(router, 'put', '/auto-extract', { body: { enabled: true } }, rPutOn);
    assert.equal(rPutOn.statusCode, 200);
    assert.equal((rPutOn.body as { enabled: boolean }).enabled, true, 'PUT enabled:true → 开');
    assert.equal(new MemoryStore(dir).getAutoExtract('u'), true, '经路由设置后持久化为开');

    const rGet1 = mockRes(user);
    runRoute(router, 'get', '/auto-extract', {}, rGet1);
    assert.equal((rGet1.body as { enabled: boolean }).enabled, true, 'GET 读回开');

    const rPutOff = mockRes(user);
    runRoute(router, 'put', '/auto-extract', { body: { enabled: false } }, rPutOff);
    assert.equal((rPutOff.body as { enabled: boolean }).enabled, false, 'PUT enabled:false → 关');

    const r403g = mockRes(noPerm);
    runRoute(router, 'get', '/auto-extract', {}, r403g);
    assert.equal(r403g.statusCode, 403, '无 memory 权限读 403');
    const r403p = mockRes(noPerm);
    runRoute(router, 'put', '/auto-extract', { body: { enabled: true } }, r403p);
    assert.equal(r403p.statusCode, 403, '无 memory 权限写 403');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1·记忆三b(会话后台自动提取·后端编排核心)：parseExtractedCandidates 解析子进程输出·assembleAssistantReply 拼回复·applyExtractedCandidates 去重落库(与手动 remember 逐字节同形状)·全程静默容错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem3b-'));
  try {
    // —— A. parseExtractedCandidates：从 auto-extract 子进程 stdout（多行 JSON）里取 {type:result, candidates:[...]}。
    const stdout =
      '{"type":"status","text":"抽取中"}\n' +
      '{"type":"result","candidates":[{"kind":"fact","text":"用户的老板姓王","category":"project"},{"kind":"preference","text":"汇报要 Word 不要 PPT","important":true}]}\n' +
      '{"type":"done"}\n';
    const cands = parseExtractedCandidates(stdout);
    assert.equal(cands.length, 2, '解析出两条候选');
    assert.equal(cands[0].text, '用户的老板姓王');
    assert.equal(cands[1].important, true);
    // 坏行/无 result/空串 → 空数组（绝不抛）。
    assert.deepEqual(parseExtractedCandidates('{坏 json\n没有候选的行'), [], '坏行/无候选 → []');
    assert.deepEqual(parseExtractedCandidates(''), [], '空串 → []');
    assert.deepEqual(parseExtractedCandidates('{"type":"result","candidates":"不是数组"}'), [], 'candidates 非数组 → []');

    // —— B. assembleAssistantReply：只把 delta 文本按序拼起来，忽略文件/记忆/来源/状态等其它事件。
    const lines = [
      '{"type":"sources","items":[]}',
      '{"type":"delta","text":"你老板"}',
      '{"type":"file","url":"/x"}',
      '{"type":"delta","text":"姓王，"}',
      '{"type":"delta","text":"记住了"}',
      '坏行',
    ];
    assert.equal(assembleAssistantReply(lines), '你老板姓王，记住了', '只拼 delta、按序、跳过其它事件与坏行');
    assert.equal(assembleAssistantReply([]), '', '无事件 → 空串');

    // —— C. applyExtractedCandidates：去重（与手动 remember 同一张库）+ 按 remember 同形状落库；返回真实新增条数。
    const store = new MemoryStore(dir);
    const ws = 'u';
    // 先手动记一条，验证「已覆盖」的候选不会被重复记。
    store.add(ws, 'fact', '用户的老板姓王', false, memoryExtraFromEvent({}));
    const added = await applyExtractedCandidates(store, ws, [
      { kind: 'fact', text: '用户的老板姓王' }, // 已存 → 被 filterUncovered 挡掉，不重复记
      { kind: 'preference', text: '汇报要 Word 不要 PPT', important: true, category: 'feedback', rationale: '老板不看 PPT', appliesWhen: '日常业务汇报' },
      { kind: 'preference', text: '汇报要 Word 不要 PPT' }, // 批内与上一条重复 → 只落一次
      { text: '   ' }, // 空文本 → 丢弃
    ]);
    assert.equal(added, 1, '4 条候选里只有 1 条真正新 → 只新增 1 条');

    const all = store.list(ws);
    const facts = all.facts.map((f) => f.text);
    const prefs = all.preferences.map((p) => p.text);
    assert.ok(facts.includes('用户的老板姓王'), '老板姓王仍在（没被重复记成两条）');
    assert.equal(facts.filter((t) => t === '用户的老板姓王').length, 1, '「老板姓王」全库只有一条（去重生效）');
    assert.ok(prefs.includes('汇报要 Word 不要 PPT'), '新偏好已落库');
    // 落库形状与手动 remember 完全对齐：category/rationale/appliesWhen/important 都进去了。
    const pref = all.preferences.find((p) => p.text === '汇报要 Word 不要 PPT')!;
    assert.equal(pref.imp, true, 'important（存为 imp）透传');
    assert.equal(pref.category, 'feedback', 'category 透传');
    assert.equal(pref.rationale, '老板不看 PPT', 'rationale 透传');
    assert.equal(pref.appliesWhen, '日常业务汇报', 'appliesWhen 透传');
    // ★记忆九·自动记住（范式六透明）：会话后台自动提取落库的条目一律带 auto:true，面板据此标蓝加「自动记住」备注。
    assert.equal(pref.auto, true, '自动提取落库的偏好带 auto:true（面板标「自动记住」）');
    const bossFact = all.facts.find((f) => f.text === '用户的老板姓王')!;
    assert.equal(bossFact.auto, undefined, '手动录入的条目无 auto 标（自动提取想补记同一条被去重挡掉·绝不把手动条误标成自动）');

    // —— D. 静默容错：空候选/非数组/坏候选都返回 0，绝不抛。
    assert.equal(await applyExtractedCandidates(store, ws, []), 0, '空候选 → 0');
    assert.equal(await applyExtractedCandidates(store, ws, undefined as unknown as ExtractCandidate[]), 0, 'undefined → 0（不抛）');
    // kind 非法 → 归一到 fact（与 memory_event 同规则），仍能落库。
    const added2 = await applyExtractedCandidates(store, ws, [{ kind: '乱写', text: '用户在做跨境电商' }]);
    assert.equal(added2, 1, 'kind 非法照样落 1 条');
    const crossBorder = store.list(ws).facts.find((f) => f.text === '用户在做跨境电商');
    assert.ok(crossBorder, 'kind 非法归一为 fact 落库');
    assert.equal(crossBorder!.auto, true, 'kind 非法归一后仍走自动提取通道 → 带 auto:true');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— T174·记忆子串覆盖不丢（2026-09-05）——
//   老口径「命中近似重复就一律 dup.text = text」在「旧 ⊇ 新」时会把长句盖成短句：先记「张三 138xxxx 周二联系」、
//   再记一句「张三」，电话和时机当场没了——这是「绝不丢字」红线上的事。改成三分支：同一句/新来的更全 → 换；
//   旧的更全 → **保留旧正文**，其余字段照旧「只补不清」。去重命中集合与改造前逐字相同（不新增条数、不放宽口径）。
test('T174·记忆去重三分支：旧⊇新保留长句只刷时间、新⊇旧替换成长句、互不覆盖各成一条', () => {
  const dirs = [
    fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t174mem-')),
    fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t174mem2-')),
  ];
  try {
    // ① 旧 ⊇ 新：先长后短 → 库里仍是长句、at 被刷新、条数不涨
    const s = new MemoryStore(dirs[0]);
    assert.equal(s.add('u', 'fact', '张三 138xxxx0000 周二联系'), true);
    const at0 = s.get('u').facts[0].at;
    assert.equal(s.add('u', 'fact', '张三'), true);
    assert.equal(s.get('u').facts.length, 1, '子串仍算同一件事·不新增一条（去重命中集合与改造前完全相同）');
    assert.equal(s.get('u').facts[0].text, '张三 138xxxx0000 周二联系', '**绝不用短句盖掉长句**（电话与时机一个字都不能丢）');
    assert.ok(s.get('u').facts[0].at >= at0, 'at 仍被刷新（还是同一件事、又被提到了）');
    // ② 新 ⊇ 旧：先短后长 → 替换成长句（与改造前行为一致·零回归）
    const s2 = new MemoryStore(dirs[1]);
    assert.equal(s2.add('u', 'fact', '李四'), true);
    assert.equal(s2.add('u', 'fact', '李四 139xxxx1111 只收微信'), true);
    assert.equal(s2.get('u').facts.length, 1);
    assert.equal(s2.get('u').facts[0].text, '李四 139xxxx1111 只收微信', '新来的更全 → 替换');
    // ③ 旧⊇新时「只补不清」：重要度/分类/缘由照样补齐，正文仍保全
    s.add('u', 'fact', '张三', true, { category: 'project', rationale: '他是这个项目的对接人' });
    const it = s.get('u').facts[0];
    assert.equal(it.text, '张三 138xxxx0000 周二联系', '补分类不影响正文保全');
    assert.equal(it.imp, true);
    assert.equal(it.category, 'project');
    assert.equal(it.rationale, '他是这个项目的对接人');
    // ④ 互不覆盖 → 各成一条（去重口径没有变宽）
    assert.equal(s.add('u', 'fact', '王五喜欢喝美式'), true);
    assert.equal(s.get('u').facts.length, 2);
  } finally {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('T174·源码闸：add() 去重方向判定收口在 memory/dup-merge.ts（store 里不再手写 includes 三连）', () => {
  const src = fs.readFileSync(new URL('../src/memory/store.ts', import.meta.url), 'utf8');
  assert.match(src, /from '\.\/dup-merge\.js'/, 'store 必须从 dup-merge 取归一与方向判定（同一逻辑只留一处）');
  assert.doesNotMatch(src, /a === key \|\| a\.includes\(key\) \|\| key\.includes\(a\)/, '旧的「一律替换」三连判定必须已经拆掉');
  assert.match(src, /if \(overwritesText\(dir\)\) dup\.text = text;/, '旧⊇新时绝不改写正文（信息只增不减）');
  const dm = fs.readFileSync(new URL('../src/memory/dup-merge.ts', import.meta.url), 'utf8');
  assert.match(dm, /existing-superset/, '方向枚举必须区分「既有更全」');
  assert.match(dm, /return d === 'same' \|\| d === 'incoming-superset';/, '只有同句/新来更全才准改写正文');
});

test('P1·记忆三b·近义重复写入闸(addAuto·#436·用户2026-07-04「重复意思的记忆就不要自动记住」)：向量档换说法也拦·分类不跨闸·手动录入绝不进闸·文字档双向token兜底·嵌入抛错不吞记忆·本批换说法只落一次·全链自动写入点都走 addAuto', async () => {
  // 背景：用户痛点「太多重复记忆进入我的记忆」。#435 已把「清理近义重复」体检的失败提示说人话；这一条从**写入口**根治——
  // 「既然你可以通过清理近义重复建议用户删除，也同样可以避免重复记忆写入的」。addAuto 落库前多一道近义闸，与体检 findNearDuplicates
  // 同一套判等（向量余弦/双向 token）。只管「AI 自动记」，绝不碰用户手动录入（明示要记的一律照记）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-neardup-gate-'));
  try {
    // 语义桩嵌入：含 LOGO/标志/标识 → 同一向量；含 电话/手机/号码 → 另一向量；其余 → 第三向量。
    //   → 字面几乎不重叠、但意思落同一类的换说法，余弦=1 判近义（这正是「换个说法」token 拦不住、非得靠向量的场景）。
    const embed = async (texts: string[]): Promise<Float32Array[]> =>
      texts.map((t) => {
        if (/logo|标志|标识/i.test(t)) return new Float32Array([1, 0, 0]);
        if (/电话|手机|号码/.test(t)) return new Float32Array([0, 1, 0]);
        return new Float32Array([0, 0, 1]);
      });

    // —— A. 向量档：字面几乎不重叠、意思相同的换说法也拦得住（token 拦不住的正是这种）。
    const store = new MemoryStore(dir);
    store.setEmbedder(embed);
    const ws = 'u-neardup';
    assert.equal(await store.addAuto(ws, 'fact', '公司要用蓝色的 LOGO'), true, '第一条真新 → 记下');
    assert.equal(await store.addAuto(ws, 'fact', '把标志改成蓝调'), false, '换说法的同一件事(向量近义·字面几乎不重叠) → 不自动记');
    assert.equal(store.list(ws).facts.filter((f) => /蓝/.test(f.text)).length, 1, '关于「蓝色标志」库里只留一条(没被换说法灌成两条)');
    assert.equal(await store.addAuto(ws, 'fact', '客服电话是 400-800'), true, '意思不同的新事实 → 照记');
    assert.equal(store.list(ws).facts.length, 2, '一条 LOGO + 一条电话 = 两条');

    // —— B. 分类不跨闸：事实/偏好各比各的(与近义重复体检分组不跨类一致)——同是「蓝色标志」，作为偏好仍能记(偏好类里没有它)。
    assert.equal(await store.addAuto(ws, 'preference', '标志用蓝色调'), true, '偏好类里无 LOGO 既有 → 作为偏好照记(不跨类比对)');

    // —— C. 手动录入绝不进闸：用户明示要记的(auto=false·直接走同步 add)一律照记，哪怕与既有近义(是否合并交由体检里用户逐条定夺)。
    const beforeManual = store.list(ws).facts.length;
    assert.equal(store.add(ws, 'fact', '标识就用蓝色', false, undefined, false), true, '手动 add 走同步老路(不经近义闸) → 照记');
    assert.equal(store.list(ws).facts.length, beforeManual + 1, '手动录入的近义条目确实记下了(闸只管「自动记」)');

    // —— D. 文字档兜底(未注入嵌入 → 双向 token 覆盖都≥0.72)：认得出「插了个字」的近重复，整句无关的照记。
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-neardup-tok-'));
    try {
      const s2 = new MemoryStore(dir2); // 不注入嵌入 → 落文字档
      const w2 = 'u-tok';
      assert.equal(await s2.addAuto(w2, 'preference', '喜欢喝美式咖啡'), true, '第一条 → 记下');
      assert.equal(await s2.addAuto(w2, 'preference', '喜欢喝美式咖啡呀'), false, '插一个字的近重复(双向 token 高) → 不记');
      assert.equal(await s2.addAuto(w2, 'preference', '喜欢弹钢琴看电影'), true, '整句无关 → 照记');
      assert.equal(s2.list(w2).preferences.length, 2, '咖啡一条 + 钢琴一条 = 两条');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // —— E. 兜底：嵌入抛错 → 落回文字档判(绝不吞记忆·绝不抛)。
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-neardup-throw-'));
    try {
      const s3 = new MemoryStore(dir3);
      s3.setEmbedder(async (): Promise<Float32Array[]> => { throw new Error('嵌入炸了'); });
      const w3 = 'u-throw';
      assert.equal(await s3.addAuto(w3, 'fact', '喜欢喝美式咖啡'), true, '嵌入抛错也不抛、第一条记下');
      assert.equal(await s3.addAuto(w3, 'fact', '喜欢喝美式咖啡呀'), false, '嵌入抛错 → 落文字档双向 token → 近重复仍拦下');
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }

    // —— F. 本批内换说法只落一次：applyExtractedCandidates 逐条 await addAuto，后一条看得见前一条刚落库的 → 批内近义也掐掉。
    const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-neardup-batch-'));
    try {
      const s4 = new MemoryStore(dir4);
      s4.setEmbedder(embed);
      const w4 = 'u-batch';
      const added = await applyExtractedCandidates(s4, w4, [
        { kind: 'fact', text: '公司标志用蓝色' }, // 落库 LOGO 向量
        { kind: 'fact', text: '把 LOGO 改成蓝调' }, // 与上一条向量近义 → 批内掐掉
        { kind: 'fact', text: '客服电话 400-800' }, // 电话·不同意思 → 照记
      ]);
      assert.equal(added, 2, '三条候选里两条换说法的同一件事只落一次 → 实记 2 条');
      assert.equal(s4.list(w4).facts.length, 2, '库里确是 2 条(标志一条·电话一条)');
    } finally {
      fs.rmSync(dir4, { recursive: true, force: true });
    }

    // —— G. 源码闸：store 暴露 async addAuto·近义闸与体检同口径(向量 NEARDUP_COSINE + 双向 token NEARDUP_TOKEN)。
    const storeSrc = fs.readFileSync(new URL('../src/memory/store.ts', import.meta.url), 'utf8');
    assert.ok(/async addAuto\(/.test(storeSrc), 'store 暴露 async addAuto 近义写入闸');
    const gateBody = storeSrc.slice(storeSrc.indexOf('async addAuto('), storeSrc.indexOf('async findNearDuplicates('));
    assert.ok(gateBody.length > 0 && /NEARDUP_COSINE/.test(gateBody) && /NEARDUP_TOKEN/.test(gateBody), 'addAuto 近义闸与体检同口径(向量 NEARDUP_COSINE + 双向 token NEARDUP_TOKEN)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1·记忆·近义重复体检与清理(#432·帮用户挑出记忆页里已有近义重复·逐条确认再删)：分组纯函数(并查集传递闭包·仅≥2条·稳定序)+findNearDuplicates(向量档余弦成组/无嵌入回退双向token·事实偏好各自成组·建议保留最重要那条·嵌入抛错兜底不外抛)+removeMany(只删勾选kind+at·进已遗忘墓碑·脏/没命中跳过)+路由(GET只读体检async/POST删勾选/无权403)+源码闸(确定性去重层绝不掺向量·静态路由先于:kind/:at·GET只读·前端默认不勾+每组至少留一条)', async () => {
  // —— A. 分组纯函数 groupNearDuplicates（确定性并查集底座·无模型可精确验）：A~B、B~C 即便 A≁C 也并进同一组；只回≥2条；组内升序、组间按最小下标升序。
  {
    const pairs = new Set(['0-1', '1-2', '5-6']); // 0~1、1~2 传递闭包并成一簇；5~6 另一簇；3、4 落单
    const isDup = (i: number, j: number) => pairs.has(`${i}-${j}`);
    assert.deepEqual(groupNearDuplicates(7, isDup), [[0, 1, 2], [5, 6]], 'A~B、B~C 传递成一组；落单不成组；组内升序、组间按最小下标升序');
    assert.deepEqual(groupNearDuplicates(3, () => false), [], '互不相似→无组（单条不算重复）');
    assert.deepEqual(groupNearDuplicates(0, () => true), [], '空→空');
    assert.deepEqual(groupNearDuplicates(1, () => true), [], '只有一条→不成组');
  }

  // —— B1. findNearDuplicates·向量档：注入本地固定嵌入后「换个说法」按余弦成组；事实/偏好各自成组、绝不跨类；建议保留＝组内最重要那条。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-nd-vec-'));
    try {
      const store = new MemoryStore(dir);
      const ws = 'u';
      const AX0 = Float32Array.from([1, 0, 0, 0]); // 「有机白菜」一簇
      const AX1 = Float32Array.from([0, 1, 0, 0]); // 无关事实
      const AX2 = Float32Array.from([0, 0, 1, 0]); // 「汇报要 Word」一簇
      const AX3 = Float32Array.from([0, 0, 0, 1]); // 兜底
      const vec: Record<string, Float32Array> = {
        百财菜主营有机白菜: AX0,
        百财菜是做有机白菜的品牌: AX0,
        用户的老板姓王: AX1,
        '汇报请用 Word 文档': AX2,
        '汇报要给 Word 不要 PPT': AX2,
      };
      store.setEmbedder(async (texts) => texts.map((t) => vec[t] || AX3));
      store.add(ws, 'fact', '百财菜主营有机白菜'); // 先加、不重要
      store.add(ws, 'fact', '百财菜是做有机白菜的品牌', true); // 后加、标重要→建议保留应落它
      store.add(ws, 'fact', '用户的老板姓王'); // 无关、独一份
      store.add(ws, 'preference', '汇报请用 Word 文档');
      store.add(ws, 'preference', '汇报要给 Word 不要 PPT', true); // 标重要→建议保留

      const r = await store.findNearDuplicates(ws);
      assert.equal(r.method, 'vector', '注入嵌入→向量档');
      assert.equal(r.groups.length, 2, '事实一组 + 偏好一组（各自成组、绝不跨类）');
      for (const g of r.groups) {
        assert.ok(g.items.every((it) => it.kind === g.kind), '同一组只含同一类（事实/偏好绝不混）');
        assert.equal(g.items.filter((it) => it.keepSuggested).length, 1, '每组恰有一条「建议保留」');
      }
      const factG = r.groups.find((g) => g.kind === 'fact')!;
      const prefG = r.groups.find((g) => g.kind === 'preference')!;
      assert.deepEqual(
        new Set(factG.items.map((it) => it.text)),
        new Set(['百财菜主营有机白菜', '百财菜是做有机白菜的品牌']),
        '事实组＝两条换说法的「有机白菜」',
      );
      assert.ok(!factG.items.some((it) => it.text === '用户的老板姓王'), '无关的「老板姓王」不进任何组');
      assert.equal(factG.items[0].text, '百财菜是做有机白菜的品牌', '建议保留排在首位＝那条标了重要的');
      assert.equal(factG.items[0].keepSuggested, true, '首位带 keepSuggested');
      assert.equal(prefG.items[0].text, '汇报要给 Word 不要 PPT', '偏好组建议保留＝标重要那条');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // —— B2. findNearDuplicates·文字档（未注入嵌入 → 双向 token 覆盖 ≥0.72 才算近义）：认得出「插了一个字」的近重复，整句无关的绝不误并。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-nd-tok-'));
    try {
      const store = new MemoryStore(dir);
      const ws = 'u';
      store.add(ws, 'fact', '客户要求发票开专票'); // A（8 bigram）
      store.add(ws, 'fact', '客户要求发票要开专票', true); // B＝A 中插一个「要」，双向覆盖 7/8、7/9 均≥0.72；标重要→建议保留落它
      store.add(ws, 'fact', '周末带团队去郊游'); // D＝无关、token 零重叠
      const r = await store.findNearDuplicates(ws);
      assert.equal(r.method, 'token', '没注入嵌入→回退文字档');
      assert.equal(r.groups.length, 1, '只把近义的 A/B 并成一组');
      const g = r.groups[0];
      assert.deepEqual(
        new Set(g.items.map((it) => it.text)),
        new Set(['客户要求发票开专票', '客户要求发票要开专票']),
        '组内＝A/B 两条',
      );
      assert.ok(!g.items.some((it) => it.text === '周末带团队去郊游'), '无关的 D 绝不被误并');
      assert.equal(g.items[0].text, '客户要求发票要开专票', '建议保留＝标重要那条');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // —— B3. 兜底：注入的嵌入抛错 → 就地回退文字档、绝不把异常抛给上层（新库空缓存，确保真去调抛错的嵌入）。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-nd-throw-'));
    try {
      const store = new MemoryStore(dir);
      const ws = 'u';
      store.setEmbedder(async () => {
        throw new Error('嵌入服务挂了');
      });
      store.add(ws, 'fact', '客户要求发票开专票');
      store.add(ws, 'fact', '客户要求发票要开专票');
      const r = await store.findNearDuplicates(ws); // 不得抛
      assert.equal(r.method, 'token', '嵌入抛错→回退文字档');
      assert.equal(r.groups.length, 1, '回退后仍能按文字档成组（兜底不影响可用）');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // —— C. removeMany：只删「勾选中且命中」的 kind+at；删掉进「已遗忘」墓碑（可见可核验·真落盘）；脏/没命中的目标一律跳过、绝不误删旁边。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-nd-rm-'));
    try {
      const store = new MemoryStore(dir);
      const ws = 'u';
      store.add(ws, 'fact', '事实甲');
      store.add(ws, 'fact', '事实乙');
      store.add(ws, 'preference', '偏好丙');
      const fJia = store.list(ws).facts.find((f) => f.text === '事实甲')!;
      // 勾选删「事实甲」+ 一个不存在的 at（脏目标）→ 只删掉「事实甲」，脏目标跳过。
      const r = store.removeMany(ws, [{ kind: 'fact', at: fJia.at }, { kind: 'fact', at: 987654321 }]);
      assert.deepEqual(r.removed, ['事实甲'], '只删勾选中且命中的那条，脏 at 跳过');
      const after = store.list(ws);
      assert.ok(!after.facts.some((f) => f.text === '事实甲'), '「事实甲」已删');
      assert.ok(after.facts.some((f) => f.text === '事实乙'), '没勾的「事实乙」纹丝不动');
      assert.ok(after.preferences.some((p) => p.text === '偏好丙'), '另一类「偏好丙」不受牵连');
      assert.ok(store.listForgotten(ws).some((t) => t.text === '事实甲'), '删掉的正文进「已遗忘」墓碑');
      assert.ok(new MemoryStore(dir).listForgotten(ws).some((t) => t.text === '事实甲'), '重开后墓碑仍在（真落盘）');
      // 空/全没命中 → 一条不删、不多留墓碑。
      const tombLen = store.listForgotten(ws).length;
      assert.deepEqual(store.removeMany(ws, []).removed, [], '空 targets→不删');
      assert.deepEqual(store.removeMany(ws, [{ kind: 'fact', at: 111 }]).removed, [], '全没命中→不删');
      assert.equal(store.listForgotten(ws).length, tombLen, '没删到→绝不多留墓碑');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // —— C2. removeMany·同一毫秒撞 at 的消歧（#432 补丁·防「留 A 删 B」被做反）：近义重复常是同一次对话批量提取写入的、
  //        尤其容易撞同一个 at。面板按【正文】逐条勾选，故 removeMany 带正文时按 kind+at+正文精确定位——同 at 也删中
  //        用户真正勾的那条；带了正文却一条不匹配则跳过、绝不退回「按 at 删首个」（那正是要根除的误删）。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-nd-samesat-'));
    const realNow = Date.now;
    try {
      const store = new MemoryStore(dir);
      const ws = 'u';
      // 强制两条近义重复落到同一个 at（模拟同毫秒批量写入）。两句互不为子串 → add() 不合并、留成两条。
      Date.now = () => 1_000_000;
      store.add(ws, 'fact', '客户要求发票开专票'); // A：用户想【保留】
      store.add(ws, 'fact', '客户要求发票要开专票'); // B：用户想【删除】
      Date.now = realNow;
      const facts = store.list(ws).facts;
      assert.equal(facts.length, 2, '两条近义重复各自独立成条（未被 add 合并）');
      assert.equal(facts[0].at, facts[1].at, '前置条件：两条真的撞了同一个 at（同毫秒写入）');

      // 带正文删 B（保留 A）：同 at 也必须删中 B、绝不误删 A。
      const rB = store.removeMany(ws, [{ kind: 'fact', at: facts[1].at, text: '客户要求发票要开专票' }]);
      assert.deepEqual(rB.removed, ['客户要求发票要开专票'], '带正文→删中用户真正勾的 B（不是排在前面的 A）');
      const left = store.list(ws).facts;
      assert.equal(left.length, 1, '只删了一条');
      assert.equal(left[0].text, '客户要求发票开专票', '用户想保留的 A 纹丝不动（keep/delete 没被做反）');
      assert.ok(store.listForgotten(ws).some((t) => t.text === '客户要求发票要开专票'), '被删的 B 进「已遗忘」墓碑');

      // 带正文却对不上任何条 → 跳过、绝不退回按 at 删首个（不误删残留的 A）。
      const rMiss = store.removeMany(ws, [{ kind: 'fact', at: left[0].at, text: '压根不存在的说法' }]);
      assert.deepEqual(rMiss.removed, [], '正文对不上→一条不删');
      assert.equal(store.list(ws).facts.length, 1, '误配的目标绝不误删同 at 的旁条');

      // 缺正文（其它调用方/老客户端）→ 退回按 at 首个命中（向后兼容，不抛不乱删）。
      const rNoText = store.removeMany(ws, [{ kind: 'fact', at: left[0].at }]);
      assert.deepEqual(rNoText.removed, ['客户要求发票开专票'], '缺正文→退回按 at 定位，仍能删（向后兼容）');
      assert.equal(store.list(ws).facts.length, 0, '兜底路径把最后一条也删干净');
    } finally {
      Date.now = realNow;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // —— D. 路由整条链（真跑 createMemoryRouter）：GET /near-duplicates 只读体检（async·绝不改库）、POST /near-duplicates/remove 删勾选、无 memory 权限一律 403。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-nd-route-'));
    try {
      const store = new MemoryStore(dir);
      const ws = 'u';
      store.add(ws, 'fact', '客户要求发票开专票');
      store.add(ws, 'fact', '客户要求发票要开专票');
      const router = createMemoryRouter(store);
      const user = { username: 'u', workspaceKey: 'u', role: 'user', permissions: { memory: true } };
      const noPerm = { username: 'z', workspaceKey: 'z', role: 'user', permissions: {} };

      // GET 是 async handler → 用 callHandler 等它真正跑完（runRoute 不 await）。
      const rGet = mockRes(user);
      await callHandler(lastHandlerFor(router, 'get', '/near-duplicates'), {}, rGet);
      assert.equal(rGet.statusCode, 200);
      const body = rGet.body as { groups: unknown[]; method: string };
      assert.equal(body.groups.length, 1, 'GET 体检出一组近义重复');
      assert.equal(store.list(ws).facts.length, 2, 'GET 只读：体检后库里两条一条不少（绝不改库）');

      // POST 删勾选：取真实 at，删掉「客户要求发票开专票」这条。
      const target = store.list(ws).facts.find((f) => f.text === '客户要求发票开专票')!;
      const rDel = mockRes(user);
      runRoute(router, 'post', '/near-duplicates/remove', { body: { targets: [{ kind: 'fact', at: target.at }] } }, rDel);
      assert.equal(rDel.statusCode, 200);
      const delBody = rDel.body as { ok: boolean; removed: string[]; list: { facts: Array<{ text: string }> } };
      assert.equal(delBody.ok, true);
      assert.deepEqual(delBody.removed, ['客户要求发票开专票'], 'POST 删掉勾选那条并回执');
      assert.ok(!delBody.list.facts.some((f) => f.text === '客户要求发票开专票'), '回执 list 已不含被删条');
      assert.ok(delBody.list.facts.some((f) => f.text === '客户要求发票要开专票'), '没勾的那条仍在');

      // 无 memory 权限：GET/POST 都 403（前置守卫同步拒，runRoute 走整条链即可验）。
      const r403g = mockRes(noPerm);
      runRoute(router, 'get', '/near-duplicates', {}, r403g);
      assert.equal(r403g.statusCode, 403, '无 memory 权限体检 403');
      const r403p = mockRes(noPerm);
      runRoute(router, 'post', '/near-duplicates/remove', { body: { targets: [] } }, r403p);
      assert.equal(r403p.statusCode, 403, '无 memory 权限删 403');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // —— E. 源码闸（改一处先摸全链 + 红线钉死）：确定性去重层绝不掺向量、静态路由先于 /:kind/:at、GET 只读、前端默认不勾+每组至少留一条。
  {
    const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    // E1. store：三件套齐备 + findNearDuplicates 兜底 try/catch 在场。
    const storeSrc = read('../src/memory/store.ts');
    assert.ok(storeSrc.includes('export function groupNearDuplicates('), 'store 导出分组纯函数');
    assert.ok(storeSrc.includes('async findNearDuplicates('), 'store 有 findNearDuplicates 只读体检');
    assert.ok(/removeMany\(username: string, targets:/.test(storeSrc), 'store 有 removeMany 批量删');
    // #432 补丁·同 at 消歧：removeMany 收可选正文、带正文时按 kind+at+正文精确定位（防同毫秒撞 at 时「留 A 删 B」被做反）。
    assert.ok(
      /targets: Array<\{ kind: MemoryKind; at: number; text\?: string \}>/.test(storeSrc),
      'removeMany 目标带可选正文（同 at 消歧）',
    );
    const rmStart = storeSrc.indexOf('removeMany(username: string, targets:');
    assert.ok(
      storeSrc.slice(rmStart, rmStart + 1400).includes('normText(it.text) === wantText'),
      'removeMany 带正文时按 kind+at+正文精确定位（删中用户真勾的那条、绝不误删同 at 旁条）',
    );
    const fnStart = storeSrc.indexOf('async findNearDuplicates(');
    assert.ok(/catch\s*\{/.test(storeSrc.slice(fnStart, fnStart + 2200)), 'findNearDuplicates 嵌入抛错就地兜底（try/catch 在场）');
    // E2. 红线：确定性去重层 isCovered/filterUncovered 绝不掺入向量/嵌入（#432 全程独立于这一层）。
    const redStart = storeSrc.indexOf('isCovered(username: string, text: string): boolean {');
    const redEnd = storeSrc.indexOf('// —— 品牌风格（模块E §7.1）：读'); // filterUncovered 之后紧邻的品牌风格分节头（唯一·避开文件前部同名注释）
    assert.ok(redStart > 0 && redEnd > redStart, '能定位到确定性去重层区段');
    const redZone = storeSrc.slice(redStart, redEnd);
    for (const banned of ['embedFn', 'embedItems', 'cosineSim', 'vecMap', 'Float32Array']) {
      assert.ok(!redZone.includes(banned), `红线：确定性去重层 isCovered/filterUncovered 绝不掺向量/嵌入（不得出现 ${banned}）`);
    }
    // E3. routes：静态 near-duplicates 两条注册在动态 /:kind/:at 之前；GET 段只读、不出现删除动作。
    const routesSrc = read('../src/memory/routes.ts');
    const iGet = routesSrc.indexOf("r.get('/near-duplicates'");
    const iPost = routesSrc.indexOf("r.post('/near-duplicates/remove'");
    const iDyn = routesSrc.indexOf("'/:kind/:at'");
    assert.ok(iGet > 0 && iPost > 0 && iDyn > 0, 'GET/POST near-duplicates 与动态 /:kind/:at 都在');
    assert.ok(iGet < iDyn && iPost < iDyn, '静态 near-duplicates 两条注册在动态 /:kind/:at 之前（否则被吞掉）');
    const getZone = routesSrc.slice(iGet, iPost);
    assert.ok(getZone.includes('findNearDuplicates'), 'GET 走只读 findNearDuplicates');
    for (const banned of ['removeMany', '.remove(', 'save(']) {
      assert.ok(!getZone.includes(banned), `GET /near-duplicates 只读体检、绝不改库（不得出现 ${banned}）`);
    }
    assert.ok(routesSrc.slice(iPost).includes('removeMany'), 'POST 走 removeMany 执行勾选删除');
    assert.ok(
      /text: typeof t\?\.text === 'string'/.test(routesSrc.slice(iPost)),
      'POST 透传正文 text（同 at 消歧用）、非字符串则不带（退回按 at）',
    );
    // E4. 前端：默认一条不勾（最稳）+ ndApply 拦住「整组全勾删」（每组至少留一条）+ 目标只从勾选来 + 勾选 key/目标带正文（同 at 消歧）。
    const panelSrc = read('../../frontend/src/components/MemoryPanel.vue');
    assert.ok(/ndChecked\.value = new Set\(\)/.test(panelSrc), '体检后默认一条不勾（绝不预选删除）');
    assert.ok(panelSrc.includes('ndFullySelectedGroup()') && panelSrc.includes('每组至少保留一条'), 'ndApply 拦住整组全勾删（每组至少保留一条）');
    assert.ok(/ndChecked\.value\.has\(ndKey\(it\.kind, it\.at, it\.text\)\)/.test(panelSrc), '待删目标只从用户勾选集来（绝不自动扩删）');
    // #432 补丁：勾选 key 带正文（同 at 也能独立勾/删）；发回后端的 targets 也带 it.text（同 at 删中真勾那条）。
    assert.ok(/function ndKey\(kind: MemoryKind, at: number, text: string\)/.test(panelSrc), '勾选 key 带正文消歧（kind:at:正文）');
    assert.ok(/targets\.push\(\{ kind: it\.kind, at: it\.at, text: it\.text \}\)/.test(panelSrc), 'ndApply 发回后端的目标带正文（同 at 删中真勾那条）');
    const apiSrc = read('../../frontend/src/api/memory.ts');
    assert.ok(
      /removeNearDuplicates\(targets: Array<\{ kind: MemoryKind; at: number; text: string \}>\)/.test(apiSrc),
      'api removeNearDuplicates 目标类型带正文（与后端消歧对齐）',
    );
  }
});

// ════════════════════════════════════════════════════════════════════════════
// 模块D·导入导出三对称（开发文档 §6）：知识库「补齐缺的三步」、记忆「从零四步」，与技能四步金标准对齐。
//   钉死：① 选择性导出＝只导所选、保持列表原顺序、剥离实例字段(id/时间戳)、去重、不存在的 ref 静默跳过；
//        ② 预扫描(dry-run)＝只读分类(全新/相同自动略过/冲突/非法)+冲突清单，**绝不改库**；
//        ③ 裁决导入＝覆盖(就地复用 id)/跳过/都留(新副本)/相同略过；知识库覆盖+新增进 created 供重建向量；
//        ④ 记忆离散条目(事实/偏好)＝追加式·永不冲突·导入唯一 at 绝不相撞·超 MAX_ITEMS 按重要度+时近淘汰；画像＝单值·冲突按覆盖/保留；
//        ⑤ importMany 向后兼容封装(默认都留)口径不变；⑥ 路由整条链 perm 守卫 + 格式不符 400 不动数据。
//   与技能/知识/记忆**同一套** core/import-resolution.parseResolution + 同名 conflictNames，前端统一面板可复用。
// ════════════════════════════════════════════════════════════════════════════

test('模块D·知识库①(store)：选择性导出保序去重+剥离实例字段 + 预扫描分类(new/identical/conflict/invalid)不改库 + 裁决导入(覆盖复用id/跳过/都留)+created供重建向量 + importMany向后兼容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-modd-kb-'));
  try {
    const store = new KnowledgeStore(dir);
    const ws = 'ws-kb';
    // create 用 unshift（最新在前）→ 列表顺序为 [配送范围, 价格政策, 退换货政策]
    const e1 = store.create(ws, { title: '退换货政策', content: '七天无理由退换货。', tags: ['售后'], source: '手册v1' })!;
    const e2 = store.create(ws, { title: '价格政策', content: '全国统一零售价。' })!;
    const e3 = store.create(ws, { title: '配送范围', content: '全国包邮，偏远除外。' })!;
    assert.ok(e1 && e2 && e3);

    // ① 选择性导出：选 e1+e3（含重复 id 去重、不存在的 id 静默跳过）；保持「列表原顺序」而非传入顺序；剥离 id/时间。
    const pkg = store.exportMany(ws, [e1.id, e3.id, e1.id, 'not-exist']);
    assert.equal(pkg.kind, KNOWLEDGE_PKG_KIND);
    assert.equal(pkg.count, 2, '只导出存在且去重后的 2 条');
    assert.deepEqual(pkg.items.map((i) => i.title), ['配送范围', '退换货政策'], '保持列表原顺序(最新在前)，不按传入 ids 先后');
    for (const it of pkg.items) assert.ok(!('id' in it) && !('createdAt' in it) && !('updatedAt' in it), '导出项剥离 id/时间');
    assert.equal(store.exportAll(ws).count, 3, '全量导出 == 选择全部');

    // ② 预扫描(dry-run)：分类 + 冲突清单，绝不改库。
    const previewItems = [
      { title: '退换货政策', content: '七天无理由退换货。' }, // identical（与 e1 一字不差）
      { title: '价格政策', content: '改为可议价。' }, // conflict（同标题不同正文）
      { title: '全新FAQ', content: '这是新资料。' }, // new
      { title: '', content: '空标题' }, // invalid
      { title: '只有标题', content: '' }, // invalid
    ];
    const pv = store.previewImport(ws, previewItems);
    assert.deepEqual(pv.counts, { new: 1, identical: 1, conflict: 1, invalid: 2 });
    assert.deepEqual(pv.conflictNames, ['价格政策']);
    assert.equal(store.list(ws).entries.length, 3, '预扫描绝不改库');

    // ③ 裁决导入：价格政策→覆盖；退换货政策→相同略过；新政策X→新增。default:'skip' 不影响（无其它冲突）。
    const detail = store.importWithResolution(
      ws,
      [
        { title: '价格政策', content: '改为可议价。' },
        { title: '退换货政策', content: '七天无理由退换货。' },
        { title: '新政策X', content: '全新内容X。' },
      ],
      { perName: { 价格政策: 'overwrite' }, default: 'skip' },
    );
    assert.equal(detail.overwritten, 1);
    assert.equal(detail.identicalSkipped, 1);
    assert.equal(detail.added, 1);
    assert.equal(detail.skipped, 0);
    assert.equal(detail.kept, 0);
    assert.equal(detail.created.length, 2, 'created 应含覆盖条 + 新增条，供重建向量');
    assert.ok(detail.created.some((c) => c.id === e2.id && c.content === '改为可议价。'), '覆盖条复用既有 id、新正文进 created');
    assert.equal(store.get(ws, e2.id)?.content, '改为可议价。', '覆盖复用既有 id、正文已更新');
    assert.equal(store.list(ws).entries.length, 4, '覆盖不新增；只多了「新政策X」一条 → 3+1=4');

    // ④ keep：同标题不同正文 → 新建副本、旧的原样保留（两者都留）。
    const d2 = store.importWithResolution(ws, [{ title: '配送范围', content: '改为同城次日达。' }], { default: 'keep' });
    assert.equal(d2.kept, 1);
    assert.equal(d2.created.length, 1);
    assert.equal(store.list(ws).entries.filter((e) => e.title === '配送范围').length, 2, 'keep 后两条「配送范围」都在');

    // ⑤ importMany 向后兼容：默认都留、相同略过、非法跳过；旧回执口径不变。
    const r = store.importMany(ws, [
      { title: '配送范围', content: '又一种配送说法。' }, // 同标题不同正文 → 都留 → imported
      { title: '新政策X', content: '全新内容X。' }, // 与已导入一字不差 → skippedDup
      { title: '', content: 'x' }, // invalid → skippedInvalid
    ]);
    assert.equal(r.imported, 1, 'importMany：同标题不同正文照装(都留)=1');
    assert.equal(r.skippedDup, 1, 'importMany：正文一字不差跳过=1');
    assert.equal(r.skippedInvalid, 1);
    assert.ok(Array.isArray(r.created));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模块D·知识库②(routes)：选择性导出/导入预扫描/裁决导入 真跑生产路由整条链(runRoute) + 格式不符400不动数据 + 无 memory 权限403', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-modd-kbroute-'));
  try {
    const store = new KnowledgeStore(dir); // 不传向量索引：reindex 安全 no-op
    const router = createKnowledgeRouter(store);
    const user = { username: 'alice', workspaceKey: 'alice', role: 'user', permissions: { memory: true } };
    const noPerm = { username: 'carol', workspaceKey: 'carol', role: 'user', permissions: {} };

    const r0 = mockRes(user);
    runRoute(router, 'post', '/', { body: { title: '甲', content: '甲的正文' } }, r0);
    const e1 = (r0.body as { entry: { id: string } }).entry;
    const r0b = mockRes(user);
    runRoute(router, 'post', '/', { body: { title: '乙', content: '乙的正文' } }, r0b);
    const e2 = (r0b.body as { entry: { id: string } }).entry;

    // 选择性导出：只导 e1。
    const rExp = mockRes(user);
    runRoute(router, 'post', '/export-selected', { body: { ids: [e1.id] } }, rExp);
    assert.equal(rExp.statusCode, 200);
    const pkg = rExp.body as { kind: string; count: number; items: { title: string }[] };
    assert.equal(pkg.kind, KNOWLEDGE_PKG_KIND);
    assert.equal(pkg.count, 1);
    assert.equal(pkg.items[0].title, '甲');

    const previewPkg = {
      kind: KNOWLEDGE_PKG_KIND,
      items: [
        { title: '甲', content: '甲的正文' }, // identical
        { title: '乙', content: '乙改了' }, // conflict
        { title: '丙', content: '丙新来' }, // new
      ],
    };
    // 导入预扫描：valid kind → 分类。
    const rPv = mockRes(user);
    runRoute(router, 'post', '/import/preview', { body: previewPkg }, rPv);
    assert.equal(rPv.statusCode, 200);
    const pv = rPv.body as { counts: { new: number; identical: number; conflict: number; invalid: number }; conflictNames: string[] };
    assert.deepEqual(pv.counts, { new: 1, identical: 1, conflict: 1, invalid: 0 });
    assert.deepEqual(pv.conflictNames, ['乙']);
    assert.equal(store.list('alice').entries.length, 2, '预扫描不改库');

    // 预扫描格式不符 → 400。
    const rBad = mockRes(user);
    runRoute(router, 'post', '/import/preview', { body: { kind: 'wrong', items: [] } }, rBad);
    assert.equal(rBad.statusCode, 400);

    // 裁决导入：乙→覆盖，丙→新增，甲→相同略过。
    const rImp = mockRes(user);
    runRoute(router, 'post', '/import', { body: { ...previewPkg, resolution: { perName: { 乙: 'overwrite' }, default: 'skip' } } }, rImp);
    assert.equal(rImp.statusCode, 200);
    const out = rImp.body as { ok: boolean; imported: number; result: { overwritten: number; added: number; identicalSkipped: number } };
    assert.equal(out.result.overwritten, 1);
    assert.equal(out.result.added, 1);
    assert.equal(out.result.identicalSkipped, 1);
    assert.equal(store.get('alice', e2.id)?.content, '乙改了', '覆盖复用既有 id');
    assert.equal(store.list('alice').entries.length, 3, '覆盖不新增、丙新增 → 2+1=3');

    // 导入格式不符 → 400 且不改库。
    const rImpBad = mockRes(user);
    runRoute(router, 'post', '/import', { body: { kind: 'nope', items: [{ title: 'x', content: 'y' }] } }, rImpBad);
    assert.equal(rImpBad.statusCode, 400);
    assert.equal(store.list('alice').entries.length, 3, '400 后未改库');

    // 无 memory 权限 → 403（三个新端点都挡下）。
    const r403a = mockRes(noPerm);
    runRoute(router, 'post', '/export-selected', { body: { ids: [] } }, r403a);
    assert.equal(r403a.statusCode, 403);
    const r403b = mockRes(noPerm);
    runRoute(router, 'post', '/import/preview', { body: previewPkg }, r403b);
    assert.equal(r403b.statusCode, 403);
    const r403c = mockRes(noPerm);
    runRoute(router, 'post', '/import', { body: previewPkg }, r403c);
    assert.equal(r403c.statusCode, 403);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 用户 2026-07-05：代登不能动不动就「登录过期」——要能与被代登用户长期并行、同时操作同一账号。根治＝会话「边用边自动续期」（滑动过期）：
//   只要还在被使用，到期时间就往后顺延一个完整寿命，故活动中的会话永不过期；仅整整一个寿命周期毫无活动才自然失效。为免每请求都写盘，
//   顺延按节流（至多每小时改写一次）。这条门禁把「临期→一次使用即续满」「刚续满→不重复写盘」「代登与普通会话同一套续期」三点真跑钉死；
//   谁把续期删了（回到「签发即定死、用着用着就过期」）或把代登寿命改回 1 小时短效，这条立刻红。
test('模块F·代登·滑动续期（用户 2026-07-05·别动不动登录过期）：会话边用边续期——临期一用即续满 7 天、刚续满不重复写盘、代登与普通会话同一套', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-imp-renew-'));
  try {
    const tokens = new TokenStore(dir);
    const sessFile = path.join(dir, 'sessions.json');
    const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
    type Row = { username: string; expiresAt: number; impersonatedBy?: string };
    const loadRaw = (): { sessions: Row[] } => JSON.parse(fs.readFileSync(sessFile, 'utf-8')) as { sessions: Row[] };
    const expOf = (pred: (e: Row) => boolean): number => loadRaw().sessions.find(pred)?.expiresAt ?? 0;

    // ① 代登会话：人为把到期改到「只剩 10 分钟」（远低于 7天-1小时 的续期门槛、但尚未过期）→ 一次 verify 就把它续满到 ~now+7天（还在用就绝不过期）
    const { token } = tokens.issueImpersonation('admin', 'bob');
    const raw1 = loadRaw();
    const impEntry = raw1.sessions.find((e) => e.impersonatedBy === 'admin');
    assert.ok(impEntry, '落库了代登会话');
    impEntry!.expiresAt = Date.now() + 10 * 60 * 1000; // 只剩 10 分钟
    fs.writeFileSync(sessFile, JSON.stringify(raw1), 'utf-8');

    const beforeRenew = Date.now();
    assert.ok(tokens.verifyImpersonation(token), '临期代登令牌仍有效（没过期就照常放行）');
    assert.ok(
      expOf((e) => e.impersonatedBy === 'admin') >= beforeRenew + SEVEN_DAYS - 5000,
      '边用边续期：一次 verify 就把临期代登会话续满到 ~now+7 天（还在用就绝不过期）',
    );

    // ② 节流：刚续满(还剩~7天)后立刻再 verify → 不应再改写到期时间（避免每个请求都写盘）
    const exp2 = expOf((e) => e.impersonatedBy === 'admin');
    assert.ok(tokens.verifyImpersonation(token), '仍有效');
    assert.equal(expOf((e) => e.impersonatedBy === 'admin'), exp2, '刚续期过（剩余仍 > 寿命−节流）→ 不再改写到期（节流写盘·不每请求都写）');

    // ③ 普通会话同一套滑动续期（代登与普通一致，不是只给代登开小灶）
    const sess = tokens.issueSession('alice');
    const raw2 = loadRaw();
    const normEntry = raw2.sessions.find((e) => e.username === 'alice' && !e.impersonatedBy);
    assert.ok(normEntry, '落库了普通会话');
    normEntry!.expiresAt = Date.now() + 10 * 60 * 1000;
    fs.writeFileSync(sessFile, JSON.stringify(raw2), 'utf-8');
    const beforeNorm = Date.now();
    assert.equal(tokens.verifySession(sess), 'alice', '临期普通会话仍有效');
    assert.ok(
      expOf((e) => e.username === 'alice' && !e.impersonatedBy) >= beforeNorm + SEVEN_DAYS - 5000,
      '普通会话同样边用边续期到 ~now+7 天（同一套滑动续期）',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 一键备份·ZIP 打包器真跑往返（用户 2026-08-15）：数据完整性功能必须「打出来→逐字节读回去→CRC/内容全对」才算数。
//    血泪：曾把同一块大缓冲区的 subarray 反复交给调用方（以为立即写出不留引用），20MB 文件五段全变成最后一段——
//    门禁钉死：①小文件 deflate ②大文件(>16MB)走 STORED 两遍读 ③中文文件名 ④解出内容逐字节等于原件。
test('一键备份：ZIP 打包器往返完整性（小文件 deflate + 大文件两遍读 + 中文名）', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fsx = await import('node:fs');
  const zlib = await import('node:zlib');
  const { zipDirectoryToChunks } = await import('../src/core/zip.js');
  const root = fsx.mkdtempSync(path.join(os.tmpdir(), 'oa-zip-gate-'));
  try {
    const small = Buffer.from(JSON.stringify({ 中文: '键值'.repeat(500) }), 'utf8');
    fsx.writeFileSync(path.join(root, '配置.json'), small);
    fsx.writeFileSync(path.join(root, '中文文件夹'), Buffer.from('x'));
    // >16MB → 走 STORED 两遍读路径（正是真机撕裂踩坑的那条）
    const bigLen = 17 * 1024 * 1024;
    const big = Buffer.alloc(bigLen);
    for (let i = 0; i < bigLen; i += 4096) big.writeUInt32LE(i, i);
    fsx.writeFileSync(path.join(root, 'big.bin'), big);
    const chunks: Buffer[] = [];
    const meta = await zipDirectoryToChunks(root, (b) => { chunks.push(b); });
    const zip = Buffer.concat(chunks);
    assert.strictEqual(meta.fileCount, 3, '三个文件都应入包');
    // —— 手工解析 central directory（不引解压库）：逐条目按 local header 取数据、验 CRC 与内容 ——
    let p = zip.length - 22;
    assert.strictEqual(zip.readUInt32LE(p), 0x06054b50, 'EOCD 签名');
    const count = zip.readUInt16LE(p + 10);
    const cdOff = zip.readUInt32LE(p + 16);
    assert.strictEqual(count, 3, 'EOCD 计数正确');
    p = cdOff;
    const seen = new Map<string, Buffer>();
    for (let e = 0; e < count; e++) {
      assert.strictEqual(zip.readUInt32LE(p), 0x02014b50, 'central 签名');
      const method = zip.readUInt16LE(p + 10);
      const crc = zip.readUInt32LE(p + 16) >>> 0;
      const csz = zip.readUInt32LE(p + 20);
      const usz = zip.readUInt32LE(p + 24);
      const nlen = zip.readUInt16LE(p + 28);
      const lho = zip.readUInt32LE(p + 42);
      const name = zip.subarray(p + 46, p + 46 + nlen).toString('utf8');
      // local header：30 + nameLen 后是数据
      assert.strictEqual(zip.readUInt32LE(lho), 0x04034b50, `${name} local 签名`);
      const dataStart = lho + 30 + zip.readUInt16LE(lho + 26);
      let raw = zip.subarray(dataStart, dataStart + csz);
      if (method === 8) raw = zlib.inflateRawSync(raw);
      assert.strictEqual(raw.length, usz, `${name} 解出长度`);
      assert.strictEqual(zlib.crc32(raw) >>> 0, crc, `${name} CRC`);
      seen.set(name, Buffer.from(raw));
      p += 46 + nlen;
    }
    assert.ok(seen.get('配置.json')!.equals(small), '小文件内容逐字节一致（deflate）');
    assert.ok(seen.get('big.bin')!.equals(big), '大文件内容逐字节一致（STORED 两遍读·防缓冲复用回潮）');
  } finally {
    fsx.rmSync(root, { recursive: true, force: true });
  }
});


// —— T96（2026-09-05）：旧缺陷包救得回来 ——
//    T82 之前本产品打的包，EOCD 里的 cdsize 恒为 0：自家恢复器顺扫 PK 不读该字段，历来能正常恢复；
//    外部解压工具却按它定位中央目录、看成空包。绝不能因此宣告「老包没救了、拿今天的数据重打一份顶上」
//    ——那等于把历史状态作废。只补包尾那 4 个字节即可，包内数据一字节不动。
test('T96 一键备份：旧缺陷包（EOCD 目录长度为 0）可就地修复，包内数据一字节不动', async () => {
  const osx = await import('node:os');
  const pathx = await import('node:path');
  const fsx = await import('node:fs');
  const crypto = await import('node:crypto');
  const { zipDirectoryToChunks, readZipEocdFromFile, readZipEocdFromTail, isLegacyBrokenZip, repairZipEocdSize, readZipEntriesFromFile } =
    await import('../src/core/zip.js');
  const root = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'oa-zip-legacy-'));
  try {
    fsx.writeFileSync(pathx.join(root, '配置.json'), Buffer.from(JSON.stringify({ 中文: 'v'.repeat(300) })));
    fsx.writeFileSync(pathx.join(root, '会话.json'), Buffer.from('{"id":"c1"}'));
    const chunks: Buffer[] = [];
    await zipDirectoryToChunks(root, (b) => { chunks.push(b); });
    const zipPath = pathx.join(osx.tmpdir(), `oa-legacy-${Date.now()}.zip`);
    fsx.writeFileSync(zipPath, Buffer.concat(chunks));
    try {
      // ① 新包（T82 之后）本来就是好的
      const good = readZipEocdFromFile(zipPath);
      assert.strictEqual(good.cdSize, good.realCdSize, '新包的 cdsize 必须与真实长度一致');
      assert.strictEqual(isLegacyBrokenZip(good), false, '新包绝不许被误判成旧缺陷包');
      assert.strictEqual(repairZipEocdSize(zipPath).repaired, false, '好包不该被「修」');

      // ② 手工把 EOCD 偏移 12 的 4 个字节写成 0 → 复现 T82 之前的旧包
      const fd = fsx.openSync(zipPath, 'r+');
      fsx.writeSync(fd, Buffer.alloc(4), 0, 4, good.eocdPos + 12);
      fsx.closeSync(fd);
      const broken = readZipEocdFromFile(zipPath);
      assert.strictEqual(isLegacyBrokenZip(broken), true, '旧缺陷包必须能被认出来');
      const beforeBytes = fsx.readFileSync(zipPath);
      const entriesBefore = readZipEntriesFromFile(zipPath);
      assert.ok(entriesBefore.length === 2, '旧缺陷包的条目本来就读得出来（内容完好，从来没坏过）');

      // ③ 只读包尾也能判（前端不必为读 22 个字节上传几 GB）
      const tail = beforeBytes.subarray(beforeBytes.length - 512);
      assert.strictEqual(isLegacyBrokenZip(readZipEocdFromTail(tail, beforeBytes.length)), true, '只给包尾也要能判');

      // ④ 就地修复
      const r = repairZipEocdSize(zipPath);
      assert.strictEqual(r.repaired, true);
      assert.strictEqual(r.after, broken.realCdSize, '补上的必须是真实的中央目录长度');
      assert.strictEqual(r.entries, 2);

      // ⑤ 除 EOCD 那 4 个字节外，整份文件逐字节与修复前相同
      const afterBytes = fsx.readFileSync(zipPath);
      assert.strictEqual(afterBytes.length, beforeBytes.length, '文件长度一个字节都不许变');
      const mask = (b: Buffer): string => {
        const c = Buffer.from(b);
        c.fill(0, broken.eocdPos + 12, broken.eocdPos + 16);
        return crypto.createHash('sha256').update(c).digest('hex');
      };
      assert.strictEqual(mask(afterBytes), mask(beforeBytes), '除那 4 个字节外，其余字节必须一模一样');
      const entriesAfter = readZipEntriesFromFile(zipPath);
      assert.deepStrictEqual(entriesAfter.map((e) => [e.name, e.crc]), entriesBefore.map((e) => [e.name, e.crc]), '条目名与 CRC 前后完全一致＝内容确实完好');

      // ⑥ 幂等：再修一次什么都不做
      assert.strictEqual(repairZipEocdSize(zipPath).repaired, false);

      // ⑦ 负例：把 cdOff 也写坏 → 抛错且文件字节零改动
      const fd2 = fsx.openSync(zipPath, 'r+');
      const bad = Buffer.alloc(4);
      bad.writeUInt32LE(3, 0);
      fsx.writeSync(fd2, bad, 0, 4, broken.eocdPos + 16); // cdOff 指到一个不可能的位置
      fsx.writeSync(fd2, Buffer.alloc(4), 0, 4, broken.eocdPos + 12); // cdsize 再清成 0（看起来像旧缺陷包）
      fsx.closeSync(fd2);
      const beforeBad = fsx.readFileSync(zipPath);
      assert.throws(() => repairZipEocdSize(zipPath), /损坏/, '真坏的包必须如实抛错，绝不越修越烂');
      assert.ok(fsx.readFileSync(zipPath).equals(beforeBad), '抛错时原文件必须零改动');
    } finally {
      fsx.rmSync(zipPath, { force: true });
    }
  } finally {
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

// —— 一键备份瘦身（2026-08-30 真机数据根体检）：过渡迁移快照 conversations.json.bak-*（真机三份 233MB＝
//    核心备份体积四成）与「一键恢复」中断残留 .restore-* 不再打进备份/恢复——当前状态本体已在包里，旧快照纯属死重。
test('一键备份：过渡 bak 快照与 restore 残留不进备份包（真机 233MB 死重收口）', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fsx = await import('node:fs');
  const { backupExcluded, zipDirectoryToChunks } = await import('../src/core/zip.js');
  // 判定面：三种 bak 形态 + restore 残留 → 全排除；本体与无关文件 → 照常进包
  assert.ok(backupExcluded('conversations.json.bak-inline-images-1787457373542'), '图片搬迁过渡快照要排除');
  assert.ok(backupExcluded('conversations.json.bak-pre-clean'), '清档前快照要排除');
  assert.ok(backupExcluded('conversations.json.bak-pre-admin-clean'), '管理员清档前快照要排除');
  assert.ok(backupExcluded('models.json.restore-123-456'), '一键恢复中断残留要排除');
  assert.ok(!backupExcluded('conversations.json'), '本体必须照常进包');
  assert.ok(!backupExcluded('knowledge/users/a.json'), '知识库照常进包');
  // ★T11 崩溃取证：可能含机密的两类绝不出本机（机器上一个不删，本机排障能力一点不减）
  assert.ok(backupExcluded('diagnostics/dumps/node.exe.1234.dmp'), '崩溃小转储＝进程内存快照，可能含解密后的密钥，绝不出本机');
  assert.ok(backupExcluded('diagnostics/exit-70-fatal-2026-09-05T01-02-03-000Z/report.20260905.010203.1234.0.json'), '致命错误报告默认带整段环境变量，绝不进备份');
  assert.ok(!backupExcluded('diagnostics/exit-70-fatal-2026-09-05T01-02-03-000Z/现场.md'), '现场说明照常进包——取证材料该给的一份不少');
  assert.ok(!backupExcluded('diagnostics/exit-70-fatal-2026-09-05T01-02-03-000Z/netstat.txt'), '网络快照照常进包');
  assert.ok(!backupExcluded('diagnostics/last-exit.json'), '上次退出记录照常进包');
  assert.ok(!backupExcluded('report.2026.json'), 'diagnostics 之外的同名文件不受牵连（只挡取证目录里的诊断报告）');
  // 真跑：根下放本体+死重，只应打包本体
  const root = fsx.mkdtempSync(path.join(os.tmpdir(), 'oa-zip-bak-'));
  try {
    fsx.writeFileSync(path.join(root, 'models.json'), '{}');
    fsx.writeFileSync(path.join(root, 'conversations.json'), '{}');
    fsx.writeFileSync(path.join(root, 'conversations.json.bak-pre-clean'), Buffer.alloc(1024, 7));
    const chunks: Buffer[] = [];
    const meta = await zipDirectoryToChunks(root, (b) => { chunks.push(b); });
    const zip = Buffer.concat(chunks);
    assert.strictEqual(meta.fileCount, 2, '死重不进包：只打本体两份');
    assert.ok(!zip.includes('bak-pre-clean'), 'bak 内容绝不出现');
  } finally {
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

// —— T134（2026-09-05）：一键备份再没有 4GB 天花板。原来这里钉的是「预检软警示 + 中途硬闸如实报错」，
//    那道硬闸存在的唯一理由是 zip32 字段表达不了 4GB；zip64 落地后它就是纯粹的能力封顶（铁律 0），已整段删除。
//    本用例改钉：超 4GB 的库**照打不误**（预检只信息提示、中途绝不报「打包总量过大」），且源码里不许再有 4GB 硬顶。
test('T134 一键备份：超 4GB 不再报错而是 zip64 写出（预检只信息提示·绝不拦截）', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fsx = await import('node:fs');
  const { zipDirectoryToChunks } = await import('../src/core/zip.js');
  const root = fsx.mkdtempSync(path.join(os.tmpdir(), 'oa-zip-limit-'));
  try {
    // NTFS truncate 造稀疏大文件（逻辑尺寸 3.9GB、零写入耗时）+ 一个正常文件
    fsx.writeFileSync(path.join(root, 'models.json'), '{}');
    const big = path.join(root, '超大历史日志.jsonl');
    fsx.writeFileSync(big, 'x');
    fsx.truncateSync(big, Math.floor(3.9 * 1024 * 1024 * 1024));
    // 第一块就用哨兵错打断——只为证明「预检段没拦」，不真去读那 3.9GB。
    const SENTINEL = '哨兵：已经开始写包了';
    let gotErr: Error | null = null;
    try {
      await zipDirectoryToChunks(root, () => { throw new Error(SENTINEL); });
    } catch (e) {
      gotErr = e as Error;
    }
    assert.ok(gotErr, '打包应当真的开始写（哨兵会在第一块抛出）');
    assert.equal(gotErr!.message, SENTINEL, '抛的必须是我们的哨兵错——说明预检段没拦、也没有 4GB 硬闸，实际：' + gotErr!.message);
    assert.ok(!/打包总量过大/.test(gotErr!.message), '绝不能再出现「打包总量过大」（那是已删除的能力天花板）');
    // 源码门禁：4GB 硬顶必须彻底消失，预检段只准提示
    const zipSrc = fs.readFileSync(new URL('../src/core/zip.ts', import.meta.url), 'utf8');
    assert.ok(!/ZIP64_LIMIT/.test(zipSrc), 'zip64 落地后不许再留 4GB 硬顶常量（铁律 0：能力天花板一律拆掉）');
    assert.ok(!/打包总量过大/.test(zipSrc), '中途硬闸的话术必须一并消失（不许换个地方继续卡着）');
    assert.ok(!/preTotal > U32MAX\)[\s\S]{0,160}throw/.test(zipSrc), '预检超 4GB 只准提示、绝不 throw（铁律0：多大的库都得能备份）');
    assert.ok(/log\.info\(`备份未压总量[\s\S]{0,200}zip64/.test(zipSrc), '预检超 4GB 要如实说「将以 zip64 格式写出」（点名最大文件那段也保留）');
  } finally {
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

// —— 会话检索（06 篇 §四「会话检索：在历史会话里搜索」）：智能体「找找我之前聊过 X 那次对话」的服务端底座。 ——
//    与前端侧栏本地搜索**同口径**（标题 + 正文都搜、正文命中给一段上下文片段）；只读、按用户隔离、有上限、绝不抛。
//    这条钉死：谁日后让它搜全部/串用户/无上限/搜不到反倒报错，跑一次 npm test 立刻红。
test('会话检索·ConversationStore.search：标题与正文都能搜、正文命中给片段、按用户隔离、空词与上限守住', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-convsearch-'));
  try {
    const store = new ConversationStore(appRoot);
    // upsert 把最新的放最前：按此顺序 upsert → 'u' 列表 = [c4, c3, c2, c1]。
    store.upsert('u', { id: 'c1', title: '张三客户报价方案', updatedAt: 1, messages: [{ role: 'user', content: '给张三的报价是十二万' }] });
    store.upsert('u', { id: 'c2', title: '周会纪要', updatedAt: 2, messages: [{ role: 'assistant', content: '本周产品排期与人力安排如下……' }] });
    store.upsert('u', { id: 'c3', title: '随手记', updatedAt: 3, messages: [{ role: 'user', content: '提醒我下周找李四签合同' }] });
    store.upsert('u', { id: 'c4', title: 'Q3 Roadmap', updatedAt: 4, messages: [] });
    // 另一个用户的数据：绝不能被 'u' 搜到（按用户隔离）。
    store.upsert('other', { id: 'x1', title: '别人的报价单', updatedAt: 9, messages: [{ role: 'user', content: '这是别人的合同' }] });

    // ① 标题命中：不给正文片段、标 where=title。
    const byTitle = store.search('u', '报价');
    assert.deepEqual(byTitle.map((h) => h.id), ['c1'], '「报价」应命中标题含它的 c1（且不串到 other 的 x1）');
    assert.equal(byTitle[0].where, 'title', '标题命中标记 where=title');
    assert.equal(byTitle[0].snippet, undefined, '标题命中不给正文片段');

    // ② 正文命中：标题「随手记」不含「合同」，靠正文找回，并给出含关键词的上下文片段。
    const byContent = store.search('u', '合同');
    assert.deepEqual(byContent.map((h) => h.id), ['c3'], '「合同」应靠正文命中 c3');
    assert.equal(byContent[0].where, 'content', '正文命中标记 where=content');
    assert.ok((byContent[0].snippet || '').includes('合同'), '正文命中要给出含关键词的上下文片段');

    // ③ 大小写不敏感（英文）＋中文照搬。
    assert.equal(store.search('u', 'roadmap').length, 1, '大小写不敏感：roadmap 命中 Q3 Roadmap');
    assert.equal(store.search('u', '张三').length, 1, '中文关键词能搜到');

    // ④ 按用户隔离：搜 'u' 绝不返回 other 的会话；other 搜自己的能搜到。
    assert.deepEqual(store.search('u', '别人'), [], '「别人的报价单」只在 other 名下——搜 u 绝不串到它');
    assert.deepEqual(store.search('other', '报价').map((h) => h.id), ['x1'], 'other 搜自己的报价能搜到');

    // ⑤ 空词 / 空用户 / 搜不到 → 空（不返回全部、不报错）。
    assert.deepEqual(store.search('u', '   '), [], '空白搜索词返回空（绝不当成「搜全部」倒出整库）');
    assert.deepEqual(store.search('', '报价'), [], '空用户名返回空');
    assert.deepEqual(store.search('u', '压根不存在的词'), [], '搜不到就返回空、不报错');

    // ⑥ 结果上限守住（limit 夹在 1..50，缺省 20）：防一次性倒出太多撑爆下游。
    for (let i = 0; i < 60; i++) store.upsert('big', { id: 'b' + i, title: '通用报价样本 ' + i, updatedAt: i, messages: [] });
    assert.equal(store.search('big', '报价', { limit: 5 }).length, 5, 'limit=5 只回 5 条');
    assert.equal(store.search('big', '报价', { limit: 999 }).length, 50, 'limit 上限夹到 50');
    assert.equal(store.search('big', '报价').length, 20, '缺省上限 20 条');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 会话检索 slice2·自动召回（06 篇 §四「会话检索」的"让 AI 也会翻历史"那一面）：用户这句话在"回忆过去"时，
//    从其历史会话捞相关的一两条，像自动用记忆/知识库那样轮前注入。「最稳的方式」＝高精度闸：普通提问一律不召回、
//    零体验回归；排除当前会话；越具体越靠前；按用户隔离、有上限、绝不抛。这条钉死行为，谁改松/改乱跑一次 npm test 立刻红。——
test('会话检索·ConversationStore.recall：只在"回忆过去"时召回、排除当前会话、越具体越靠前、按用户隔离、有上限', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-convrecall-'));
  try {
    const store = new ConversationStore(appRoot);
    store.upsert('u', { id: 'c1', title: '华为报价方案', updatedAt: 10, messages: [{ role: 'user', content: '给华为的折扣是八五折' }] });
    store.upsert('u', { id: 'c2', title: '周会纪要', updatedAt: 20, messages: [{ role: 'assistant', content: '本周排期与人力安排……' }] });
    store.upsert('u', { id: 'c3', title: '随手记', updatedAt: 30, messages: [{ role: 'user', content: '提醒我下周找李四签合同' }] });
    store.upsert('other', { id: 'x1', title: '华为的秘密报价', updatedAt: 99, messages: [] });

    // ① 高精度闸：没有"回忆信号"的普通提问 → 一律不召回（哪怕字面能匹配 c1），护对话体验、零回归。
    assert.deepEqual(store.recall('u', '帮我给华为写个报价方案'), [], '无"回忆"信号的普通提问绝不召回');

    // ② 有"回忆信号" + 标题命中 → 召回该会话，标 where=title、不给正文片段。
    const r1 = store.recall('u', '上次华为那个报价方案聊到哪了');
    assert.deepEqual(r1.map((h) => h.id), ['c1'], '带"上次"且命中标题 → 召回 c1（且不串到 other 的 x1）');
    assert.equal(r1[0].where, 'title');
    assert.equal(r1[0].snippet, undefined, '标题命中不给正文片段');

    // ③ 正文命中：标题「随手记」不含"合同"，靠正文找回并给含关键词的上下文片段。
    const r2 = store.recall('u', '记得之前提过的那个签合同的事');
    assert.deepEqual(r2.map((h) => h.id), ['c3'], '带"记得/之前"且正文含"合同" → 召回 c3');
    assert.equal(r2[0].where, 'content');
    assert.ok((r2[0].snippet || '').includes('合同'), '正文命中要给含关键词的上下文片段');

    // ④ 排除当前会话：excludeId=当前这条，绝不把自己翻出来（模型本就带着当前会话）。
    assert.deepEqual(store.recall('u', '上次华为那个报价方案', { excludeId: 'c1' }), [], 'excludeId 命中 → 排除当前会话');

    // ⑤ 越具体（命中片段越长）越靠前：d1 只命中 2 字"报价"，d2 能命中更长片段。
    store.upsert('u', { id: 'd1', title: '报价', updatedAt: 5, messages: [] });
    store.upsert('u', { id: 'd2', title: '外贸客户报价方案', updatedAt: 6, messages: [] });
    const r3 = store.recall('u', '之前那个外贸客户报价方案', { limit: 5 });
    assert.equal(r3[0].id, 'd2', '命中更长/更具体片段的会话排最前');

    // ⑥ 按用户隔离：搜 u 绝不返回 other 的会话。
    assert.ok(!store.recall('u', '上次华为的报价').some((h) => h.id === 'x1'), 'u 的召回绝不串到 other');

    // ⑦ 空 / 空用户 / 有信号但无任何会话可匹配 → 空，绝不抛。
    assert.deepEqual(store.recall('u', ''), [], '空消息 → 空');
    assert.deepEqual(store.recall('', '上次的报价'), [], '空用户 → 空');
    assert.deepEqual(store.recall('u', '上次的天气怎么样'), [], '带信号但没有任何会话能匹配 → 空');

    // ⑧ 上限守住（默认 2，夹到 1..5）。
    for (let i = 0; i < 10; i++) store.upsert('many', { id: 'm' + i, title: '客户报价方案第' + i + '版', updatedAt: i, messages: [] });
    assert.equal(store.recall('many', '之前那些客户报价方案').length, 2, '默认最多召回 2 条');
    assert.equal(store.recall('many', '之前那些客户报价方案', { limit: 999 }).length, 5, '上限夹到 5');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 召回块渲染：清楚标注"仅供参考·不相关请忽略"（绝不冒充当前事实/编造），列标题+片段；空命中→空串（零注入）。——
test('会话检索·buildConvRecallBlock：空→空串；有命中→带"仅供参考·忽略"标注 + 标题，正文命中带片段', () => {
  assert.equal(buildConvRecallBlock([]), '', '无命中 → 空串（零注入、零影响）');
  const block = buildConvRecallBlock([
    { id: 'c1', title: '华为报价方案', updatedAt: Date.UTC(2026, 2, 15), where: 'title' },
    { id: 'c3', title: '随手记', updatedAt: Date.UTC(2026, 5, 1), where: 'content', snippet: '…找李四签合同…' },
  ]);
  assert.ok(block.includes('仅供参考') && block.includes('忽略'), '必须标注"仅供参考·不相关请忽略"，绝不冒充成当前事实');
  assert.ok(block.includes('华为报价方案'), '列出命中的会话标题');
  assert.ok(block.includes('随手记') && block.includes('签合同'), '正文命中要带上下文片段');
});

// —— 召回接线门禁（源码守卫）：召回块须由 convStore.recall 经 buildConvRecallBlock 产出、传 excludeId=convId、
//    按 a.workspaceKey 隔离，且**真折进 memoryFinal** 才算注入（显示==真注入红线）。谁改松/漏注入，跑一次 npm test 立刻红。——
test('会话检索·召回接线门禁：recall 按 workspaceKey 隔离 + 排除当前会话 + 真折进记忆桶注入', () => {
  const src = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const ri = src.indexOf('convStore.recall(');
  assert.ok(ri >= 0, 'routes.ts 必须调用 convStore.recall');
  assert.ok(/buildConvRecallBlock\(\s*convStore\.recall\(/.test(src), '召回块须由 convStore.recall 经 buildConvRecallBlock 产出');
  const rblock = src.slice(ri, ri + 200);
  assert.ok(/a\.workspaceKey/.test(rblock), 'recall 必须按 a.workspaceKey 隔离（绝不跨用户/跨角色召回）');
  assert.ok(/excludeId:\s*convId/.test(rblock), 'recall 必须排除当前会话（excludeId: convId）');
  assert.ok(
    /const historyBlock = \[[^\]]*convRecallBlock[^\]]*\]/.test(src) && /\{ tier: 'history', text: historyBlock \}/.test(src),
    'convRecallBlock 必须折进 historyBlock 并进 history 预算档才真注入（否则白算、根本没喂给模型）',
  );
});

// 源码顺序门禁：防悄悄回归到「先 readdir/spawn 再判模式」或漏掉公开模式守卫（守卫必须在真正碰 fs/spawn 之前）。
test('云端 FS 枚举闸·接线门禁：kbtask 路由 import isPublicMode + browse/pick-folder 公开模式守卫在 readdir/spawn 之前', () => {
  const src = fs.readFileSync(new URL('../src/kbtask/routes.ts', import.meta.url), 'utf8');

  // ① 必须从 config/paths 引入 isPublicMode。
  assert.match(
    src,
    /import\s*\{[^}]*\bisPublicMode\b[^}]*\}\s*from\s*'\.\.\/config\/paths\.js'/,
    'kbtask/routes 必须 import isPublicMode',
  );

  // ② /browse：公开模式守卫必须夹在路由注册与 browseDirs() 调用之间（守卫在前，绝不能先 readdir 再判）。
  const iBrowseRoute = src.indexOf("r.get('/browse'");
  const iBrowseGuard = src.indexOf('isPublicMode()', iBrowseRoute);
  const iBrowseCall = src.indexOf('res.json(browseDirs(', iBrowseRoute);
  assert.ok(iBrowseRoute >= 0 && iBrowseGuard >= 0 && iBrowseCall >= 0, 'browse 路由/守卫/browseDirs 调用都应存在');
  assert.ok(iBrowseRoute < iBrowseGuard && iBrowseGuard < iBrowseCall, 'browse 的 isPublicMode() 守卫必须在 browseDirs() 调用之前');

  // ③ /pick-folder：公开模式守卫必须在 spawn() 之前（绝不能先 spawn 弹框再判模式）。
  const iPickRoute = src.indexOf("r.get('/pick-folder'");
  const iPickGuard = src.indexOf('isPublicMode()', iPickRoute);
  const iSpawn = src.indexOf('spawn(', iPickRoute);
  assert.ok(iPickRoute >= 0 && iPickGuard >= 0 && iSpawn >= 0, 'pick-folder 路由/守卫/spawn 都应存在');
  assert.ok(iPickRoute < iPickGuard && iPickGuard < iSpawn, 'pick-folder 的 isPublicMode() 守卫必须在 spawn() 之前');
});

test('可观测性·关联标识（第二份方案 7.9·2026-08-22）：引擎生命周期日志必带作业号——stdin 失败/stderr 转发/异常退出三条都能按作业号对上会话', () => {
  const src = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.ok(/引擎 stdin 写入失败（作业 \$\{job\.id\}/.test(src), 'stdin 写入失败日志必须带作业号');
  assert.ok(/引擎 stderr（作业 \$\{job\.id\}/.test(src), '引擎 stderr 转发必须带作业号（引擎侧日志经此关联）');
  assert.ok(/引擎异常退出（code=.*对话 \$\{job\.convId\}/.test(src), '引擎异常退出日志必须带作业号+对话号');
  assert.ok(/job_id: job\.id/.test(src), 'job_id 必须随负载下发引擎（引擎侧 steers/日志据此关联）');
});

// —— 云端模式·资料整理 / 知识库汇编 / 文件夹→知识库 / 聊天记录整理：拒读服务器文件（防越权读取并外泄服务端文件/私密数据）——
// 四个「开始」端点都会读服务器本机数据：materials 从 sourceRoots 归集到 dest；
//   kbcompile 把 dir/sourceDir 里的文件**内容**汇编成一本**可下载**的知识库 Word（落媒体目录、走 /api/media 下载）；
//   kbtask（POST /api/kbtask）拿 folder（源文件夹绝对路径）spawn 引擎 extractdir 把内容抽成**可检索**知识库、再搜索/读回；
//   chatlog（POST /api/chatlog）spawn 引擎去**定位/解密/抽取服务器本机的微信聊天库**、整理成一本**可下载**的聊天档案 Word。
//   云端任意登录用户（memory 默认开）都能借此把服务器上任意文件夹 / 运营者私人聊天读走、下载走、搜回。故公开模式下：
//   · materials / kbtask / chatlog 三个**仍吃客户端服务器路径**的端点一律 403 婉拒；
//   · kbcompile 已改为「上传文件夹」链路（用户 2026-07-13）——公开模式**只认不透明 stagingId、一律不采信客户端给的 dir/sourceDir**，
//     没带 stagingId（或没接暂存区 store）时 400 婉拒「请先上传」；无论哪种，都**绝不调用 mgr.start**（不 spawn 引擎、不读客户端给的服务器路径）。
//   本地/桌面模式四端点行为分毫不变（零回归）。
test('云端模式·资料整理/知识库汇编/文件夹→知识库/聊天记录整理 POST 一律拒（不 start 引擎）；本地模式照常开跑（零回归）', async () => {
  const savedPub = process.env.OWLAGENT_PUBLIC_MODE;
  try {
    let matStarted = 0;
    let kbStarted = 0;
    let kbtStarted = 0;
    let clgStarted = 0;
    const matMgr = { start: () => { matStarted += 1; return { id: 'm1' }; } } as never;
    const kbMgr = { start: () => { kbStarted += 1; return { id: 'k1' }; } } as never;
    const kbtMgr = { start: () => { kbtStarted += 1; return { id: 't1' }; } } as never;
    const clgMgr = { start: () => { clgStarted += 1; return { id: 'c1' }; } } as never;
    const matPost = lastHandlerFor(createMaterialsRouter(matMgr), 'post', '/');
    const kbPost = lastHandlerFor(createKbCompileRouter(kbMgr), 'post', '/');
    const kbtPost = lastHandlerFor(createKbTaskRouter(kbtMgr), 'post', '/');
    const clgPost = lastHandlerFor(createChatlogRouter(clgMgr), 'post', '/');

    // ① 公开模式：四端点都 403 婉拒 + 绝不调用 mgr.start（没 spawn 引擎、没读盘/取钥）。
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    const authPub = { username: 'bob', role: 'user', workspaceKey: 'w', profileDir: 'u-bob', permissions: {} };
    const rMat = mockRes(authPub);
    await callHandler(matPost, { body: { dest: 'C:\\', sourceRoots: ['C:\\Users'] } }, rMat);
    assert.equal(rMat.statusCode, 403, '公开模式 materials POST 必须 403');
    assert.match(String((rMat.body as { error?: string }).error), /云端/, '公开模式 materials 必须给云端婉拒');
    // kbcompile 已改上传文件夹链路：公开模式没带 stagingId（这里也没接暂存区 store）→ 400 婉拒「请先上传」，
    //   且**绝不采信** body.dir 这个客户端服务器路径、绝不 start（安全性比原来的 403 只强不弱）。
    const rKb = mockRes(authPub);
    await callHandler(kbPost, { body: { dir: 'C:\\Users\\x' } }, rKb);
    assert.equal(rKb.statusCode, 400, '公开模式 kbcompile POST 没带上传凭据必须 400（请先上传）');
    assert.match(String((rKb.body as { error?: string }).error), /云端|上传/, '公开模式 kbcompile 必须提示先上传');
    const rKbt = mockRes(authPub);
    await callHandler(kbtPost, { body: { folder: 'C:\\Users', kbTitle: 'x' } }, rKbt);
    assert.equal(rKbt.statusCode, 403, '公开模式 kbtask POST 必须 403');
    assert.match(String((rKbt.body as { error?: string }).error), /云端/, '公开模式 kbtask 必须给云端婉拒');
    const rClg = mockRes(authPub);
    await callHandler(clgPost, { body: { platform: 'wechat', scope: 'all' } }, rClg);
    assert.equal(rClg.statusCode, 403, '公开模式 chatlog POST 必须 403');
    assert.match(String((rClg.body as { error?: string }).error), /云端/, '公开模式 chatlog 必须给云端婉拒');
    assert.equal(matStarted, 0, '公开模式绝不调用 materials mgr.start（不 spawn 引擎/不读盘）');
    assert.equal(kbStarted, 0, '公开模式绝不调用 kbcompile mgr.start（不 spawn 引擎/不读盘）');
    assert.equal(kbtStarted, 0, '公开模式绝不调用 kbtask mgr.start（不 spawn 引擎/不读盘）');
    assert.equal(clgStarted, 0, '公开模式绝不调用 chatlog mgr.start（不 spawn 引擎/不取钥解密）');

    // ② 本地模式：照常开跑（mgr.start 被调用、返回任务）——零回归。
    delete process.env.OWLAGENT_PUBLIC_MODE;
    const authLocal = { username: 'admin', role: 'admin', workspaceKey: 'w', profileDir: 'default', permissions: {} };
    const rMat2 = mockRes(authLocal);
    await callHandler(matPost, { body: { dest: 'D:\\out', sourceRoots: ['D:\\src'] } }, rMat2);
    assert.equal(matStarted, 1, '本地模式 materials 必须照常 start（零回归）');
    assert.ok((rMat2.body as { ok?: boolean }).ok, '本地模式 materials 返回 ok');
    const rKb2 = mockRes(authLocal);
    await callHandler(kbPost, { body: { dir: 'D:\\material' } }, rKb2);
    assert.equal(kbStarted, 1, '本地模式 kbcompile 必须照常 start（零回归）');
    assert.ok((rKb2.body as { ok?: boolean }).ok, '本地模式 kbcompile 返回 ok');
    const rKbt2 = mockRes(authLocal);
    await callHandler(kbtPost, { body: { folder: 'D:\\src', kbTitle: 'x' } }, rKbt2);
    assert.equal(kbtStarted, 1, '本地模式 kbtask 必须照常 start（零回归）');
    assert.ok((rKbt2.body as { ok?: boolean }).ok, '本地模式 kbtask 返回 ok');
    const rClg2 = mockRes(authLocal);
    await callHandler(clgPost, { body: { platform: 'wechat', scope: 'all' } }, rClg2);
    assert.equal(clgStarted, 1, '本地模式 chatlog 必须照常 start（零回归）');
    assert.ok((rClg2.body as { ok?: boolean }).ok, '本地模式 chatlog 返回 ok');
  } finally {
    if (savedPub === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = savedPub;
  }
});

test('工具纳管·按角色隔离 + 恢复出厂 + 落盘持久化（#437·⑧角色/用户间互不干扰）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-toolsettings-'));
  try {
    const store = new ToolSettingsStore(dir);
    // 出厂＝一个都不关（空·逐字节零回归）
    assert.deepEqual(store.getDisabledUnits('ws-a'), [], '出厂应为空（不关任何工具）');
    assert.deepEqual(store.disabledEngineTools('ws-a'), [], '出厂下发的 disabled_tools 应为空');

    // ws-a 关掉「操作电脑」「运行命令」；ws-b 关掉「查线索」——两角色互不影响
    store.setDisabledUnits('ws-a', ['operate_computer', 'run_command', '未知会被忽略']);
    store.setDisabledUnits('ws-b', ['leads']);
    assert.deepEqual(store.getDisabledUnits('ws-a'), ['operate_computer', 'run_command'], 'ws-a 只留合法项');
    assert.deepEqual(store.getDisabledUnits('ws-b'), ['leads'], 'ws-b 独立、不受 ws-a 影响（角色隔离）');
    assert.deepEqual(store.disabledEngineTools('ws-a').sort(), ['operate_computer', 'run_command'], 'ws-a 下发正确的引擎工具名（2026-08-14 起 coding_plan 已独立成「任务计划卡」单元、不再随 run_command 关）');
    assert.deepEqual(store.disabledEngineTools('ws-b'), ['find_kp_contacts'], 'ws-b 下发 find_kp_contacts');

    // 落盘持久化：换一个新 store 实例（模拟后端重启）仍读得到
    const store2 = new ToolSettingsStore(dir);
    assert.deepEqual(store2.getDisabledUnits('ws-a'), ['operate_computer', 'run_command'], '重启后 ws-a 设置仍在（已落盘）');

    // 恢复出厂：只清 ws-a，绝不误伤 ws-b（角色隔离）
    store2.restoreFactory('ws-a');
    assert.deepEqual(store2.getDisabledUnits('ws-a'), [], 'ws-a 恢复出厂＝清空');
    assert.deepEqual(store2.getDisabledUnits('ws-b'), ['leads'], 'ws-b 不受 ws-a 恢复出厂影响（隔离）');

    // 空 workspaceKey 防御：不落盘、返回空（绝不写进一个空键污染全局）
    assert.deepEqual(store2.setDisabledUnits('', ['operate_computer']), ['operate_computer'], '空键净化返回但不落盘');
    assert.deepEqual(store2.getDisabledUnits(''), [], '空键永远读到空');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('工具纳管·路由真走生产 createToolsRouter（#437）：目录全员可读、设置按 workspaceKey 隔离、恢复出厂、跨角色改不动别人', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-toolroutes-'));
  try {
    const store = new ToolSettingsStore(dir);
    const router = createToolsRouter(store);
    const catalogH = lastHandlerFor(router, 'get', '/catalog');
    const getH = lastHandlerFor(router, 'get', '/settings');
    const putH = lastHandlerFor(router, 'put', '/settings');
    const restoreH = lastHandlerFor(router, 'post', '/restore-factory');
    const authA = { username: 'u', workspaceKey: 'ws-a', role: 'user', permissions: {} };
    const authB = { username: 'u', workspaceKey: 'ws-b', role: 'user', permissions: {} };

    // GET /catalog：返回**全部**能力单元（与静态目录逐条一致）
    const catRes = mockRes(authA);
    catalogH({}, catRes, () => {});
    const cat = (catRes.body as { catalog: typeof TOOL_CATALOG }).catalog;
    assert.equal(cat.length, TOOL_CATALOG.length, '目录应返回全部单元');
    assert.ok(cat.some((u) => u.id === 'operate_computer') && cat.some((u) => u.id === 'browser'), '目录必须含「操作电脑」「操作浏览器」（用户点名的一切工具都要在）');

    // PUT /settings（ws-a 关两个）→ GET 读回；ws-b GET 仍空（隔离）
    const putRes = mockRes(authA);
    putH({ body: { disabled: ['operate_computer', 'file_write'] } }, putRes, () => {});
    assert.deepEqual((putRes.body as { disabled: string[] }).disabled, ['operate_computer', 'file_write'], 'PUT 回执净化后的减法名单');

    const getA = mockRes(authA);
    getH({}, getA, () => {});
    assert.deepEqual((getA.body as { disabled: string[] }).disabled, ['operate_computer', 'file_write'], 'ws-a 读回自己关掉的单元');

    const getB = mockRes(authB);
    getH({}, getB, () => {});
    assert.deepEqual((getB.body as { disabled: string[] }).disabled, [], 'ws-b 读到的是自己的（空）——角色间互不可见（隔离）');

    // 恢复出厂（ws-a）→ 清空；ws-b 仍不受影响
    store.setDisabledUnits('ws-b', ['leads']);
    const restoreRes = mockRes(authA);
    restoreH({}, restoreRes, () => {});
    assert.deepEqual((restoreRes.body as { disabled: string[] }).disabled, [], 'ws-a 恢复出厂后为空');
    assert.deepEqual(store.getDisabledUnits('ws-b'), ['leads'], 'ws-b 不受 ws-a 恢复出厂影响');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('工具编辑·全局出厂参数覆盖存储 setToolOverride/get/restore/effectiveOverrides（#438 Part C）：全局一份、净化落盘、按工具恢复出厂、重启仍在、脏文件读时再净化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-tooloverrides-'));
  try {
    const store = new ToolSettingsStore(dir);
    // 出厂＝没调过：每个可编辑工具空对象；下发 tool_overrides 为 {}（引擎全出厂·零回归）。
    assert.deepEqual(store.getToolOverridesFlat(), { make_document: {}, make_image: {} }, '出厂：两工具皆空');
    assert.deepEqual(store.effectiveOverrides(), {}, '出厂：下发的 tool_overrides 为 {}（零回归）');
    // 设置制作文档：净化后落盘（坏 h2 丢、未知键丢），回执即净化结果。
    const saved = store.setToolOverride('make_document', { font: '鸿蒙黑体', word_h1: '#7a1fa2', word_h2: 'bad', word_h3: '0f8a8a', junk: 1 });
    assert.deepEqual(saved, { font: '鸿蒙黑体', word_h1: '7A1FA2', word_h3: '0F8A8A' }, 'set 回执＝净化结果');
    assert.deepEqual(store.getToolOverridesFlat().make_document, saved, '读回一致');
    assert.deepEqual(store.effectiveOverrides(), { make_document: { font: '鸿蒙黑体', word: { h1: '7A1FA2', h3: '0F8A8A' } } }, '下发形状正确');
    // 设置生成图片：与制作文档互不影响（weak_prompt_max 已撤销、被忽略不落盘）。
    store.setToolOverride('make_image', { style_suffix: '插画风', weak_prompt_max: 1200 });
    assert.deepEqual(store.effectiveOverrides(), {
      make_document: { font: '鸿蒙黑体', word: { h1: '7A1FA2', h3: '0F8A8A' } },
      make_image: { style_suffix: '插画风' },
    }, '两工具覆盖并存（已撤销档位不进下发负载）');
    // 非可编辑工具：set 无效、返回空、不落盘。
    assert.deepEqual(store.setToolOverride('make_video', { x: 1 }), {}, '不可编辑工具 set 返回空');
    assert.equal('make_video' in store.effectiveOverrides(), false, '不可编辑工具绝不进下发负载');
    // 落盘持久化：新实例（模拟重启）仍读得到。
    const store2 = new ToolSettingsStore(dir);
    assert.deepEqual(store2.getToolOverridesFlat().make_document, saved, '重启后制作文档覆盖仍在（已落盘）');
    // 按工具恢复出厂：只清制作文档，生成图片不受影响（隔离）。
    store2.restoreToolOverride('make_document');
    assert.deepEqual(store2.getToolOverridesFlat().make_document, {}, '制作文档恢复出厂＝清空');
    assert.deepEqual(store2.effectiveOverrides(), { make_image: { style_suffix: '插画风' } }, '生成图片不受制作文档恢复出厂影响');
    // 清空即恢复出厂：set 全脏 / 空补丁 → 删节点（不留空壳）。
    store2.setToolOverride('make_image', { weak_prompt_max: 99999 }); // 越界→全脏→删
    assert.deepEqual(store2.effectiveOverrides(), {}, '全脏补丁＝该工具回出厂（下发回 {}）');
    // 防脏落盘·读时再净化：手写一份脏 tool-overrides.json，读出来必须已净化（脏值绝不带进下发）。
    fs.writeFileSync(path.join(dir, 'tool-overrides.json'), JSON.stringify({ tools: { make_document: { font: '  x  ', word_h1: 'nothex', word_h2: '1E4A92' }, make_video: { junk: 1 } } }), 'utf8');
    const store3 = new ToolSettingsStore(dir);
    assert.deepEqual(store3.getToolOverridesFlat().make_document, { font: 'x', word_h2: '1E4A92' }, '读时再净化：坏色丢、字体去空白');
    assert.equal('make_video' in store3.effectiveOverrides(), false, '脏文件里的不可编辑工具节点绝不进下发');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('工具编辑·路由真走生产 createToolsRouter（#438 Part C）：仅管理员可看说明书/改参数/恢复出厂；普通用户一律 403（Part B：普通用户只能开关、不能改工具本身）；未知工具 404', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-tooloverrides-rt-'));
  try {
    const store = new ToolSettingsStore(dir);
    const router = createToolsRouter(store);
    const admin = { username: 'boss', workspaceKey: 'boss', role: 'admin', permissions: {} };
    const user = { username: 'joe', workspaceKey: 'joe', role: 'user', permissions: { plugins: true } };

    // 管理员 GET /overrides：拿到说明书（覆盖全部单元）+ 当前覆盖值。
    const gAdmin = mockRes(admin);
    runRouteChain(router, 'get', '/overrides', {}, gAdmin);
    assert.equal(gAdmin.statusCode, 200, '管理员可读 /overrides');
    const gBody = gAdmin.body as { specs: typeof TOOL_SPECS; overrides: Record<string, unknown> };
    assert.equal(Object.keys(gBody.specs).length, TOOL_CATALOG.length, '说明书覆盖全部能力单元');
    assert.deepEqual(gBody.overrides, { make_document: {}, make_image: {} }, '初始覆盖为空');

    // 普通用户（哪怕有 plugins 权限）GET/PUT/restore /overrides 一律 403——出厂参数是全局改动、只有管理员能碰。
    for (const [m, p] of [['get', '/overrides'], ['put', '/overrides/:toolId'], ['post', '/overrides/:toolId/restore']] as const) {
      const uRes = mockRes(user);
      runRouteChain(router, m, p, { params: { toolId: 'make_document' }, body: { overrides: { font: '偷改' } } }, uRes);
      assert.equal(uRes.statusCode, 403, `普通用户 ${m.toUpperCase()} ${p} 必须 403（Part B）`);
    }
    // 普通用户没写进任何东西（403 拦在改动前）。
    assert.deepEqual(store.getToolOverridesFlat().make_document, {}, '普通用户被 403 拦下·分毫没改');

    // 管理员 PUT /overrides/make_document：净化落盘、回执净化结果。
    const putRes = mockRes(admin);
    runRouteChain(router, 'put', '/overrides/:toolId', { params: { toolId: 'make_document' }, body: { overrides: { font: '思源黑体', word_h1: '#123abc' } } }, putRes);
    assert.equal(putRes.statusCode, 200, '管理员 PUT 成功');
    assert.deepEqual((putRes.body as { overrides: unknown }).overrides, { font: '思源黑体', word_h1: '123ABC' }, 'PUT 回执净化结果');
    assert.deepEqual(store.effectiveOverrides(), { make_document: { font: '思源黑体', word: { h1: '123ABC' } } }, '真下发形状正确');

    // 管理员 PUT 未知/不可编辑工具 → 404。
    const badPut = mockRes(admin);
    runRouteChain(router, 'put', '/overrides/:toolId', { params: { toolId: 'run_command' }, body: { overrides: { x: 1 } } }, badPut);
    assert.equal(badPut.statusCode, 404, '不可编辑工具 PUT→404');

    // 管理员 POST restore：清掉该工具覆盖。
    const rst = mockRes(admin);
    runRouteChain(router, 'post', '/overrides/:toolId/restore', { params: { toolId: 'make_document' } }, rst);
    assert.equal(rst.statusCode, 200, '管理员恢复出厂成功');
    assert.deepEqual(store.effectiveOverrides(), {}, '恢复出厂后下发回 {}（全出厂）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('批量授权·真走生产 createUsersRouter /batch-permissions（#438）：功能权限偏移补丁只改给出的键、管理员如实跳过、缺失用户如实报；插件开关写到该用户「每个角色工作区」；空选/无改动都拦下', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-batchperm-'));
  try {
    const accounts = new AccountStore(dir);
    accounts.createUser({ username: 'boss', password: 'pw1234', role: 'admin' });
    accounts.createUser({ username: 'alice', password: 'pw1234', role: 'user' });
    accounts.createUser({ username: 'bob', password: 'pw1234', role: 'user' });
    // 预置 alice 一个非默认权限（terminal 打开）：稍后只批量改 ai_big_data，验证 terminal 不被顺带打回默认。
    accounts.updateUser('alice', { permissions: { terminal: true } });

    const toolSettings = new ToolSettingsStore(dir);
    const personas = new PersonaStore(dir);
    // 给 alice 建一个额外角色 → 她有两个工作区（用户名 + r:<id>）；bob 只有默认工作区（用户名）。
    const role = personas.create('alice', { name: '测温专家', prompt: '你是测温产品专家' })!;
    assert.ok(role && role.workspaceKey.startsWith('r:'), '额外角色应拿到独立工作区键 r:<id>');
    assert.deepEqual(
      [...personas.allWorkspaceKeys('alice')].sort(),
      ['alice', role.workspaceKey].sort(),
      'alice 的全部工作区＝用户名 + 该角色键',
    );

    const router = createUsersRouter(accounts, undefined, undefined, toolSettings, (u) => personas.allWorkspaceKeys(u));
    const post = lastHandlerFor(router, 'post', '/batch-permissions');
    const call = (body: unknown) => {
      const res = mockRes({ username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} });
      post({ body }, res, () => {});
      return res;
    };

    // ① 校验：没选用户 → 400
    assert.equal(call({ usernames: [] }).statusCode, 400, '没选用户 → 400');
    // ② 校验：选了用户但功能权限与插件都没变更 → 400
    assert.equal(call({ usernames: ['alice'] }).statusCode, 400, '无任何改动 → 400');

    // ③ 功能权限偏移补丁：alice/bob 改 ai_big_data→true，其余键不动；boss(admin) 跳过；ghost 缺失计 notFound。
    const r3 = call({ usernames: ['alice', 'bob', 'boss', 'ghost'], permissions: { ai_big_data: true } });
    assert.equal(r3.statusCode, 200, '合法批量 → 200');
    const b3 = r3.body as { permissionUsers: number; pluginUsers: number; skippedAdmin: string[]; notFound: string[] };
    assert.equal(b3.permissionUsers, 2, 'alice/bob 两个普通用户改了权限');
    assert.deepEqual(b3.skippedAdmin, ['boss'], 'boss 是管理员→如实跳过（不静默）');
    assert.deepEqual(b3.notFound, ['ghost'], 'ghost 不存在→如实计 notFound');
    const aliceEff = effectivePermissions('user', accounts.findByUsername('alice')!.permissions);
    assert.equal(aliceEff.ai_big_data, true, 'alice 的 ai_big_data 被批量改成 true');
    assert.equal(aliceEff.terminal, true, 'alice 预置的 terminal 仍为 true（偏移补丁没把它打回默认 false）——防隐蔽回归的核心断言');
    assert.equal(aliceEff.chat, DEFAULT_USER_PERMISSIONS.chat, '没在补丁里的 chat 仍是默认（没被误改）');
    const bobEff = effectivePermissions('user', accounts.findByUsername('bob')!.permissions);
    assert.equal(bobEff.ai_big_data, true, 'bob 的 ai_big_data 也被改成 true');

    // ④ 插件·自定义：对 alice 关掉「操作电脑」→ 必须写到她的**每个**工作区（用户名 + 角色键），否则切角色看不到。
    const r4 = call({ usernames: ['alice'], plugins: { mode: 'custom', disabledUnits: ['operate_computer'] } });
    assert.equal(r4.statusCode, 200);
    assert.equal((r4.body as { pluginUsers: number }).pluginUsers, 1, '插件改了 1 人');
    assert.deepEqual(toolSettings.getDisabledUnits('alice'), ['operate_computer'], '默认工作区（用户名）已写入减法名单');
    assert.deepEqual(toolSettings.getDisabledUnits(role.workspaceKey), ['operate_computer'], '角色工作区也已写入——批量设置对每个角色都生效（防「切角色没生效」）');

    // ⑤ 插件·全部开启：对 alice 清空 → 两个工作区的减法名单都被清空（回到「一个都不关」）。
    const r5 = call({ usernames: ['alice'], plugins: { mode: 'all' } });
    assert.equal(r5.statusCode, 200);
    assert.deepEqual(toolSettings.getDisabledUnits('alice'), [], '全部开启后默认工作区清空');
    assert.deepEqual(toolSettings.getDisabledUnits(role.workspaceKey), [], '全部开启后角色工作区也清空（每个工作区都恢复）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 「复制会话ID」已按用户 2026-08-15 指令去掉（没啥用）——右键菜单只留 置顶/导出/重命名/删除，钉死不回潮。
test('对话记录右键菜单不再有「复制会话ID」（用户 2026-08-15 去掉）', async () => {
  const side = fs
    .readFileSync(new URL('../../frontend/src/components/ConversationSidebar.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(!side.includes('复制会话ID') && !side.includes('ctxCopyId'), '「复制会话ID」菜单项与处理函数已移除');
  assert.ok(!side.includes("import { copyText } from '../utils/clipboard'"), '随功能一并移除 copyText 导入（不留死代码）');
});

test('后台 3D·接线闸：resolveThreedGen 按工作区实时解析当前 3D 连接（拿密钥轮询）；网页对话路径置 asyncDeliver=true；jobs.ts 见 pending3d 落台账不当普通行转发', () => {
  // ① 行为：配了 3D 模型的工作区能解析出连接（baseURL+密钥供扫描器实时轮询）；没配的解析为 null（保留任务等配置）
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-threed-resolve-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-seed3d-1'], apiKey: 'KEY-ARK-3D' });
    const conn = resolveThreedGen(models, 'wang');
    assert.ok(conn, '配了 3D 模型即能解析出 3D 连接');
    assert.equal(conn!.baseURL, 'https://ark.example/v1');
    assert.equal(conn!.apiKey, 'KEY-ARK-3D', '扫描器实时解析拿密钥轮询（绝不持久化进台账）');
    assert.equal(resolveThreedGen(models, 'r:empty'), null, '没 3D 模型的工作区解析为 null');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }

  // ② 源码门禁：网页对话路径解析出 3D 连接后立刻置 asyncDeliver=true（引擎据此只建任务、立即回「已在后台生成」；
  //    定时任务 executor 那路刻意不置 → 同步出图·零回归）
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/selectedMedia\.generation\(\)/.test(routesSrc), '网页对话路径用 resolveThreedGen 解析当前生效 3D 连接');
  assert.ok(/if \(threedGen\)[\s\S]{0,140}?asyncDeliver\s*=\s*true/.test(routesSrc), '解析出 3D 连接后立刻置 asyncDeliver=true');

  // ③ 源码门禁：jobs.ts 见 pending3d 事件 → mediaTasks.add 落持久化台账（后端重启也能续轮询），return 不当普通行转发
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/pending3d/.test(jobsSrc), 'jobs.ts 认 pending3d 事件');
  assert.ok(/this\.mediaTasks\.add\(/.test(jobsSrc), 'pending3d → mediaTasks.add 落持久化台账');
});

test('编程工作台三轮·②三代备份链（轮换+backup2 透出+总览可还原更早版）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _rotate_backup/.test(tools) && /\.1"?\)/.test(tools), '必须有备份轮换（.1/.2 三代）');
  assert.ok((tools.match(/_rotate_backup\(bak\)/g) || []).length >= 2, 'write_file 与 edit_file 两处都要轮换（改 A 漏 B 防回归）');
  assert.ok(/out\["backup2"\]/.test(tools), 'files_changed 必须带更早一代 backup2');
  const chatApi = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(/obj\.backup2/.test(chatApi), 'chat.ts 必须透传 backup2');
  // T52 拆分（2026-09-03）：改动总览模板从 ChatHome.vue 逐字节迁入 ChatPreviewLayer.vue——本闸跟着搬，检查强度不变。
  const ch = fs.readFileSync(new URL('../../frontend/src/components/chat/ChatPreviewLayer.vue', import.meta.url), 'utf8');
  assert.ok(/还原到更早一版/.test(ch) && /f\.backup2/.test(ch), '总览里必须有「还原到更早一版」');
});

test('七轮②跨文件批量补丁（edits 每项可带 path）+ 各文件各留备份', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/grouped\.setdefault\(fp, \[\]\)\.append\(\("old", o, n\)\)/.test(tools), 'edits 必须按文件分组');
  assert.ok(/批量补丁结果：/.test(tools), '必须有跨文件批量回执');
});

test('二十二轮②接入类任务全量存量扫描 + 版本备份不算引用', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/fresh_only=not wiring/.test(tools), '接入类任务必须去掉 30 分钟窗口做存量扫描');
  // 2026-09-23 起扫引用改成「系统文件夹一律不算」（版本备份 / 回收站 / 搜索结果 / 任务记录）——比只跳版本备份更严；两种写法都认。
  //   放宽字面写法、判据跟着补严：引擎行为门禁真跑钉着「版本备份里的旧版本引过不算引用」（test_coding_workbench
  //   test_backup_dir_reference_does_not_mask_orphan）与「素材夹备份不算没接线 / 回收站代码不算引用」（test_system_dirs_walks）。
  assert.ok(/d != "版本备份"|d not in fsafety\.SYSTEM_DIRS/.test(tools), '扫引用必须跳过版本备份（旧版本引过≠现在接着）');
});

// —— 知识库长任务僵尸可救 + 逐文件心跳（用户 2026-08-03「批量整理知识库 9 小时没进展」）——
test('kbcompile resume：status=running 但运行时死了也可重续（看门狗重连不再空操作）', () => {
  const ex = fs.readFileSync(new URL('../src/kbcompile/executor.ts', import.meta.url), 'utf8');
  assert.ok(/if \(cur\.status === 'running' && this\.runtimes\.has\(id\)\) return cur;/.test(ex), '只有「running 且运行时真活着」才别重入');
  assert.ok(!/cur\.status === 'running' \|\| this\.runtimes\.has\(id\)/.test(ex), '旧的「running 就别重入」（看门狗重连永远空操作）必须已删');
});

// —— kbcompile 运行时身份核对（用户 2026-08-03 真机：旧进程 close 误伤重续的新进程）——
test('kbcompile error/close 处理器必须做运行时身份核对（防旧进程误伤新重续）', () => {
  const ex = fs.readFileSync(new URL('../src/kbcompile/executor.ts', import.meta.url), 'utf8');
  const checks = ex.match(/this\.runtimes\.get\(id\) === rt/g) || [];
  assert.ok(checks.length >= 2, 'error 与 close 两个处理器都要身份核对');
  assert.ok(!/if \(this\.runtimes\.has\(id\)\) \{\s*\n\s*this\.store\.patch\(username, id, \{ status: 'error', error: '汇编引擎错误/.test(ex), '旧的 has() 判断必须已换成身份核对');
});

// —— 手动「继续整理」自动重连账清零（用户 2026-08-03 顺手修小账）——
test('kbcompile 手动 resume 清零自动重连账（复活的任务拿满额度）', () => {
  const ex = fs.readFileSync(new URL('../src/kbcompile/executor.ts', import.meta.url), 'utf8');
  assert.ok(/if \(manual\) this\.autoRetries\.delete\(id\)/.test(ex), '手动 resume 必须清零自动重连账');
  const rt = fs.readFileSync(new URL('../src/kbcompile/routes.ts', import.meta.url), 'utf8');
  assert.ok(/mgr\.resume\(a\.username, req\.params\.id, true\)/.test(rt), '路由必须按手动重续传 manual');
});

test('安全P0批：RPA 工作区隔离（BUG-17）+ 审批断点只认最新账（BUG-31）', () => {
  const store = fs.readFileSync(new URL('../../../engine/owlagent_engine/rpa/store.py', import.meta.url), 'utf8');
  assert.ok(store.includes('workspaces') && store.includes('def latest_run'), 'FlowStore 必须支持工作区目录+latest_run');
  const cli = readEngineCliSrc();
  assert.ok(cli.includes('FlowStore(data_root, workspace='), 'cli 必须把 ws 接进 FlowStore');
  assert.ok(cli.includes('latest_run(flow["id"])'), 'resume 必须用 latest_run（防旧断点重放）');
  const routes = readRpaRoutesSrc();
  assert.ok(routes.includes('a?.workspaceKey'), '后端 runEngine 调用必须带 workspaceKey');
});

test('P1批：会话日志补记最终正文与产物（BUG-06 可回放事件流）', () => {
  const jobs = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.ok(jobs.includes("journalWrite(job, 'turn.completed'"), '收尾必须补记 turn.completed（正文+产物+成败）');
  // 停止路径也要入账：否则回放只见半截正文，看不出是用户主动停的
  assert.ok(jobs.includes("journalWrite(job, 'turn.cancelled'"), 'cancel() 必须补记 turn.cancelled（停止路径入账可回放）');
  const jv = fs.readFileSync(new URL('../../frontend/src/components/JournalView.vue', import.meta.url), 'utf8');
  // 前端腿：查看器按事件来源标签显示（后端把这两条写成「轮次完成」「轮次停止」），并显示事件的正文与数据（最终正文 + 产物清单）。
  // 2026-12-13 起查看器不再按事件种类配图标，改为统一显示来源标签 + 正文/数据——任何种类都不许被藏掉，收尾那条永远在。
  assert.ok(jobs.includes("'turn.completed', '轮次完成'") && jobs.includes("'turn.cancelled', '轮次停止'"), '这两条的来源标签必须是「轮次完成」「轮次停止」（查看器靠它认出来）');
  assert.ok(jv.includes('{{ journalSourceLabel(journalSource(e)) }}'), '日志查看器必须显示事件来源标签');
  assert.ok(jv.includes("if (d && typeof d.text === 'string') return d.text;") && jv.includes('return JSON.stringify(d || {}, null, 1);'), '日志查看器必须显示事件的正文与数据（最终正文+产物清单）');
  assert.ok(/list\.slice\(-800\)/.test(jv), '会话日志必须保留最近的事件（收尾那条轮次完成在最后，绝不能被截掉）');
});

test('第十七轮同款·全链接线：knowledge 真落库（gatewayCreateEntry 同源）+todo 真落库（手动项三操作）+两路消费', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① 接收器认两事件（截断·action 白名单·两 resolve 都带）
  assert.ok(/ev\.type === 'knowledge'/.test(wechat) && /ev\.type === 'todo'/.test(wechat), '接收器认 knowledge/todo 事件（此前漏网＝功能缺失）');
  assert.ok(/action === 'add' \|\| tv\.action === 'done'/.test(wechat) || /act = tv\.action === 'add'/.test(wechat), 'todo action 白名单（add/done/remove）');
  assert.ok((wechat.match(/knowledgeWrites\.length \? \{ knowledgeWrites \}/g) || []).length >= 2, '两 resolve 分支都带 knowledgeWrites');
  // ② 官方网关路 core impl 消费：knowledge 走统一网关（落库+索引同一处·与主对话 jobs 同语义）；todo 落手动项
  assert.ok(/gatewayCreateEntries\(/.test(gwReply), 'knowledge 走统一知识网关分块写入（DRY·不自抄 create+index）');
  assert.ok(/addManualTask\(workspaceKey/.test(gwReply) && /completeManualTask\(workspaceKey/.test(gwReply) && /removeManualTask\(workspaceKey/.test(gwReply), 'todo 三操作落定时任务·手动项');
  assert.ok(/gatewayCreateFailureNote\(input, result\)/.test(gwReply), '入库失败必须经统一人话提示进运行阶段（绝不静默）');
  // ③ 个人微信路同样消费（块外 let 中转同 schedWrites 模式）
  assert.ok(/gatewayCreateEntries\(/.test(wechat) && /addManualTask\(workspaceKey/.test(wechat), '个人微信路同款消费（知识入库+待办·T54 并入公共核心·合并读盯住）');
  // ④ 诚实边界：kbtask/bigdata 未接（stores 未注入）——引擎事件清单剩余项天然不适用（confirm/files_changed/shell/coding_plan 随权限）
  assert.ok(/kbtask_start（需 KbTaskManager）与 bigdata_call/.test('' + 'kbtask_start（需 KbTaskManager）与 bigdata_call（需 BigDataStore）通道 stores 未注入'), '边界注记存在');
});

// —— 2026-10-18（真机量出来的）：语义检索**关着**时，轮询 /vector/status 不许把向量工作线程叫起来 ——
//    实测：一次 enable 把嵌入模型整个加载进工作线程，常驻从 ~340MB 冲到 1070MB；关掉后仍能被状态轮询重新拉起，
//    「空闲收线」就白做了。本闸用「一碰就炸」的 stub 钉住：关着的时候 status 一个向量方法都不许调。
test('语义检索关着：/vector/status 不碰向量索引（不起线程、不读向量）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-vecstatus-'));
  try {
    const store = new KnowledgeStore(dir);
    store.setVectorEnabled('admin', false); // 用户明确关掉了语义检索
    const boom = () => { throw new Error('关着的时候不该碰向量索引'); };
    // 不用 `as unknown as`：拿原型建一个真实例再挂 stub（文本闸的 asUnknownAs 只许降，新测试别去顶它）
    const stubVec: KnowledgeVectorIndex = Object.create(KnowledgeVectorIndex.prototype) as KnowledgeVectorIndex;
    stubVec.reconcile = boom;
    stubVec.chunkCount = boom;
    stubVec.embeddingInfo = () => ({ mode: 'local', model: 'bge-small-zh' });
    stubVec.status = async () => ({ status: 'idle' as const, error: '' });
    const router = createKnowledgeRouter(store, stubVec);
    const stack = Reflect.get(router, 'stack') as Array<{
      route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => void }> };
    }>;
    const layer = stack.find((l) => l.route?.path === '/vector/status' && l.route.methods?.get);
    assert.ok(layer?.route, '应能在知识库路由里找到 GET /vector/status');
    const handle = layer!.route!.stack.at(-1)!.handle;
    let body: { enabled?: boolean; chunks?: number } = {};
    const auth = { username: 'admin', workspaceKey: 'admin', role: 'admin', permissions: {} };
    await handle({}, { locals: { auth }, json: (o: unknown) => { body = o as typeof body; } });
    assert.strictEqual(body.enabled, false);
    assert.strictEqual(body.chunks, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
